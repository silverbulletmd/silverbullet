//! Ordering matched docs: a full sort, or a top-k walk of the index.

use super::value::{compare_scalar_vals, FieldRef};
use super::{take_bitmap_slice, Bail, Exec};
use crate::plan::OrderBySpec;
use crate::roaring::Roaring;
use crate::storage::{IndexEngine, REF_CUSTOM};
use crate::strings::cmp_utf16;
use std::cmp::Ordering;

const INDEX_SORT_THRESHOLD: usize = 4096;

pub(super) enum SortMode {
    String,
    Number,
    Bool,
    AllNull,
}

// Share one stable sort in the Wasm binary across ordering and join keys.
pub(super) fn sort_ids<T>(ids: &mut [T], compare: &mut dyn FnMut(&T, &T) -> Ordering) {
    ids.sort_by(compare);
}

impl IndexEngine {
    /// `None` when `field` can't be sorted on in the index: it overflows,
    /// holds tables, or mixes value types across `matched`.
    pub(super) fn classify_sort_mode(&self, matched: &Roaring, field: &str) -> Option<SortMode> {
        if field.starts_with("page.")
            && matched.intersects(&self.fields[self.f_page as usize].overflow_docs)
        {
            return None;
        }
        let fref = self.resolve_field(field);
        match fref {
            FieldRef::Page => {
                if matched.intersects(&self.fields[self.f_page as usize].overflow_docs) {
                    return None;
                }
                if matched.and_not(&self.page_field_absent).is_empty() {
                    Some(SortMode::AllNull)
                } else {
                    Some(SortMode::String)
                }
            }
            FieldRef::Tag | FieldRef::Ref => Some(SortMode::String),
            FieldRef::Missing => Some(SortMode::AllNull),
            FieldRef::Col(fid) => {
                let fi = &self.fields[fid as usize];
                if matched.intersects(&fi.overflow_docs) {
                    return None;
                }
                let non_scalar = fi
                    .exists
                    .and_not(&fi.str_docs)
                    .and_not(&fi.num_docs)
                    .and_not(&fi.bool_docs)
                    .and_not(&fi.overflow_docs);
                if matched.intersects(&non_scalar) {
                    return None;
                }
                let has_str = matched.intersects(&fi.str_docs);
                let has_num = matched.intersects(&fi.num_docs);
                let has_bool = matched.intersects(&fi.bool_docs);
                let kinds = u8::from(has_str) + u8::from(has_num) + u8::from(has_bool);
                if kinds > 1 {
                    return None;
                }
                Some(if has_str {
                    SortMode::String
                } else if has_num {
                    SortMode::Number
                } else if has_bool {
                    SortMode::Bool
                } else {
                    SortMode::AllNull
                })
            }
        }
    }

    pub(super) fn order_and_limit(
        &self,
        matched: &Roaring,
        order_by: &[OrderBySpec],
        limit: Option<usize>,
        offset: usize,
    ) -> Exec<Vec<u32>> {
        if order_by.is_empty() {
            return Ok(take_bitmap_slice(matched, offset, limit));
        }
        let need = limit.map(|n| if n == 0 { 0 } else { offset.saturating_add(n) });
        // A distinct projection cannot use this bound: it can consume many
        // more than offset + limit document refs to fill the page.
        if let ([spec], Some(k @ 1..=128)) = (order_by, need) {
            if spec.field == "ref" && k < matched.len() as usize {
                let mut top = Vec::with_capacity(k);
                matched.for_each(|id| {
                    let before = |&other: &u32| {
                        let cmp = self.compare_refs(other, id);
                        if spec.desc {
                            !cmp.is_lt()
                        } else {
                            !cmp.is_gt()
                        }
                    };
                    if top.len() == k {
                        if before(&top[k - 1]) {
                            return true;
                        }
                        top.pop();
                    }
                    top.insert(top.partition_point(before), id);
                    true
                });
                top.drain(..offset);
                return Ok(top);
            }
        }
        let mut ids = Vec::with_capacity(
            limit
                .unwrap_or(usize::MAX)
                .min((matched.len() as usize).saturating_sub(offset)),
        );
        let mut skip = offset;
        self.visit_ordered(matched, order_by, need, &mut |id| {
            if skip > 0 {
                skip -= 1;
            } else {
                ids.push(id);
            }
            limit.is_none_or(|n| ids.len() < n)
        })?;
        Ok(ids)
    }

