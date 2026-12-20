//! Reading a doc's field values; comparing, hashing and range-matching
//! values as Lua does.

use crate::field_index::{FieldIndex, OrderedF64};
use crate::plan::RangeBound;
use crate::roaring::Roaring;
use crate::storage::{
    unpack_scalar_field_tag, IndexEngine, VAL_EMPTY_ARR, VAL_F64, VAL_FALSE, VAL_I32, VAL_OVERFLOW,
    VAL_STR, VAL_TRUE,
};
use crate::strings::{cmp_utf16, StringPool};
use rustc_hash::FxHashMap;
use serde_json::{Number, Value};
use std::cmp::Ordering;
use std::hash::{Hash, Hasher};
use std::ops::Bound;

#[derive(Clone, Copy)]
pub(super) enum FieldRef {
    Page,
    Tag,
    Ref,
    Col(u16),
    Missing,
}

#[derive(Clone)]
pub(super) enum ScalarVal<'a> {
    Null,
    Bool(bool),
    Str(&'a str),
    OwnedStr(String),
    Num { val: f64, i32_val: Option<i32> },
    Overflow,
    NonScalar,
}

impl<'a> ScalarVal<'a> {
    pub(super) fn as_str(&self) -> Option<&str> {
        match self {
            ScalarVal::Str(s) => Some(s),
            ScalarVal::OwnedStr(s) => Some(s.as_str()),
            _ => None,
        }
    }

    pub(super) fn to_json(&self) -> Value {
        match self {
            ScalarVal::Null | ScalarVal::Overflow | ScalarVal::NonScalar => Value::Null,
            ScalarVal::Bool(b) => Value::Bool(*b),
            ScalarVal::Str(s) => Value::String((*s).to_string()),
            ScalarVal::OwnedStr(s) => Value::String(s.clone()),
            ScalarVal::Num { val, i32_val } => {
                if let Some(i) = i32_val {
                    Value::Number((*i).into())
                } else {
                    Number::from_f64(*val)
                        .map(Value::Number)
                        .unwrap_or(Value::Null)
                }
            }
        }
    }
}

#[derive(Clone, PartialEq, Eq, Hash)]
pub(super) enum ScalarKey {
    Null,
    Bool(bool),
    Num(u64),
    Sym(u32),
    OwnedStr(String),
}

#[derive(Clone, PartialEq, Eq, Hash)]
pub(super) enum JoinKey {
    Bool(bool),
    Num(u64),
    Sym(u32),
    OwnedStr(String),
}

fn compare_nulls(a_null: bool, b_null: bool, nulls_first: bool) -> Ordering {
    match (a_null, b_null) {
        (true, true) => Ordering::Equal,
        (true, false) => {
            if nulls_first {
                Ordering::Less
            } else {
                Ordering::Greater
            }
        }
        (false, true) => {
            if nulls_first {
                Ordering::Greater
            } else {
                Ordering::Less
            }
        }
        (false, false) => unreachable!(),
    }
}

pub(super) fn compare_scalar_vals(
    a: &ScalarVal<'_>,
    b: &ScalarVal<'_>,
    nulls_first: bool,
    desc: bool,
) -> Ordering {
    let a_null = matches!(a, ScalarVal::Null);
    let b_null = matches!(b, ScalarVal::Null);
    if a_null || b_null {
        return compare_nulls(a_null, b_null, nulls_first);
    }

    let base = match (a, b) {
        (ScalarVal::Num { val: va, .. }, ScalarVal::Num { val: vb, .. }) => {
            OrderedF64::from_f64(*va).cmp(&OrderedF64::from_f64(*vb))
        }
        (ScalarVal::Bool(ba), ScalarVal::Bool(bb)) => ba.cmp(bb),
        (va, vb) => match (va.as_str(), vb.as_str()) {
            (Some(sa), Some(sb)) => cmp_utf16(sa, sb),
            _ => Ordering::Equal,
        },
    };
    if desc {
        base.reverse()
    } else {
        base
    }
}

