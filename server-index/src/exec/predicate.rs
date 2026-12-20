//! Evaluating a `Predicate` over a set of docs, with Lua's error semantics.

use super::value::{
    classify_range, collect_num_range_into, collect_syms_into, matches_num_range,
    matches_str_range, str_prefix_syms, str_range_syms, ExpectedRange, FieldRef, ScalarVal,
};
use super::{Bail, Exec};
use crate::field_index::{OrderedF64, PostingRef};
use crate::plan::{Predicate, RangeBound};
use crate::roaring::Roaring;
use crate::storage::IndexEngine;
use serde_json::Value;
use std::borrow::Cow;

#[derive(Clone, Copy, PartialEq, Eq)]
enum StrictMode {
    Ignore,
    Bailout,
    CaptureAsOverflow,
}

pub(super) struct EvalResult {
    pub(super) confirmed: Roaring,
    pub(super) safe_overflow: Roaring,
    pub(super) throwing_overflow: Roaring,
}

impl EvalResult {
    fn empty() -> Self {
        Self {
            confirmed: Roaring::new(),
            safe_overflow: Roaring::new(),
            throwing_overflow: Roaring::new(),
        }
    }

    fn safe(confirmed: Roaring, safe_overflow: Roaring) -> Self {
        Self {
            confirmed,
            safe_overflow,
            throwing_overflow: Roaring::new(),
        }
    }

    pub(super) fn all_overflow(&self) -> Roaring {
        self.safe_overflow.or(&self.throwing_overflow)
    }

    /// The negation within `universe`: docs that are neither confirmed nor
    /// overflow become confirmed; overflow stays overflow.
    fn complement_in(self, universe: &Roaring) -> Self {
        let confirmed = universe
            .and_not(&self.confirmed)
            .and_not(&self.safe_overflow)
            .and_not(&self.throwing_overflow);
        EvalResult { confirmed, ..self }
    }
}

pub(super) fn first_doc_id(bm: &Roaring) -> Option<u32> {
    let mut first = None;
    bm.for_each(|id| {
        first = Some(id);
        false
    });
    first
}

impl IndexEngine {
    pub(super) fn eval_pred(
        &self,
        pred: &Predicate,
        universe: &Roaring,
        strict_errors: bool,
    ) -> Exec<EvalResult> {
        let mode = if strict_errors {
            StrictMode::Bailout
        } else {
            StrictMode::Ignore
        };
        self.eval_pred_with_mode(pred, universe, mode)
    }

    fn invalid_dotted_parents(&self, field: &str, cands: &Roaring) -> Option<(Roaring, String)> {
        if !field.contains('.') || cands.is_empty() {
            return None;
        }
        let mut bad = Roaring::new();
        let mut bad_parent: Option<&str> = None;
        for (idx, b) in field.bytes().enumerate() {
            if b != b'.' {
                continue;
            }
            let parent = &field[..idx];
            match self.resolve_field(parent) {
                FieldRef::Page => {
                    let invalid = cands.and_not(&self.fields[self.f_page as usize].overflow_docs);
                    if !invalid.is_empty() {
                        bad.or_in_place(&invalid);
                        if bad_parent.is_none() {
                            bad_parent = Some(parent);
                        }
                    }
                }
                FieldRef::Tag | FieldRef::Ref => {
                    return Some((
                        cands.clone(),
                        format!("attempt to index non-table field '{parent}'"),
                    ));
                }
                FieldRef::Missing => {
                    return Some((
                        cands.clone(),
                        format!("attempt to index nil field '{parent}'"),
                    ));
                }
                FieldRef::Col(fid) => {
                    let fi = &self.fields[fid as usize];
                    let mut invalid = cands.and_not(&fi.exists);
                    invalid.or_in_place(&cands.and(&fi.str_docs));
                    invalid.or_in_place(&cands.and(&fi.num_docs));
                    invalid.or_in_place(&cands.and(&fi.bool_docs));
                    if !invalid.is_empty() {
                        bad.or_in_place(&invalid);
                        if bad_parent.is_none() {
                            bad_parent = Some(parent);
                        }
                    }
                }
            }
        }
        if bad.is_empty() {
            None
        } else {
            Some((
                bad,
                format!(
                    "attempt to index nil or non-table field '{}'",
                    bad_parent.unwrap_or(field)
                ),
            ))
        }
    }

