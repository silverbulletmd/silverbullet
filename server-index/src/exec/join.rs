//! Multi-source joins, built one source at a time along the plan's edges.

use super::value::{compare_scalar_vals, slice_vec, FieldRef, JoinKey, ScalarVal};
use super::Exec;
use crate::field_index::OrderedF64;
use crate::plan::{
    JoinEdge, JoinMode, JoinQuery, JoinSource, OrderBySpec, ProjectField, QueryResponse,
};
use crate::roaring::Roaring;
use crate::storage::{DocLocator, IndexEngine};
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::{Map, Value};
use std::cmp::Ordering;

const HASH_JOIN_THRESHOLD: usize = 256;

#[derive(Clone)]
enum TupleDocs {
    Inline([u32; 4]),
    Heap(Vec<u32>),
}

impl TupleDocs {
    fn new(len: usize) -> Self {
        if len <= 4 {
            TupleDocs::Inline([0; 4])
        } else {
            TupleDocs::Heap(vec![0; len])
        }
    }

    fn get(&self, idx: usize) -> u32 {
        match self {
            TupleDocs::Inline(arr) => arr[idx],
            TupleDocs::Heap(v) => v[idx],
        }
    }

    fn set(&mut self, idx: usize, val: u32) {
        match self {
            TupleDocs::Inline(arr) => arr[idx] = val,
            TupleDocs::Heap(v) => v[idx] = val,
        }
    }
}

#[derive(Clone)]
struct JoinRow {
    docs: TupleDocs,
    overflow: bool,
}

fn join_field<'a>(sources: &[JoinSource], qualified: &'a str) -> Option<(usize, &'a str)> {
    sources.iter().enumerate().find_map(|(i, s)| {
        let field = qualified.strip_prefix(&s.alias)?.strip_prefix('.')?;
        Some((i, field))
    })
}