/// `None` when the two values have no Lua order.
pub(super) fn compare_json_vals(
    a: &Value,
    b: &Value,
    nulls_first: bool,
    desc: bool,
) -> Option<Ordering> {
    let a_null = a.is_null();
    let b_null = b.is_null();
    if a_null || b_null {
        return Some(compare_nulls(a_null, b_null, nulls_first));
    }

    let base = match (a, b) {
        (Value::Number(na), Value::Number(nb)) => {
            OrderedF64::from_f64(na.as_f64()?).cmp(&OrderedF64::from_f64(nb.as_f64()?))
        }
        (Value::String(sa), Value::String(sb)) => cmp_utf16(sa, sb),
        (Value::Bool(ba), Value::Bool(bb)) => ba.cmp(bb),
        _ => return None,
    };
    Some(if desc { base.reverse() } else { base })
}

pub(super) fn lua_eq_json(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Null, Value::Null) => true,
        (Value::Bool(ba), Value::Bool(bb)) => ba == bb,
        (Value::Number(na), Value::Number(nb)) => match (na.as_f64(), nb.as_f64()) {
            (Some(fa), Some(fb)) => OrderedF64::from_f64(fa) == OrderedF64::from_f64(fb),
            _ => false,
        },
        (Value::String(sa), Value::String(sb)) => sa == sb,
        (Value::Array(aa), Value::Array(ab)) => {
            aa.len() == ab.len() && aa.iter().zip(ab.iter()).all(|(x, y)| lua_eq_json(x, y))
        }
        (Value::Object(ma), Value::Object(mb)) => {
            ma.len() == mb.len()
                && ma
                    .iter()
                    .all(|(k, va)| mb.get(k).is_some_and(|vb| lua_eq_json(va, vb)))
        }
        _ => false,
    }
}

fn hash_json_value<H: Hasher>(v: &Value, state: &mut H) {
    match v {
        Value::Null => 0u8.hash(state),
        Value::Bool(b) => {
            1u8.hash(state);
            b.hash(state);
        }
        Value::Number(n) => {
            2u8.hash(state);
            if let Some(f) = n.as_f64() {
                OrderedF64::from_f64(f).hash(state);
            }
        }
        Value::String(s) => {
            3u8.hash(state);
            s.hash(state);
        }
        Value::Array(items) => {
            4u8.hash(state);
            items.len().hash(state);
            for item in items {
                hash_json_value(item, state);
            }
        }
        Value::Object(map) => {
            5u8.hash(state);
            map.len().hash(state);
            for (k, val) in map {
                k.hash(state);
                hash_json_value(val, state);
            }
        }
    }
}

fn json_hash_u64(v: &Value) -> u64 {
    let mut h = rustc_hash::FxHasher::default();
    hash_json_value(v, &mut h);
    h.finish()
}

#[derive(Default)]
pub(super) struct DistinctRows {
    seen: FxHashMap<u64, Vec<usize>>,
    pub rows: Vec<Value>,
}

impl DistinctRows {
    pub fn push(&mut self, row: Value) {
        let bucket = self.seen.entry(json_hash_u64(&row)).or_default();
        if !bucket.iter().any(|&idx| lua_eq_json(&self.rows[idx], &row)) {
            bucket.push(self.rows.len());
            self.rows.push(row);
        }
    }
}

pub(super) fn dedup_values(rows: Vec<Value>) -> Vec<Value> {
    let mut distinct = DistinctRows::default();
    for row in rows {
        distinct.push(row);
    }
    distinct.rows
}

pub(super) fn slice_vec<T>(mut items: Vec<T>, offset: usize, limit: Option<usize>) -> Vec<T> {
    if offset >= items.len() {
        return Vec::new();
    }
    if offset > 0 {
        items.drain(0..offset);
    }
    if let Some(lim) = limit {
        if items.len() > lim {
            items.truncate(lim);
        }
    }
    items
}

enum RangeBoundKind<'a> {
    Str(&'a str, bool),
    Num(f64, bool),
    Invalid,
}

