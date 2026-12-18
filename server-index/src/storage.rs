use crate::plan::{unexpected, Parsed};
use crate::roaring::Roaring;
use crate::snapshot::{SectionDesc, DOC_CHUNK_SIZE, SEC_META_POOL, SEC_TAGS_LIVEDOCS};
use crate::strings::{cmp_utf16, StringPool};
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{de, Deserialize, Deserializer, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub(crate) const VAL_FALSE: u8 = 1;
pub(crate) const VAL_TRUE: u8 = 2;
pub(crate) const VAL_STR: u8 = 3;
pub(crate) const VAL_I32: u8 = 4;
pub(crate) const VAL_F64: u8 = 5;
pub(crate) const VAL_OVERFLOW: u8 = 6;
pub(crate) const VAL_EMPTY_ARR: u8 = 7;

pub(crate) const REF_IS_PAGE: u32 = u32::MAX;
pub(crate) const REF_CUSTOM: u32 = u32::MAX - 1;
pub(crate) const TAG_IS_ROOT: u16 = u16::MAX;
pub(crate) const COLD_INLINE_MAX: usize = 256;

/// Capacity for a forward column about to hold `len` entries: a 1/16
/// headroom (at least 1,024 entries) so the first edits after a cold boot or a
/// compaction append without reallocating.
pub(crate) fn capacity_with_headroom(len: usize) -> usize {
    len + (len / 16).max(1024)
}

/// Appends to a large, long-lived column, growing it by 1/8 instead of
/// doubling. Wasm linear memory never shrinks: doubling a 12 MiB column on the
/// first edit after a cold boot would pin its old and new buffers (about
/// +17 MiB at 25k pages) for the rest of the session.
#[inline]
pub(crate) fn push_column<T>(column: &mut Vec<T>, value: T) {
    if column.len() == column.capacity() {
        column.reserve_exact((column.capacity() / 8).max(1024));
    }
    column.push(value);
}
pub(crate) const SCALAR_FID_MASK: u16 = 0x0FFF;
pub(crate) const SCALAR_TAG_SHIFT: u16 = 12;

#[inline]
pub(crate) fn pack_scalar_field_tag(fid: u16, tag: u8) -> u16 {
    assert!(
        fid <= SCALAR_FID_MASK,
        "field id {fid} exceeds 12-bit limit"
    );
    assert!(
        (VAL_FALSE..=VAL_EMPTY_ARR).contains(&tag),
        "scalar value tag {tag} out of range"
    );
    ((tag as u16) << SCALAR_TAG_SHIFT) | (fid & SCALAR_FID_MASK)
}

#[inline]
pub(crate) fn unpack_scalar_field_tag(packed: u16) -> (u16, u8) {
    (packed & SCALAR_FID_MASK, (packed >> SCALAR_TAG_SHIFT) as u8)
}

const MAX_USER_STR_BYTES: usize = 96;
const MAX_USER_ARR_LEN: usize = 64;
const MAX_NESTED_DEPTH: u8 = 3;
const DEMOTION_MIN_DOCS: usize = 2000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IndexEntry {
    pub object: Value,
    pub indexed_tags: Vec<String>,
}

/// One write to the index. Hosts persist and replay it as-is: the JSON form
/// (`{"op": "replace_page", ...}`) is the WAL record and the wire command.
/// Deserialized by hand (see `mutation` below): serde's derive for an
/// internally tagged enum costs about 8 KiB of gzipped Wasm.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Mutation {
    ReplacePage {
        page: String,
        entries: Vec<IndexEntry>,
    },
    UpsertPageObjects {
        page: String,
        entries: Vec<IndexEntry>,
    },
    ClearPage {
        page: String,
    },
    DeleteObject {
        page: String,
        tag: String,
        r#ref: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum MutationOp {
    ReplacePage,
    UpsertPageObjects,
    ClearPage,
    DeleteObject,
}

/// Moves each field out of `v`, so entries are never copied.
fn mutation(v: Value) -> Parsed<Mutation> {
    let mut o = match v {
        Value::Object(o) => o,
        other => {
            return Err(de::Error::invalid_type(
                unexpected(&other),
                &"internally tagged enum Mutation",
            ))
        }
    };
    let mut take = |name: &'static str| -> Parsed<Value> {
        o.remove(name).ok_or_else(|| de::Error::missing_field(name))
    };
    let op: MutationOp = serde_json::from_value(take("op")?)?;
    let page: String = serde_json::from_value(take("page")?)?;
    Ok(match op {
        MutationOp::ReplacePage => Mutation::ReplacePage {
            page,
            entries: serde_json::from_value(take("entries")?)?,
        },
        MutationOp::UpsertPageObjects => Mutation::UpsertPageObjects {
            page,
            entries: serde_json::from_value(take("entries")?)?,
        },
        MutationOp::ClearPage => Mutation::ClearPage { page },
        MutationOp::DeleteObject => Mutation::DeleteObject {
            page,
            tag: serde_json::from_value(take("tag")?)?,
            r#ref: serde_json::from_value(take("ref")?)?,
        },
    })
}