    /// Strict mode: the error Lua raises when it indexes a nil or non-table
    /// parent of the dotted `field` on one of `cands`.
    pub(super) fn check_dotted_parents(&self, field: &str, cands: &Roaring) -> Exec<()> {
        if let Some((bad, reason)) = self.invalid_dotted_parents(field, cands) {
            if let Some(bad_id) = first_doc_id(&bad) {
                return Err(Bail::Error(self.doc_locator(bad_id), reason));
            }
        }
        Ok(())
    }

    fn eval_field_pred(
        &self,
        field: &str,
        universe: &Roaring,
        mode: StrictMode,
        eval_fn: impl FnOnce(&Self, &Roaring) -> Exec<EvalResult>,
    ) -> Exec<EvalResult> {
        let (clean_universe, page_ov) = if field.starts_with("page.") {
            let ov = universe.and(&self.fields[self.f_page as usize].overflow_docs);
            if ov.is_empty() {
                (Cow::Borrowed(universe), None)
            } else {
                (Cow::Owned(universe.and_not(&ov)), Some(ov))
            }
        } else {
            (Cow::Borrowed(universe), None)
        };

        let mut res = if clean_universe.is_empty() {
            EvalResult::empty()
        } else if mode != StrictMode::Ignore {
            if let Some((bad, reason)) = self.invalid_dotted_parents(field, &clean_universe) {
                match mode {
                    StrictMode::Ignore => unreachable!(),
                    StrictMode::Bailout => {
                        if let Some(offending_id) = first_doc_id(&bad) {
                            return Err(Bail::Error(self.doc_locator(offending_id), reason));
                        }
                        eval_fn(self, &clean_universe)?
                    }
                    StrictMode::CaptureAsOverflow => {
                        let valid = clean_universe.and_not(&bad);
                        let mut inner = if valid.is_empty() {
                            EvalResult::empty()
                        } else {
                            eval_fn(self, &valid)?
                        };
                        inner.throwing_overflow.or_in_place(&bad);
                        inner
                    }
                }
            } else {
                eval_fn(self, &clean_universe)?
            }
        } else {
            eval_fn(self, &clean_universe)?
        };

        if let Some(ov) = page_ov {
            res.throwing_overflow.or_in_place(&ov);
        }
        Ok(res)
    }

    fn eval_pred_with_mode(
        &self,
        pred: &Predicate,
        universe: &Roaring,
        mode: StrictMode,
    ) -> Exec<EvalResult> {
        if universe.is_empty() {
            return Ok(EvalResult::empty());
        }
        match pred {
            Predicate::All => Ok(EvalResult::safe(universe.clone(), Roaring::new())),
            Predicate::Tag { tag } => Ok(EvalResult::safe(
                self.get_tag_bitmap(tag)
                    .map(|bm| universe.and(bm))
                    .unwrap_or_default(),
                Roaring::new(),
            )),
            Predicate::RootTag { tag } => Ok(EvalResult::safe(
                self.get_root_tag_bitmap(tag)
                    .map(|bm| universe.and(bm))
                    .unwrap_or_default(),
                Roaring::new(),
            )),
            Predicate::Truthy { field } => {
                self.eval_field_pred(field, universe, mode, |engine, u| {
                    Ok(engine.eval_truthy(field, u))
                })
            }
            Predicate::Falsy { field } => {
                self.eval_field_pred(field, universe, mode, |engine, u| {
                    Ok(engine.eval_falsy(field, u))
                })
            }
            Predicate::Eq { field, value } => {
                self.eval_field_pred(field, universe, mode, |engine, u| {
                    Ok(engine.eval_eq(field, value, u))
                })
            }
            Predicate::Ne { field, value } => {
                self.eval_field_pred(field, universe, mode, |engine, u| {
                    Ok(engine.eval_eq(field, value, u).complement_in(u))
                })
            }
            Predicate::Includes { field, value } => {
                self.eval_field_pred(field, universe, mode, |engine, u| {
                    Ok(engine.eval_includes(field, value, u))
                })
            }
            Predicate::Prefix { field, prefix } => {
                self.eval_field_pred(field, universe, mode, |engine, u| {
                    engine.eval_prefix(field, prefix, u, mode)
                })
            }
            Predicate::Range { field, min, max } => {
                self.eval_field_pred(field, universe, mode, |engine, u| {
                    engine.eval_range(field, min, max, u, mode)
                })
            }
            Predicate::And { preds } => self.eval_and(preds, universe, mode),
            Predicate::Or { preds } => self.eval_or(preds, universe, mode),
            Predicate::Not { pred } => Ok(self
                .eval_pred_with_mode(pred, universe, mode)?
                .complement_in(universe)),
        }
    }