pub(super) enum ExpectedRange<'a> {
    Unbounded,
    Str {
        min: Option<(&'a str, bool)>,
        max: Option<(&'a str, bool)>,
    },
    Num {
        min: Option<(f64, bool)>,
        max: Option<(f64, bool)>,
    },
    Invalid,
}

pub(super) fn classify_range<'a>(
    min: &'a Option<RangeBound>,
    max: &'a Option<RangeBound>,
) -> ExpectedRange<'a> {
    let classify = |b: &'a RangeBound| match &b.value {
        Value::String(s) => RangeBoundKind::Str(s.as_str(), b.inclusive),
        Value::Number(n) => match n.as_f64() {
            Some(f) => RangeBoundKind::Num(f, b.inclusive),
            None => RangeBoundKind::Invalid,
        },
        _ => RangeBoundKind::Invalid,
    };

    match (min.as_ref().map(classify), max.as_ref().map(classify)) {
        (None, None) => ExpectedRange::Unbounded,
        (Some(RangeBoundKind::Str(lo, lo_inc)), None) => ExpectedRange::Str {
            min: Some((lo, lo_inc)),
            max: None,
        },
        (None, Some(RangeBoundKind::Str(hi, hi_inc))) => ExpectedRange::Str {
            min: None,
            max: Some((hi, hi_inc)),
        },
        (Some(RangeBoundKind::Str(lo, lo_inc)), Some(RangeBoundKind::Str(hi, hi_inc))) => {
            ExpectedRange::Str {
                min: Some((lo, lo_inc)),
                max: Some((hi, hi_inc)),
            }
        }
        (Some(RangeBoundKind::Num(lo, lo_inc)), None) => ExpectedRange::Num {
            min: Some((lo, lo_inc)),
            max: None,
        },
        (None, Some(RangeBoundKind::Num(hi, hi_inc))) => ExpectedRange::Num {
            min: None,
            max: Some((hi, hi_inc)),
        },
        (Some(RangeBoundKind::Num(lo, lo_inc)), Some(RangeBoundKind::Num(hi, hi_inc))) => {
            ExpectedRange::Num {
                min: Some((lo, lo_inc)),
                max: Some((hi, hi_inc)),
            }
        }
        _ => ExpectedRange::Invalid,
    }
}

pub(super) fn matches_str_range(
    val: &str,
    min: Option<(&str, bool)>,
    max: Option<(&str, bool)>,
) -> bool {
    if let Some((lo, inc)) = min {
        let ord = cmp_utf16(val, lo);
        if ord == Ordering::Less || (ord == Ordering::Equal && !inc) {
            return false;
        }
    }
    if let Some((hi, inc)) = max {
        let ord = cmp_utf16(val, hi);
        if ord == Ordering::Greater || (ord == Ordering::Equal && !inc) {
            return false;
        }
    }
    true
}

pub(super) fn matches_num_range(
    val: f64,
    min: Option<(f64, bool)>,
    max: Option<(f64, bool)>,
) -> bool {
    let v = OrderedF64::from_f64(val);
    if let Some((lo, inc)) = min {
        let lo_k = OrderedF64::from_f64(lo);
        if v < lo_k || (v == lo_k && !inc) {
            return false;
        }
    }
    if let Some((hi, inc)) = max {
        let hi_k = OrderedF64::from_f64(hi);
        if v > hi_k || (v == hi_k && !inc) {
            return false;
        }
    }
    true
}

/// The part of `syms` (sorted in UTF-16 order) within the bounds.
pub(super) fn str_range_syms<'a>(
    syms: &'a [u32],
    pool: &StringPool,
    min: Option<(&str, bool)>,
    max: Option<(&str, bool)>,
) -> &'a [u32] {
    let start = match min {
        Some((lo, inc)) => syms.partition_point(|&sym| match cmp_utf16(pool.get(sym), lo) {
            Ordering::Less => true,
            Ordering::Equal => !inc,
            Ordering::Greater => false,
        }),
        None => 0,
    };
    let end = match max {
        Some((hi, inc)) => syms.partition_point(|&sym| match cmp_utf16(pool.get(sym), hi) {
            Ordering::Less => true,
            Ordering::Equal => inc,
            Ordering::Greater => false,
        }),
        None => syms.len(),
    };
    if start >= end {
        &[]
    } else {
        &syms[start..end]
    }
}

pub(super) fn collect_syms_into(fi: &FieldIndex, syms: &[u32], cands: &Roaring, out: &mut Roaring) {
    for &sym in syms {
        if let Some(posting) = fi.get_str_posting(sym) {
            posting.and_roaring_into(cands, out);
        }
    }
}

/// The part of `syms` (sorted in UTF-16 order) starting with `prefix`.
pub(super) fn str_prefix_syms<'a>(syms: &'a [u32], pool: &StringPool, prefix: &str) -> &'a [u32] {
    let start = syms.partition_point(|&sym| cmp_utf16(pool.get(sym), prefix) == Ordering::Less);
    let mut end = start;
    while end < syms.len() && pool.get(syms[end]).starts_with(prefix) {
        end += 1;
    }
    &syms[start..end]
}

