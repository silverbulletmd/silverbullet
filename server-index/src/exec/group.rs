//! Grouped queries: group keys, aggregates and `having`.

use super::predicate::EvalResult;
use super::value::{
    compare_json_vals, dedup_values, lua_eq_json, slice_vec, FieldRef, ScalarKey, ScalarVal,
};
use super::{Bail, Exec};
use crate::field_index::OrderedF64;
use crate::plan::{
    AggregateOp, AggregateSelect, CompareOp, HavingPredicate, ProjectField, QueryResponse,
    SingleQuery,
};
use crate::roaring::Roaring;
use crate::storage::IndexEngine;
use crate::strings::cmp_utf16;
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::{Map, Number, Value};
use std::cmp::Ordering;

enum AggAccum {
    CountAll(u64),
    CountField(u64),
    Sum {
        int_sum: i64,
        float_sum: f64,
        all_int: bool,
        has_val: bool,
    },
    Avg {
        sum: f64,
        count: u64,
    },
    MinMax {
        is_min: bool,
        best_num: Option<f64>,
        best_i32: Option<i32>,
        best_str: Option<String>,
        saw_non_null_non_orderable: bool,
    },
}

impl AggAccum {
    fn new(op: AggregateOp, has_field: bool) -> Self {
        match op {
            AggregateOp::Count => {
                if has_field {
                    AggAccum::CountField(0)
                } else {
                    AggAccum::CountAll(0)
                }
            }
            AggregateOp::Sum => AggAccum::Sum {
                int_sum: 0,
                float_sum: 0.0,
                all_int: true,
                has_val: false,
            },
            AggregateOp::Avg => AggAccum::Avg { sum: 0.0, count: 0 },
            AggregateOp::Min => AggAccum::MinMax {
                is_min: true,
                best_num: None,
                best_i32: None,
                best_str: None,
                saw_non_null_non_orderable: false,
            },
            AggregateOp::Max => AggAccum::MinMax {
                is_min: false,
                best_num: None,
                best_i32: None,
                best_str: None,
                saw_non_null_non_orderable: false,
            },
        }
    }