    fn eval_truthy(&self, field: &str, universe: &Roaring) -> EvalResult {
        let fref = self.resolve_field(field);
        match fref {
            FieldRef::Page => {
                let overflow = universe.and(&self.fields[self.f_page as usize].overflow_docs);
                let confirmed = universe.and_not(&self.page_field_absent).and_not(&overflow);
                EvalResult::safe(confirmed, overflow)
            }
            FieldRef::Tag | FieldRef::Ref => EvalResult::safe(universe.clone(), Roaring::new()),
            FieldRef::Missing => EvalResult::empty(),
            FieldRef::Col(fid) => {
                let fi = &self.fields[fid as usize];
                EvalResult::safe(
                    universe.and(&fi.exists).and_not(&fi.bool_false),
                    Roaring::new(),
                )
            }
        }
    }

    fn eval_falsy(&self, field: &str, universe: &Roaring) -> EvalResult {
        let fref = self.resolve_field(field);
        match fref {
            FieldRef::Page => {
                let overflow = universe.and(&self.fields[self.f_page as usize].overflow_docs);
                let confirmed = universe.and(&self.page_field_absent).and_not(&overflow);
                EvalResult::safe(confirmed, overflow)
            }
            FieldRef::Tag | FieldRef::Ref => EvalResult::empty(),
            FieldRef::Missing => EvalResult::safe(universe.clone(), Roaring::new()),
            FieldRef::Col(fid) => {
                let fi = &self.fields[fid as usize];
                let mut confirmed = universe.and_not(&fi.exists);
                confirmed.or_in_place(&universe.and(&fi.bool_false));
                EvalResult::safe(confirmed, Roaring::new())
            }
        }
    }