pub(super) fn collect_num_range_into(
    fi: &FieldIndex,
    min: Option<(f64, bool)>,
    max: Option<(f64, bool)>,
    cands: &Roaring,
    out: &mut Roaring,
) {
    let lo_bound = match min {
        Some((v, true)) => Bound::Included(OrderedF64::from_f64(v)),
        Some((v, false)) => Bound::Excluded(OrderedF64::from_f64(v)),
        None => Bound::Unbounded,
    };
    let hi_bound = match max {
        Some((v, true)) => Bound::Included(OrderedF64::from_f64(v)),
        Some((v, false)) => Bound::Excluded(OrderedF64::from_f64(v)),
        None => Bound::Unbounded,
    };
    if let (Some((lo, lo_inc)), Some((hi, hi_inc))) = (min, max) {
        let lo_k = OrderedF64::from_f64(lo);
        let hi_k = OrderedF64::from_f64(hi);
        if lo_k > hi_k || (lo_k == hi_k && !(lo_inc && hi_inc)) {
            return;
        }
    }
    for (_, bm) in fi.nums.range((lo_bound, hi_bound)) {
        out.or_in_place(&bm.and(cands));
    }
}

impl IndexEngine {
    pub(super) fn resolve_field(&self, name: &str) -> FieldRef {
        match name {
            "page" => FieldRef::Page,
            "tag" => FieldRef::Tag,
            "ref" => FieldRef::Ref,
            _ => self
                .lookup_field(name)
                .map(FieldRef::Col)
                .unwrap_or(FieldRef::Missing),
        }
    }

    pub(super) fn field_index_for_ref(&self, fref: FieldRef) -> Option<&FieldIndex> {
        match fref {
            FieldRef::Page => Some(&self.fields[self.f_page as usize]),
            FieldRef::Tag => Some(&self.fields[self.f_tag as usize]),
            FieldRef::Col(fid) => Some(&self.fields[fid as usize]),
            FieldRef::Ref | FieldRef::Missing => None,
        }
    }

    pub(super) fn field_idx_mut_id(&self, fref: FieldRef) -> Option<usize> {
        match fref {
            FieldRef::Page => Some(self.f_page as usize),
            FieldRef::Tag => Some(self.f_tag as usize),
            FieldRef::Col(fid) => Some(fid as usize),
            FieldRef::Ref | FieldRef::Missing => None,
        }
    }

    pub(super) fn doc_has_field(&self, doc_id: u32, fref: FieldRef) -> bool {
        match fref {
            FieldRef::Page => !self.page_field_absent.contains(doc_id),
            FieldRef::Tag | FieldRef::Ref => true,
            FieldRef::Missing => false,
            FieldRef::Col(fid) => self.fields[fid as usize].exists.contains(doc_id),
        }
    }