    /// The visitor decides when to stop: a distinct projection can need many
    /// more documents than the number of rows it wants.
    pub(super) fn visit_ordered(
        &self,
        matched: &Roaring,
        order_by: &[OrderBySpec],
        need: Option<usize>,
        visit: &mut dyn FnMut(u32) -> bool,
    ) -> Exec<()> {
        if matched.is_empty() {
            return Ok(());
        }
        if order_by.is_empty() {
            if need != Some(0) {
                matched.for_each(visit);
            }
            return Ok(());
        }

        let mut primary_mode = SortMode::AllNull;
        for (i, spec) in order_by.iter().enumerate() {
            let mode = self
                .classify_sort_mode(matched, &spec.field)
                .ok_or_else(|| Bail::Overflow(matched.clone()))?;
            if i == 0 {
                primary_mode = mode;
            }
        }

        if need == Some(0) {
            return Ok(());
        }
        if matched.len() as usize > INDEX_SORT_THRESHOLD
            && need.is_some_and(|n| n < matched.len() as usize)
            && self
                .try_visit_index(matched, order_by, primary_mode, visit)
                .is_some()
        {
            return Ok(());
        }
        let mut ids = matched.to_vec();
        self.sort_doc_ids(&mut ids, order_by);
        ids.into_iter().all(visit);
        Ok(())
    }

    fn compare_refs(&self, a: u32, b: u32) -> Ordering {
        let left = self.docs[a as usize];
        let right = self.docs[b as usize];
        if left.page_sym == right.page_sym
            && left.ref_pos < REF_CUSTOM
            && right.ref_pos < REF_CUSTOM
        {
            // Equal-width decimal suffixes have the same numeric and text order.
            if left.ref_pos.max(1).ilog10() == right.ref_pos.max(1).ilog10() {
                return left.ref_pos.cmp(&right.ref_pos);
            }
        }
        if left.ref_pos != REF_CUSTOM
            && right.ref_pos != REF_CUSTOM
            && left.page_sym != right.page_sym
        {
            let x = self.pool.get(left.page_sym);
            let y = self.pool.get(right.page_sym);
            // The suffix can change the order for prefix pairs (A@1 vs A/B).
            if x.len() == y.len() || (!x.starts_with(y) && !y.starts_with(x)) {
                return cmp_utf16(x, y);
            }
        }
        cmp_utf16(&self.format_ref(a), &self.format_ref(b))
    }

    pub(super) fn compare_field(
        &self,
        a: u32,
        b: u32,
        fref: FieldRef,
        desc: bool,
        nulls_first: bool,
    ) -> Ordering {
        if a == b {
            return Ordering::Equal;
        }
        if matches!(fref, FieldRef::Ref) {
            let cmp = self.compare_refs(a, b);
            if desc {
                cmp.reverse()
            } else {
                cmp
            }
        } else {
            let va = self.doc_scalar(a, fref);
            let vb = self.doc_scalar(b, fref);
            compare_scalar_vals(&va, &vb, nulls_first, desc)
        }
    }