    fn eval_eq(&self, field: &str, value: &Value, universe: &Roaring) -> EvalResult {
        let fref = self.resolve_field(field);
        if value.is_null() {
            return match fref {
                FieldRef::Page => {
                    let overflow = universe.and(&self.fields[self.f_page as usize].overflow_docs);
                    let confirmed = universe.and(&self.page_field_absent).and_not(&overflow);
                    EvalResult::safe(confirmed, overflow)
                }
                FieldRef::Tag | FieldRef::Ref => EvalResult::empty(),
                FieldRef::Missing => EvalResult::safe(universe.clone(), Roaring::new()),
                FieldRef::Col(fid) => EvalResult::safe(
                    universe.and_not(&self.fields[fid as usize].exists),
                    Roaring::new(),
                ),
            };
        }

        if matches!(fref, FieldRef::Ref) {
            let mut confirmed = Roaring::new();
            if let Some(target) = value.as_str() {
                universe.for_each(|id| {
                    if self.format_ref(id) == target {
                        confirmed.insert(id);
                    }
                    true
                });
            }
            return EvalResult::safe(confirmed, Roaring::new());
        }

        let Some(fi) = self.field_index_for_ref(fref) else {
            return EvalResult::empty();
        };
        let overflow = universe.and(&fi.overflow_docs);
        let mut confirmed = Roaring::new();

        match value {
            Value::Bool(b) => {
                let bm = if *b { &fi.bool_true } else { &fi.bool_false };
                confirmed = universe.and(bm);
            }
            Value::String(s) => {
                if let Some(sym) = self.pool.lookup(s) {
                    let absent_page = matches!(fref, FieldRef::Page);
                    if fi.is_demoted_forward_only() {
                        let mut mask = universe.and(&fi.str_docs);
                        if absent_page {
                            mask = mask.and_not(&self.page_field_absent);
                        }
                        mask.for_each(|id| {
                            if matches!(self.doc_scalar(id, fref), ScalarVal::Str(v) if v == s.as_str())
                            {
                                confirmed.insert(id);
                            }
                            true
                        });
                    } else if let Some(posting) = fi.get_str_posting(sym) {
                        match posting {
                            PostingRef::Slice(slice) => {
                                for &id in slice {
                                    if universe.contains(id)
                                        && fi.str_docs.contains(id)
                                        && (!absent_page || !self.page_field_absent.contains(id))
                                    {
                                        confirmed.insert(id);
                                    }
                                }
                            }
                            PostingRef::Bitmap(bm) => {
                                confirmed = bm.and(universe).and(&fi.str_docs);
                                if absent_page {
                                    confirmed = confirmed.and_not(&self.page_field_absent);
                                }
                            }
                        }
                    }
                }
            }
            Value::Number(n) => {
                if let Some(target) = n.as_f64() {
                    if fi.is_demoted_forward_only() {
                        let target_ord = OrderedF64::from_f64(target);
                        let cands = universe.and(&fi.num_docs);
                        cands.for_each(|id| {
                            if matches!(
                                self.doc_scalar(id, fref),
                                ScalarVal::Num { val, .. } if OrderedF64::from_f64(val) == target_ord
                            ) {
                                confirmed.insert(id);
                            }
                            true
                        });
                    } else if let Some(bm) = fi.get_num_bitmap(target) {
                        confirmed = universe.and(bm);
                    }
                }
            }
            Value::Null | Value::Array(_) | Value::Object(_) => {}
        }

        EvalResult::safe(confirmed, overflow)
    }

    fn eval_includes(&self, field: &str, value: &Value, universe: &Roaring) -> EvalResult {
        let fref = self.resolve_field(field);
        if matches!(fref, FieldRef::Page) {
            return EvalResult::safe(
                Roaring::new(),
                universe.and(&self.fields[self.f_page as usize].overflow_docs),
            );
        }
        let FieldRef::Col(fid) = fref else {
            return EvalResult::empty();
        };
        let fi = &self.fields[fid as usize];
        let overflow = universe.and(&fi.overflow_docs);
        let mut confirmed = Roaring::new();

        if let Some(s) = value.as_str() {
            if let Some(sym) = self.pool.lookup(s) {
                if fi.is_demoted_forward_only() {
                    let cands = universe
                        .and(&fi.exists)
                        .and_not(&fi.str_docs)
                        .and_not(&fi.num_docs)
                        .and_not(&fi.bool_docs)
                        .and_not(&fi.overflow_docs);
                    let mut syms = Vec::new();
                    cands.for_each(|id| {
                        self.doc_arr_syms(id, fid, &mut syms);
                        if syms.contains(&sym) {
                            confirmed.insert(id);
                        }
                        true
                    });
                } else if let Some(posting) = fi.get_str_posting(sym) {
                    match posting {
                        PostingRef::Slice(slice) => {
                            for &id in slice {
                                if universe.contains(id) && !fi.str_docs.contains(id) {
                                    confirmed.insert(id);
                                }
                            }
                        }
                        PostingRef::Bitmap(bm) => {
                            confirmed = bm.and(universe).and_not(&fi.str_docs);
                        }
                    }
                }
            }
        }

        EvalResult::safe(confirmed, overflow)
    }