    pub(super) fn doc_scalar(&self, doc_id: u32, fref: FieldRef) -> ScalarVal<'_> {
        let hdr = self.docs[doc_id as usize];
        match fref {
            FieldRef::Page => {
                if self.fields[self.f_page as usize]
                    .overflow_docs
                    .contains(doc_id)
                {
                    ScalarVal::Overflow
                } else if self.page_field_absent.contains(doc_id) {
                    ScalarVal::Null
                } else {
                    ScalarVal::Str(self.pool.get(hdr.page_sym))
                }
            }
            FieldRef::Tag => ScalarVal::Str(self.pool.get(self.doc_root_tag_sym(doc_id))),
            FieldRef::Ref => ScalarVal::OwnedStr(self.format_ref(doc_id)),
            FieldRef::Missing => ScalarVal::Null,
            FieldRef::Col(fid) => {
                let s = hdr.scalar_start as usize;
                let e = s + hdr.scalar_len as usize;
                for i in s..e {
                    let (sfid, tag) = unpack_scalar_field_tag(self.scalar_field_tag[i]);
                    if sfid == fid {
                        return match tag {
                            VAL_FALSE => ScalarVal::Bool(false),
                            VAL_TRUE => ScalarVal::Bool(true),
                            VAL_STR => ScalarVal::Str(self.pool.get(self.scalar_val[i])),
                            VAL_I32 => {
                                let iv = self.scalar_val[i] as i32;
                                ScalarVal::Num {
                                    val: f64::from(iv),
                                    i32_val: Some(iv),
                                }
                            }
                            VAL_F64 => ScalarVal::Num {
                                val: self.floats[self.scalar_val[i] as usize],
                                i32_val: None,
                            },
                            VAL_OVERFLOW => ScalarVal::Overflow,
                            VAL_EMPTY_ARR => ScalarVal::NonScalar,
                            _ => ScalarVal::Null,
                        };
                    }
                }
                if self.fields[fid as usize].exists.contains(doc_id) {
                    ScalarVal::NonScalar
                } else {
                    ScalarVal::Null
                }
            }
        }
    }

    pub(super) fn doc_scalar_key(&self, doc_id: u32, fref: FieldRef) -> ScalarKey {
        let hdr = self.docs[doc_id as usize];
        match fref {
            FieldRef::Page => {
                if self.page_field_absent.contains(doc_id) {
                    ScalarKey::Null
                } else {
                    ScalarKey::Sym(hdr.page_sym)
                }
            }
            FieldRef::Tag => ScalarKey::Sym(self.doc_root_tag_sym(doc_id)),
            FieldRef::Ref => ScalarKey::OwnedStr(self.format_ref(doc_id)),
            FieldRef::Missing => ScalarKey::Null,
            FieldRef::Col(fid) => {
                let s = hdr.scalar_start as usize;
                let e = s + hdr.scalar_len as usize;
                for i in s..e {
                    let (sfid, tag) = unpack_scalar_field_tag(self.scalar_field_tag[i]);
                    if sfid == fid {
                        return match tag {
                            VAL_FALSE => ScalarKey::Bool(false),
                            VAL_TRUE => ScalarKey::Bool(true),
                            VAL_STR => ScalarKey::Sym(self.scalar_val[i]),
                            VAL_I32 => {
                                let iv = self.scalar_val[i] as i32;
                                ScalarKey::Num(OrderedF64::from_f64(f64::from(iv)).0)
                            }
                            VAL_F64 => {
                                let f = self.floats[self.scalar_val[i] as usize];
                                ScalarKey::Num(OrderedF64::from_f64(f).0)
                            }
                            _ => ScalarKey::Null,
                        };
                    }
                }
                ScalarKey::Null
            }
        }
    }

    pub(super) fn doc_join_key(&self, doc_id: u32, fref: FieldRef) -> Option<JoinKey> {
        let hdr = self.docs[doc_id as usize];
        match fref {
            FieldRef::Page => {
                if self.page_field_absent.contains(doc_id) {
                    None
                } else {
                    Some(JoinKey::Sym(hdr.page_sym))
                }
            }
            FieldRef::Tag => Some(JoinKey::Sym(self.doc_root_tag_sym(doc_id))),
            FieldRef::Ref => Some(JoinKey::OwnedStr(self.format_ref(doc_id))),
            FieldRef::Missing => None,
            FieldRef::Col(fid) => {
                let s = hdr.scalar_start as usize;
                let e = s + hdr.scalar_len as usize;
                for i in s..e {
                    let (sfid, tag) = unpack_scalar_field_tag(self.scalar_field_tag[i]);
                    if sfid == fid {
                        return match tag {
                            VAL_FALSE => Some(JoinKey::Bool(false)),
                            VAL_TRUE => Some(JoinKey::Bool(true)),
                            VAL_STR => Some(JoinKey::Sym(self.scalar_val[i])),
                            VAL_I32 => {
                                let iv = self.scalar_val[i] as i32;
                                Some(JoinKey::Num(OrderedF64::from_f64(f64::from(iv)).0))
                            }
                            VAL_F64 => {
                                let f = self.floats[self.scalar_val[i] as usize];
                                Some(JoinKey::Num(OrderedF64::from_f64(f).0))
                            }
                            _ => None,
                        };
                    }
                }
                None
            }
        }
    }

    pub(super) fn doc_arr_syms(&self, doc_id: u32, fid: u16, out: &mut Vec<u32>) {
        out.clear();
        let hdr = self.docs[doc_id as usize];
        let s = hdr.arr_start as usize;
        let e = s + hdr.arr_len as usize;
        for i in s..e {
            if self.arr_field[i] == fid {
                let sym = self.arr_sym[i];
                if !out.contains(&sym) {
                    out.push(sym);
                }
            }
        }
    }
}