impl<'de> Deserialize<'de> for Mutation {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        mutation(Value::deserialize(d)?).map_err(de::Error::custom)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MutationResult {
    pub generation: u64,
    pub changed_tags: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DocLocator {
    pub doc_id: u32,
    pub page: String,
    pub tag: String,
    #[serde(rename = "ref")]
    pub r#ref: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndexStats {
    pub generation: u64,
    pub pages: usize,
    pub live_docs: u32,
    pub total_slots: usize,
    pub unique_strings: usize,
    pub fields: usize,
    pub bitmap_bytes: usize,
    pub forward_bytes: usize,
    pub string_bytes: usize,
    pub dead_scalar_slots: usize,
    pub dead_arr_slots: usize,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Debug)]
pub(crate) struct OrderedF64(pub(crate) u64);

impl OrderedF64 {
    pub(crate) fn from_f64(v: f64) -> Self {
        // Normalize -0.0 so IEEE negative zero compares and hashes equal to +0.0.
        let v = if v == 0.0 { 0.0 } else { v };
        let bits = v.to_bits();
        let mask = if (bits >> 63) != 0 { !0u64 } else { 1u64 << 63 };
        OrderedF64(bits ^ mask)
    }
}

pub fn clean_key<'a>(ref_str: &'a str, page: &str) -> &'a str {
    ref_str
        .strip_prefix(page)
        .and_then(|rest| rest.strip_prefix('@'))
        .unwrap_or(ref_str)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct FieldPolicy {
    builtin_exempt: BuiltinExempt,
    payload_only: PayloadOnly,
    monotonic_forward_only: Vec<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct BuiltinExempt {
    keys: Vec<String>,
    name_root_tags: Vec<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PayloadOnly {
    always: Vec<String>,
    engine_only: Vec<String>,
    prose_root_tags: Vec<String>,
    prose_fields: Vec<String>,
    relation_fields: Vec<String>,
}

/// The field policy shared with the TS query planner (`field_policy.json`).
fn field_policy() -> &'static FieldPolicy {
    static POLICY: std::sync::OnceLock<FieldPolicy> = std::sync::OnceLock::new();
    POLICY.get_or_init(|| {
        serde_json::from_str(include_str!("../field_policy.json"))
            .expect("field_policy.json is valid")
    })
}

fn contains(list: &[String], s: &str) -> bool {
    list.iter().any(|x| x == s)
}

pub(crate) fn is_builtin_exempt(root_tag: &str, key: &str) -> bool {
    let p = &field_policy().builtin_exempt;
    contains(&p.keys, key) || (key == "name" && contains(&p.name_root_tags, root_tag))
}

fn is_payload_only(root_tag: &str, key: &str) -> bool {
    let p = &field_policy().payload_only;
    contains(&p.always, key)
        || contains(&p.engine_only, key)
        || (contains(&p.prose_fields, key) && contains(&p.prose_root_tags, root_tag))
        || (contains(&p.relation_fields, key) && root_tag == "relation")
}

fn is_monotonic_forward_only(key: &str) -> bool {
    contains(&field_policy().monotonic_forward_only, key)
}

#[derive(Clone, Copy, Debug)]
pub enum PostingRef<'a> {
    Slice(&'a [u32]),
    Bitmap(&'a Roaring),
}

impl<'a> PostingRef<'a> {
    pub fn len(&self) -> u32 {
        match self {
            PostingRef::Slice(s) => s.len() as u32,
            PostingRef::Bitmap(b) => b.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        match self {
            PostingRef::Slice(s) => s.is_empty(),
            PostingRef::Bitmap(b) => b.is_empty(),
        }
    }

    pub fn contains(&self, id: u32) -> bool {
        match self {
            PostingRef::Slice(s) => s.binary_search(&id).is_ok(),
            PostingRef::Bitmap(b) => b.contains(id),
        }
    }

    pub fn for_each(&self, mut f: impl FnMut(u32) -> bool) {
        match self {
            PostingRef::Slice(s) => {
                for &id in *s {
                    if !f(id) {
                        break;
                    }
                }
            }
            PostingRef::Bitmap(b) => b.for_each(f),
        }
    }

    pub fn to_vec(&self) -> Vec<u32> {
        match self {
            PostingRef::Slice(s) => s.to_vec(),
            PostingRef::Bitmap(b) => b.to_vec(),
        }
    }

    pub fn to_roaring(&self) -> Roaring {
        match self {
            PostingRef::Slice(s) => Roaring::from_sorted_slice(s),
            PostingRef::Bitmap(b) => (*b).clone(),
        }
    }

    pub fn and_roaring(&self, other: &Roaring) -> Roaring {
        match self {
            PostingRef::Slice(s) => {
                if s.is_empty() || other.is_empty() {
                    return Roaring::new();
                }
                let mut out = Roaring::new();
                for &id in *s {
                    if other.contains(id) {
                        out.insert(id);
                    }
                }
                out
            }
            PostingRef::Bitmap(b) => b.and(other),
        }
    }

    pub fn or_into(&self, target: &mut Roaring) {
        match self {
            PostingRef::Slice(s) => {
                for &id in *s {
                    target.insert(id);
                }
            }
            PostingRef::Bitmap(b) => target.or_in_place(b),
        }
    }

    pub fn and_roaring_into(&self, other: &Roaring, out: &mut Roaring) {
        match self {
            PostingRef::Slice(s) => {
                if other.is_empty() {
                    return;
                }
                for &id in *s {
                    if other.contains(id) {
                        out.insert(id);
                    }
                }
            }
            PostingRef::Bitmap(b) => out.or_in_place(&b.and(other)),
        }
    }

    pub(crate) fn write_bytes(&self, out: &mut Vec<u8>) {
        match self {
            PostingRef::Slice(s) => Roaring::write_slice_bytes(s, out),
            PostingRef::Bitmap(b) => b.write_bytes(out),
        }
    }

    pub(crate) fn is_inline_eligible(&self) -> bool {
        match self {
            PostingRef::Slice(s) => s.len() <= COLD_INLINE_MAX,
            PostingRef::Bitmap(b) => (b.len() as usize) <= COLD_INLINE_MAX && b.chunks_all_array(),
        }
    }
}

#[derive(Default)]
pub struct FieldIndex {
    pub(crate) exists: Roaring,
    pub(crate) str_docs: Roaring,
    pub(crate) num_docs: Roaring,
    pub(crate) bool_docs: Roaring,
    pub(crate) overflow_docs: Roaring,
    pub(crate) bool_true: Roaring,
    pub(crate) bool_false: Roaring,
    pub(crate) cold_syms: Vec<u32>,
    pub(crate) cold_pos: Vec<u32>,
    pub(crate) cold_len: Vec<u16>,
    pub(crate) cold_doc_ids: Vec<u32>,
    pub(crate) cold_large: Vec<Roaring>,
    pub(crate) delta_str: FxHashMap<u32, Option<Roaring>>,
    pub(crate) str_unique_count: usize,
    pub(crate) nums: BTreeMap<OrderedF64, Roaring>,
    pub(crate) demoted_forward_only: bool,
    pub(crate) sorted_syms: Vec<u32>,
    pub(crate) sorted_dirty: bool,
}

impl FieldIndex {
    pub fn exists(&self) -> &Roaring {
        &self.exists
    }

    pub fn str_docs(&self) -> &Roaring {
        &self.str_docs
    }

    pub fn num_docs(&self) -> &Roaring {
        &self.num_docs
    }

    pub fn bool_docs(&self) -> &Roaring {
        &self.bool_docs
    }

    pub fn overflow_docs(&self) -> &Roaring {
        &self.overflow_docs
    }

    pub fn bool_true(&self) -> &Roaring {
        &self.bool_true
    }

    pub fn bool_false(&self) -> &Roaring {
        &self.bool_false
    }

    pub fn is_demoted_forward_only(&self) -> bool {
        self.demoted_forward_only
    }

    pub fn cold_str_len(&self) -> usize {
        self.cold_syms.len()
    }

    pub fn delta_str_len(&self) -> usize {
        self.delta_str.len()
    }

    #[inline]
    pub(crate) fn cold_posting_from<'a>(
        cold_pos: &'a [u32],
        cold_len: &'a [u16],
        cold_doc_ids: &'a [u32],
        cold_large: &'a [Roaring],
        idx: usize,
    ) -> PostingRef<'a> {
        let len = cold_len[idx];
        let pos = cold_pos[idx] as usize;
        if len == u16::MAX {
            PostingRef::Bitmap(&cold_large[pos])
        } else {
            PostingRef::Slice(&cold_doc_ids[pos..pos + len as usize])
        }
    }

    #[inline]
    pub(crate) fn cold_posting_at(&self, idx: usize) -> PostingRef<'_> {
        Self::cold_posting_from(
            &self.cold_pos,
            &self.cold_len,
            &self.cold_doc_ids,
            &self.cold_large,
            idx,
        )
    }

    pub fn get_str_posting(&self, sym: u32) -> Option<PostingRef<'_>> {
        if let Some(overlay) = self.delta_str.get(&sym) {
            return overlay.as_ref().map(PostingRef::Bitmap);
        }
        self.cold_syms
            .binary_search(&sym)
            .ok()
            .map(|idx| self.cold_posting_at(idx))
    }

    pub fn has_str_postings(&self) -> bool {
        self.str_unique_count > 0
    }

    pub fn get_num_bitmap(&self, val: f64) -> Option<&Roaring> {
        self.nums.get(&OrderedF64::from_f64(val))
    }

    pub fn has_num_postings(&self) -> bool {
        !self.nums.is_empty()
    }

    pub(crate) fn insert_str(&mut self, sym: u32, doc_id: u32) {
        self.exists.insert(doc_id);
        if self.demoted_forward_only {
            return;
        }
        match self.delta_str.entry(sym) {
            std::collections::hash_map::Entry::Occupied(mut occ) => match occ.get_mut() {
                Some(bm) => {
                    bm.insert(doc_id);
                }
                slot @ None => {
                    let mut bm = Roaring::new();
                    bm.insert(doc_id);
                    *slot = Some(bm);
                    self.str_unique_count += 1;
                    self.sorted_dirty = true;
                }
            },
            std::collections::hash_map::Entry::Vacant(vac) => {
                if let Ok(idx) = self.cold_syms.binary_search(&sym) {
                    let posting = Self::cold_posting_from(
                        &self.cold_pos,
                        &self.cold_len,
                        &self.cold_doc_ids,
                        &self.cold_large,
                        idx,
                    );
                    if !posting.contains(doc_id) {
                        let mut bm = posting.to_roaring();
                        bm.insert(doc_id);
                        vac.insert(Some(bm));
                    }
                } else {
                    let mut bm = Roaring::new();
                    bm.insert(doc_id);
                    vac.insert(Some(bm));
                    self.str_unique_count += 1;
                    self.sorted_dirty = true;
                }
            }
        }
    }

    pub(crate) fn remove_str(&mut self, sym: u32, doc_id: u32) {
        let in_cold = self.cold_syms.binary_search(&sym).ok();
        match self.delta_str.entry(sym) {
            std::collections::hash_map::Entry::Occupied(mut occ) => {
                if let Some(bm) = occ.get_mut() {
                    bm.remove(doc_id);
                    if bm.is_empty() {
                        if in_cold.is_some() {
                            *occ.get_mut() = None;
                        } else {
                            occ.remove();
                        }
                        self.str_unique_count -= 1;
                        self.sorted_dirty = true;
                    }
                }
            }
            std::collections::hash_map::Entry::Vacant(vac) => {
                if let Some(idx) = in_cold {
                    let posting = Self::cold_posting_from(
                        &self.cold_pos,
                        &self.cold_len,
                        &self.cold_doc_ids,
                        &self.cold_large,
                        idx,
                    );
                    if posting.contains(doc_id) {
                        if posting.len() == 1 {
                            vac.insert(None);
                            self.str_unique_count -= 1;
                            self.sorted_dirty = true;
                        } else {
                            let mut bm = posting.to_roaring();
                            bm.remove(doc_id);
                            vac.insert(Some(bm));
                        }
                    }
                }
            }
        }
    }

    pub(crate) fn merge_delta_to_cold(&mut self) {
        if self.delta_str.is_empty() {
            return;
        }
        let delta_map = std::mem::take(&mut self.delta_str);
        let mut delta_sorted: Vec<(u32, Option<Roaring>)> = delta_map.into_iter().collect();
        delta_sorted.sort_unstable_by_key(|&(sym, _)| sym);

        let old_syms = std::mem::take(&mut self.cold_syms);
        let old_pos = std::mem::take(&mut self.cold_pos);
        let old_len = std::mem::take(&mut self.cold_len);
        let old_doc_ids = std::mem::take(&mut self.cold_doc_ids);
        let mut old_large = std::mem::take(&mut self.cold_large);

        let mut new_syms = Vec::with_capacity(self.str_unique_count);
        let mut new_pos = Vec::with_capacity(self.str_unique_count);
        let mut new_len = Vec::with_capacity(self.str_unique_count);
        let mut new_doc_ids = Vec::with_capacity(old_doc_ids.len());
        let mut new_large = Vec::with_capacity(old_large.len());

        let push_cold = |idx: usize,
                         new_syms: &mut Vec<u32>,
                         new_pos: &mut Vec<u32>,
                         new_len: &mut Vec<u16>,
                         new_doc_ids: &mut Vec<u32>,
                         new_large: &mut Vec<Roaring>,
                         old_large: &mut Vec<Roaring>| {
            let sym = old_syms[idx];
            let l = old_len[idx];
            let p = old_pos[idx] as usize;
            if l == u16::MAX {
                let bm = std::mem::take(&mut old_large[p]);
                if !bm.is_empty() {
                    new_syms.push(sym);
                    new_pos.push(new_large.len() as u32);
                    new_len.push(u16::MAX);
                    new_large.push(bm);
                }
            } else if l > 0 {
                let slice = &old_doc_ids[p..p + l as usize];
                new_syms.push(sym);
                new_pos.push(new_doc_ids.len() as u32);
                new_len.push(l);
                new_doc_ids.extend_from_slice(slice);
            }
        };

        let push_roaring = |sym: u32,
                            bm: Roaring,
                            new_syms: &mut Vec<u32>,
                            new_pos: &mut Vec<u32>,
                            new_len: &mut Vec<u16>,
                            new_doc_ids: &mut Vec<u32>,
                            new_large: &mut Vec<Roaring>| {
            if bm.is_empty() {
                return;
            }
            let len = bm.len() as usize;
            new_syms.push(sym);
            if len <= COLD_INLINE_MAX {
                new_pos.push(new_doc_ids.len() as u32);
                new_len.push(len as u16);
                bm.for_each(|id| {
                    new_doc_ids.push(id);
                    true
                });
            } else {
                new_pos.push(new_large.len() as u32);
                new_len.push(u16::MAX);
                new_large.push(bm);
            }
        };

        let mut ci = 0usize;
        let mut di = 0usize;
        while ci < old_syms.len() && di < delta_sorted.len() {
            let cs = old_syms[ci];
            let ds = delta_sorted[di].0;
            if cs < ds {
                push_cold(
                    ci,
                    &mut new_syms,
                    &mut new_pos,
                    &mut new_len,
                    &mut new_doc_ids,
                    &mut new_large,
                    &mut old_large,
                );
                ci += 1;
            } else if cs == ds {
                ci += 1;
                if let Some(bm) = delta_sorted[di].1.take() {
                    push_roaring(
                        ds,
                        bm,
                        &mut new_syms,
                        &mut new_pos,
                        &mut new_len,
                        &mut new_doc_ids,
                        &mut new_large,
                    );
                }
                di += 1;
            } else {
                if let Some(bm) = delta_sorted[di].1.take() {
                    push_roaring(
                        ds,
                        bm,
                        &mut new_syms,
                        &mut new_pos,
                        &mut new_len,
                        &mut new_doc_ids,
                        &mut new_large,
                    );
                }
                di += 1;
            }
        }
        while ci < old_syms.len() {
            push_cold(
                ci,
                &mut new_syms,
                &mut new_pos,
                &mut new_len,
                &mut new_doc_ids,
                &mut new_large,
                &mut old_large,
            );
            ci += 1;
        }
        while di < delta_sorted.len() {
            let ds = delta_sorted[di].0;
            if let Some(bm) = delta_sorted[di].1.take() {
                push_roaring(
                    ds,
                    bm,
                    &mut new_syms,
                    &mut new_pos,
                    &mut new_len,
                    &mut new_doc_ids,
                    &mut new_large,
                );
            }
            di += 1;
        }

        new_syms.shrink_to_fit();
        new_pos.shrink_to_fit();
        new_len.shrink_to_fit();
        new_doc_ids.shrink_to_fit();
        new_large.shrink_to_fit();

        self.cold_syms = new_syms;
        self.cold_pos = new_pos;
        self.cold_len = new_len;
        self.cold_doc_ids = new_doc_ids;
        self.cold_large = new_large;
        self.str_unique_count = self.cold_syms.len();
    }

    pub(crate) fn insert_bool(&mut self, val: bool, doc_id: u32) {
        self.exists.insert(doc_id);
        self.bool_docs.insert(doc_id);
        if val {
            self.bool_true.insert(doc_id);
        } else {
            self.bool_false.insert(doc_id);
        }
    }

    pub(crate) fn remove_bool(&mut self, val: bool, doc_id: u32) {
        if val {
            self.bool_true.remove(doc_id);
        } else {
            self.bool_false.remove(doc_id);
        }
    }

    pub(crate) fn insert_num(&mut self, val: f64, doc_id: u32) {
        self.exists.insert(doc_id);
        self.num_docs.insert(doc_id);
        if self.demoted_forward_only {
            return;
        }
        self.nums
            .entry(OrderedF64::from_f64(val))
            .or_default()
            .insert(doc_id);
    }

    pub(crate) fn remove_num(&mut self, val: f64, doc_id: u32) {
        let k = OrderedF64::from_f64(val);
        if let Some(bm) = self.nums.get_mut(&k) {
            bm.remove(doc_id);
            if bm.is_empty() {
                self.nums.remove(&k);
            }
        }
    }

    pub(crate) fn insert_overflow(&mut self, doc_id: u32) {
        self.exists.insert(doc_id);
        self.overflow_docs.insert(doc_id);
    }

    pub(crate) fn maybe_demote(&mut self, exempt: bool) {
        if exempt || self.demoted_forward_only {
            return;
        }
        let doc_count = self.exists.len() as usize;
        if doc_count > DEMOTION_MIN_DOCS {
            let unique = self.str_unique_count + self.nums.len();
            if unique * 2 > doc_count {
                self.demoted_forward_only = true;
                self.cold_syms = Vec::new();
                self.cold_pos = Vec::new();
                self.cold_len = Vec::new();
                self.cold_doc_ids = Vec::new();
                self.cold_large = Vec::new();
                self.delta_str = FxHashMap::default();
                self.str_unique_count = 0;
                self.nums.clear();
                self.sorted_syms = Vec::new();
                self.sorted_dirty = false;
            }
        }
    }

    pub fn ensure_sorted_str_syms(&mut self, pool: &StringPool) {
        if self.sorted_dirty {
            self.sorted_syms.clear();
            for &sym in &self.cold_syms {
                if !self.delta_str.contains_key(&sym) {
                    self.sorted_syms.push(sym);
                }
            }
            for (&sym, opt) in &self.delta_str {
                if opt.is_some() {
                    self.sorted_syms.push(sym);
                }
            }
            self.sorted_syms
                .sort_unstable_by(|&a, &b| cmp_utf16(pool.get(a), pool.get(b)));
            self.sorted_dirty = false;
        }
    }

    pub fn cached_sorted_str_syms(&self) -> &[u32] {
        &self.sorted_syms
    }

    pub fn sorted_str_syms(&mut self, pool: &StringPool) -> &[u32] {
        self.ensure_sorted_str_syms(pool);
        &self.sorted_syms
    }

    pub(crate) fn heap_bytes(&self) -> usize {
        self.exists.heap_bytes()
            + self.str_docs.heap_bytes()
            + self.num_docs.heap_bytes()
            + self.bool_docs.heap_bytes()
            + self.overflow_docs.heap_bytes()
            + self.bool_true.heap_bytes()
            + self.bool_false.heap_bytes()
            + self.cold_syms.capacity() * std::mem::size_of::<u32>()
            + self.cold_pos.capacity() * std::mem::size_of::<u32>()
            + self.cold_len.capacity() * std::mem::size_of::<u16>()
            + self.cold_doc_ids.capacity() * std::mem::size_of::<u32>()
            + self.cold_large.capacity() * std::mem::size_of::<Roaring>()
            + self
                .cold_large
                .iter()
                .map(|b| b.heap_bytes())
                .sum::<usize>()
            + self.delta_str.capacity() * std::mem::size_of::<(u32, Option<Roaring>)>()
            + self
                .delta_str
                .values()
                .filter_map(|opt| opt.as_ref())
                .map(|b| b.heap_bytes())
                .sum::<usize>()
            + self.nums.values().map(|b| b.heap_bytes()).sum::<usize>()
            + self.sorted_syms.capacity() * std::mem::size_of::<u32>()
    }
}

