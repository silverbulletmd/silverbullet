//! Ordering matched docs: a full sort, or a top-k walk of the index.

use super::value::{compare_scalar_vals, slice_vec, FieldRef};
use super::{take_bitmap_slice, Bail, Exec};
use crate::plan::OrderBySpec;
use crate::roaring::Roaring;
use crate::storage::IndexEngine;
use std::cmp::Ordering;

const INDEX_SORT_THRESHOLD: usize = 4096;

pub(super) enum SortMode {
    String,
    Number,
    Bool,
    AllNull,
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
        &mut self,
        matched: &Roaring,
        order_by: &[OrderBySpec],
        limit: Option<usize>,
        offset: usize,
    ) -> Exec<Vec<u32>> {
        if matched.is_empty() {
            return Ok(Vec::new());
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

        if let Some(lim) = limit {
            if lim == 0 {
                return Ok(Vec::new());
            }
            let need = offset.saturating_add(lim);
            if matched.len() as usize > INDEX_SORT_THRESHOLD
                && need < matched.len() as usize
                && !matches!(self.resolve_field(&order_by[0].field), FieldRef::Ref)
            {
                if let Some(ids) =
                    self.try_index_top_k(matched, order_by, primary_mode, need, offset)
                {
                    return Ok(ids);
                }
            }
        }

        let mut ids = matched.to_vec();
        self.sort_doc_ids(&mut ids, order_by);
        Ok(slice_vec(ids, offset, limit))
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

        ids.sort_by(|&a, &b| {
            for &(fref, desc, nulls_first) in &frefs {
                let va = self.doc_scalar(a, fref);
                let vb = self.doc_scalar(b, fref);
                let ord = compare_scalar_vals(&va, &vb, nulls_first, desc);
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            Ordering::Equal
        });
    }

    fn try_index_top_k(
        &mut self,
        matched: &Roaring,
        order_by: &[OrderBySpec],
        primary_mode: SortMode,
        need: usize,
        offset: usize,
    ) -> Option<Vec<u32>> {
        let primary = &order_by[0];
        let rest = &order_by[1..];
        let nulls_first = primary.nulls_first.unwrap_or(primary.desc);

        let fref = self.resolve_field(&primary.field);
        if matches!(primary_mode, SortMode::AllNull) {
            return Some(if rest.is_empty() {
                take_bitmap_slice(matched, offset, Some(need - offset))
            } else {
                let mut all = matched.to_vec();
                self.sort_doc_ids(&mut all, rest);
                slice_vec(all, offset, Some(need - offset))
            });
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
        let mut collected = Vec::with_capacity(need.min(matched.len() as usize));

        let push_bucket = |engine: &IndexEngine, bucket: &Roaring, out: &mut Vec<u32>| -> bool {
            if bucket.is_empty() {
                return false;
            }
            if rest.is_empty() {
                let remaining = need - out.len();
                out.extend(take_bitmap_slice(bucket, 0, Some(remaining)));
            } else {
                let mut chunk = bucket.to_vec();
                engine.sort_doc_ids(&mut chunk, rest);
                out.extend(chunk);
            }
            out.len() >= need
        };

        if nulls_first && !nulls.is_empty() && push_bucket(self, &nulls, &mut collected) {
            return Some(slice_vec(collected, offset, Some(need - offset)));
        }

        match primary_mode {
            SortMode::String => {
                self.fields[fi_idx].ensure_sorted_str_syms(&self.pool);
                let fi = &self.fields[fi_idx];
                let syms = fi.cached_sorted_str_syms();
                let str_cands = page_str_cands.unwrap_or_else(|| matched.and(&fi.str_docs));
                if primary.desc {
                    for &sym in syms.iter().rev() {
                        if let Some(posting) = fi.get_str_posting(sym) {
                            let bucket = posting.and_roaring(&str_cands);
                            if push_bucket(self, &bucket, &mut collected) {
                                return Some(slice_vec(collected, offset, Some(need - offset)));
                            }
                        }
                    }
                } else {
                    for &sym in syms {
                        if let Some(posting) = fi.get_str_posting(sym) {
                            let bucket = posting.and_roaring(&str_cands);
                            if push_bucket(self, &bucket, &mut collected) {
                                return Some(slice_vec(collected, offset, Some(need - offset)));
                            }
                        }
                    }
                }
            }
            SortMode::Number => {
                let fi = &self.fields[fi_idx];
                if primary.desc {
                    for bm in fi.nums.values().rev() {
                        let bucket = bm.and(matched);
                        if push_bucket(self, &bucket, &mut collected) {
                            return Some(slice_vec(collected, offset, Some(need - offset)));
                        }
                    }
                } else {
                    for bm in fi.nums.values() {
                        let bucket = bm.and(matched);
                        if push_bucket(self, &bucket, &mut collected) {
                            return Some(slice_vec(collected, offset, Some(need - offset)));
                        }
                    }
                }
            }
            SortMode::Bool => {
                let fi = &self.fields[fi_idx];
                let order = if primary.desc {
                    [&fi.bool_true, &fi.bool_false]
                } else {
                    [&fi.bool_false, &fi.bool_true]
                };
                for bm in order {
                    let bucket = bm.and(matched);
                    if push_bucket(self, &bucket, &mut collected) {
                        return Some(slice_vec(collected, offset, Some(need - offset)));
                    }
                }
            }
            SortMode::AllNull => {}
        }

        if !nulls_first && !nulls.is_empty() {
            let _ = push_bucket(self, &nulls, &mut collected);
        }

        Some(slice_vec(collected, offset, Some(need - offset)))
    }
}