    fn sort_doc_ids(&self, ids: &mut [u32], order_by: &[OrderBySpec]) {
        if ids.len() <= 1 || order_by.is_empty() {
            return;
        }
        let frefs: Vec<(FieldRef, bool, bool)> = order_by
            .iter()
            .map(|spec| {
                (
                    self.resolve_field(&spec.field),
                    spec.desc,
                    spec.nulls_first.unwrap_or(spec.desc),
                )
            })
            .collect();

        sort_ids(ids, &mut |&a, &b| {
            for &(fref, desc, nulls_first) in &frefs {
                let ord = self.compare_field(a, b, fref, desc, nulls_first);
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            Ordering::Equal
        });
    }

    fn try_visit_index(
        &self,
        matched: &Roaring,
        order_by: &[OrderBySpec],
        primary_mode: SortMode,
        visit: &mut dyn FnMut(u32) -> bool,
    ) -> Option<()> {
        let primary = &order_by[0];
        let rest = &order_by[1..];
        let mut visit_bucket = |bucket: &Roaring| {
            let mut more = true;
            let mut emit = |docs: &Roaring| {
                docs.for_each(|id| {
                    more = visit(id);
                    more
                });
                more
            };
            if rest.is_empty() {
                emit(bucket)
            } else {
                // A low-cardinality first key (e.g. priority) can leave thousands
                // of tied rows. Read the next index in order for just that tie.
                if let [second] = rest {
                    if self.visit_tied_bucket(bucket, second, &mut emit).is_some() {
                        return more;
                    }
                }
                let mut ids = bucket.to_vec();
                self.sort_doc_ids(&mut ids, rest);
                ids.into_iter().all(&mut *visit)
            }
        };
        self.visit_index_buckets(
            matched,
            self.resolve_field(&primary.field),
            primary_mode,
            primary.desc,
            primary.nulls_first.unwrap_or(primary.desc),
            &mut visit_bucket,
        )
    }

    fn visit_tied_bucket(
        &self,
        bucket: &Roaring,
        spec: &OrderBySpec,
        emit: &mut dyn FnMut(&Roaring) -> bool,
    ) -> Option<()> {
        if bucket.len() as usize <= INDEX_SORT_THRESHOLD {
            return None;
        }
        let field = self.resolve_field(&spec.field);
        let fi = self.field_index_for_ref(field)?;
        // Avoid walking a high-cardinality index again for each primary value.
        if fi.str_unique_count + fi.nums.len() > bucket.len() as usize / 4 {
            return None;
        }
        let mode = self.classify_sort_mode(bucket, &spec.field)?;
        self.visit_index_buckets(
            bucket,
            field,
            mode,
            spec.desc,
            spec.nulls_first.unwrap_or(spec.desc),
            emit,
        )
    }

    pub(super) fn visit_scalar_groups(
        &self,
        matched: &Roaring,
        field: &str,
        collect: &mut dyn FnMut(u32, &Roaring),
    ) {
        if matched.len() < 1024 {
            return;
        }
        let FieldRef::Col(fid) = self.resolve_field(field) else {
            return;
        };
        let fi = &self.fields[fid as usize];
        if fi.is_demoted_forward_only() || fi.str_unique_count + fi.nums.len() > 64 {
            return;
        }
        let Some(mode) = self.classify_sort_mode(matched, field) else {
            return;
        };
        self.visit_index_buckets(
            matched,
            FieldRef::Col(fid),
            mode,
            false,
            false,
            &mut |bucket| {
                if let Some(first) = super::predicate::first_doc_id(bucket) {
                    collect(first, bucket);
                }
                true
            },
        );
    }

    fn visit_index_buckets(
        &self,
        matched: &Roaring,
        fref: FieldRef,
        primary_mode: SortMode,
        desc: bool,
        nulls_first: bool,
        visit_bucket: &mut dyn FnMut(&Roaring) -> bool,
    ) -> Option<()> {
        if matches!(primary_mode, SortMode::AllNull) {
            visit_bucket(matched);
            return Some(());
        }

        let fi_idx = self.field_idx_mut_id(fref)?;
        if self.fields[fi_idx].is_demoted_forward_only() {
            return None;
        }

        let (nulls, page_str_cands) = if fi_idx == self.f_page as usize {
            (
                matched.and(&self.page_field_absent),
                Some(
                    matched
                        .and(&self.fields[fi_idx].str_docs)
                        .and_not(&self.page_field_absent),
                ),
            )
        } else {
            (matched.and_not(&self.fields[fi_idx].exists), None)
        };
        if nulls_first && !nulls.is_empty() && !visit_bucket(&nulls) {
            return Some(());
        }

        match primary_mode {
            SortMode::String => {
                let fi = &self.fields[fi_idx];
                let syms = fi.sorted_str_syms(&self.pool);
                let str_cands = page_str_cands.unwrap_or_else(|| matched.and(&fi.str_docs));
                if desc {
                    for &sym in syms.iter().rev() {
                        if let Some(posting) = fi.get_str_posting(sym) {
                            let bucket = posting.and_roaring(&str_cands);
                            if !visit_bucket(&bucket) {
                                return Some(());
                            }
                        }
                    }
                } else {
                    for &sym in syms.iter() {
                        if let Some(posting) = fi.get_str_posting(sym) {
                            let bucket = posting.and_roaring(&str_cands);
                            if !visit_bucket(&bucket) {
                                return Some(());
                            }
                        }
                    }
                }
            }
            SortMode::Number => {
                let fi = &self.fields[fi_idx];
                if desc {
                    for bm in fi.nums.values().rev() {
                        let bucket = bm.and(matched);
                        if !visit_bucket(&bucket) {
                            return Some(());
                        }
                    }
                } else {
                    for bm in fi.nums.values() {
                        let bucket = bm.and(matched);
                        if !visit_bucket(&bucket) {
                            return Some(());
                        }
                    }
                }
            }
            SortMode::Bool => {
                let fi = &self.fields[fi_idx];
                let order = if desc {
                    [&fi.bool_true, &fi.bool_false]
                } else {
                    [&fi.bool_false, &fi.bool_true]
                };
                for bm in order {
                    let bucket = bm.and(matched);
                    if !visit_bucket(&bucket) {
                        return Some(());
                    }
                }
            }
            SortMode::AllNull => {}
        }

        if !nulls_first && !nulls.is_empty() {
            visit_bucket(&nulls);
        }

        Some(())
    }
}