#[derive(Clone, Copy)]
pub(crate) struct DocHeader {
    pub(crate) page_sym: u32,
    pub(crate) ref_pos: u32,
    pub(crate) scalar_start: u32,
    pub(crate) arr_start: u32,
    pub(crate) root_tag_id: u16,
    pub(crate) scalar_len: u16,
    pub(crate) arr_len: u16,
    pub(crate) tag_set_id: u16,
}

const _: () = assert!(std::mem::size_of::<DocHeader>() == 24);

pub struct IndexEngine {
    pub(crate) generation: u64,
    /// The generation the last saved (or loaded) snapshot holds.
    pub(crate) saved_generation: u64,
    pub(crate) pool: StringPool,
    pub(crate) field_names: Vec<Box<str>>,
    pub(crate) field_map: FxHashMap<Box<str>, u16>,
    pub(crate) fields: Vec<FieldIndex>,
    pub(crate) tag_index: FxHashMap<u32, Roaring>,
    pub(crate) root_tag_index: FxHashMap<u32, Roaring>,
    pub(crate) root_tag_syms: Vec<u32>,
    pub(crate) root_tag_id_map: FxHashMap<u32, u16>,
    pub(crate) tag_sets: Vec<Box<[u32]>>,
    pub(crate) tag_set_map: FxHashMap<Box<[u32]>, u16>,
    pub(crate) page_field_absent: Roaring,
    pub(crate) live_docs: Roaring,
    pub(crate) free_ids: Vec<u32>,
    pub(crate) docs: Vec<DocHeader>,
    pub(crate) custom_refs: FxHashMap<u32, Box<str>>,