impl IndexEngine {
    pub(super) fn execute_join(&self, query: &JoinQuery) -> Exec<QueryResponse> {
        let no_pairs = || {
            Ok(QueryResponse::JoinPairs {
                total_matched: 0,
                tuples: Vec::new(),
                overflow_candidates: Vec::new(),
            })
        };
        let n = query.sources.len();
        if n == 0
            || query
                .edges
                .iter()
                .any(|edge| edge.left_source >= n || edge.right_source >= n)
        {
            return no_pairs();
        }

        let mut source_all = Vec::with_capacity(n);
        let mut source_pred_ov = Vec::with_capacity(n);
        for src in &query.sources {
            let res = self.eval_pred(&src.pred, &self.live_docs.clone(), false)?;
            let res_ov = res.all_overflow();
            let all = res.confirmed.or(&res_ov);
            if all.is_empty() {
                return no_pairs();
            }
            source_all.push(all);
            source_pred_ov.push(res_ov);
        }

        // Precompute self-edges if any edge has left_source == right_source.
        for edge in &query.edges {
            if edge.left_source == edge.right_source {
                let s = edge.left_source;
                let mut filtered = Roaring::new();
                let mut new_ov = source_pred_ov[s].clone();
                let left_fref = self.resolve_field(&edge.left_field);
                let right_fref = self.resolve_field(&edge.right_field);
                let left_ov = self
                    .field_index_for_ref(left_fref)
                    .map(|fi| source_all[s].and(&fi.overflow_docs))
                    .unwrap_or_default();
                let right_ov = self
                    .field_index_for_ref(right_fref)
                    .map(|fi| source_all[s].and(&fi.overflow_docs))
                    .unwrap_or_default();
                source_all[s].for_each(|d| {
                    if left_ov.contains(d) || right_ov.contains(d) {
                        filtered.insert(d);
                        new_ov.insert(d);
                    } else if self.check_edge_pair(edge, d, d) {
                        filtered.insert(d);
                    }
                    true
                });
                source_all[s] = filtered;
                source_pred_ov[s] = new_ov.and(&source_all[s]);
                if source_all[s].is_empty() {
                    return no_pairs();
                }
            }
        }

        // Start greedily from the source with the smallest post-filter bitmap cardinality.
        let s0 = (0..n)
            .min_by_key(|&i| source_all[i].len())
            .expect("non-empty sources");

        let mut rows: Vec<JoinRow> = Vec::with_capacity(source_all[s0].len() as usize);
        source_all[s0].for_each(|d| {
            let mut docs = TupleDocs::new(n);
            docs.set(s0, d);
            rows.push(JoinRow {
                docs,
                overflow: source_pred_ov[s0].contains(d),
            });
            true
        });

        let mut placed = vec![false; n];
        placed[s0] = true;

        for _ in 1..n {
            if rows.is_empty() {
                break;
            }
            // Pick the unplaced source with smallest bitmap cardinality connected to `placed`.
            let next_s = (0..n)
                .filter(|&i| !placed[i])
                .filter(|&i| {
                    query.edges.iter().any(|e| {
                        (e.left_source == i && placed[e.right_source])
                            || (e.right_source == i && placed[e.left_source])
                    })
                })
                .min_by_key(|&i| source_all[i].len())
                .unwrap_or_else(|| {
                    (0..n)
                        .filter(|&i| !placed[i])
                        .min_by_key(|&i| source_all[i].len())
                        .expect("at least one unplaced source")
                });

            let connecting_edges: Vec<&JoinEdge> = query
                .edges
                .iter()
                .filter(|e| {
                    (e.left_source == next_s && placed[e.right_source])
                        || (e.right_source == next_s && placed[e.left_source])
                })
                .collect();

            if connecting_edges.is_empty() {
                // Disconnected Cartesian product fallback.
                let next_docs = source_all[next_s].to_vec();
                let mut next_rows = Vec::with_capacity(rows.len() * next_docs.len());
                for row in &rows {
                    for &d_next in &next_docs {
                        let mut new_row = row.clone();
                        new_row.docs.set(next_s, d_next);
                        new_row.overflow |= source_pred_ov[next_s].contains(d_next);
                        next_rows.push(new_row);
                    }
                }
                rows = next_rows;
            } else {
                let primary_idx = Self::pick_primary_edge(&connecting_edges);
                let primary = connecting_edges[primary_idx];
                rows = self.join_step(
                    &rows,
                    primary,
                    next_s,
                    &source_all[next_s],
                    &source_pred_ov[next_s],
                );
                if connecting_edges.len() > 1 {
                    let extra_edges: Vec<&JoinEdge> = connecting_edges
                        .iter()
                        .enumerate()
                        .filter(|&(i, _)| i != primary_idx)
                        .map(|(_, &e)| e)
                        .collect();
                    rows.retain_mut(|row| {
                        let d_next = row.docs.get(next_s);
                        for &e in &extra_edges {
                            let (dl, dr) = if e.left_source == next_s {
                                (d_next, row.docs.get(e.right_source))
                            } else {
                                (row.docs.get(e.left_source), d_next)
                            };
                            if self.is_edge_overflow(e, dl, dr) {
                                row.overflow = true;
                            } else if !self.check_edge_pair(e, dl, dr) {
                                return false;
                            }
                        }
                        true
                    });
                }
            }
            placed[next_s] = true;
        }

        let mut confirmed_rows = Vec::new();
        let mut overflow_rows = Vec::new();
        for row in rows {
            if row.overflow {
                overflow_rows.push(row);
            } else {
                confirmed_rows.push(row);
            }
        }

        // Not a `Bail`: these docs go back in tuple order, not doc-id order.
        let overflow_bailout = (!query.order_by.is_empty() && !overflow_rows.is_empty())
            || (query.offset > 0
                && !overflow_rows.is_empty()
                && confirmed_rows.len() < query.offset.saturating_add(query.limit.unwrap_or(1)))
            || (!query.order_by.is_empty()
                && !confirmed_rows.is_empty()
                && !self.sort_join_rows(&mut confirmed_rows, &query.sources, &query.order_by));
        if overflow_bailout {
            return Ok(QueryResponse::OverflowBailout {
                docs: self.collect_unique_join_locators(&confirmed_rows, &overflow_rows, n),
            });
        }

        let total_matched = confirmed_rows.len() as u32;
        let sliced = slice_vec(confirmed_rows, query.offset, query.limit);

        // An undecided match needs its original tuple for Lua to check the full predicate.
        if let ([], Some(fields)) = (overflow_rows.as_slice(), &query.project) {
            if let Some(rows) = self.project_join_rows(&sliced, &query.sources, fields) {
                return Ok(QueryResponse::Projected {
                    total_matched: Some(total_matched),
                    rows,
                    overflow_candidates: Vec::new(),
                });
            }
        }

        let tuples = sliced
            .into_iter()
            .map(|r| (0..n).map(|i| self.doc_locator(r.docs.get(i))).collect())
            .collect();
        let overflow_candidates = overflow_rows
            .into_iter()
            .map(|r| (0..n).map(|i| self.doc_locator(r.docs.get(i))).collect())
            .collect();

        Ok(QueryResponse::JoinPairs {
            total_matched,
            tuples,
            overflow_candidates,
        })
    }