    fn push(
        &mut self,
        engine: &IndexEngine,
        doc_id: u32,
        fref: FieldRef,
    ) -> Result<(), &'static str> {
        match self {
            AggAccum::CountAll(n) => {
                *n += 1;
            }
            AggAccum::CountField(n) => {
                if engine.doc_has_field(doc_id, fref) {
                    *n += 1;
                }
            }
            AggAccum::Sum {
                int_sum,
                float_sum,
                all_int,
                has_val,
            } => match engine.doc_scalar(doc_id, fref) {
                ScalarVal::Num { val, i32_val } => {
                    *has_val = true;
                    if *all_int {
                        if let Some(iv) = i32_val {
                            if let Some(next) = int_sum.checked_add(i64::from(iv)) {
                                *int_sum = next;
                                *float_sum = next as f64;
                                return Ok(());
                            }
                        }
                        *all_int = false;
                    }
                    *float_sum += val;
                }
                val @ (ScalarVal::Str(_) | ScalarVal::OwnedStr(_)) => {
                    if let Some(s) = val.as_str() {
                        if let Some(n) = coerce_lua_decimal(s)? {
                            *has_val = true;
                            *all_int = false;
                            *float_sum += n;
                        }
                    }
                }
                ScalarVal::Overflow => return Err("overflow"),
                ScalarVal::Null | ScalarVal::Bool(_) | ScalarVal::NonScalar => {}
            },
            AggAccum::Avg { sum, count } => match engine.doc_scalar(doc_id, fref) {
                ScalarVal::Num { val, .. } => {
                    *sum += val;
                    *count += 1;
                }
                val @ (ScalarVal::Str(_) | ScalarVal::OwnedStr(_)) => {
                    if let Some(s) = val.as_str() {
                        if let Some(n) = coerce_lua_decimal(s)? {
                            *sum += n;
                            *count += 1;
                        }
                    }
                }
                ScalarVal::Overflow => return Err("overflow"),
                ScalarVal::Null | ScalarVal::Bool(_) | ScalarVal::NonScalar => {}
            },
            AggAccum::MinMax {
                is_min,
                best_num,
                best_i32,
                best_str,
                saw_non_null_non_orderable,
            } => match engine.doc_scalar(doc_id, fref) {
                ScalarVal::Null => {}
                ScalarVal::Overflow => return Err("overflow"),
                ScalarVal::Bool(_) | ScalarVal::NonScalar => {
                    if best_num.is_some() || best_str.is_some() || *saw_non_null_non_orderable {
                        return Err("type_mismatch");
                    }
                    *saw_non_null_non_orderable = true;
                    return Err("overflow");
                }
                ScalarVal::Num { val, i32_val } => {
                    if best_str.is_some() || *saw_non_null_non_orderable {
                        return Err("type_mismatch");
                    }
                    let replace = match *best_num {
                        None => true,
                        Some(cur) => {
                            let ord = OrderedF64::from_f64(val).cmp(&OrderedF64::from_f64(cur));
                            if *is_min {
                                ord == Ordering::Less
                            } else {
                                ord == Ordering::Greater
                            }
                        }
                    };
                    if replace {
                        *best_num = Some(val);
                        *best_i32 = i32_val;
                    }
                }
                val @ (ScalarVal::Str(_) | ScalarVal::OwnedStr(_)) => {
                    let s = val.as_str().unwrap_or("");
                    if best_num.is_some() || *saw_non_null_non_orderable {
                        return Err("type_mismatch");
                    }
                    let replace = match best_str {
                        None => true,
                        Some(cur) => {
                            let ord = cmp_utf16(s, cur);
                            if *is_min {
                                ord == Ordering::Less
                            } else {
                                ord == Ordering::Greater
                            }
                        }
                    };
                    if replace {
                        *best_str = Some(s.to_string());
                    }
                }
            },
        }
        Ok(())
    }

    fn finish(self) -> Value {
        match self {
            AggAccum::CountAll(n) | AggAccum::CountField(n) => Value::Number(n.into()),
            AggAccum::Sum {
                int_sum,
                float_sum,
                all_int,
                has_val,
            } => {
                if !has_val {
                    Value::Null
                } else if all_int {
                    Value::Number(int_sum.into())
                } else {
                    Number::from_f64(float_sum)
                        .map(Value::Number)
                        .unwrap_or(Value::Null)
                }
            }
            AggAccum::Avg { sum, count } => {
                if count == 0 {
                    Value::Null
                } else {
                    Number::from_f64(sum / (count as f64))
                        .map(Value::Number)
                        .unwrap_or(Value::Null)
                }
            }
            AggAccum::MinMax {
                best_num,
                best_i32,
                best_str,
                ..
            } => {
                if let Some(s) = best_str {
                    Value::String(s)
                } else if let Some(n) = best_num {
                    if let Some(iv) = best_i32 {
                        Value::Number(iv.into())
                    } else {
                        Number::from_f64(n)
                            .map(Value::Number)
                            .unwrap_or(Value::Null)
                    }
                } else {
                    Value::Null
                }
            }
        }
    }
}

/// Coerces a decimal Lua string to f64 for `sum`/`avg`; returns `Err("overflow")` for hex numerals
/// so Space Lua's exact hex parser handles them via residual fallback.
fn coerce_lua_decimal(s: &str) -> Result<Option<f64>, &'static str> {
    let trimmed = s.trim_matches(|c: char| matches!(c, ' ' | '\t' | '\n' | '\r' | '\x0B' | '\x0C'));
    if trimmed.is_empty() {
        return Ok(None);
    }
    let unsigned = trimmed.strip_prefix(['+', '-']).unwrap_or(trimmed);
    if unsigned.starts_with("0x") || unsigned.starts_with("0X") {
        return Err("overflow");
    }
    if unsigned.eq_ignore_ascii_case("inf")
        || unsigned.eq_ignore_ascii_case("infinity")
        || unsigned.eq_ignore_ascii_case("nan")
    {
        return Ok(None);
    }
    match trimmed.parse::<f64>() {
        Ok(v) if v.is_finite() => Ok(Some(if v == 0.0 { 0.0 } else { v })),
        _ => Ok(None),
    }
}