    pub(crate) scalar_field_tag: Vec<u16>,
    pub(crate) scalar_val: Vec<u32>,
    pub(crate) floats: Vec<f64>,

    pub(crate) arr_field: Vec<u16>,
    pub(crate) arr_sym: Vec<u32>,

    pub(crate) dead_scalar_slots: usize,
    pub(crate) dead_arr_slots: usize,

    pub(crate) f_page: u16,
    pub(crate) f_tag: u16,

    pub(crate) section_directory: Vec<SectionDesc>,
    pub(crate) doc_chunk_sections: Vec<usize>,
    pub(crate) field_sections: Vec<usize>,
    pub(crate) dirty_flags: Vec<bool>,
}

impl Default for IndexEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl IndexEngine {
    pub fn new() -> Self {
        let mut engine = Self {
            generation: 0,
            saved_generation: 0,
            pool: StringPool::default(),
            field_names: Vec::new(),
            field_map: FxHashMap::default(),
            fields: Vec::new(),
            tag_index: FxHashMap::default(),
            root_tag_index: FxHashMap::default(),
            root_tag_syms: Vec::new(),
            root_tag_id_map: FxHashMap::default(),
            tag_sets: Vec::new(),
            tag_set_map: FxHashMap::default(),
            page_field_absent: Roaring::new(),
            live_docs: Roaring::new(),
            free_ids: Vec::new(),
            docs: Vec::new(),
            custom_refs: FxHashMap::default(),
            scalar_field_tag: Vec::new(),
            scalar_val: Vec::new(),
            floats: Vec::new(),
            arr_field: Vec::new(),
            arr_sym: Vec::new(),
            dead_scalar_slots: 0,
            dead_arr_slots: 0,
            f_page: 0,
            f_tag: 0,
            section_directory: vec![SectionDesc::MetaAndPool, SectionDesc::TagsAndLiveDocs],
            doc_chunk_sections: Vec::new(),
            field_sections: Vec::new(),
            dirty_flags: vec![false, false],
        };
        engine.f_page = engine.intern_field("page");
        engine.f_tag = engine.intern_field("tag");
        engine.dirty_flags.fill(false);
        engine
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn pool(&self) -> &StringPool {
        &self.pool
    }

    pub fn scalar_field_len(&self) -> usize {
        self.scalar_field_tag.len()
    }

    pub fn arr_field_len(&self) -> usize {
        self.arr_field.len()
    }

    pub fn doc_tag_syms_len(&self) -> usize {
        0
    }

    pub fn tag_sets_len(&self) -> usize {
        self.tag_sets.len()
    }

    #[inline]
    pub(crate) fn doc_root_tag_sym(&self, doc_id: u32) -> u32 {
        self.root_tag_syms[self.docs[doc_id as usize].root_tag_id as usize]
    }

    pub(crate) fn intern_root_tag_id(&mut self, root_tag_sym: u32) -> u16 {
        if let Some(&id) = self.root_tag_id_map.get(&root_tag_sym) {
            return id;
        }
        let id = u16::try_from(self.root_tag_syms.len()).expect("exceeded 65535 unique root tags");
        self.root_tag_syms.push(root_tag_sym);
        self.root_tag_id_map.insert(root_tag_sym, id);
        self.mark_section_dirty(SEC_META_POOL);
        id
    }

    pub(crate) fn intern_tag_set_id(&mut self, sorted_tags: &[u32]) -> u16 {
        if let Some(&id) = self.tag_set_map.get(sorted_tags) {
            return id;
        }
        let id = u16::try_from(self.tag_sets.len()).expect("exceeded 65534 unique tag sets");
        assert!(id < TAG_IS_ROOT, "exceeded 65534 unique tag sets");
        let boxed: Box<[u32]> = sorted_tags.into();
        self.tag_sets.push(boxed.clone());
        self.tag_set_map.insert(boxed, id);
        self.mark_section_dirty(SEC_META_POOL);
        id
    }

    pub(crate) fn mark_section_dirty(&mut self, section_idx: usize) {
        if let Some(flag) = self.dirty_flags.get_mut(section_idx) {
            *flag = true;
        }
    }

    pub(crate) fn mark_doc_dirty(&mut self, doc_id: u32) {
        let chunk_idx = (doc_id as usize) / DOC_CHUNK_SIZE;
        if let Some(&sec_idx) = self.doc_chunk_sections.get(chunk_idx) {
            self.mark_section_dirty(sec_idx);
        }
    }

    pub(crate) fn mark_field_dirty(&mut self, fid: u16) {
        if let Some(&sec_idx) = self.field_sections.get(fid as usize) {
            self.mark_section_dirty(sec_idx);
        }
    }

    pub fn field_index(&self, name: &str) -> Option<&FieldIndex> {
        self.lookup_field(name)
            .map(|fid| &self.fields[fid as usize])
    }

    pub fn page_doc_ids(&self, page: &str) -> Vec<u32> {
        let Some(page_sym) = self.pool.lookup(page) else {
            return Vec::new();
        };
        let Some(posting) = self.fields[self.f_page as usize].get_str_posting(page_sym) else {
            return Vec::new();
        };
        posting.to_vec()
    }

    pub fn get_tag_bitmap(&self, tag: &str) -> Option<&Roaring> {
        let sym = self.pool.lookup(tag)?;
        self.tag_index.get(&sym)
    }

    pub fn get_root_tag_bitmap(&self, tag: &str) -> Option<&Roaring> {
        let sym = self.pool.lookup(tag)?;
        self.root_tag_index.get(&sym)
    }

    pub(crate) fn intern_field(&mut self, name: &str) -> u16 {
        if let Some(&id) = self.field_map.get(name) {
            return id;
        }
        assert!(
            self.field_names.len() <= SCALAR_FID_MASK as usize,
            "exceeded maximum of {} indexed fields",
            SCALAR_FID_MASK as usize + 1
        );
        let id = self.field_names.len() as u16;
        let boxed: Box<str> = name.into();
        self.field_names.push(boxed.clone());
        self.field_map.insert(boxed, id);
        let fi = FieldIndex {
            demoted_forward_only: is_monotonic_forward_only(name),
            ..FieldIndex::default()
        };
        self.fields.push(fi);
        let sec_idx = self.section_directory.len();
        self.section_directory.push(SectionDesc::Field { fid: id });
        self.field_sections.push(sec_idx);
        self.dirty_flags.push(true);
        self.mark_section_dirty(SEC_META_POOL);
        id
    }

    pub(crate) fn lookup_field(&self, name: &str) -> Option<u16> {
        self.field_map.get(name).copied()
    }

    fn alloc_doc_id(&mut self) -> u32 {
        if let Some(id) = self.free_ids.pop() {
            id
        } else {
            let id = self.docs.len() as u32;
            push_column(
                &mut self.docs,
                DocHeader {
                    page_sym: 0,
                    ref_pos: REF_IS_PAGE,
                    scalar_start: 0,
                    arr_start: 0,
                    root_tag_id: 0,
                    scalar_len: 0,
                    arr_len: 0,
                    tag_set_id: TAG_IS_ROOT,
                },
            );
            let chunk_idx = (id as usize) / DOC_CHUNK_SIZE;
            if chunk_idx >= self.doc_chunk_sections.len() {
                let start_doc = (chunk_idx * DOC_CHUNK_SIZE) as u32;
                let end_doc = start_doc + DOC_CHUNK_SIZE as u32;
                let sec_idx = self.section_directory.len();
                self.section_directory
                    .push(SectionDesc::DocChunk { start_doc, end_doc });
                self.doc_chunk_sections.push(sec_idx);
                self.dirty_flags.push(true);
                self.mark_section_dirty(SEC_META_POOL);
            }
            id
        }
    }

    pub(crate) fn parse_canonical_u32(s: &str) -> Option<u32> {
        if s.is_empty()
            || !s.bytes().all(|b| b.is_ascii_digit())
            || (s.starts_with('0') && s != "0")
        {
            return None;
        }
        s.parse::<u32>().ok().filter(|&p| p < REF_CUSTOM)
    }

    fn parse_compact_ref_pos(page: &str, ref_str: &str) -> Option<u32> {
        if ref_str == page {
            return Some(REF_IS_PAGE);
        }
        let suffix = ref_str.strip_prefix(page)?.strip_prefix('@')?;
        Self::parse_canonical_u32(suffix)
    }

    fn encode_ref(&mut self, doc_id: u32, page: &str, ref_str: &str) -> u32 {
        match Self::parse_compact_ref_pos(page, ref_str) {
            Some(pos) => pos,
            None => {
                self.custom_refs.insert(doc_id, ref_str.into());
                REF_CUSTOM
            }
        }
    }

    pub(crate) fn format_ref(&self, doc_id: u32) -> String {
        let hdr = self.docs[doc_id as usize];
        let page = self.pool.get(hdr.page_sym);
        match hdr.ref_pos {
            REF_IS_PAGE => page.to_string(),
            REF_CUSTOM => self
                .custom_refs
                .get(&doc_id)
                .map(|s| s.to_string())
                .unwrap_or_else(|| page.to_string()),
            p => format!("{page}@{p}"),
        }
    }

    pub(crate) fn doc_matches_ref_key(
        &self,
        doc_id: u32,
        page: &str,
        ref_key: &str,
        parsed_num: Option<u32>,
    ) -> bool {
        let hdr = self.docs[doc_id as usize];
        match hdr.ref_pos {
            REF_IS_PAGE => ref_key == page,
            REF_CUSTOM => {
                let full = self
                    .custom_refs
                    .get(&doc_id)
                    .map(|s| s.as_ref())
                    .unwrap_or(page);
                clean_key(full, page) == ref_key
            }
            p => parsed_num == Some(p),
        }
    }

    pub(crate) fn doc_locator(&self, doc_id: u32) -> DocLocator {
        let hdr = self.docs[doc_id as usize];
        DocLocator {
            doc_id,
            page: self.pool.get(hdr.page_sym).to_string(),
            tag: self.pool.get(self.doc_root_tag_sym(doc_id)).to_string(),
            r#ref: self.format_ref(doc_id),
        }
    }

    fn remove_from_tag_map(map: &mut FxHashMap<u32, Roaring>, tag_sym: u32, doc_id: u32) -> bool {
        let mut removed = false;
        if let Some(bm) = map.get_mut(&tag_sym) {
            removed = bm.remove(doc_id);
            if bm.is_empty() {
                map.remove(&tag_sym);
            }
        }
        removed
    }

    fn remove_doc(&mut self, doc_id: u32, changed_tags: &mut FxHashSet<u32>) {
        if !self.live_docs.remove(doc_id) {
            return;
        }
        let hdr = self.docs[doc_id as usize];
        let root_tag_sym = self.root_tag_syms[hdr.root_tag_id as usize];

        if self.page_field_absent.remove(doc_id) {
            self.mark_section_dirty(SEC_META_POOL);
        }

        Self::remove_from_tag_map(&mut self.root_tag_index, root_tag_sym, doc_id);
        changed_tags.insert(root_tag_sym);

        if hdr.tag_set_id == TAG_IS_ROOT {
            Self::remove_from_tag_map(&mut self.tag_index, root_tag_sym, doc_id);
        } else {
            let tset = &self.tag_sets[hdr.tag_set_id as usize];
            for &tsym in tset.iter() {
                Self::remove_from_tag_map(&mut self.tag_index, tsym, doc_id);
                changed_tags.insert(tsym);
            }
        }
        self.mark_section_dirty(SEC_TAGS_LIVEDOCS);
        self.mark_doc_dirty(doc_id);

        self.fields[self.f_page as usize].remove_str(hdr.page_sym, doc_id);
        self.fields[self.f_page as usize].exists.remove(doc_id);
        self.fields[self.f_page as usize].str_docs.remove(doc_id);
        self.fields[self.f_page as usize]
            .overflow_docs
            .remove(doc_id);
        self.mark_field_dirty(self.f_page);

        self.fields[self.f_tag as usize].remove_str(root_tag_sym, doc_id);
        self.fields[self.f_tag as usize].exists.remove(doc_id);
        self.fields[self.f_tag as usize].str_docs.remove(doc_id);
        self.mark_field_dirty(self.f_tag);

        let s_start = hdr.scalar_start as usize;
        let s_end = s_start + hdr.scalar_len as usize;
        for i in s_start..s_end {
            let (fid_u16, tag) = unpack_scalar_field_tag(self.scalar_field_tag[i]);
            let fid = fid_u16 as usize;
            let val = self.scalar_val[i];
            let fi = &mut self.fields[fid];
            fi.exists.remove(doc_id);
            match tag {
                VAL_FALSE => {
                    fi.remove_bool(false, doc_id);
                    fi.bool_docs.remove(doc_id);
                }
                VAL_TRUE => {
                    fi.remove_bool(true, doc_id);
                    fi.bool_docs.remove(doc_id);
                }
                VAL_STR => {
                    fi.remove_str(val, doc_id);
                    fi.str_docs.remove(doc_id);
                }
                VAL_I32 => {
                    fi.remove_num(val as i32 as f64, doc_id);
                    fi.num_docs.remove(doc_id);
                }
                VAL_F64 => {
                    let f = self.floats[val as usize];
                    fi.remove_num(f, doc_id);
                    fi.num_docs.remove(doc_id);
                }
                VAL_OVERFLOW => {
                    fi.overflow_docs.remove(doc_id);
                }
                _ => {}
            }
            self.mark_field_dirty(fid_u16);
        }
        self.dead_scalar_slots += hdr.scalar_len as usize;

        let a_start = hdr.arr_start as usize;
        let a_end = a_start + hdr.arr_len as usize;
        for i in a_start..a_end {
            let fid = self.arr_field[i] as usize;
            let sym = self.arr_sym[i];
            let fi = &mut self.fields[fid];
            fi.remove_str(sym, doc_id);
            fi.exists.remove(doc_id);
            self.mark_field_dirty(fid as u16);
        }
        self.dead_arr_slots += hdr.arr_len as usize;

        if hdr.ref_pos == REF_CUSTOM {
            self.custom_refs.remove(&doc_id);
        }
        self.free_ids.push(doc_id);
    }

    fn push_scalar(&mut self, fid: u16, tag: u8, val: u32) {
        push_column(&mut self.scalar_field_tag, pack_scalar_field_tag(fid, tag));
        push_column(&mut self.scalar_val, val);
    }

    fn record_overflow(&mut self, fid: u16, doc_id: u32) {
        self.fields[fid as usize].insert_overflow(doc_id);
        self.mark_field_dirty(fid);
        self.push_scalar(fid, VAL_OVERFLOW, 0);
    }

    fn index_value(
        &mut self,
        root_tag: &str,
        field_key: &str,
        val: &Value,
        depth: u8,
        doc_id: u32,
    ) {
        if depth == 1
            && (field_key == "page" || field_key == "tag" || is_payload_only(root_tag, field_key))
        {
            return;
        }
        if val.is_null() {
            return;
        }

        let exempt = depth == 1 && is_builtin_exempt(root_tag, field_key);
        let fid = self.intern_field(field_key);

        match val {
            Value::Null => {}
            Value::Bool(b) => {
                self.fields[fid as usize].insert_bool(*b, doc_id);
                self.mark_field_dirty(fid);
                self.push_scalar(fid, if *b { VAL_TRUE } else { VAL_FALSE }, 0);
            }
            Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    if (i32::MIN as i64..=i32::MAX as i64).contains(&i) {
                        let fi = &mut self.fields[fid as usize];
                        fi.insert_num(i as f64, doc_id);
                        fi.maybe_demote(exempt);
                        self.mark_field_dirty(fid);
                        self.push_scalar(fid, VAL_I32, i as i32 as u32);
                        return;
                    }
                }
                if let Some(f) = n.as_f64() {
                    let fi = &mut self.fields[fid as usize];
                    fi.insert_num(f, doc_id);
                    fi.maybe_demote(exempt);
                    self.mark_field_dirty(fid);
                    let idx = self.floats.len() as u32;
                    push_column(&mut self.floats, f);
                    self.push_scalar(fid, VAL_F64, idx);
                }
            }
            Value::String(s) => {
                if !exempt && s.len() > MAX_USER_STR_BYTES {
                    self.record_overflow(fid, doc_id);
                    return;
                }
                let sym = self.pool.intern(s);
                let fi = &mut self.fields[fid as usize];
                fi.str_docs.insert(doc_id);
                fi.insert_str(sym, doc_id);
                fi.maybe_demote(exempt);
                self.mark_field_dirty(fid);
                self.push_scalar(fid, VAL_STR, sym);
            }
            Value::Array(items) => {
                if !exempt && items.len() > MAX_USER_ARR_LEN {
                    self.record_overflow(fid, doc_id);
                    return;
                }
                let all_valid_strings = items.iter().all(|v| {
                    v.as_str()
                        .is_some_and(|s| exempt || s.len() <= MAX_USER_STR_BYTES)
                });
                if !all_valid_strings {
                    self.record_overflow(fid, doc_id);
                    return;
                }
                if items.is_empty() {
                    self.fields[fid as usize].exists.insert(doc_id);
                    self.mark_field_dirty(fid);
                    self.push_scalar(fid, VAL_EMPTY_ARR, 0);
                    return;
                }
                self.fields[fid as usize].exists.insert(doc_id);
                for item in items {
                    if let Some(s) = item.as_str() {
                        let sym = self.pool.intern(s);
                        self.fields[fid as usize].insert_str(sym, doc_id);
                        push_column(&mut self.arr_field, fid);
                        push_column(&mut self.arr_sym, sym);
                    }
                }
                self.fields[fid as usize].maybe_demote(exempt);
                self.mark_field_dirty(fid);
            }
            Value::Object(map) => {
                self.record_overflow(fid, doc_id);
                if depth < MAX_NESTED_DEPTH {
                    for (sub_k, sub_v) in map {
                        let nested_key = format!("{field_key}.{sub_k}");
                        self.index_value(root_tag, &nested_key, sub_v, depth + 1, doc_id);
                    }
                }
            }
        }
    }

    fn insert_entry(
        &mut self,
        page: &str,
        page_sym: u32,
        entry: &IndexEntry,
        changed_tags: &mut FxHashSet<u32>,
    ) -> Option<u32> {
        let map = entry.object.as_object()?;
        let root_tag = map.get("tag").and_then(|v| v.as_str())?;
        let ref_str = map.get("ref").and_then(|v| v.as_str()).unwrap_or(page);

        let root_tag_sym = self.pool.intern(root_tag);
        let root_tag_id = self.intern_root_tag_id(root_tag_sym);
        let ref_key = clean_key(ref_str, page);
        let parsed_num = Self::parse_canonical_u32(ref_key);

        let mut old_id: Option<u32> = None;
        if let Some(posting) = self.fields[self.f_page as usize].get_str_posting(page_sym) {
            posting.for_each(|id| {
                if self.docs[id as usize].root_tag_id == root_tag_id
                    && self.doc_matches_ref_key(id, page, ref_key, parsed_num)
                {
                    old_id = Some(id);
                    return false;
                }
                true
            });
        }
        if let Some(id) = old_id {
            self.remove_doc(id, changed_tags);
        }

        let doc_id = self.alloc_doc_id();
        let ref_pos = self.encode_ref(doc_id, page, ref_str);

        self.live_docs.insert(doc_id);
        self.root_tag_index
            .entry(root_tag_sym)
            .or_default()
            .insert(doc_id);
        changed_tags.insert(root_tag_sym);

        let mut unique_tags: Vec<u32> = Vec::with_capacity(entry.indexed_tags.len());
        for tag in &entry.indexed_tags {
            let tsym = self.pool.intern(tag);
            if !unique_tags.contains(&tsym) {
                unique_tags.push(tsym);
            }
        }
        for &tsym in &unique_tags {
            self.tag_index.entry(tsym).or_default().insert(doc_id);
            changed_tags.insert(tsym);
        }
        unique_tags.sort_unstable();

        let tag_set_id = if unique_tags.len() == 1 && unique_tags[0] == root_tag_sym {
            TAG_IS_ROOT
        } else {
            self.intern_tag_set_id(&unique_tags)
        };

        let f_page = &mut self.fields[self.f_page as usize];
        f_page.str_docs.insert(doc_id);
        f_page.insert_str(page_sym, doc_id);
        match map.get("page") {
            None | Some(Value::Null) => {
                if self.page_field_absent.insert(doc_id) {
                    self.mark_section_dirty(SEC_META_POOL);
                }
            }
            Some(Value::String(s)) if s == page => {}
            Some(_) => {
                self.fields[self.f_page as usize]
                    .overflow_docs
                    .insert(doc_id);
                if self.page_field_absent.insert(doc_id) {
                    self.mark_section_dirty(SEC_META_POOL);
                }
            }
        }
        self.mark_field_dirty(self.f_page);

        let f_tag = &mut self.fields[self.f_tag as usize];
        f_tag.str_docs.insert(doc_id);
        f_tag.insert_str(root_tag_sym, doc_id);
        self.mark_field_dirty(self.f_tag);

        let scalar_start = self.scalar_field_tag.len() as u32;
        let arr_start = self.arr_field.len() as u32;

        for (k, v) in map {
            self.index_value(root_tag, k, v, 1, doc_id);
        }

        let scalar_len = u16::try_from(self.scalar_field_tag.len() as u32 - scalar_start)
            .expect("doc exceeds 65535 scalar fields");
        let arr_len = u16::try_from(self.arr_field.len() as u32 - arr_start)
            .expect("doc exceeds 65535 array entries");

        self.docs[doc_id as usize] = DocHeader {
            page_sym,
            ref_pos,
            scalar_start,
            arr_start,
            root_tag_id,
            scalar_len,
            arr_len,
            tag_set_id,
        };
        self.mark_section_dirty(SEC_TAGS_LIVEDOCS);
        self.mark_doc_dirty(doc_id);
        Some(doc_id)
    }

    fn finish_mutation(
        &mut self,
        old_pool_len: usize,
        changed_tags: FxHashSet<u32>,
    ) -> MutationResult {
        if self.pool.len() != old_pool_len {
            self.mark_section_dirty(SEC_META_POOL);
        }
        self.generation += 1;
        let mut names: Vec<String> = changed_tags
            .into_iter()
            .map(|sym| self.pool.get(sym).to_string())
            .collect();
        names.sort_unstable();
        MutationResult {
            generation: self.generation,
            changed_tags: names,
        }
    }

    fn insert_entries(
        &mut self,
        page: &str,
        page_sym: u32,
        entries: &[IndexEntry],
        changed_tags: &mut FxHashSet<u32>,
    ) {
        for entry in entries {
            let _ = self.insert_entry(page, page_sym, entry, changed_tags);
        }
    }

    /// Applies `mutations` in order. The result carries the last generation and
    /// the changed tags of every mutation, deduplicated in first-seen order.
    pub fn apply(&mut self, mutations: &[Mutation]) -> MutationResult {
        let mut result = MutationResult {
            generation: self.generation,
            changed_tags: Vec::new(),
        };
        for mutation in mutations {
            let res = match mutation {
                Mutation::ReplacePage { page, entries } => self.replace_page(page, entries),
                Mutation::UpsertPageObjects { page, entries } => {
                    self.upsert_page_objects(page, entries)
                }
                Mutation::ClearPage { page } => self.clear_page(page),
                Mutation::DeleteObject { page, tag, r#ref } => self.delete_object(page, tag, r#ref),
            };
            result.generation = res.generation;
            for tag in res.changed_tags {
                if !result.changed_tags.contains(&tag) {
                    result.changed_tags.push(tag);
                }
            }
        }
        result
    }

    pub fn replace_page(&mut self, page: &str, entries: &[IndexEntry]) -> MutationResult {
        let old_pool_len = self.pool.len();
        let mut changed_tags = FxHashSet::default();
        let page_sym = self.pool.intern(page);
        let old_docs = self.fields[self.f_page as usize]
            .get_str_posting(page_sym)
            .map(|p| p.to_vec())
            .unwrap_or_default();
        for doc_id in old_docs {
            self.remove_doc(doc_id, &mut changed_tags);
        }
        self.insert_entries(page, page_sym, entries, &mut changed_tags);
        self.finish_mutation(old_pool_len, changed_tags)
    }

    pub fn upsert_page_objects(&mut self, page: &str, entries: &[IndexEntry]) -> MutationResult {
        let old_pool_len = self.pool.len();
        let mut changed_tags = FxHashSet::default();
        let page_sym = self.pool.intern(page);
        self.insert_entries(page, page_sym, entries, &mut changed_tags);
        self.finish_mutation(old_pool_len, changed_tags)
    }

    pub fn clear_page(&mut self, page: &str) -> MutationResult {
        let old_pool_len = self.pool.len();
        let mut changed_tags = FxHashSet::default();
        if let Some(page_sym) = self.pool.lookup(page) {
            let old_docs = self.fields[self.f_page as usize]
                .get_str_posting(page_sym)
                .map(|p| p.to_vec())
                .unwrap_or_default();
            for doc_id in old_docs {
                self.remove_doc(doc_id, &mut changed_tags);
            }
        }
        self.finish_mutation(old_pool_len, changed_tags)
    }

    pub fn delete_object(&mut self, page: &str, tag: &str, ref_str: &str) -> MutationResult {
        let old_pool_len = self.pool.len();
        let mut changed_tags = FxHashSet::default();
        let ref_key = clean_key(ref_str, page);
        let parsed_num = Self::parse_canonical_u32(ref_key);
        if let (Some(page_sym), Some(tag_sym)) = (self.pool.lookup(page), self.pool.lookup(tag)) {
            let root_tag_id_opt = self.root_tag_id_map.get(&tag_sym).copied();
            let mut root_match: Option<u32> = None;
            if let (Some(rtid), Some(posting)) = (
                root_tag_id_opt,
                self.fields[self.f_page as usize].get_str_posting(page_sym),
            ) {
                posting.for_each(|doc_id| {
                    if self.docs[doc_id as usize].root_tag_id == rtid
                        && self.doc_matches_ref_key(doc_id, page, ref_key, parsed_num)
                    {
                        root_match = Some(doc_id);
                        return false;
                    }
                    true
                });
            }

            if let Some(doc_id) = root_match {
                self.remove_doc(doc_id, &mut changed_tags);
            } else if let Some(tag_bm) = self.tag_index.get(&tag_sym) {
                // Match legacy KV semantics: deleting a secondary tag unlinks only that tag
                // from `tag_index`, leaving the canonical document and its other tags alive.
                let mut matching_docs = Vec::new();
                if let Some(posting) = self.fields[self.f_page as usize].get_str_posting(page_sym) {
                    posting.for_each(|doc_id| {
                        if tag_bm.contains(doc_id)
                            && self.doc_matches_ref_key(doc_id, page, ref_key, parsed_num)
                        {
                            matching_docs.push(doc_id);
                        }
                        true
                    });
                }
                for doc_id in matching_docs {
                    if Self::remove_from_tag_map(&mut self.tag_index, tag_sym, doc_id) {
                        changed_tags.insert(tag_sym);
                        self.mark_section_dirty(SEC_TAGS_LIVEDOCS);
                    }
                    let hdr = self.docs[doc_id as usize];
                    if hdr.tag_set_id != TAG_IS_ROOT {
                        let root_tag_sym = self.root_tag_syms[hdr.root_tag_id as usize];
                        let cur_tags = &self.tag_sets[hdr.tag_set_id as usize];
                        if cur_tags.contains(&tag_sym) {
                            let remaining: Vec<u32> =
                                cur_tags.iter().copied().filter(|&s| s != tag_sym).collect();
                            let new_tag_set_id =
                                if remaining.len() == 1 && remaining[0] == root_tag_sym {
                                    TAG_IS_ROOT
                                } else {
                                    self.intern_tag_set_id(&remaining)
                                };
                            self.docs[doc_id as usize].tag_set_id = new_tag_set_id;
                            self.mark_doc_dirty(doc_id);
                        }
                    }
                }
            }
        }
        self.finish_mutation(old_pool_len, changed_tags)
    }

    /// Reclaims dead forward-column slots once they pass a quarter of the
    /// columns, and merges every string delta overlay into the cold postings.
    /// Neither changes what a snapshot section holds, so nothing turns dirty.
    pub(crate) fn compact(&mut self) {
        let compact_forward = (self.dead_scalar_slots > 0
            && self.dead_scalar_slots > self.scalar_field_tag.len() / 4)
            || (self.dead_arr_slots > 0 && self.dead_arr_slots > self.arr_field.len() / 4);

        if compact_forward {
            let live_scalar_cap = self
                .scalar_field_tag
                .len()
                .saturating_sub(self.dead_scalar_slots);
            let live_arr_cap = self.arr_field.len().saturating_sub(self.dead_arr_slots);

            let mut new_scalar_field_tag =
                Vec::with_capacity(capacity_with_headroom(live_scalar_cap));
            let mut new_scalar_val = Vec::with_capacity(capacity_with_headroom(live_scalar_cap));
            let mut new_floats = Vec::with_capacity(capacity_with_headroom(self.floats.len()));
            let mut new_arr_field = Vec::with_capacity(capacity_with_headroom(live_arr_cap));
            let mut new_arr_sym = Vec::with_capacity(capacity_with_headroom(live_arr_cap));

            let live_docs = &self.live_docs;
            let docs = &mut self.docs;
            let old_scalar_field_tag = &self.scalar_field_tag;
            let old_scalar_val = &self.scalar_val;
            let old_floats = &self.floats;
            let old_arr_field = &self.arr_field;
            let old_arr_sym = &self.arr_sym;

            live_docs.for_each(|doc_id| {
                let hdr = &mut docs[doc_id as usize];

                let s_start = hdr.scalar_start as usize;
                let s_end = s_start + hdr.scalar_len as usize;
                hdr.scalar_start = new_scalar_field_tag.len() as u32;
                for i in s_start..s_end {
                    let packed = old_scalar_field_tag[i];
                    let (_, tag) = unpack_scalar_field_tag(packed);
                    let val = if tag == VAL_F64 {
                        let f_idx = new_floats.len() as u32;
                        new_floats.push(old_floats[old_scalar_val[i] as usize]);
                        f_idx
                    } else {
                        old_scalar_val[i]
                    };
                    new_scalar_field_tag.push(packed);
                    new_scalar_val.push(val);
                }

                let a_start = hdr.arr_start as usize;
                let a_end = a_start + hdr.arr_len as usize;
                hdr.arr_start = new_arr_field.len() as u32;
                new_arr_field.extend_from_slice(&old_arr_field[a_start..a_end]);
                new_arr_sym.extend_from_slice(&old_arr_sym[a_start..a_end]);

                true
            });

            self.scalar_field_tag = new_scalar_field_tag;
            self.scalar_val = new_scalar_val;
            self.floats = new_floats;
            self.arr_field = new_arr_field;
            self.arr_sym = new_arr_sym;
            self.dead_scalar_slots = 0;
            self.dead_arr_slots = 0;
        }

        for fi in &mut self.fields {
            fi.merge_delta_to_cold();
        }
    }

    pub fn get_by_ref(&self, page: &str, tag: &str, ref_str: &str) -> Option<DocLocator> {
        let page_sym = self.pool.lookup(page)?;
        let tag_sym = self.pool.lookup(tag)?;
        let ref_key = clean_key(ref_str, page);
        let parsed_num = Self::parse_canonical_u32(ref_key);
        let posting = self.fields[self.f_page as usize].get_str_posting(page_sym)?;

        if let Some(&root_tag_id) = self.root_tag_id_map.get(&tag_sym) {
            let mut found = None;
            posting.for_each(|doc_id| {
                if self.docs[doc_id as usize].root_tag_id == root_tag_id
                    && self.doc_matches_ref_key(doc_id, page, ref_key, parsed_num)
                {
                    found = Some(doc_id);
                    return false;
                }
                true
            });
            if let Some(doc_id) = found {
                return Some(self.doc_locator(doc_id));
            }
        }

        let tag_bm = self.tag_index.get(&tag_sym)?;
        let mut found = None;
        posting.for_each(|doc_id| {
            if tag_bm.contains(doc_id)
                && self.doc_matches_ref_key(doc_id, page, ref_key, parsed_num)
            {
                found = Some(doc_id);
                return false;
            }
            true
        });
        found.map(|doc_id| self.doc_locator(doc_id))
    }

    pub fn get_doc_field_json(&self, doc_id: u32, field_name: &str) -> Value {
        if !self.live_docs.contains(doc_id) {
            return Value::Null;
        }
        let hdr = self.docs[doc_id as usize];
        if field_name == "page" {
            if self.page_field_absent.contains(doc_id) {
                return Value::Null;
            }
            return Value::String(self.pool.get(hdr.page_sym).to_string());
        }
        if field_name == "tag" {
            return Value::String(self.pool.get(self.doc_root_tag_sym(doc_id)).to_string());
        }
        if field_name == "ref" {
            return Value::String(self.format_ref(doc_id));
        }
        let Some(fid) = self.lookup_field(field_name) else {
            return Value::Null;
        };
        let s = hdr.scalar_start as usize;
        let e = s + hdr.scalar_len as usize;
        for i in s..e {
            let (sfid, tag) = unpack_scalar_field_tag(self.scalar_field_tag[i]);
            if sfid == fid {
                return match tag {
                    VAL_FALSE => Value::Bool(false),
                    VAL_TRUE => Value::Bool(true),
                    VAL_STR => Value::String(self.pool.get(self.scalar_val[i]).to_string()),
                    VAL_I32 => Value::Number((self.scalar_val[i] as i32).into()),
                    VAL_F64 => {
                        serde_json::Number::from_f64(self.floats[self.scalar_val[i] as usize])
                            .map(Value::Number)
                            .unwrap_or(Value::Null)
                    }
                    VAL_EMPTY_ARR => Value::Array(Vec::new()),
                    _ => Value::Null,
                };
            }
        }

        let a_s = hdr.arr_start as usize;
        let a_e = a_s + hdr.arr_len as usize;
        let mut arr = Vec::new();
        for i in a_s..a_e {
            if self.arr_field[i] == fid {
                arr.push(Value::String(self.pool.get(self.arr_sym[i]).to_string()));
            }
        }
        if !arr.is_empty() {
            Value::Array(arr)
        } else {
            Value::Null
        }
    }

    pub fn stats(&self) -> IndexStats {
        let bitmap_bytes = self.live_docs.heap_bytes()
            + self.page_field_absent.heap_bytes()
            + self
                .tag_index
                .values()
                .map(|b| b.heap_bytes())
                .sum::<usize>()
            + self
                .root_tag_index
                .values()
                .map(|b| b.heap_bytes())
                .sum::<usize>()
            + self.fields.iter().map(|f| f.heap_bytes()).sum::<usize>();
        let forward_bytes = self.docs.len() * std::mem::size_of::<DocHeader>()
            + self.scalar_field_tag.len() * 6
            + self.floats.len() * 8
            + self.arr_field.len() * 6;
        IndexStats {
            generation: self.generation,
            pages: self.fields[self.f_page as usize].str_unique_count,
            live_docs: self.live_docs.len(),
            total_slots: self.docs.len(),
            unique_strings: self.pool.len(),
            fields: self.fields.len(),
            bitmap_bytes,
            forward_bytes,
            string_bytes: self.pool.heap_bytes(),
            dead_scalar_slots: self.dead_scalar_slots,
            dead_arr_slots: self.dead_arr_slots,
        }
    }
}