    fn project_join_rows(
        &self,
        rows: &[JoinRow],
        sources: &[JoinSource],
        fields: &[ProjectField],
    ) -> Option<Vec<Value>> {
        let mut columns = Vec::with_capacity(fields.len());
        for pf in fields {
            let (source, field) = join_field(sources, &pf.field)?;
            if field.contains('.') {
                return None;
            }
            if let Some(index) = self.field_index_for_ref(self.resolve_field(field)) {
                if !index.overflow_docs.is_empty()
                    && rows
                        .iter()
                        .any(|r| index.overflow_docs.contains(r.docs.get(source)))
                {
                    return None;
                }
            }
            columns.push((source, field, &pf.alias));
        }
        Some(
            rows.iter()
                .map(|row| {
                    let mut out = Map::with_capacity(columns.len());
                    for &(source, field, alias) in &columns {
                        out.insert(
                            alias.clone(),
                            self.get_doc_field_json(row.docs.get(source), field),
                        );
                    }
                    Value::Object(out)
                })
                .collect(),
        )
    }

    fn pick_primary_edge(edges: &[&JoinEdge]) -> usize {
        edges
            .iter()
            .position(|e| e.mode == JoinMode::Eq)
            .or_else(|| {
                edges.iter().position(|e| {
                    matches!(
                        e.mode,
                        JoinMode::LeftIncludesRight | JoinMode::RightIncludesLeft
                    )
                })
            })
            .unwrap_or(0)
    }

    fn is_edge_overflow(&self, edge: &JoinEdge, dl: u32, dr: u32) -> bool {
        let lf = self.resolve_field(&edge.left_field);
        let rf = self.resolve_field(&edge.right_field);
        let lov = self
            .field_index_for_ref(lf)
            .is_some_and(|fi| fi.overflow_docs.contains(dl));
        let rov = self
            .field_index_for_ref(rf)
            .is_some_and(|fi| fi.overflow_docs.contains(dr));
        lov || rov
    }

    fn check_edge_pair(&self, edge: &JoinEdge, dl: u32, dr: u32) -> bool {
        let lf = self.resolve_field(&edge.left_field);
        let rf = self.resolve_field(&edge.right_field);
        match edge.mode {
            JoinMode::Eq => match (self.doc_join_key(dl, lf), self.doc_join_key(dr, rf)) {
                (Some(kl), Some(kr)) => self.join_keys_eq(&kl, &kr),
                _ => false,
            },
            JoinMode::LeftIncludesRight => self.check_includes_pair(dl, lf, dr, rf),
            JoinMode::RightIncludesLeft => self.check_includes_pair(dr, rf, dl, lf),
            JoinMode::LeftPrefixRight => {
                match (
                    self.doc_scalar(dl, lf).as_str(),
                    self.doc_scalar(dr, rf).as_str(),
                ) {
                    (Some(ls), Some(rs)) => ls.starts_with(rs),
                    _ => false,
                }
            }
        }
    }

    fn join_keys_eq(&self, a: &JoinKey, b: &JoinKey) -> bool {
        match (a, b) {
            (JoinKey::Bool(ba), JoinKey::Bool(bb)) => ba == bb,
            (JoinKey::Num(na), JoinKey::Num(nb)) => na == nb,
            (JoinKey::Sym(sa), JoinKey::Sym(sb)) => sa == sb,
            (JoinKey::OwnedStr(sa), JoinKey::OwnedStr(sb)) => sa == sb,
            (JoinKey::Sym(sa), JoinKey::OwnedStr(sb)) => self.pool.get(*sa) == sb,
            (JoinKey::OwnedStr(sa), JoinKey::Sym(sb)) => sa == self.pool.get(*sb),
            _ => false,
        }
    }

    fn check_includes_pair(
        &self,
        arr_doc: u32,
        arr_fref: FieldRef,
        val_doc: u32,
        val_fref: FieldRef,
    ) -> bool {
        let FieldRef::Col(fid) = arr_fref else {
            return false;
        };
        let fi = &self.fields[fid as usize];
        if !fi.exists.contains(arr_doc)
            || fi.str_docs.contains(arr_doc)
            || fi.num_docs.contains(arr_doc)
            || fi.bool_docs.contains(arr_doc)
        {
            return false;
        }
        let val_s = match self.doc_scalar(val_doc, val_fref) {
            ScalarVal::Str(s) => s.to_string(),
            ScalarVal::OwnedStr(s) => s,
            _ => return false,
        };
        let Some(target_sym) = self.pool.lookup(&val_s) else {
            return false;
        };
        let hdr = self.docs[arr_doc as usize];
        let s = hdr.arr_start as usize;
        let e = s + hdr.arr_len as usize;
        for i in s..e {
            if self.arr_field[i] == fid && self.arr_sym[i] == target_sym {
                return true;
            }
        }
        false
    }