impl IndexEngine {
    pub(super) fn execute_grouped(
        &self,
        query: &SingleQuery,
        eval: &EvalResult,
        group_fields: &[String],
        aggs: &[AggregateSelect],
        having: &[HavingPredicate],
        project: Option<&[ProjectField]>,
    ) -> Exec<QueryResponse> {
        let overflow = eval.all_overflow();
        if !overflow.is_empty() {
            return Err(Bail::Overflow(eval.confirmed.or(&overflow)));
        }
        if eval.confirmed.is_empty() {
            return Ok(QueryResponse::Groups { groups: Vec::new() });
        }
        let bail = || Bail::Overflow(eval.confirmed.clone());

        if query.strict_errors {
            for gf in group_fields {
                self.check_dotted_parents(gf, &eval.confirmed)?;
            }
            for field in aggs.iter().filter_map(|agg| agg.field.as_deref()) {
                self.check_dotted_parents(field, &eval.confirmed)?;
            }
        }

        // Check overflow / array bailout on referenced group_by fields.
        for gf in group_fields {
            if gf.starts_with("page.")
                && eval
                    .confirmed
                    .intersects(&self.fields[self.f_page as usize].overflow_docs)
            {
                return Err(bail());
            }
            let fref = self.resolve_field(gf);
            if let Some(fi) = self.field_index_for_ref(fref) {
                let non_scalar = fi
                    .exists
                    .and_not(&fi.str_docs)
                    .and_not(&fi.num_docs)
                    .and_not(&fi.bool_docs)
                    .and_not(&fi.overflow_docs);
                if eval.confirmed.intersects(&fi.overflow_docs)
                    || eval.confirmed.intersects(&non_scalar)
                {
                    return Err(bail());
                }
            }
        }

        // Plan-shape checks: the planner should not send these shapes, but if
        // it does, Lua evaluates them.
        let mut known_group_fields: FxHashSet<&str> = FxHashSet::default();
        known_group_fields.insert("key");
        for gf in group_fields {
            known_group_fields.insert(gf.as_str());
        }
        for agg in aggs {
            known_group_fields.insert(agg.alias.as_str());
        }

        let mut having_agg_set = vec![false; aggs.len()];
        for h in having {
            if !known_group_fields.contains(h.alias.as_str()) {
                return Err(bail());
            }
            for (idx, agg) in aggs.iter().enumerate() {
                if agg.alias == h.alias {
                    having_agg_set[idx] = true;
                }
            }
        }
        let having_agg_indices: Vec<usize> =
            (0..aggs.len()).filter(|&i| having_agg_set[i]).collect();
        let select_agg_indices: Vec<usize> =
            (0..aggs.len()).filter(|&i| !having_agg_set[i]).collect();

        let group_frefs: Vec<FieldRef> =
            group_fields.iter().map(|f| self.resolve_field(f)).collect();
        let agg_frefs: Vec<Option<FieldRef>> = aggs
            .iter()
            .map(|a| a.field.as_deref().map(|f| self.resolve_field(f)))
            .collect();

        let mut groups: Vec<GroupState> = Vec::new();
        if let [field] = group_fields {
            self.visit_scalar_groups(&eval.confirmed, field, &mut |id, bucket| {
                // Group order follows the first matching document, not the value.
                let at = groups.partition_point(|g| g.doc_ids[0] < id);
                groups.insert(
                    at,
                    GroupState {
                        doc_ids: bucket.to_vec(),
                        key_json: vec![self.doc_scalar(id, group_frefs[0]).to_json()],
                        agg_values: vec![None; aggs.len()],
                    },
                );
            });
        }
        if groups.is_empty() {
            let mut group_map: FxHashMap<Vec<ScalarKey>, usize> = FxHashMap::default();
            eval.confirmed.for_each(|doc_id| {
                let mut key_vec = Vec::with_capacity(group_frefs.len());
                for &fref in &group_frefs {
                    key_vec.push(self.doc_scalar_key(doc_id, fref));
                }
                let g_idx = if let Some(&idx) = group_map.get(&key_vec) {
                    idx
                } else {
                    let idx = groups.len();
                    let key_json = group_frefs
                        .iter()
                        .map(|&fref| self.doc_scalar(doc_id, fref).to_json())
                        .collect();
                    group_map.insert(key_vec, idx);
                    groups.push(GroupState {
                        doc_ids: Vec::new(),
                        key_json,
                        agg_values: vec![None; aggs.len()],
                    });
                    idx
                };
                groups[g_idx].doc_ids.push(doc_id);
                true
            });
        }

        // Evaluate only `having`-referenced aggregates before filtering groups by `having`.
        self.eval_group_aggregates(
            &mut groups,
            aggs,
            &having_agg_indices,
            &agg_frefs,
            &eval.confirmed,
            query.strict_errors,
        )?;

        if !having.is_empty() {
            let mut kept = Vec::with_capacity(groups.len());
            for g in groups {
                let map = build_group_map(group_fields, aggs, &g);
                if self.eval_having(having, &map, g.doc_ids[0], query.strict_errors)? {
                    kept.push(g);
                }
            }
            groups = kept;
        }

        if groups.is_empty() {
            return Ok(QueryResponse::Groups { groups: Vec::new() });
        }

        let proj_fields = project.unwrap_or_default();
        if proj_fields
            .iter()
            .any(|pf| !known_group_fields.contains(pf.field.as_str()))
        {
            return Err(bail());
        }
        let projected_aliases: FxHashSet<&str> =
            proj_fields.iter().map(|pf| pf.alias.as_str()).collect();
        for spec in &query.order_by {
            if !projected_aliases.contains(spec.field.as_str())
                && !known_group_fields.contains(spec.field.as_str())
            {
                return Err(bail());
            }
        }

        // Evaluate remaining select/order_by aggregates only on surviving groups.
        self.eval_group_aggregates(
            &mut groups,
            aggs,
            &select_agg_indices,
            &agg_frefs,
            &eval.confirmed,
            query.strict_errors,
        )?;

        // Space Lua grouped clause order: having -> select (project) -> order_by -> distinct -> slice.
        let mut rows: Vec<GroupedRow> = Vec::with_capacity(groups.len());
        for g in &groups {
            let group_map = build_group_map(group_fields, aggs, g);
            let proj_map = project.map(|proj| {
                let mut pm = Map::with_capacity(proj.len());
                for pf in proj {
                    pm.insert(
                        pf.alias.clone(),
                        group_map.get(&pf.field).cloned().unwrap_or(Value::Null),
                    );
                }
                pm
            });
            rows.push(GroupedRow {
                group_map,
                proj_map,
            });
        }

        if !query.order_by.is_empty() {
            for spec in &query.order_by {
                let mut kind: Option<u8> = None;
                for row in &rows {
                    let v = lookup_grouped_val(row, &spec.field);
                    let k = match v {
                        Value::Null => continue,
                        Value::Number(_) => 1,
                        Value::String(_) => 2,
                        Value::Bool(_) => 3,
                        Value::Array(_) | Value::Object(_) => return Err(bail()),
                    };
                    if kind.is_some_and(|prev| prev != k) {
                        return Err(bail());
                    }
                    kind = Some(k);
                }
            }

            rows.sort_by(|a, b| {
                for spec in &query.order_by {
                    let va = lookup_grouped_val(a, &spec.field);
                    let vb = lookup_grouped_val(b, &spec.field);
                    let nulls_first = spec.nulls_first.unwrap_or(spec.desc);
                    if let Some(ord) = compare_json_vals(va, vb, nulls_first, spec.desc) {
                        if ord != Ordering::Equal {
                            return ord;
                        }
                    }
                }
                Ordering::Equal
            });
        }

        let mut out_values: Vec<Value> = rows
            .into_iter()
            .map(|row| Value::Object(row.proj_map.unwrap_or(row.group_map)))
            .collect();

        if query.distinct {
            out_values = dedup_values(out_values);
        }

        Ok(QueryResponse::Groups {
            groups: slice_vec(out_values, query.offset, query.limit),
        })
    }