    pub(super) fn match_str_prefix(
        &self,
        fref: FieldRef,
        str_cands: &Roaring,
        prefix: &str,
    ) -> Roaring {
        if str_cands.is_empty() {
            return Roaring::new();
        }
        if prefix.is_empty() {
            return str_cands.clone();
        }
        let mut confirmed = Roaring::new();
        let Some(fi_idx) = self.field_idx_mut_id(fref) else {
            if matches!(fref, FieldRef::Ref) {
                str_cands.for_each(|id| {
                    if self.format_ref(id).starts_with(prefix) {
                        confirmed.insert(id);
                    }
                    true
                });
            }
            return confirmed;
        };

        let use_forward = self.fields[fi_idx].is_demoted_forward_only()
            || !self.fields[fi_idx].has_str_postings()
            || str_cands.len() <= 64;
        if use_forward {
            str_cands.for_each(|id| {
                if let Some(s) = self.doc_scalar(id, fref).as_str() {
                    if s.starts_with(prefix) {
                        confirmed.insert(id);
                    }
                }
                true
            });
        } else {
            // Matching is order-independent: the sorted cold syms and the
            // delta-only ones are filtered apart, never merged.
            let fi = &self.fields[fi_idx];
            let pool = &self.pool;
            let cold = str_prefix_syms(fi.sorted_cold_syms(), pool, prefix);
            collect_syms_into(fi, cold, str_cands, &mut confirmed);
            let fresh: Vec<u32> = fi
                .fresh_syms()
                .filter(|&sym| pool.get(sym).starts_with(prefix))
                .collect();
            collect_syms_into(fi, &fresh, str_cands, &mut confirmed);
        }
        confirmed
    }

    fn split_strict_result(
        &self,
        confirmed: Roaring,
        field_overflow: Roaring,
        offending: Roaring,
        mode: StrictMode,
        reason: String,
    ) -> Exec<EvalResult> {
        match mode {
            StrictMode::Ignore => Ok(EvalResult::safe(confirmed, field_overflow)),
            StrictMode::Bailout => {
                if let Some(bad) = first_doc_id(&offending) {
                    return Err(Bail::Error(self.doc_locator(bad), reason));
                }
                Ok(EvalResult {
                    confirmed,
                    safe_overflow: Roaring::new(),
                    throwing_overflow: field_overflow,
                })
            }
            StrictMode::CaptureAsOverflow => {
                let mut throwing_overflow = field_overflow;
                throwing_overflow.or_in_place(&offending);
                Ok(EvalResult {
                    confirmed,
                    safe_overflow: Roaring::new(),
                    throwing_overflow,
                })
            }
        }
    }

    fn eval_prefix(
        &self,
        field: &str,
        prefix: &str,
        universe: &Roaring,
        mode: StrictMode,
    ) -> Exec<EvalResult> {
        let fref = self.resolve_field(field);
        if matches!(fref, FieldRef::Ref) {
            return Ok(EvalResult::safe(
                self.match_str_prefix(fref, universe, prefix),
                Roaring::new(),
            ));
        }

        let Some(fi_idx) = self.field_idx_mut_id(fref) else {
            return self.split_strict_result(
                Roaring::new(),
                Roaring::new(),
                universe.clone(),
                mode,
                format!("startsWith on missing field '{field}'"),
            );
        };

        let fi = &self.fields[fi_idx];
        let eff_str_docs: Cow<'_, Roaring> = if fi_idx == self.f_page as usize {
            Cow::Owned(fi.str_docs.and_not(&self.page_field_absent))
        } else {
            Cow::Borrowed(&fi.str_docs)
        };
        let offending = universe.and_not(&eff_str_docs).and_not(&fi.overflow_docs);
        let field_overflow = universe.and(&fi.overflow_docs);
        let str_cands = universe.and(&eff_str_docs);
        let confirmed = self.match_str_prefix(fref, &str_cands, prefix);

