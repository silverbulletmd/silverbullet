use crate::plan::{
    AggregateOp, AggregateSelect, CompareOp, HavingPredicate, JoinEdge, JoinMode, JoinQuery,
    OrderBySpec, Predicate, ProjectField, QueryPlan, QueryResponse, RangeBound, SingleQuery,
};
use crate::roaring::Roaring;
use crate::storage::{
    unpack_scalar_field_tag, DocLocator, FieldIndex, IndexEngine, OrderedF64, PostingRef,
    VAL_EMPTY_ARR, VAL_F64, VAL_FALSE, VAL_I32, VAL_OVERFLOW, VAL_STR, VAL_TRUE,
};
use crate::strings::{cmp_utf16, StringPool};
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::{Map, Number, Value};
use std::borrow::Cow;
use std::cmp::Ordering;
use std::hash::{Hash, Hasher};
use std::ops::Bound;

const INDEX_SORT_THRESHOLD: usize = 4096;
const HASH_JOIN_THRESHOLD: usize = 256;

#[derive(Clone, Copy)]
enum FieldRef {
    Page,
    Tag,
    Ref,
    Col(u16),
    Missing,
}

#[derive(Clone)]
enum ScalarVal<'a> {
    Null,
    Bool(bool),
    Str(&'a str),
    OwnedStr(String),
    Num { val: f64, i32_val: Option<i32> },
    Overflow,
    NonScalar,
}

impl<'a> ScalarVal<'a> {
    fn as_str(&self) -> Option<&str> {
        match self {
            ScalarVal::Str(s) => Some(s),
            ScalarVal::OwnedStr(s) => Some(s.as_str()),
            _ => None,
        }
    }