    fn eval_group_aggregates(
        &self,
        groups: &mut [GroupState],
        aggs: &[AggregateSelect],
        indices: &[usize],
        agg_frefs: &[Option<FieldRef>],
        pre_group_matched: &Roaring,
        strict_errors: bool,
    ) -> Exec<()> {
        if indices.is_empty() {
            return Ok(());
        }
        let bail = || Bail::Overflow(pre_group_matched.clone());
        let any_doc_in = |bm: &Roaring| {
            !bm.is_empty()
                && groups
                    .iter()
                    .any(|g| g.doc_ids.iter().any(|&id| bm.contains(id)))
        };
        for &idx in indices {
            if aggs[idx]
                .field
                .as_deref()
                .is_some_and(|f| f.starts_with("page."))
                && any_doc_in(&self.fields[self.f_page as usize].overflow_docs)
            {
                return Err(bail());
            }
            if let Some(fi) = agg_frefs[idx].and_then(|fref| self.field_index_for_ref(fref)) {
                if any_doc_in(&fi.overflow_docs) {
                    return Err(bail());
                }
            }
        }

        for g in groups.iter_mut() {
            let mut accums: Vec<AggAccum> = indices
                .iter()
                .map(|&idx| AggAccum::new(aggs[idx].op, agg_frefs[idx].is_some()))
                .collect();
            for &doc_id in &g.doc_ids {
                for (slot, &idx) in indices.iter().enumerate() {
                    let fref = agg_frefs[idx].unwrap_or(FieldRef::Missing);
                    if let Err(kind) = accums[slot].push(self, doc_id, fref) {
                        if kind == "type_mismatch" && strict_errors {
                            return Err(Bail::Error(
                                self.doc_locator(doc_id),
                                "incompatible types in min/max aggregate".into(),
                            ));
                        }
                        return Err(bail());
                    }
                }
            }
            for (accum, &idx) in accums.into_iter().zip(indices) {
                g.agg_values[idx] = Some(accum.finish());
            }
        }
        Ok(())
    }