        self.split_strict_result(
            confirmed,
            field_overflow,
            offending,
            mode,
            format!("startsWith on field '{field}' expected string"),
        )
    }

    fn eval_range(
        &self,
        field: &str,
        min: &Option<RangeBound>,
        max: &Option<RangeBound>,
        universe: &Roaring,
        mode: StrictMode,
    ) -> Exec<EvalResult> {
        let range = classify_range(min, max);
        let fref = self.resolve_field(field);

        let (min_s, max_s) = match range {
            ExpectedRange::Unbounded => {
                return Ok(EvalResult::safe(universe.clone(), Roaring::new()));
            }
            ExpectedRange::Invalid => {
                let field_overflow = self
                    .field_index_for_ref(fref)
                    .map(|fi| universe.and(&fi.overflow_docs))
                    .unwrap_or_default();
                let offending = universe.and_not(&field_overflow);
                return self.split_strict_result(
                    Roaring::new(),
                    field_overflow,
                    offending,
                    mode,
                    format!("invalid range bound on field '{field}'"),
                );
            }
            ExpectedRange::Str { min, max } => (min, max),
            ExpectedRange::Num { min, max } => {
                return self.eval_num_range(field, fref, min, max, universe, mode);
            }
        };

        if matches!(fref, FieldRef::Ref) {
            let mut confirmed = Roaring::new();
            universe.for_each(|id| {
                if matches_str_range(&self.format_ref(id), min_s, max_s) {
                    confirmed.insert(id);
                }
                true
            });
            return Ok(EvalResult::safe(confirmed, Roaring::new()));
        }

        let Some(fi_idx) = self.field_idx_mut_id(fref) else {
            return self.split_strict_result(
                Roaring::new(),
                Roaring::new(),
                universe.clone(),
                mode,
                format!("range comparison on missing field '{field}'"),
            );
        };

        let fi = &self.fields[fi_idx];
        let eff_str_docs: Cow<'_, Roaring> = if fi_idx == self.f_page as usize {
            Cow::Owned(fi.str_docs.and_not(&self.page_field_absent))
        } else {
            Cow::Borrowed(&fi.str_docs)
        };
        let offending = universe.and_not(&eff_str_docs).and_not(&fi.overflow_docs);
        let field_overflow = universe.and(&fi.overflow_docs);
        let str_cands = universe.and(&eff_str_docs);

        let mut confirmed = Roaring::new();
        if !str_cands.is_empty() {
            let use_forward =
                fi.is_demoted_forward_only() || !fi.has_str_postings() || str_cands.len() <= 64;
            if use_forward {
                str_cands.for_each(|id| {
                    if let Some(s) = self.doc_scalar(id, fref).as_str() {
                        if matches_str_range(s, min_s, max_s) {
                            confirmed.insert(id);
                        }
                    }
                    true
                });
            } else {
                // Order-independent, as for prefixes.
                let pool = &self.pool;
                let cold = str_range_syms(fi.sorted_cold_syms(), pool, min_s, max_s);
                collect_syms_into(fi, cold, &str_cands, &mut confirmed);
                let fresh: Vec<u32> = fi
                    .fresh_syms()
                    .filter(|&sym| matches_str_range(pool.get(sym), min_s, max_s))
                    .collect();
                collect_syms_into(fi, &fresh, &str_cands, &mut confirmed);
            }
        }

        self.split_strict_result(
            confirmed,
            field_overflow,
            offending,
            mode,
            format!("range comparison on field '{field}' expected string"),
        )
    }

    fn eval_num_range(
        &self,
        field: &str,
        fref: FieldRef,
        min: Option<(f64, bool)>,
        max: Option<(f64, bool)>,
        universe: &Roaring,
        mode: StrictMode,
    ) -> Exec<EvalResult> {
        let Some(fi) = self.field_index_for_ref(fref) else {
            return self.split_strict_result(
                Roaring::new(),
                Roaring::new(),
                universe.clone(),
                mode,
                format!("range comparison on field '{field}' expected number"),
            );
        };

        let offending = universe.and_not(&fi.num_docs).and_not(&fi.overflow_docs);
        let field_overflow = universe.and(&fi.overflow_docs);
        let num_cands = universe.and(&fi.num_docs);

        let mut confirmed = Roaring::new();
        if !num_cands.is_empty() {
            let use_forward =
                fi.is_demoted_forward_only() || !fi.has_num_postings() || num_cands.len() <= 64;
            if use_forward {
                num_cands.for_each(|id| {
                    if let ScalarVal::Num { val, .. } = self.doc_scalar(id, fref) {
                        if matches_num_range(val, min, max) {
                            confirmed.insert(id);
                        }
                    }
                    true
                });
            } else {
                collect_num_range_into(fi, min, max, &num_cands, &mut confirmed);
            }
        }

        self.split_strict_result(
            confirmed,
            field_overflow,
            offending,
            mode,
            format!("range comparison on field '{field}' expected number"),
        )
    }

    fn error_free_and_sort_key(&self, pred: &Predicate) -> Option<(u8, u32)> {
        match pred {
            Predicate::All => Some((1, u32::MAX)),
            Predicate::Tag { tag } => Some((0, self.get_tag_bitmap(tag).map_or(0, |b| b.len()))),
            Predicate::RootTag { tag } => {
                Some((0, self.get_root_tag_bitmap(tag).map_or(0, |b| b.len())))
            }
            Predicate::Eq { field, value } | Predicate::Includes { field, value }
                if !field.contains('.') =>
            {
                if value.is_null() {
                    return Some((1, u32::MAX));
                }
                let fref = self.resolve_field(field);
                let est = match fref {
                    FieldRef::Missing => 0,
                    FieldRef::Ref | FieldRef::Page => {
                        if let Some(s) = value.as_str() {
                            if matches!(fref, FieldRef::Page) {
                                let fi = &self.fields[self.f_page as usize];
                                let p_len = self
                                    .pool
                                    .lookup(s)
                                    .and_then(|sym| fi.get_str_posting(sym))
                                    .map_or(0, |p| p.len());
                                p_len.saturating_add(fi.overflow_docs.len())
                            } else {
                                u32::MAX / 2
                            }
                        } else {
                            u32::MAX / 2
                        }
                    }
                    FieldRef::Tag => u32::MAX / 2,
                    FieldRef::Col(fid) => {
                        let fi = &self.fields[fid as usize];
                        if fi.is_demoted_forward_only() {
                            u32::MAX
                        } else {
                            let match_len = match value {
                                Value::String(s) => self
                                    .pool
                                    .lookup(s)
                                    .and_then(|sym| fi.get_str_posting(sym))
                                    .map_or(0, |p| p.len()),
                                Value::Bool(b) if matches!(pred, Predicate::Eq { .. }) => {
                                    if *b {
                                        fi.bool_true.len()
                                    } else {
                                        fi.bool_false.len()
                                    }
                                }
                                Value::Number(n) if matches!(pred, Predicate::Eq { .. }) => n
                                    .as_f64()
                                    .and_then(|v| fi.get_num_bitmap(v))
                                    .map_or(0, |b| b.len()),
                                _ => u32::MAX / 2,
                            };
                            match_len.saturating_add(fi.overflow_docs.len())
                        }
                    }
                };
                Some((0, est))
            }
            Predicate::Truthy { field } | Predicate::Falsy { field } if !field.contains('.') => {
                Some((1, u32::MAX))
            }
            Predicate::Ne { field, .. } if !field.contains('.') => Some((2, u32::MAX)),
            _ => None,
        }
    }

    fn eval_and(
        &self,
        preds: &[Predicate],
        universe: &Roaring,
        mode: StrictMode,
    ) -> Exec<EvalResult> {
        let mut confirmed: Cow<'_, Roaring> = Cow::Borrowed(universe);
        let mut safe_overflow = Roaring::new();
        let mut throwing_overflow = Roaring::new();
        let ov_mode = if mode == StrictMode::Ignore {
            StrictMode::Ignore
        } else {
            StrictMode::CaptureAsOverflow
        };

        // Reorder selective positive predicates ahead of negations/scans within each contiguous
        // error-free, non-dotted block so strict short-circuit errors never fire spuriously.
        let mut ordered: Vec<&Predicate> = Vec::with_capacity(preds.len());
        let mut i = 0;
        while i < preds.len() {
            if let Some(key0) = self.error_free_and_sort_key(&preds[i]) {
                let mut j = i + 1;
                while j < preds.len() && self.error_free_and_sort_key(&preds[j]).is_some() {
                    j += 1;
                }
                if j - i > 1 {
                    let mut block: Vec<((u8, u32), &Predicate)> = preds[i..j]
                        .iter()
                        .map(|p| (self.error_free_and_sort_key(p).unwrap_or(key0), p))
                        .collect();
                    block.sort_by_key(|(k, _)| *k);
                    ordered.extend(block.into_iter().map(|(_, p)| p));
                } else {
                    ordered.push(&preds[i]);
                }
                i = j;
            } else {
                ordered.push(&preds[i]);
                i += 1;
            }
        }

        for p in ordered {
            if confirmed.is_empty() && safe_overflow.is_empty() {
                break;
            }
            let next_conf = if confirmed.is_empty() {
                EvalResult::empty()
            } else {
                self.eval_pred_with_mode(p, confirmed.as_ref(), mode)?
            };
            // Evaluate earlier overflow docs without ErrorBailout so false earlier conjuncts
            // don't fire spurious errors and throwing docs stay in overflow for residual JS.
            let next_ov = if safe_overflow.is_empty() {
                EvalResult::empty()
            } else {
                self.eval_pred_with_mode(p, &safe_overflow, ov_mode)?
            };
            confirmed = Cow::Owned(next_conf.confirmed);
            safe_overflow = next_conf.safe_overflow;
            safe_overflow.or_in_place(&next_ov.confirmed);
            safe_overflow.or_in_place(&next_ov.safe_overflow);
            throwing_overflow.or_in_place(&next_conf.throwing_overflow);
            throwing_overflow.or_in_place(&next_ov.throwing_overflow);
        }
        Ok(EvalResult {
            confirmed: confirmed.into_owned(),
            safe_overflow,
            throwing_overflow,
        })
    }

    fn eval_or(
        &self,
        preds: &[Predicate],
        universe: &Roaring,
        mode: StrictMode,
    ) -> Exec<EvalResult> {
        let mut confirmed = Roaring::new();
        let mut safe_overflow = Roaring::new();
        let mut throwing_overflow = Roaring::new();
        let mut clean_remaining = universe.clone();
        let ov_mode = if mode == StrictMode::Ignore {
            StrictMode::Ignore
        } else {
            StrictMode::CaptureAsOverflow
        };

        for p in preds {
            if clean_remaining.is_empty() && safe_overflow.is_empty() {
                break;
            }
            let res_clean = if clean_remaining.is_empty() {
                EvalResult::empty()
            } else {
                self.eval_pred_with_mode(p, &clean_remaining, mode)?
            };
            confirmed.or_in_place(&res_clean.confirmed);
            clean_remaining = clean_remaining
                .and_not(&res_clean.confirmed)
                .and_not(&res_clean.safe_overflow)
                .and_not(&res_clean.throwing_overflow);

            // Non-throwing overflow docs can be promoted to confirmed by later branches,
            // while potentially-throwing overflow docs remain in throwing_overflow.
            if !safe_overflow.is_empty() {
                let res_ov = self.eval_pred_with_mode(p, &safe_overflow, ov_mode)?;
                confirmed.or_in_place(&res_ov.confirmed);
                safe_overflow = safe_overflow
                    .and_not(&res_ov.confirmed)
                    .and_not(&res_ov.throwing_overflow);
                throwing_overflow.or_in_place(&res_ov.throwing_overflow);
            }

            safe_overflow.or_in_place(&res_clean.safe_overflow);
            throwing_overflow.or_in_place(&res_clean.throwing_overflow);
        }

        Ok(EvalResult {
            confirmed,
            safe_overflow,
            throwing_overflow,
        })
    }
}