    /// Joins the `next_s` source onto `rows` along `edge`, which connects it
    /// to a source already placed.
    fn join_step(
        &self,
        rows: &[JoinRow],
        edge: &JoinEdge,
        next_s: usize,
        next_all: &Roaring,
        next_pred_ov: &Roaring,
    ) -> Vec<JoinRow> {
        let left = JoinSide {
            src: edge.left_source,
            fref: self.resolve_field(&edge.left_field),
        };
        let right = JoinSide {
            src: edge.right_source,
            fref: self.resolve_field(&edge.right_field),
        };
        let next_is_right = edge.right_source == next_s;
        let (placed, next) = if next_is_right {
            (left, right)
        } else {
            (right, left)
        };
        let step = JoinStep {
            rows,
            placed,
            next,
            next_all,
            next_pred_ov,
        };
        match (edge.mode, next_is_right) {
            (JoinMode::Eq, _) => step.eq(self),
            (JoinMode::LeftIncludesRight, true) | (JoinMode::RightIncludesLeft, false) => {
                step.includes(self, true)
            }
            (JoinMode::LeftIncludesRight, false) | (JoinMode::RightIncludesLeft, true) => {
                step.includes(self, false)
            }
            (JoinMode::LeftPrefixRight, true) => step.prefix_onto_full(self),
            (JoinMode::LeftPrefixRight, false) => step.full_onto_prefix(self),
        }
    }

    fn has_any_arr_elems(&self, doc_id: u32, fid: u16) -> bool {
        let hdr = self.docs[doc_id as usize];
        let s = hdr.arr_start as usize;
        let e = s + hdr.arr_len as usize;
        for i in s..e {
            if self.arr_field[i] == fid {
                return true;
            }
        }
        false
    }

    fn sort_join_rows(
        &self,
        rows: &mut [JoinRow],
        sources: &[JoinSource],
        order_by: &[OrderBySpec],
    ) -> bool {
        let mut resolved: Vec<(usize, FieldRef, bool, bool)> = Vec::with_capacity(order_by.len());
        for spec in order_by {
            let Some((src_idx, field)) = join_field(sources, &spec.field) else {
                return false;
            };
            let fref = self.resolve_field(field);
            if self.field_index_for_ref(fref).is_some() {
                let mut src_bm = Roaring::new();
                for r in rows.iter() {
                    src_bm.insert(r.docs.get(src_idx));
                }
                if self.classify_sort_mode(&src_bm, field).is_none() {
                    return false;
                }
            }
            resolved.push((
                src_idx,
                fref,
                spec.desc,
                spec.nulls_first.unwrap_or(spec.desc),
            ));
        }

        rows.sort_by(|a, b| {
            for &(src_idx, fref, desc, nulls_first) in &resolved {
                let va = self.doc_scalar(a.docs.get(src_idx), fref);
                let vb = self.doc_scalar(b.docs.get(src_idx), fref);
                let ord = compare_scalar_vals(&va, &vb, nulls_first, desc);
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            Ordering::Equal
        });
        true
    }

    fn collect_unique_join_locators(
        &self,
        confirmed: &[JoinRow],
        overflow: &[JoinRow],
        n: usize,
    ) -> Vec<DocLocator> {
        let mut seen = FxHashSet::default();
        let mut out = Vec::new();
        for row in confirmed.iter().chain(overflow.iter()) {
            for i in 0..n {
                let id = row.docs.get(i);
                if seen.insert(id) {
                    out.push(self.doc_locator(id));
                }
            }
        }
        out
    }
}

/// A source and the field one join edge reads from it.
#[derive(Clone, Copy)]
struct JoinSide {
    src: usize,
    fref: FieldRef,
}

/// One join edge applied to the rows built so far: each row, which already
/// holds a `placed` doc, is extended with every `next` doc the edge matches.
/// A doc whose join field overflows matches every doc on the other side, as an
/// overflow row.
struct JoinStep<'a> {
    rows: &'a [JoinRow],
    placed: JoinSide,
    next: JoinSide,
    /// The `next` source's docs (confirmed and overflow).
    next_all: &'a Roaring,
    /// The `next` source's docs that only might match its predicate.
    next_pred_ov: &'a Roaring,
}