    fn to_json(&self) -> Value {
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
enum ScalarKey {
    Null,
    Bool(bool),
    Num(u64),
    Sym(u32),
    OwnedStr(String),
}

#[derive(Clone, PartialEq, Eq, Hash)]
enum JoinKey {
    Bool(bool),
    Num(u64),
    Sym(u32),
    OwnedStr(String),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum StrictMode {
    Ignore,
    Bailout,
    CaptureAsOverflow,
}

struct EvalResult {
    confirmed: Roaring,
    safe_overflow: Roaring,
    throwing_overflow: Roaring,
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

    fn all_overflow(&self) -> Roaring {
        self.safe_overflow.or(&self.throwing_overflow)
    }
}

struct ErrorBailoutData {
    offending: DocLocator,
    reason: String,
}

enum RangeBoundKind<'a> {
    Str(&'a str, bool),
    Num(f64, bool),
    Invalid,
}

enum ExpectedRange<'a> {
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

enum SortMode {
    String,
    Number,
    Bool,
    AllNull,
}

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

fn first_doc_id(bm: &Roaring) -> Option<u32> {
    let mut first = None;
    bm.for_each(|id| {
        first = Some(id);
        false
    });
    first
}

fn classify_range<'a>(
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

fn matches_str_range(val: &str, min: Option<(&str, bool)>, max: Option<(&str, bool)>) -> bool {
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

fn matches_num_range(val: f64, min: Option<(f64, bool)>, max: Option<(f64, bool)>) -> bool {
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

fn compare_scalar_vals(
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

fn compare_json_vals(a: &Value, b: &Value, nulls_first: bool, desc: bool) -> Result<Ordering, ()> {
    let a_null = a.is_null();
    let b_null = b.is_null();
    if a_null || b_null {
        return Ok(compare_nulls(a_null, b_null, nulls_first));
    }

    let base = match (a, b) {
        (Value::Number(na), Value::Number(nb)) => {
            let fa = na.as_f64().ok_or(())?;
            let fb = nb.as_f64().ok_or(())?;
            OrderedF64::from_f64(fa).cmp(&OrderedF64::from_f64(fb))
        }
        (Value::String(sa), Value::String(sb)) => cmp_utf16(sa, sb),
        (Value::Bool(ba), Value::Bool(bb)) => ba.cmp(bb),
        _ => return Err(()),
    };
    Ok(if desc { base.reverse() } else { base })
}

fn lua_eq_json(a: &Value, b: &Value) -> bool {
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

fn dedup_values(rows: Vec<Value>) -> Vec<Value> {
    let mut seen: FxHashMap<u64, Vec<usize>> = FxHashMap::default();
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let h = json_hash_u64(&row);
        let bucket = seen.entry(h).or_default();
        if !bucket.iter().any(|&idx| lua_eq_json(&out[idx], &row)) {
            bucket.push(out.len());
            out.push(row);
        }
    }
    out
}

fn slice_vec<T>(mut items: Vec<T>, offset: usize, limit: Option<usize>) -> Vec<T> {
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

fn str_range_syms<'a>(
    fi: &'a FieldIndex,
    pool: &StringPool,
    min: Option<(&str, bool)>,
    max: Option<(&str, bool)>,
) -> &'a [u32] {
    let syms = fi.cached_sorted_str_syms();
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

fn collect_syms_into(fi: &FieldIndex, syms: &[u32], cands: &Roaring, out: &mut Roaring) {
    for &sym in syms {
        if let Some(posting) = fi.get_str_posting(sym) {
            posting.and_roaring_into(cands, out);
        }
    }
}

fn str_prefix_syms<'a>(fi: &'a FieldIndex, pool: &StringPool, prefix: &str) -> &'a [u32] {
    let syms = fi.cached_sorted_str_syms();
    let start = syms.partition_point(|&sym| cmp_utf16(pool.get(sym), prefix) == Ordering::Less);
    let mut end = start;
    while end < syms.len() && pool.get(syms[end]).starts_with(prefix) {
        end += 1;
    }
    &syms[start..end]
}

fn collect_num_range_into(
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
    pub fn execute_query(&mut self, plan: &QueryPlan) -> QueryResponse {
        match plan {
            QueryPlan::Single(sq) => self.execute_single(sq),
            QueryPlan::Join(jq) => self.execute_join(jq),
        }
    }

    fn resolve_field(&self, name: &str) -> FieldRef {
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

    fn field_index_for_ref(&self, fref: FieldRef) -> Option<&FieldIndex> {
        match fref {
            FieldRef::Page => Some(&self.fields[self.f_page as usize]),
            FieldRef::Tag => Some(&self.fields[self.f_tag as usize]),
            FieldRef::Col(fid) => Some(&self.fields[fid as usize]),
            FieldRef::Ref | FieldRef::Missing => None,
        }
    }

    fn field_idx_mut_id(&self, fref: FieldRef) -> Option<usize> {
        match fref {
            FieldRef::Page => Some(self.f_page as usize),
            FieldRef::Tag => Some(self.f_tag as usize),
            FieldRef::Col(fid) => Some(fid as usize),
            FieldRef::Ref | FieldRef::Missing => None,
        }
    }

    fn doc_has_field(&self, doc_id: u32, fref: FieldRef) -> bool {
        match fref {
            FieldRef::Page => !self.page_field_absent.contains(doc_id),
            FieldRef::Tag | FieldRef::Ref => true,
            FieldRef::Missing => false,
            FieldRef::Col(fid) => self.fields[fid as usize].exists.contains(doc_id),
        }
    }

    fn doc_scalar(&self, doc_id: u32, fref: FieldRef) -> ScalarVal<'_> {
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

    fn doc_scalar_key(&self, doc_id: u32, fref: FieldRef) -> ScalarKey {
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

    fn doc_join_key(&self, doc_id: u32, fref: FieldRef) -> Option<JoinKey> {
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

    fn doc_arr_syms(&self, doc_id: u32, fid: u16, out: &mut Vec<u32>) {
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

    fn locators_from_bitmap(&self, bm: &Roaring) -> Vec<DocLocator> {
        let mut out = Vec::with_capacity(bm.len() as usize);
        bm.for_each(|id| {
            out.push(self.doc_locator(id));
            true
        });
        out
    }

    fn locators_from_ids(&self, ids: &[u32]) -> Vec<DocLocator> {
        ids.iter().map(|&id| self.doc_locator(id)).collect()
    }

    fn eval_pred(
        &mut self,
        pred: &Predicate,
        universe: &Roaring,
        strict_errors: bool,
    ) -> Result<EvalResult, ErrorBailoutData> {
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

    fn bailout_if_invalid_dotted_parents(
        &self,
        field: &str,
        cands: &Roaring,
    ) -> Option<QueryResponse> {
        let (bad, reason) = self.invalid_dotted_parents(field, cands)?;
        let bad_id = first_doc_id(&bad)?;
        Some(QueryResponse::ErrorBailout {
            offending: self.doc_locator(bad_id),
            reason,
        })
    }

    fn eval_field_pred(
        &mut self,
        field: &str,
        universe: &Roaring,
        mode: StrictMode,
        eval_fn: impl FnOnce(&mut Self, &Roaring) -> Result<EvalResult, ErrorBailoutData>,
    ) -> Result<EvalResult, ErrorBailoutData> {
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
                            return Err(ErrorBailoutData {
                                offending: self.doc_locator(offending_id),
                                reason,
                            });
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
        &mut self,
        pred: &Predicate,
        universe: &Roaring,
        mode: StrictMode,
    ) -> Result<EvalResult, ErrorBailoutData> {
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
                    let eq = engine.eval_eq(field, value, u);
                    let confirmed = u
                        .and_not(&eq.confirmed)
                        .and_not(&eq.safe_overflow)
                        .and_not(&eq.throwing_overflow);
                    Ok(EvalResult {
                        confirmed,
                        safe_overflow: eq.safe_overflow,
                        throwing_overflow: eq.throwing_overflow,
                    })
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
            Predicate::Not { pred } => {
                let inner = self.eval_pred_with_mode(pred, universe, mode)?;
                let confirmed = universe
                    .and_not(&inner.confirmed)
                    .and_not(&inner.safe_overflow)
                    .and_not(&inner.throwing_overflow);
                Ok(EvalResult {
                    confirmed,
                    safe_overflow: inner.safe_overflow,
                    throwing_overflow: inner.throwing_overflow,
                })
            }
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

    fn match_str_prefix(&mut self, fref: FieldRef, str_cands: &Roaring, prefix: &str) -> Roaring {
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
            let pool = &self.pool;
            self.fields[fi_idx].ensure_sorted_str_syms(pool);
            let fi = &self.fields[fi_idx];
            let syms = str_prefix_syms(fi, pool, prefix);
            collect_syms_into(fi, syms, str_cands, &mut confirmed);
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
    ) -> Result<EvalResult, ErrorBailoutData> {
        match mode {
            StrictMode::Ignore => Ok(EvalResult::safe(confirmed, field_overflow)),
            StrictMode::Bailout => {
                if let Some(bad) = first_doc_id(&offending) {
                    return Err(ErrorBailoutData {
                        offending: self.doc_locator(bad),
                        reason,
                    });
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
        &mut self,
        field: &str,
        prefix: &str,
        universe: &Roaring,
        mode: StrictMode,
    ) -> Result<EvalResult, ErrorBailoutData> {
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
        &mut self,
        field: &str,
        min: &Option<RangeBound>,
        max: &Option<RangeBound>,
        universe: &Roaring,
        mode: StrictMode,
    ) -> Result<EvalResult, ErrorBailoutData> {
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
                let pool = &self.pool;
                self.fields[fi_idx].ensure_sorted_str_syms(pool);
                let fi = &self.fields[fi_idx];
                let syms = str_range_syms(fi, pool, min_s, max_s);
                collect_syms_into(fi, syms, &str_cands, &mut confirmed);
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
    ) -> Result<EvalResult, ErrorBailoutData> {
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
        &mut self,
        preds: &[Predicate],
        universe: &Roaring,
        mode: StrictMode,
    ) -> Result<EvalResult, ErrorBailoutData> {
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
        &mut self,
        preds: &[Predicate],
        universe: &Roaring,
        mode: StrictMode,
    ) -> Result<EvalResult, ErrorBailoutData> {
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

    fn execute_single(&mut self, query: &SingleQuery) -> QueryResponse {
        let universe = self.live_docs.clone();
        let eval = match self.eval_pred(&query.pred, &universe, query.strict_errors) {
            Ok(res) => res,
            Err(bail) => {
                return QueryResponse::ErrorBailout {
                    offending: bail.offending,
                    reason: bail.reason,
                };
            }
        };

        let overflow = eval.all_overflow();

        if query.count_only {
            return QueryResponse::Count {
                count: eval.confirmed.len(),
                overflow_candidates: self.locators_from_bitmap(&overflow),
            };
        }

        if let Some(group_fields) = &query.group_by {
            return self.execute_grouped(query, &eval, group_fields);
        }

        if let Some(project_fields) = &query.project {
            return self.execute_projected(query, &eval, project_fields);
        }

        if !query.order_by.is_empty() {
            if query.strict_errors {
                for spec in &query.order_by {
                    if let Some(bail) =
                        self.bailout_if_invalid_dotted_parents(&spec.field, &eval.confirmed)
                    {
                        return bail;
                    }
                }
            }
            if !overflow.is_empty() {
                let all = eval.confirmed.or(&overflow);
                return QueryResponse::OverflowBailout {
                    docs: self.locators_from_bitmap(&all),
                };
            }
            let total_matched = eval.confirmed.len();
            match self.order_and_limit(&eval.confirmed, &query.order_by, query.limit, query.offset)
            {
                Ok(ids) => QueryResponse::Locators {
                    total_matched,
                    docs: self.locators_from_ids(&ids),
                    overflow_candidates: Vec::new(),
                },
                Err(()) => QueryResponse::OverflowBailout {
                    docs: self.locators_from_bitmap(&eval.confirmed),
                },
            }
        } else {
            let total_matched = eval.confirmed.len();
            if !overflow.is_empty()
                && query.offset > 0
                && (total_matched as usize) < query.offset.saturating_add(query.limit.unwrap_or(1))
            {
                let all = eval.confirmed.or(&overflow);
                return QueryResponse::OverflowBailout {
                    docs: self.locators_from_bitmap(&all),
                };
            }
            let ids = take_bitmap_slice(&eval.confirmed, query.offset, query.limit);
            QueryResponse::Locators {
                total_matched,
                docs: self.locators_from_ids(&ids),
                overflow_candidates: self.locators_from_bitmap(&overflow),
            }
        }
    }

    fn execute_projected(
        &mut self,
        query: &SingleQuery,
        eval: &EvalResult,
        project_fields: &[ProjectField],
    ) -> QueryResponse {
        if query.strict_errors {
            for spec in &query.order_by {
                if let Some(bail) =
                    self.bailout_if_invalid_dotted_parents(&spec.field, &eval.confirmed)
                {
                    return bail;
                }
            }
            for pf in project_fields {
                if let Some(bail) =
                    self.bailout_if_invalid_dotted_parents(&pf.field, &eval.confirmed)
                {
                    return bail;
                }
            }
        }
        let overflow = eval.all_overflow();
        for pf in project_fields {
            let fref = self.resolve_field(&pf.field);
            let has_ov = (pf.field.starts_with("page.")
                && eval
                    .confirmed
                    .intersects(&self.fields[self.f_page as usize].overflow_docs))
                || self
                    .field_index_for_ref(fref)
                    .is_some_and(|fi| eval.confirmed.intersects(&fi.overflow_docs));
            if has_ov {
                let all = eval.confirmed.or(&overflow);
                return QueryResponse::OverflowBailout {
                    docs: self.locators_from_bitmap(&all),
                };
            }
        }

        if !overflow.is_empty()
            && (!query.order_by.is_empty()
                || query.distinct
                || query.offset > 0
                || query
                    .limit
                    .is_some_and(|l| (eval.confirmed.len() as usize) < l))
        {
            let all = eval.confirmed.or(&overflow);
            return QueryResponse::OverflowBailout {
                docs: self.locators_from_bitmap(&all),
            };
        }

        let doc_ids = if !query.order_by.is_empty() {
            let sort_limit = if query.distinct { None } else { query.limit };
            let sort_offset = if query.distinct { 0 } else { query.offset };
            match self.order_and_limit(&eval.confirmed, &query.order_by, sort_limit, sort_offset) {
                Ok(ids) => ids,
                Err(()) => {
                    return QueryResponse::OverflowBailout {
                        docs: self.locators_from_bitmap(&eval.confirmed),
                    };
                }
            }
        } else if query.distinct {
            eval.confirmed.to_vec()
        } else {
            take_bitmap_slice(&eval.confirmed, query.offset, query.limit)
        };

        let mut rows = Vec::with_capacity(doc_ids.len());
        for doc_id in doc_ids {
            let mut obj = Map::with_capacity(project_fields.len());
            for pf in project_fields {
                obj.insert(pf.alias.clone(), self.get_doc_field_json(doc_id, &pf.field));
            }
            rows.push(Value::Object(obj));
        }

        let (total_matched, rows) = if query.distinct {
            let deduped = dedup_values(rows);
            let total = deduped.len() as u32;
            (total, slice_vec(deduped, query.offset, query.limit))
        } else {
            (eval.confirmed.len(), rows)
        };

        QueryResponse::Projected {
            total_matched,
            rows,
            overflow_candidates: self.locators_from_bitmap(&overflow),
        }
    }

    fn execute_grouped(
        &mut self,
        query: &SingleQuery,
        eval: &EvalResult,
        group_fields: &[String],
    ) -> QueryResponse {
        let overflow = eval.all_overflow();
        if !overflow.is_empty() {
            let all = eval.confirmed.or(&overflow);
            return QueryResponse::OverflowBailout {
                docs: self.locators_from_bitmap(&all),
            };
        }
        if eval.confirmed.is_empty() {
            return QueryResponse::Groups { groups: Vec::new() };
        }

        let aggs = query.aggregates.as_deref().unwrap_or(&[]);

        if query.strict_errors {
            for gf in group_fields {
                if let Some(bail) = self.bailout_if_invalid_dotted_parents(gf, &eval.confirmed) {
                    return bail;
                }
            }
            for agg in aggs {
                if let Some(field) = &agg.field {
                    if let Some(bail) =
                        self.bailout_if_invalid_dotted_parents(field, &eval.confirmed)
                    {
                        return bail;
                    }
                }
            }
        }

        // Check overflow / array bailout on referenced group_by fields.
        for gf in group_fields {
            if gf.starts_with("page.")
                && eval
                    .confirmed
                    .intersects(&self.fields[self.f_page as usize].overflow_docs)
            {
                return QueryResponse::OverflowBailout {
                    docs: self.locators_from_bitmap(&eval.confirmed),
                };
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
                    return QueryResponse::OverflowBailout {
                        docs: self.locators_from_bitmap(&eval.confirmed),
                    };
                }
            }
        }

        let mut known_group_fields: FxHashSet<&str> = FxHashSet::default();
        known_group_fields.insert("key");
        for gf in group_fields {
            known_group_fields.insert(gf.as_str());
        }
        for agg in aggs {
            known_group_fields.insert(agg.alias.as_str());
        }

        let mut having_agg_set = vec![false; aggs.len()];
        if let Some(having) = &query.having {
            for h in having {
                if !known_group_fields.contains(h.alias.as_str()) {
                    return QueryResponse::OverflowBailout {
                        docs: self.locators_from_bitmap(&eval.confirmed),
                    };
                }
                for (idx, agg) in aggs.iter().enumerate() {
                    if agg.alias == h.alias {
                        having_agg_set[idx] = true;
                    }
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

        let mut group_map: FxHashMap<Vec<ScalarKey>, usize> = FxHashMap::default();
        let mut groups: Vec<GroupState> = Vec::new();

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

        // Evaluate only `having`-referenced aggregates before filtering groups by `having`.
        if let Err(bail_resp) = self.eval_group_aggregates(
            &mut groups,
            aggs,
            &having_agg_indices,
            &agg_frefs,
            &eval.confirmed,
            query.strict_errors,
        ) {
            return bail_resp;
        }

        if let Some(having) = &query.having {
            let mut kept = Vec::with_capacity(groups.len());
            for g in groups {
                let map = build_group_map(group_fields, aggs, &g);
                match self.eval_having(having, &map, g.doc_ids[0], query.strict_errors) {
                    Ok(true) => kept.push(g),
                    Ok(false) => {}
                    Err(bail) => {
                        return QueryResponse::ErrorBailout {
                            offending: bail.offending,
                            reason: bail.reason,
                        };
                    }
                }
            }
            groups = kept;
        }

        if groups.is_empty() {
            return QueryResponse::Groups { groups: Vec::new() };
        }

        if let Some(proj) = &query.project {
            for pf in proj {
                if !known_group_fields.contains(pf.field.as_str()) {
                    return QueryResponse::OverflowBailout {
                        docs: self.locators_from_bitmap(&eval.confirmed),
                    };
                }
            }
        }
        let mut projected_aliases: FxHashSet<&str> = FxHashSet::default();
        if let Some(proj) = &query.project {
            for pf in proj {
                projected_aliases.insert(pf.alias.as_str());
            }
        }
        for spec in &query.order_by {
            if !projected_aliases.contains(spec.field.as_str())
                && !known_group_fields.contains(spec.field.as_str())
            {
                return QueryResponse::OverflowBailout {
                    docs: self.locators_from_bitmap(&eval.confirmed),
                };
            }
        }

        // Evaluate remaining select/order_by aggregates only on surviving groups.
        if let Err(bail_resp) = self.eval_group_aggregates(
            &mut groups,
            aggs,
            &select_agg_indices,
            &agg_frefs,
            &eval.confirmed,
            query.strict_errors,
        ) {
            return bail_resp;
        }

        // Space Lua grouped clause order: having -> select (project) -> order_by -> distinct -> slice.
        let mut rows: Vec<GroupedRow> = Vec::with_capacity(groups.len());
        for g in &groups {
            let group_map = build_group_map(group_fields, aggs, g);
            let proj_map = query.project.as_ref().map(|proj| {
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
                        Value::Array(_) | Value::Object(_) => {
                            return QueryResponse::OverflowBailout {
                                docs: self.locators_from_bitmap(&eval.confirmed),
                            };
                        }
                    };
                    if let Some(prev) = kind {
                        if prev != k {
                            return QueryResponse::OverflowBailout {
                                docs: self.locators_from_bitmap(&eval.confirmed),
                            };
                        }
                    } else {
                        kind = Some(k);
                    }
                }
            }

            rows.sort_by(|a, b| {
                for spec in &query.order_by {
                    let va = lookup_grouped_val(a, &spec.field);
                    let vb = lookup_grouped_val(b, &spec.field);
                    let nulls_first = spec.nulls_first.unwrap_or(spec.desc);
                    if let Ok(ord) = compare_json_vals(va, vb, nulls_first, spec.desc) {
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

        QueryResponse::Groups {
            groups: slice_vec(out_values, query.offset, query.limit),
        }
    }

    fn eval_group_aggregates(
        &self,
        groups: &mut [GroupState],
        aggs: &[AggregateSelect],
        indices: &[usize],
        agg_frefs: &[Option<FieldRef>],
        pre_group_matched: &Roaring,
        strict_errors: bool,
    ) -> Result<(), QueryResponse> {
        if indices.is_empty() {
            return Ok(());
        }
        for &idx in indices {
            if aggs[idx]
                .field
                .as_deref()
                .is_some_and(|f| f.starts_with("page."))
            {
                let page_ov = &self.fields[self.f_page as usize].overflow_docs;
                if !page_ov.is_empty()
                    && groups
                        .iter()
                        .any(|g| g.doc_ids.iter().any(|&id| page_ov.contains(id)))
                {
                    return Err(QueryResponse::OverflowBailout {
                        docs: self.locators_from_bitmap(pre_group_matched),
                    });
                }
            }
            if let Some(fref) = agg_frefs[idx] {
                if let Some(fi) = self.field_index_for_ref(fref) {
                    if !fi.overflow_docs.is_empty()
                        && groups
                            .iter()
                            .any(|g| g.doc_ids.iter().any(|&id| fi.overflow_docs.contains(id)))
                    {
                        return Err(QueryResponse::OverflowBailout {
                            docs: self.locators_from_bitmap(pre_group_matched),
                        });
                    }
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
                            return Err(QueryResponse::ErrorBailout {
                                offending: self.doc_locator(doc_id),
                                reason: "incompatible types in min/max aggregate".into(),
                            });
                        }
                        return Err(QueryResponse::OverflowBailout {
                            docs: self.locators_from_bitmap(pre_group_matched),
                        });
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
    ) -> Result<bool, ErrorBailoutData> {
        for h in having {
            let lhs = row.get(&h.alias).unwrap_or(&Value::Null);
            let pass = match h.op {
                CompareOp::Eq => lua_eq_json(lhs, &h.value),
                CompareOp::Ne => !lua_eq_json(lhs, &h.value),
                CompareOp::Lt | CompareOp::Le | CompareOp::Gt | CompareOp::Ge => {
                    match (lhs, &h.value) {
                        (Value::Number(na), Value::Number(nb)) => {
                            let (Some(fa), Some(fb)) = (na.as_f64(), nb.as_f64()) else {
                                return Ok(false);
                            };
                            let ord = OrderedF64::from_f64(fa).cmp(&OrderedF64::from_f64(fb));
                            match h.op {
                                CompareOp::Lt => ord == Ordering::Less,
                                CompareOp::Le => ord != Ordering::Greater,
                                CompareOp::Gt => ord == Ordering::Greater,
                                CompareOp::Ge => ord != Ordering::Less,
                                _ => unreachable!(),
                            }
                        }
                        (Value::String(sa), Value::String(sb)) => {
                            let ord = cmp_utf16(sa, sb);
                            match h.op {
                                CompareOp::Lt => ord == Ordering::Less,
                                CompareOp::Le => ord != Ordering::Greater,
                                CompareOp::Gt => ord == Ordering::Greater,
                                CompareOp::Ge => ord != Ordering::Less,
                                _ => unreachable!(),
                            }
                        }
                        _ => {
                            if strict_errors {
                                return Err(ErrorBailoutData {
                                    offending: self.doc_locator(rep_doc),
                                    reason: format!(
                                        "incompatible comparison in having on '{}'",
                                        h.alias
                                    ),
                                });
                            }
                            false
                        }
                    }
                }
            };
            if !pass {
                return Ok(false);
            }
        }
        Ok(true)
    }

    fn classify_sort_mode(&self, matched: &Roaring, field: &str) -> Result<SortMode, ()> {
        if field.starts_with("page.")
            && matched.intersects(&self.fields[self.f_page as usize].overflow_docs)
        {
            return Err(());
        }
        let fref = self.resolve_field(field);
        match fref {
            FieldRef::Page => {
                if matched.intersects(&self.fields[self.f_page as usize].overflow_docs) {
                    return Err(());
                }
                if matched.and_not(&self.page_field_absent).is_empty() {
                    Ok(SortMode::AllNull)
                } else {
                    Ok(SortMode::String)
                }
            }
            FieldRef::Tag | FieldRef::Ref => Ok(SortMode::String),
            FieldRef::Missing => Ok(SortMode::AllNull),
            FieldRef::Col(fid) => {
                let fi = &self.fields[fid as usize];
                if matched.intersects(&fi.overflow_docs) {
                    return Err(());
                }
                let non_scalar = fi
                    .exists
                    .and_not(&fi.str_docs)
                    .and_not(&fi.num_docs)
                    .and_not(&fi.bool_docs)
                    .and_not(&fi.overflow_docs);
                if matched.intersects(&non_scalar) {
                    return Err(());
                }
                let has_str = matched.intersects(&fi.str_docs);
                let has_num = matched.intersects(&fi.num_docs);
                let has_bool = matched.intersects(&fi.bool_docs);
                let kinds = u8::from(has_str) + u8::from(has_num) + u8::from(has_bool);
                if kinds > 1 {
                    return Err(());
                }
                if has_str {
                    Ok(SortMode::String)
                } else if has_num {
                    Ok(SortMode::Number)
                } else if has_bool {
                    Ok(SortMode::Bool)
                } else {
                    Ok(SortMode::AllNull)
                }
            }
        }
    }

    fn order_and_limit(
        &mut self,
        matched: &Roaring,
        order_by: &[OrderBySpec],
        limit: Option<usize>,
        offset: usize,
    ) -> Result<Vec<u32>, ()> {
        if matched.is_empty() {
            return Ok(Vec::new());
        }

        let mut primary_mode = SortMode::AllNull;
        for (i, spec) in order_by.iter().enumerate() {
            let mode = self.classify_sort_mode(matched, &spec.field)?;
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

    fn execute_join(&mut self, query: &JoinQuery) -> QueryResponse {
        let n = query.sources.len();
        if n == 0 {
            return QueryResponse::JoinPairs {
                total_matched: 0,
                tuples: Vec::new(),
                overflow_candidates: Vec::new(),
            };
        }
        for edge in &query.edges {
            if edge.left_source >= n || edge.right_source >= n {
                return QueryResponse::JoinPairs {
                    total_matched: 0,
                    tuples: Vec::new(),
                    overflow_candidates: Vec::new(),
                };
            }
        }

        let mut source_all = Vec::with_capacity(n);
        let mut source_pred_ov = Vec::with_capacity(n);
        for src in &query.sources {
            let res = match self.eval_pred(&src.pred, &self.live_docs.clone(), false) {
                Ok(r) => r,
                Err(bail) => {
                    return QueryResponse::ErrorBailout {
                        offending: bail.offending,
                        reason: bail.reason,
                    };
                }
            };
            let res_ov = res.all_overflow();
            let all = res.confirmed.or(&res_ov);
            if all.is_empty() {
                return QueryResponse::JoinPairs {
                    total_matched: 0,
                    tuples: Vec::new(),
                    overflow_candidates: Vec::new(),
                };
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
                    return QueryResponse::JoinPairs {
                        total_matched: 0,
                        tuples: Vec::new(),
                        overflow_candidates: Vec::new(),
                    };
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

        if (!query.order_by.is_empty() && !overflow_rows.is_empty())
            || (query.offset > 0
                && !overflow_rows.is_empty()
                && confirmed_rows.len() < query.offset.saturating_add(query.limit.unwrap_or(1)))
        {
            return QueryResponse::OverflowBailout {
                docs: self.collect_unique_join_locators(&confirmed_rows, &overflow_rows, n),
            };
        }

        if !query.order_by.is_empty()
            && !confirmed_rows.is_empty()
            && self
                .sort_join_rows(&mut confirmed_rows, &query.sources, &query.order_by)
                .is_err()
        {
            return QueryResponse::OverflowBailout {
                docs: self.collect_unique_join_locators(&confirmed_rows, &overflow_rows, n),
            };
        }

        let total_matched = confirmed_rows.len() as u32;
        let sliced = slice_vec(confirmed_rows, query.offset, query.limit);

        let tuples = sliced
            .into_iter()
            .map(|r| (0..n).map(|i| self.doc_locator(r.docs.get(i))).collect())
            .collect();
        let overflow_candidates = overflow_rows
            .into_iter()
            .map(|r| (0..n).map(|i| self.doc_locator(r.docs.get(i))).collect())
            .collect();

        QueryResponse::JoinPairs {
            total_matched,
            tuples,
            overflow_candidates,
        }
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

    fn join_step(
        &mut self,
        rows: &[JoinRow],
        edge: &JoinEdge,
        next_s: usize,
        next_all: &Roaring,
        next_pred_ov: &Roaring,
    ) -> Vec<JoinRow> {
        let (placed_s, placed_field, next_field, effective_mode) = if edge.right_source == next_s {
            (
                edge.left_source,
                edge.left_field.as_str(),
                edge.right_field.as_str(),
                edge.mode,
            )
        } else {
            let flipped = match edge.mode {
                JoinMode::Eq => JoinMode::Eq,
                JoinMode::LeftIncludesRight => JoinMode::RightIncludesLeft,
                JoinMode::RightIncludesLeft => JoinMode::LeftIncludesRight,
                JoinMode::LeftPrefixRight => {
                    return self.join_prefix_from_full_side(
                        rows,
                        edge.left_source,
                        &edge.left_field,
                        next_s,
                        &edge.right_field,
                        next_all,
                        next_pred_ov,
                    );
                }
            };
            (
                edge.right_source,
                edge.right_field.as_str(),
                edge.left_field.as_str(),
                flipped,
            )
        };

        match effective_mode {
            JoinMode::Eq => self.join_eq_step(
                rows,
                placed_s,
                placed_field,
                next_s,
                next_field,
                next_all,
                next_pred_ov,
            ),
            JoinMode::LeftIncludesRight => self.join_includes_step(
                rows,
                placed_s,
                placed_field,
                next_s,
                next_field,
                next_all,
                next_pred_ov,
                true,
            ),
            JoinMode::RightIncludesLeft => self.join_includes_step(
                rows,
                placed_s,
                placed_field,
                next_s,
                next_field,
                next_all,
                next_pred_ov,
                false,
            ),
            JoinMode::LeftPrefixRight => self.join_prefix_from_prefix_side(
                rows,
                placed_s,
                placed_field,
                next_s,
                next_field,
                next_all,
                next_pred_ov,
            ),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn join_eq_step(
        &self,
        rows: &[JoinRow],
        placed_s: usize,
        placed_field: &str,
        next_s: usize,
        next_field: &str,
        next_all: &Roaring,
        next_pred_ov: &Roaring,
    ) -> Vec<JoinRow> {
        let p_fref = self.resolve_field(placed_field);
        let n_fref = self.resolve_field(next_field);

        let p_ov_bm = self
            .field_index_for_ref(p_fref)
            .map(|fi| fi.overflow_docs.clone())
            .unwrap_or_default();
        let n_ov_bm = self
            .field_index_for_ref(n_fref)
            .map(|fi| next_all.and(&fi.overflow_docs))
            .unwrap_or_default();

        let next_normal = next_all.and_not(&n_ov_bm);
        let mut out = Vec::new();
        let mut normal_rows = Vec::with_capacity(rows.len());

        // Conservative overflow emissions for docs overflowing on either join field.
        let next_all_vec = if rows.iter().any(|r| p_ov_bm.contains(r.docs.get(placed_s))) {
            Some(next_all.to_vec())
        } else {
            None
        };
        let n_ov_vec = if !n_ov_bm.is_empty() {
            Some(n_ov_bm.to_vec())
        } else {
            None
        };

        for (idx, row) in rows.iter().enumerate() {
            let dp = row.docs.get(placed_s);
            if p_ov_bm.contains(dp) {
                if let Some(ref all_n) = next_all_vec {
                    for &dn in all_n {
                        let mut nr = row.clone();
                        nr.docs.set(next_s, dn);
                        nr.overflow = true;
                        out.push(nr);
                    }
                }
            } else {
                if let Some(ref ov_n) = n_ov_vec {
                    for &dn in ov_n {
                        let mut nr = row.clone();
                        nr.docs.set(next_s, dn);
                        nr.overflow = true;
                        out.push(nr);
                    }
                }
                normal_rows.push(idx);
            }
        }

        if normal_rows.is_empty() || next_normal.is_empty() {
            return out;
        }

        let n_indexed = self
            .field_index_for_ref(n_fref)
            .is_some_and(|fi| !fi.is_demoted_forward_only() && !matches!(n_fref, FieldRef::Ref));
        let p_indexed = self
            .field_index_for_ref(p_fref)
            .is_some_and(|fi| !fi.is_demoted_forward_only() && !matches!(p_fref, FieldRef::Ref));

        let use_hash = !n_indexed && !p_indexed
            || (normal_rows.len() > HASH_JOIN_THRESHOLD
                && next_normal.len() as usize > HASH_JOIN_THRESHOLD);

        if !use_hash && normal_rows.len() <= next_normal.len() as usize && n_indexed {
            let n_fi = self.field_index_for_ref(n_fref).unwrap();
            let mut next_str_mask = next_normal.and(&n_fi.str_docs);
            if matches!(n_fref, FieldRef::Page) {
                next_str_mask = next_str_mask.and_not(&self.page_field_absent);
            }
            let mut cache: FxHashMap<JoinKey, Vec<u32>> = FxHashMap::default();
            for &r_idx in &normal_rows {
                let row = &rows[r_idx];
                let dp = row.docs.get(placed_s);
                let Some(key) = self.doc_join_key(dp, p_fref) else {
                    continue;
                };
                let matches = cache.entry(key).or_insert_with_key(|k| {
                    let bm = match k {
                        JoinKey::Sym(sym) => n_fi
                            .get_str_posting(*sym)
                            .map(|p| p.and_roaring(&next_str_mask))
                            .unwrap_or_default(),
                        JoinKey::OwnedStr(s) => self
                            .pool
                            .lookup(s)
                            .and_then(|sym| n_fi.get_str_posting(sym))
                            .map(|p| p.and_roaring(&next_str_mask))
                            .unwrap_or_default(),
                        JoinKey::Num(bits) => {
                            let f = f64::from_bits(
                                *bits
                                    ^ if (*bits >> 63) != 0 {
                                        1u64 << 63
                                    } else {
                                        !0u64
                                    },
                            );
                            n_fi.get_num_bitmap(f)
                                .map(|b| b.and(&next_normal))
                                .unwrap_or_default()
                        }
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
                    let mut nr = row.clone();
                    nr.docs.set(next_s, dn);
                    nr.overflow |= next_pred_ov.contains(dn);
                    out.push(nr);
                }
            }
            return out;
        }

        // Hash join (interned-u32 SymId fast path when possible, general JoinKey otherwise):
        // build on the smaller side and probe from the larger side.
        let normalize_key = |k: JoinKey| -> JoinKey {
            match k {
                JoinKey::OwnedStr(s) => match self.pool.lookup(&s) {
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
                if let Some(k) = self.doc_join_key(dn, n_fref) {
                    map.entry(normalize_key(k)).or_default().push(dn);
                }
                true
            });
            for &r_idx in &normal_rows {
                let row = &rows[r_idx];
                let dp = row.docs.get(placed_s);
                if let Some(k) = self.doc_join_key(dp, p_fref) {
                    if let Some(matches) = map.get(&normalize_key(k)) {
                        for &dn in matches {
                            let mut nr = row.clone();
                            nr.docs.set(next_s, dn);
                            nr.overflow |= next_pred_ov.contains(dn);
                            out.push(nr);
                        }
                    }
                }
            }
        } else {
            let mut map: FxHashMap<JoinKey, Vec<usize>> =
                FxHashMap::with_capacity_and_hasher(normal_rows.len(), Default::default());
            for &r_idx in &normal_rows {
                let dp = rows[r_idx].docs.get(placed_s);
                if let Some(k) = self.doc_join_key(dp, p_fref) {
                    map.entry(normalize_key(k)).or_default().push(r_idx);
                }
            }
            next_normal.for_each(|dn| {
                if let Some(k) = self.doc_join_key(dn, n_fref) {
                    if let Some(l_indices) = map.get(&normalize_key(k)) {
                        let dn_ov = next_pred_ov.contains(dn);
                        for &r_idx in l_indices {
                            let mut nr = rows[r_idx].clone();
                            nr.docs.set(next_s, dn);
                            nr.overflow |= dn_ov;
                            out.push(nr);
                        }
                    }
                }
                true
            });
        }

        out
    }

    #[allow(clippy::too_many_arguments)]
    fn join_includes_step(
        &self,
        rows: &[JoinRow],
        placed_s: usize,
        placed_field: &str,
        next_s: usize,
        next_field: &str,
        next_all: &Roaring,
        next_pred_ov: &Roaring,
        placed_is_arr: bool,
    ) -> Vec<JoinRow> {
        let p_fref = self.resolve_field(placed_field);
        let n_fref = self.resolve_field(next_field);
        let (arr_fref, val_fref) = if placed_is_arr {
            (p_fref, n_fref)
        } else {
            (n_fref, p_fref)
        };
        let FieldRef::Col(arr_fid) = arr_fref else {
            return Vec::new();
        };
        let arr_fi = &self.fields[arr_fid as usize];
        let val_ov_bm = self
            .field_index_for_ref(val_fref)
            .map(|fi| fi.overflow_docs.clone())
            .unwrap_or_default();

        let mut out = Vec::new();
        let mut syms_buf = Vec::new();

        if placed_is_arr {
            // `placed` holds arrays, `next` holds scalar values.
            let next_all_vec = if rows
                .iter()
                .any(|r| arr_fi.overflow_docs.contains(r.docs.get(placed_s)))
            {
                Some(next_all.to_vec())
            } else {
                None
            };
            let n_ov_next = next_all.and(&val_ov_bm);
            let n_ov_vec = if !n_ov_next.is_empty() {
                Some(n_ov_next.to_vec())
            } else {
                None
            };
            let mut next_str_cands = match self.field_index_for_ref(val_fref) {
                Some(vfi) => next_all.and(&vfi.str_docs),
                None if matches!(val_fref, FieldRef::Ref) => next_all.clone(),
                None => Roaring::new(),
            };
            if matches!(val_fref, FieldRef::Page) {
                next_str_cands = next_str_cands.and_not(&self.page_field_absent);
            }

            let v_indexed = self.field_index_for_ref(val_fref).is_some_and(|fi| {
                !fi.is_demoted_forward_only() && !matches!(val_fref, FieldRef::Ref)
            });

            let val_map: Option<FxHashMap<u32, Vec<u32>>> =
                if !v_indexed && !next_str_cands.is_empty() {
                    let mut m: FxHashMap<u32, Vec<u32>> = FxHashMap::default();
                    next_str_cands.for_each(|dn| {
                        if let Some(s) = self.doc_scalar(dn, val_fref).as_str() {
                            if let Some(sym) = self.pool.lookup(s) {
                                m.entry(sym).or_default().push(dn);
                            }
                        }
                        true
                    });
                    Some(m)
                } else {
                    None
                };

            for row in rows {
                let dp = row.docs.get(placed_s);
                if arr_fi.overflow_docs.contains(dp) {
                    if let Some(ref all_n) = next_all_vec {
                        for &dn in all_n {
                            let mut nr = row.clone();
                            nr.docs.set(next_s, dn);
                            nr.overflow = true;
                            out.push(nr);
                        }
                    }
                    continue;
                }
                if !arr_fi.exists.contains(dp)
                    || arr_fi.str_docs.contains(dp)
                    || arr_fi.num_docs.contains(dp)
                    || arr_fi.bool_docs.contains(dp)
                {
                    continue;
                }
                self.doc_arr_syms(dp, arr_fid, &mut syms_buf);
                if syms_buf.is_empty() {
                    continue;
                }
                if let Some(ref ov_n) = n_ov_vec {
                    for &dn in ov_n {
                        let mut nr = row.clone();
                        nr.docs.set(next_s, dn);
                        nr.overflow = true;
                        out.push(nr);
                    }
                }
                if v_indexed {
                    let vfi = self.field_index_for_ref(val_fref).unwrap();
                    let mut matched_n = Roaring::new();
                    for &sym in &syms_buf {
                        if let Some(posting) = vfi.get_str_posting(sym) {
                            posting.and_roaring_into(&next_str_cands, &mut matched_n);
                        }
                    }
                    matched_n.for_each(|dn| {
                        let mut nr = row.clone();
                        nr.docs.set(next_s, dn);
                        nr.overflow |= next_pred_ov.contains(dn);
                        out.push(nr);
                        true
                    });
                } else if let Some(ref vm) = val_map {
                    let mut seen_n = Roaring::new();
                    for &sym in &syms_buf {
                        if let Some(dns) = vm.get(&sym) {
                            for &dn in dns {
                                if seen_n.insert(dn) {
                                    let mut nr = row.clone();
                                    nr.docs.set(next_s, dn);
                                    nr.overflow |= next_pred_ov.contains(dn);
                                    out.push(nr);
                                }
                            }
                        }
                    }
                }
            }
        } else {
            // `placed` holds scalar values, `next` holds arrays.
            let n_arr_ov = next_all.and(&arr_fi.overflow_docs);
            let n_arr_ov_vec = if !n_arr_ov.is_empty() {
                Some(n_arr_ov.to_vec())
            } else {
                None
            };
            let n_non_empty_arr = next_all
                .and(&arr_fi.exists)
                .and_not(&arr_fi.str_docs)
                .and_not(&arr_fi.num_docs)
                .and_not(&arr_fi.bool_docs)
                .and_not(&arr_fi.overflow_docs);

            let arr_map: Option<FxHashMap<u32, Vec<u32>>> =
                if arr_fi.is_demoted_forward_only() && !n_non_empty_arr.is_empty() {
                    let mut m: FxHashMap<u32, Vec<u32>> = FxHashMap::default();
                    n_non_empty_arr.for_each(|dn| {
                        self.doc_arr_syms(dn, arr_fid, &mut syms_buf);
                        for &sym in &syms_buf {
                            m.entry(sym).or_default().push(dn);
                        }
                        true
                    });
                    Some(m)
                } else {
                    None
                };

            let next_all_vec = if rows
                .iter()
                .any(|r| val_ov_bm.contains(r.docs.get(placed_s)))
            {
                Some(
                    next_all
                        .and(&arr_fi.exists)
                        .and_not(&arr_fi.str_docs)
                        .and_not(&arr_fi.num_docs)
                        .and_not(&arr_fi.bool_docs)
                        .to_vec(),
                )
            } else {
                None
            };

            let mut cache: FxHashMap<u32, Vec<u32>> = FxHashMap::default();
            for row in rows {
                let dp = row.docs.get(placed_s);
                if val_ov_bm.contains(dp) {
                    if let Some(ref all_arr_n) = next_all_vec {
                        for &dn in all_arr_n {
                            // Empty arrays don't contain anything, overflow or non-empty arrays might.
                            if arr_fi.overflow_docs.contains(dn)
                                || self.has_any_arr_elems(dn, arr_fid)
                            {
                                let mut nr = row.clone();
                                nr.docs.set(next_s, dn);
                                nr.overflow = true;
                                out.push(nr);
                            }
                        }
                    }
                    continue;
                }
                if let Some(ref ov_n) = n_arr_ov_vec {
                    for &dn in ov_n {
                        let mut nr = row.clone();
                        nr.docs.set(next_s, dn);
                        nr.overflow = true;
                        out.push(nr);
                    }
                }
                let sym_opt = match self.doc_scalar(dp, val_fref) {
                    ScalarVal::Str(s) => self.pool.lookup(s),
                    ScalarVal::OwnedStr(s) => self.pool.lookup(&s),
                    _ => None,
                };
                let Some(sym) = sym_opt else {
                    continue;
                };
                if let Some(ref am) = arr_map {
                    if let Some(dns) = am.get(&sym) {
                        for &dn in dns {
                            let mut nr = row.clone();
                            nr.docs.set(next_s, dn);
                            nr.overflow |= next_pred_ov.contains(dn);
                            out.push(nr);
                        }
                    }
                } else {
                    let dns = cache.entry(sym).or_insert_with(|| {
                        arr_fi
                            .get_str_posting(sym)
                            .map(|p| p.and_roaring(&n_non_empty_arr).to_vec())
                            .unwrap_or_default()
                    });
                    for &dn in dns.iter() {
                        let mut nr = row.clone();
                        nr.docs.set(next_s, dn);
                        nr.overflow |= next_pred_ov.contains(dn);
                        out.push(nr);
                    }
                }
            }
        }

        out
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

    /// `placed` is the full-string side (`left`), `next` is the prefix side (`right`).
    #[allow(clippy::too_many_arguments)]
    fn join_prefix_from_prefix_side(
        &self,
        rows: &[JoinRow],
        placed_s: usize,
        placed_field: &str,
        next_s: usize,
        next_field: &str,
        next_all: &Roaring,
        next_pred_ov: &Roaring,
    ) -> Vec<JoinRow> {
        let l_fref = self.resolve_field(placed_field);
        let r_fref = self.resolve_field(next_field);
        let l_ov_bm = self
            .field_index_for_ref(l_fref)
            .map(|fi| fi.overflow_docs.clone())
            .unwrap_or_default();
        let r_ov_bm = self
            .field_index_for_ref(r_fref)
            .map(|fi| next_all.and(&fi.overflow_docs))
            .unwrap_or_default();
        let mut r_str_cands = match self.field_index_for_ref(r_fref) {
            Some(rfi) => next_all.and(&rfi.str_docs),
            None if matches!(r_fref, FieldRef::Ref) => next_all.clone(),
            None => Roaring::new(),
        };
        if matches!(r_fref, FieldRef::Page) {
            r_str_cands = r_str_cands.and_not(&self.page_field_absent);
        }

        let mut right_items: Vec<(u32, String)> = Vec::new();
        r_str_cands.for_each(|dn| {
            if let Some(s) = self.doc_scalar(dn, r_fref).as_str() {
                right_items.push((dn, s.to_string()));
            }
            true
        });

        let mut out = Vec::new();
        let next_all_vec = if rows.iter().any(|r| l_ov_bm.contains(r.docs.get(placed_s))) {
            Some(next_all.to_vec())
        } else {
            None
        };
        let r_ov_vec = if !r_ov_bm.is_empty() {
            Some(r_ov_bm.to_vec())
        } else {
            None
        };

        for row in rows {
            let dl = row.docs.get(placed_s);
            if l_ov_bm.contains(dl) {
                if let Some(ref all_n) = next_all_vec {
                    for &dn in all_n {
                        let mut nr = row.clone();
                        nr.docs.set(next_s, dn);
                        nr.overflow = true;
                        out.push(nr);
                    }
                }
                continue;
            }
            let Some(ls) = self.doc_scalar(dl, l_fref).as_str().map(str::to_string) else {
                continue;
            };
            if let Some(ref ov_n) = r_ov_vec {
                for &dn in ov_n {
                    let mut nr = row.clone();
                    nr.docs.set(next_s, dn);
                    nr.overflow = true;
                    out.push(nr);
                }
            }
            for (dn, rs) in &right_items {
                if ls.starts_with(rs) {
                    let mut nr = row.clone();
                    nr.docs.set(next_s, *dn);
                    nr.overflow |= next_pred_ov.contains(*dn);
                    out.push(nr);
                }
            }
        }
        out
    }

    /// `placed` is the prefix side (`right`), `next` is the full-string side (`left`).
    #[allow(clippy::too_many_arguments)]
    fn join_prefix_from_full_side(
        &mut self,
        rows: &[JoinRow],
        left_s: usize,
        left_field: &str,
        right_s: usize,
        right_field: &str,
        left_all: &Roaring,
        left_pred_ov: &Roaring,
    ) -> Vec<JoinRow> {
        let l_fref = self.resolve_field(left_field);
        let r_fref = self.resolve_field(right_field);
        let l_ov_bm = self
            .field_index_for_ref(l_fref)
            .map(|fi| left_all.and(&fi.overflow_docs))
            .unwrap_or_default();
        let r_ov_bm = self
            .field_index_for_ref(r_fref)
            .map(|fi| fi.overflow_docs.clone())
            .unwrap_or_default();

        let mut left_str_cands = match self.field_index_for_ref(l_fref) {
            Some(lfi) => left_all.and(&lfi.str_docs),
            None if matches!(l_fref, FieldRef::Ref) => left_all.clone(),
            None => Roaring::new(),
        };
        if matches!(l_fref, FieldRef::Page) {
            left_str_cands = left_str_cands.and_not(&self.page_field_absent);
        }

        let mut out = Vec::new();
        let left_all_vec = if rows.iter().any(|r| r_ov_bm.contains(r.docs.get(right_s))) {
            Some(left_all.to_vec())
        } else {
            None
        };
        let l_ov_vec = if !l_ov_bm.is_empty() {
            Some(l_ov_bm.to_vec())
        } else {
            None
        };

        let mut prefix_cache: FxHashMap<String, Vec<u32>> = FxHashMap::default();
        for row in rows {
            let dr = row.docs.get(right_s);
            if r_ov_bm.contains(dr) {
                if let Some(ref all_l) = left_all_vec {
                    for &dl in all_l {
                        let mut nr = row.clone();
                        nr.docs.set(left_s, dl);
                        nr.overflow = true;
                        out.push(nr);
                    }
                }
                continue;
            }
            let Some(rs) = self.doc_scalar(dr, r_fref).as_str().map(str::to_string) else {
                continue;
            };
            if let Some(ref ov_l) = l_ov_vec {
                for &dl in ov_l {
                    let mut nr = row.clone();
                    nr.docs.set(left_s, dl);
                    nr.overflow = true;
                    out.push(nr);
                }
            }
            if !prefix_cache.contains_key(&rs) {
                let bm = self.match_str_prefix(l_fref, &left_str_cands, &rs);
                prefix_cache.insert(rs.clone(), bm.to_vec());
            }
            for &dl in &prefix_cache[&rs] {
                let mut nr = row.clone();
                nr.docs.set(left_s, dl);
                nr.overflow |= left_pred_ov.contains(dl);
                out.push(nr);
            }
        }

        out
    }

    fn sort_join_rows(
        &self,
        rows: &mut [JoinRow],
        sources: &[crate::plan::JoinSource],
        order_by: &[OrderBySpec],
    ) -> Result<(), ()> {
        let mut resolved: Vec<(usize, FieldRef, bool, bool)> = Vec::with_capacity(order_by.len());
        for spec in order_by {
            let (src_idx, field) = sources
                .iter()
                .enumerate()
                .find_map(|(i, s)| {
                    spec.field
                        .strip_prefix(&s.alias)
                        .and_then(|rest| rest.strip_prefix('.'))
                        .map(|f| (i, f))
                })
                .ok_or(())?;
            let fref = self.resolve_field(field);
            if self.field_index_for_ref(fref).is_some() {
                let mut src_bm = Roaring::new();
                for r in rows.iter() {
                    src_bm.insert(r.docs.get(src_idx));
                }
                self.classify_sort_mode(&src_bm, field)?;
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
        Ok(())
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

fn take_bitmap_slice(bm: &Roaring, offset: usize, limit: Option<usize>) -> Vec<u32> {
    if bm.is_empty() || offset >= bm.len() as usize {
        return Vec::new();
    }
    let cap = limit
        .map(|l| l.min((bm.len() as usize).saturating_sub(offset)))
        .unwrap_or_else(|| (bm.len() as usize).saturating_sub(offset));
    if cap == 0 {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(cap);
    let mut skipped = 0usize;
    bm.for_each(|id| {
        if skipped < offset {
            skipped += 1;
            return true;
        }
        out.push(id);
        out.len() < cap
    });
    out
}