#[cfg(test)]
mod field_policy_tests {
    use super::*;

    fn file() -> serde_json::Value {
        serde_json::from_str(include_str!("../field_policy.json")).unwrap()
    }
    fn strs(v: &serde_json::Value) -> Vec<&str> {
        v.as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_str().unwrap())
            .collect()
    }

    #[test]
    fn payload_only_follows_the_file() {
        let f = file();
        let p = &f["payloadOnly"];
        for k in strs(&p["always"]).into_iter().chain(strs(&p["engineOnly"])) {
            assert!(is_payload_only("anything", k), "{k}");
        }
        for rt in strs(&p["proseRootTags"]) {
            for k in strs(&p["proseFields"]) {
                assert!(is_payload_only(rt, k), "{rt}.{k}");
                assert!(!is_payload_only("page", k), "page.{k}");
            }
        }
        for k in strs(&p["relationFields"]) {
            assert!(is_payload_only("relation", k), "{k}");
            assert!(!is_payload_only("task", k), "{k}");
        }
        assert!(!is_payload_only("task", "due"));
    }

    #[test]
    fn builtin_exempt_follows_the_file() {
        let f = file();
        let p = &f["builtinExempt"];
        for k in strs(&p["keys"]) {
            assert!(is_builtin_exempt("anything", k), "{k}");
        }
        for rt in strs(&p["nameRootTags"]) {
            assert!(is_builtin_exempt(rt, "name"), "{rt}");
        }
        assert!(!is_builtin_exempt("task", "name"));
        assert!(!is_builtin_exempt("task", "due"));
    }

    #[test]
    fn monotonic_forward_only_follows_the_file() {
        for k in strs(&file()["monotonicForwardOnly"]) {
            assert!(is_monotonic_forward_only(k), "{k}");
        }
        assert!(!is_monotonic_forward_only("due"));
    }
}