impl JoinStep<'_> {
    fn placed_doc(&self, row: &JoinRow) -> u32 {
        row.docs.get(self.placed.src)
    }

    /// Pushes `row` extended with `dn`, marked overflow if it or `overflow` is.
    fn emit(&self, out: &mut Vec<JoinRow>, row: &JoinRow, dn: u32, overflow: bool) {
        let mut nr = row.clone();
        nr.docs.set(self.next.src, dn);
        nr.overflow |= overflow;
        out.push(nr);
    }

    /// Pushes `row` extended with a `dn` the edge matched.
    fn emit_match(&self, out: &mut Vec<JoinRow>, row: &JoinRow, dn: u32) {
        self.emit(out, row, dn, self.next_pred_ov.contains(dn));
    }

    fn emit_all_overflow(&self, out: &mut Vec<JoinRow>, row: &JoinRow, dns: Option<&[u32]>) {
        for &dn in dns.into_iter().flatten() {
            self.emit(out, row, dn, true);
        }
    }

    /// The docs of `bm` as a list, or `None` when it is empty.
    fn non_empty_vec(bm: &Roaring) -> Option<Vec<u32>> {
        (!bm.is_empty()).then(|| bm.to_vec())
    }

    /// `next_all` as a list, if any row's placed doc is in `ov`.
    fn next_all_if_any_placed_in(&self, ov: &Roaring) -> Option<Vec<u32>> {
        self.rows
            .iter()
            .any(|r| ov.contains(self.placed_doc(r)))
            .then(|| self.next_all.to_vec())
    }

    /// The docs of `all` whose `fref` value is a string.
    fn str_cands(engine: &IndexEngine, fref: FieldRef, all: &Roaring) -> Roaring {
        let cands = match engine.field_index_for_ref(fref) {
            Some(fi) => all.and(&fi.str_docs),
            None if matches!(fref, FieldRef::Ref) => all.clone(),
            None => Roaring::new(),
        };
        if matches!(fref, FieldRef::Page) {
            cands.and_not(&engine.page_field_absent)
        } else {
            cands
        }
    }

    /// Equality: an index lookup per placed key when `next` is indexed and
    /// the side with fewer docs, otherwise a hash join.
    fn eq(&self, engine: &IndexEngine) -> Vec<JoinRow> {
        let (rows, p_fref, n_fref) = (self.rows, self.placed.fref, self.next.fref);
        let p_ov_bm = engine
            .field_index_for_ref(p_fref)
            .map(|fi| fi.overflow_docs.clone())
            .unwrap_or_default();
        let n_ov_bm = engine
            .field_index_for_ref(n_fref)
            .map(|fi| self.next_all.and(&fi.overflow_docs))
            .unwrap_or_default();

        let next_normal = self.next_all.and_not(&n_ov_bm);
        let mut out = Vec::new();
        let mut normal_rows = Vec::with_capacity(rows.len());

        // Conservative overflow emissions for docs overflowing on either join field.
        let next_all_vec = self.next_all_if_any_placed_in(&p_ov_bm);
        let n_ov_vec = Self::non_empty_vec(&n_ov_bm);

        for (idx, row) in rows.iter().enumerate() {
            if p_ov_bm.contains(self.placed_doc(row)) {
                self.emit_all_overflow(&mut out, row, next_all_vec.as_deref());
            } else {
                self.emit_all_overflow(&mut out, row, n_ov_vec.as_deref());
                normal_rows.push(idx);
            }
        }

        if normal_rows.is_empty() || next_normal.is_empty() {
            return out;
        }

        let indexed = |fref: FieldRef| {
            engine
                .field_index_for_ref(fref)
                .is_some_and(|fi| !fi.is_demoted_forward_only() && !matches!(fref, FieldRef::Ref))
        };
        let n_indexed = indexed(n_fref);
        let p_indexed = indexed(p_fref);

        let use_hash = !n_indexed && !p_indexed
            || (normal_rows.len() > HASH_JOIN_THRESHOLD
                && next_normal.len() as usize > HASH_JOIN_THRESHOLD);

        if !use_hash && normal_rows.len() <= next_normal.len() as usize && n_indexed {
            let n_fi = engine.field_index_for_ref(n_fref).unwrap();
            let mut next_str_mask = next_normal.and(&n_fi.str_docs);
            if matches!(n_fref, FieldRef::Page) {
                next_str_mask = next_str_mask.and_not(&engine.page_field_absent);
            }
            let mut cache: FxHashMap<JoinKey, Vec<u32>> = FxHashMap::default();
            for &r_idx in &normal_rows {
                let row = &rows[r_idx];
                let Some(key) = engine.doc_join_key(self.placed_doc(row), p_fref) else {
                    continue;
                };
                let matches = cache.entry(key).or_insert_with_key(|k| {
                    let bm = match k {
                        JoinKey::Sym(sym) => n_fi
                            .get_str_posting(*sym)
                            .map(|p| p.and_roaring(&next_str_mask))
                            .unwrap_or_default(),
                        JoinKey::OwnedStr(s) => engine
                            .pool
                            .lookup(s)
                            .and_then(|sym| n_fi.get_str_posting(sym))
                            .map(|p| p.and_roaring(&next_str_mask))
                            .unwrap_or_default(),
                        JoinKey::Num(bits) => n_fi
                            .get_num_bitmap(OrderedF64(*bits).to_f64())
                            .map(|b| b.and(&next_normal))
                            .unwrap_or_default(),
                        JoinKey::Bool(b) => {
                            let src_bm = if *b {
                                &n_fi.bool_true
                            } else {
                                &n_fi.bool_false
                            };
                            src_bm.and(&next_normal)
                        }
                    };
                    bm.to_vec()
                });
                for &dn in matches.iter() {
                    self.emit_match(&mut out, row, dn);
                }
            }
            return out;
        }

        // Hash join (interned-u32 SymId fast path when possible, general JoinKey otherwise):
        // build on the smaller side and probe from the larger side.
        let normalize_key = |k: JoinKey| -> JoinKey {
            match k {
                JoinKey::OwnedStr(s) => match engine.pool.lookup(&s) {
                    Some(sym) => JoinKey::Sym(sym),
                    None => JoinKey::OwnedStr(s),
                },
                other => other,
            }
        };

        if next_normal.len() as usize <= normal_rows.len() {
            let mut map: FxHashMap<JoinKey, Vec<u32>> =
                FxHashMap::with_capacity_and_hasher(next_normal.len() as usize, Default::default());
            next_normal.for_each(|dn| {
                if let Some(k) = engine.doc_join_key(dn, n_fref) {
                    map.entry(normalize_key(k)).or_default().push(dn);
                }
                true
            });
            for &r_idx in &normal_rows {
                let row = &rows[r_idx];
                if let Some(k) = engine.doc_join_key(self.placed_doc(row), p_fref) {
                    if let Some(matches) = map.get(&normalize_key(k)) {
                        for &dn in matches {
                            self.emit_match(&mut out, row, dn);
                        }
                    }
                }
            }
        } else {
            let mut map: FxHashMap<JoinKey, Vec<usize>> =
                FxHashMap::with_capacity_and_hasher(normal_rows.len(), Default::default());
            for &r_idx in &normal_rows {
                if let Some(k) = engine.doc_join_key(self.placed_doc(&rows[r_idx]), p_fref) {
                    map.entry(normalize_key(k)).or_default().push(r_idx);
                }
            }
            next_normal.for_each(|dn| {
                if let Some(k) = engine.doc_join_key(dn, n_fref) {
                    if let Some(l_indices) = map.get(&normalize_key(k)) {
                        let dn_ov = self.next_pred_ov.contains(dn);
                        for &r_idx in l_indices {
                            self.emit(&mut out, &rows[r_idx], dn, dn_ov);
                        }
                    }
                }
                true
            });
        }

        out
    }

    /// Array containment: one side's array field holds the other side's
    /// string value. `placed_is_arr` says which side holds the arrays.
    fn includes(&self, engine: &IndexEngine, placed_is_arr: bool) -> Vec<JoinRow> {
        let (arr_fref, val_fref) = if placed_is_arr {
            (self.placed.fref, self.next.fref)
        } else {
            (self.next.fref, self.placed.fref)
        };
        let FieldRef::Col(arr_fid) = arr_fref else {
            return Vec::new();
        };
        let arr_fi = &engine.fields[arr_fid as usize];
        let val_ov_bm = engine
            .field_index_for_ref(val_fref)
            .map(|fi| fi.overflow_docs.clone())
            .unwrap_or_default();

        let mut out = Vec::new();
        let mut syms_buf = Vec::new();

        if placed_is_arr {
            // `placed` holds arrays, `next` holds scalar values.
            let next_all_vec = self.next_all_if_any_placed_in(&arr_fi.overflow_docs);
            let n_ov_vec = Self::non_empty_vec(&self.next_all.and(&val_ov_bm));
            let next_str_cands = Self::str_cands(engine, val_fref, self.next_all);

            let v_indexed = engine.field_index_for_ref(val_fref).is_some_and(|fi| {
                !fi.is_demoted_forward_only() && !matches!(val_fref, FieldRef::Ref)
            });

            let val_map: Option<FxHashMap<u32, Vec<u32>>> =
                if !v_indexed && !next_str_cands.is_empty() {
                    let mut m: FxHashMap<u32, Vec<u32>> = FxHashMap::default();
                    next_str_cands.for_each(|dn| {
                        if let Some(s) = engine.doc_scalar(dn, val_fref).as_str() {
                            if let Some(sym) = engine.pool.lookup(s) {
                                m.entry(sym).or_default().push(dn);
                            }
                        }
                        true
                    });
                    Some(m)
                } else {
                    None
                };

            for row in self.rows {
                let dp = self.placed_doc(row);
                if arr_fi.overflow_docs.contains(dp) {
                    self.emit_all_overflow(&mut out, row, next_all_vec.as_deref());
                    continue;
                }
                if !arr_fi.exists.contains(dp)
                    || arr_fi.str_docs.contains(dp)
                    || arr_fi.num_docs.contains(dp)
                    || arr_fi.bool_docs.contains(dp)
                {
                    continue;
                }
                engine.doc_arr_syms(dp, arr_fid, &mut syms_buf);
                if syms_buf.is_empty() {
                    continue;
                }
                self.emit_all_overflow(&mut out, row, n_ov_vec.as_deref());
                if v_indexed {
                    let vfi = engine.field_index_for_ref(val_fref).unwrap();
                    let mut matched_n = Roaring::new();
                    for &sym in &syms_buf {
                        if let Some(posting) = vfi.get_str_posting(sym) {
                            posting.and_roaring_into(&next_str_cands, &mut matched_n);
                        }
                    }
                    matched_n.for_each(|dn| {
                        self.emit_match(&mut out, row, dn);
                        true
                    });
                } else if let Some(ref vm) = val_map {
                    let mut seen_n = Roaring::new();
                    for &sym in &syms_buf {
                        for &dn in vm.get(&sym).into_iter().flatten() {
                            if seen_n.insert(dn) {
                                self.emit_match(&mut out, row, dn);
                            }
                        }
                    }
                }
            }
        } else {
            // `placed` holds scalar values, `next` holds arrays.
            let n_arr_ov_vec = Self::non_empty_vec(&self.next_all.and(&arr_fi.overflow_docs));
            let n_non_empty_arr = self
                .next_all
                .and(&arr_fi.exists)
                .and_not(&arr_fi.str_docs)
                .and_not(&arr_fi.num_docs)
                .and_not(&arr_fi.bool_docs)
                .and_not(&arr_fi.overflow_docs);

            let arr_map: Option<FxHashMap<u32, Vec<u32>>> =
                if arr_fi.is_demoted_forward_only() && !n_non_empty_arr.is_empty() {
                    let mut m: FxHashMap<u32, Vec<u32>> = FxHashMap::default();
                    n_non_empty_arr.for_each(|dn| {
                        engine.doc_arr_syms(dn, arr_fid, &mut syms_buf);
                        for &sym in &syms_buf {
                            m.entry(sym).or_default().push(dn);
                        }
                        true
                    });
                    Some(m)
                } else {
                    None
                };

            let next_all_vec = self
                .rows
                .iter()
                .any(|r| val_ov_bm.contains(self.placed_doc(r)))
                .then(|| {
                    self.next_all
                        .and(&arr_fi.exists)
                        .and_not(&arr_fi.str_docs)
                        .and_not(&arr_fi.num_docs)
                        .and_not(&arr_fi.bool_docs)
                        .to_vec()
                });

            let mut cache: FxHashMap<u32, Vec<u32>> = FxHashMap::default();
            for row in self.rows {
                let dp = self.placed_doc(row);
                if val_ov_bm.contains(dp) {
                    for &dn in next_all_vec.iter().flatten() {
                        // Empty arrays don't contain anything, overflow or non-empty arrays might.
                        if arr_fi.overflow_docs.contains(dn)
                            || engine.has_any_arr_elems(dn, arr_fid)
                        {
                            self.emit(&mut out, row, dn, true);
                        }
                    }
                    continue;
                }
                self.emit_all_overflow(&mut out, row, n_arr_ov_vec.as_deref());
                let sym_opt = match engine.doc_scalar(dp, val_fref) {
                    ScalarVal::Str(s) => engine.pool.lookup(s),
                    ScalarVal::OwnedStr(s) => engine.pool.lookup(&s),
                    _ => None,
                };
                let Some(sym) = sym_opt else {
                    continue;
                };
                let dns = match &arr_map {
                    Some(am) => am.get(&sym).map_or(&[][..], Vec::as_slice),
                    None => cache
                        .entry(sym)
                        .or_insert_with(|| {
                            arr_fi
                                .get_str_posting(sym)
                                .map(|p| p.and_roaring(&n_non_empty_arr).to_vec())
                                .unwrap_or_default()
                        })
                        .as_slice(),
                };
                for &dn in dns {
                    self.emit_match(&mut out, row, dn);
                }
            }
        }

        out
    }

    /// `startsWith(left, right)` with the full string (`left`) placed: scans
    /// the prefix (`right`) docs for each row.
    fn prefix_onto_full(&self, engine: &IndexEngine) -> Vec<JoinRow> {
        let (l_fref, r_fref) = (self.placed.fref, self.next.fref);
        let l_ov_bm = engine
            .field_index_for_ref(l_fref)
            .map(|fi| fi.overflow_docs.clone())
            .unwrap_or_default();
        let r_ov_bm = engine
            .field_index_for_ref(r_fref)
            .map(|fi| self.next_all.and(&fi.overflow_docs))
            .unwrap_or_default();

        let mut right_items: Vec<(u32, String)> = Vec::new();
        Self::str_cands(engine, r_fref, self.next_all).for_each(|dn| {
            if let Some(s) = engine.doc_scalar(dn, r_fref).as_str() {
                right_items.push((dn, s.to_string()));
            }
            true
        });

        let mut out = Vec::new();
        let next_all_vec = self.next_all_if_any_placed_in(&l_ov_bm);
        let r_ov_vec = Self::non_empty_vec(&r_ov_bm);

        for row in self.rows {
            let dl = self.placed_doc(row);
            if l_ov_bm.contains(dl) {
                self.emit_all_overflow(&mut out, row, next_all_vec.as_deref());
                continue;
            }
            let Some(ls) = engine.doc_scalar(dl, l_fref).as_str().map(str::to_string) else {
                continue;
            };
            self.emit_all_overflow(&mut out, row, r_ov_vec.as_deref());
            for (dn, rs) in &right_items {
                if ls.starts_with(rs) {
                    self.emit_match(&mut out, row, *dn);
                }
            }
        }
        out
    }

    /// `startsWith(left, right)` with the prefix (`right`) placed: a prefix
    /// lookup in the full-string (`left`) docs for each row.
    fn full_onto_prefix(&self, engine: &IndexEngine) -> Vec<JoinRow> {
        let (l_fref, r_fref) = (self.next.fref, self.placed.fref);
        let l_ov_bm = engine
            .field_index_for_ref(l_fref)
            .map(|fi| self.next_all.and(&fi.overflow_docs))
            .unwrap_or_default();
        let r_ov_bm = engine
            .field_index_for_ref(r_fref)
            .map(|fi| fi.overflow_docs.clone())
            .unwrap_or_default();
        let left_str_cands = Self::str_cands(engine, l_fref, self.next_all);

        let mut out = Vec::new();
        let left_all_vec = self.next_all_if_any_placed_in(&r_ov_bm);
        let l_ov_vec = Self::non_empty_vec(&l_ov_bm);

        let mut prefix_cache: FxHashMap<String, Vec<u32>> = FxHashMap::default();
        for row in self.rows {
            let dr = self.placed_doc(row);
            if r_ov_bm.contains(dr) {
                self.emit_all_overflow(&mut out, row, left_all_vec.as_deref());
                continue;
            }
            let Some(rs) = engine.doc_scalar(dr, r_fref).as_str().map(str::to_string) else {
                continue;
            };
            self.emit_all_overflow(&mut out, row, l_ov_vec.as_deref());
            if !prefix_cache.contains_key(&rs) {
                let bm = engine.match_str_prefix(l_fref, &left_str_cands, &rs);
                prefix_cache.insert(rs.clone(), bm.to_vec());
            }
            for &dl in &prefix_cache[&rs] {
                self.emit_match(&mut out, row, dl);
            }
        }

        out
    }
}