    fn eval_having(
        &self,
        having: &[HavingPredicate],
        row: &Map<String, Value>,
        rep_doc: u32,
        strict_errors: bool,
    ) -> Exec<bool> {
        for h in having {
            let lhs = row.get(&h.alias).unwrap_or(&Value::Null);
            let pass = match h.op {
                CompareOp::Eq => lua_eq_json(lhs, &h.value),
                CompareOp::Ne => !lua_eq_json(lhs, &h.value),
                CompareOp::Lt | CompareOp::Le | CompareOp::Gt | CompareOp::Ge => {
                    let ord = match (lhs, &h.value) {
                        (Value::Number(na), Value::Number(nb)) => {
                            let (Some(fa), Some(fb)) = (na.as_f64(), nb.as_f64()) else {
                                return Ok(false);
                            };
                            Some(OrderedF64::from_f64(fa).cmp(&OrderedF64::from_f64(fb)))
                        }
                        (Value::String(sa), Value::String(sb)) => Some(cmp_utf16(sa, sb)),
                        _ => None,
                    };
                    match ord {
                        Some(ord) => match h.op {
                            CompareOp::Lt => ord == Ordering::Less,
                            CompareOp::Le => ord != Ordering::Greater,
                            CompareOp::Gt => ord == Ordering::Greater,
                            CompareOp::Ge => ord != Ordering::Less,
                            CompareOp::Eq | CompareOp::Ne => unreachable!(),
                        },
                        None if strict_errors => {
                            return Err(Bail::Error(
                                self.doc_locator(rep_doc),
                                format!("incompatible comparison in having on '{}'", h.alias),
                            ));
                        }
                        None => false,
                    }
                }
            };
            if !pass {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

struct GroupState {
    doc_ids: Vec<u32>,
    key_json: Vec<Value>,
    agg_values: Vec<Option<Value>>,
}

fn build_group_map(
    group_fields: &[String],
    aggs: &[AggregateSelect],
    g: &GroupState,
) -> Map<String, Value> {
    let mut map = Map::new();
    let key_val = match group_fields.len() {
        0 => Value::Null,
        1 => g.key_json[0].clone(),
        _ => {
            let mut km = Map::with_capacity(group_fields.len());
            for (name, val) in group_fields.iter().zip(g.key_json.iter()) {
                km.insert(name.clone(), val.clone());
            }
            Value::Object(km)
        }
    };
    map.insert("key".into(), key_val);
    for (name, val) in group_fields.iter().zip(g.key_json.iter()) {
        map.insert(name.clone(), val.clone());
    }
    for (spec, val_opt) in aggs.iter().zip(g.agg_values.iter()) {
        if let Some(v) = val_opt {
            map.insert(spec.alias.clone(), v.clone());
        }
    }
    map
}

struct GroupedRow {
    group_map: Map<String, Value>,
    proj_map: Option<Map<String, Value>>,
}

fn lookup_grouped_val<'a>(row: &'a GroupedRow, field: &str) -> &'a Value {
    if let Some(pm) = &row.proj_map {
        if let Some(v) = pm.get(field) {
            return v;
        }
    }
    row.group_map.get(field).unwrap_or(&Value::Null)
}
