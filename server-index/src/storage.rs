use crate::roaring::Roaring;
use crate::strings::{cmp_utf16, StringPool};
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fmt::Write as _;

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

const MAX_USER_STR_BYTES: usize = 96;
const MAX_USER_ARR_LEN: usize = 64;
const MAX_NESTED_DEPTH: u8 = 3;
const DEMOTION_MIN_DOCS: usize = 2000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IndexEntry {
    pub object: Value,
    pub indexed_tags: Vec<String>,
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

pub(crate) fn is_builtin_exempt(root_tag: &str, key: &str) -> bool {
    match key {
        "page" | "tag" | "kind" | "from" | "to" | "done" | "state" | "parent" | "level"
        | "tags" | "ilinks" | "itags" | "aliases" | "contentType" | "perm" => true,
        "name" => matches!(
            root_tag,
            "page"
                | "tag"
                | "anchor"
                | "document"
                | "data"
                | "aspiring-page"
                | "page-alias"
                | "header"
        ),
        _ => false,
    }
}

fn is_payload_only(root_tag: &str, key: &str) -> bool {
    match key {
        "ref" | "body" | "content" | "pageDecoration" => true,
        "name" if matches!(root_tag, "task" | "item" | "paragraph") => true,
        "text" if matches!(root_tag, "task" | "item" | "paragraph") => true,
        _ => false,
    }
}

fn is_monotonic_forward_only(key: &str) -> bool {
    matches!(key, "lastModified" | "created" | "size" | "pos")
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
    pub(crate) eq_str: FxHashMap<u32, Roaring>,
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

    pub fn get_str_bitmap(&self, sym: u32) -> Option<&Roaring> {
        self.eq_str.get(&sym)
    }

    pub fn has_str_postings(&self) -> bool {
        !self.eq_str.is_empty()
    }

    pub fn iter_str_postings(&self) -> impl Iterator<Item = (u32, &Roaring)> {
        self.eq_str.iter().map(|(&sym, bm)| (sym, bm))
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
        let entry = self.eq_str.entry(sym);
        if matches!(entry, std::collections::hash_map::Entry::Vacant(_)) {
            self.sorted_dirty = true;
        }
        entry.or_default().insert(doc_id);
    }

    pub(crate) fn remove_str(&mut self, sym: u32, doc_id: u32) {
        if let Some(bm) = self.eq_str.get_mut(&sym) {
            bm.remove(doc_id);
            if bm.is_empty() {
                self.eq_str.remove(&sym);
                self.sorted_dirty = true;
            }
        }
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
            let unique = self.eq_str.len() + self.nums.len();
            if unique * 2 > doc_count {
                self.demoted_forward_only = true;
                self.eq_str = FxHashMap::default();
                self.nums.clear();
                self.sorted_syms = Vec::new();
                self.sorted_dirty = false;
            }
        }
    }

    pub fn ensure_sorted_str_syms(&mut self, pool: &StringPool) {
        if self.sorted_dirty {
            self.sorted_syms.clear();
            self.sorted_syms.extend(self.eq_str.keys().copied());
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
            + self.eq_str.values().map(|b| b.heap_bytes()).sum::<usize>()
            + self.nums.values().map(|b| b.heap_bytes()).sum::<usize>()
    }
}

#[derive(Clone, Copy)]
pub(crate) struct DocHeader {
    pub(crate) page_sym: u32,
    pub(crate) root_tag_sym: u32,
    pub(crate) ref_pos: u32,
    pub(crate) scalar_start: u32,
    pub(crate) scalar_len: u16,
    pub(crate) arr_start: u32,
    pub(crate) arr_len: u16,
    pub(crate) tag_start: u32,
    pub(crate) tag_len: u16,
}

pub struct IndexEngine {
    pub(crate) generation: u64,
    pub(crate) pool: StringPool,
    pub(crate) field_names: Vec<Box<str>>,
    pub(crate) field_map: FxHashMap<Box<str>, u16>,
    pub(crate) fields: Vec<FieldIndex>,
    pub(crate) tag_index: FxHashMap<u32, Roaring>,
    pub(crate) root_tag_index: FxHashMap<u32, Roaring>,
    pub(crate) primary_index: FxHashMap<(u32, u32, u32), u32>,
    pub(crate) live_docs: Roaring,
    pub(crate) free_ids: Vec<u32>,
    pub(crate) docs: Vec<DocHeader>,
    pub(crate) custom_refs: FxHashMap<u32, Box<str>>,
    pub(crate) page_docs: FxHashMap<u32, Vec<u32>>,

    pub(crate) scalar_field: Vec<u16>,
    pub(crate) scalar_tag: Vec<u8>,
    pub(crate) scalar_val: Vec<u32>,
    pub(crate) floats: Vec<f64>,

    pub(crate) arr_field: Vec<u16>,
    pub(crate) arr_sym: Vec<u32>,

    pub(crate) doc_tag_syms: Vec<u32>,

    pub(crate) dead_scalar_slots: usize,
    pub(crate) dead_arr_slots: usize,
    pub(crate) dead_tag_slots: usize,

    pub(crate) f_page: u16,
    pub(crate) f_tag: u16,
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
            pool: StringPool::default(),
            field_names: Vec::new(),
            field_map: FxHashMap::default(),
            fields: Vec::new(),
            tag_index: FxHashMap::default(),
            root_tag_index: FxHashMap::default(),
            primary_index: FxHashMap::default(),
            live_docs: Roaring::new(),
            free_ids: Vec::new(),
            docs: Vec::new(),
            custom_refs: FxHashMap::default(),
            page_docs: FxHashMap::default(),
            scalar_field: Vec::new(),
            scalar_tag: Vec::new(),
            scalar_val: Vec::new(),
            floats: Vec::new(),
            arr_field: Vec::new(),
            arr_sym: Vec::new(),
            doc_tag_syms: Vec::new(),
            dead_scalar_slots: 0,
            dead_arr_slots: 0,
            dead_tag_slots: 0,
            f_page: 0,
            f_tag: 0,
        };
        engine.f_page = engine.intern_field("page");
        engine.f_tag = engine.intern_field("tag");
        engine
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn pool(&self) -> &StringPool {
        &self.pool
    }

    pub fn field_index(&self, name: &str) -> Option<&FieldIndex> {
        self.lookup_field(name)
            .map(|fid| &self.fields[fid as usize])
    }

    pub fn page_doc_ids(&self, page: &str) -> &[u32] {
        self.pool
            .lookup(page)
            .and_then(|sym| self.page_docs.get(&sym))
            .map(Vec::as_slice)
            .unwrap_or(&[])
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
        let id = self.field_names.len() as u16;
        let boxed: Box<str> = name.into();
        self.field_names.push(boxed.clone());
        self.field_map.insert(boxed, id);
        let fi = FieldIndex {
            demoted_forward_only: is_monotonic_forward_only(name),
            ..FieldIndex::default()
        };
        self.fields.push(fi);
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
            self.docs.push(DocHeader {
                page_sym: 0,
                root_tag_sym: 0,
                ref_pos: REF_IS_PAGE,
                scalar_start: 0,
                scalar_len: 0,
                arr_start: 0,
                arr_len: 0,
                tag_start: 0,
                tag_len: TAG_IS_ROOT,
            });
            id
        }
    }

    fn parse_compact_ref_pos(page: &str, ref_str: &str) -> Option<u32> {
        if ref_str == page {
            return Some(REF_IS_PAGE);
        }
        let suffix = ref_str.strip_prefix(page)?.strip_prefix('@')?;
        if suffix.is_empty()
            || !suffix.bytes().all(|b| b.is_ascii_digit())
            || (suffix.starts_with('0') && suffix != "0")
        {
            return None;
        }
        suffix.parse::<u32>().ok().filter(|&p| p < REF_CUSTOM)
    }

    fn encode_ref(&mut self, doc_id: u32, page: &str, ref_str: &str) -> (u32, u32) {
        let ref_key_sym = self.pool.intern(clean_key(ref_str, page));
        let ref_pos = match Self::parse_compact_ref_pos(page, ref_str) {
            Some(pos) => pos,
            None => {
                self.custom_refs.insert(doc_id, ref_str.into());
                REF_CUSTOM
            }
        };
        (ref_pos, ref_key_sym)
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

    fn doc_ref_key<'a>(&'a self, doc_id: u32, buf: &'a mut String) -> &'a str {
        let hdr = self.docs[doc_id as usize];
        let page = self.pool.get(hdr.page_sym);
        match hdr.ref_pos {
            REF_IS_PAGE => page,
            REF_CUSTOM => {
                let full = self
                    .custom_refs
                    .get(&doc_id)
                    .map(|s| s.as_ref())
                    .unwrap_or(page);
                clean_key(full, page)
            }
            p => {
                buf.clear();
                let _ = write!(buf, "{p}");
                buf.as_str()
            }
        }
    }

    pub(crate) fn doc_locator(&self, doc_id: u32) -> DocLocator {
        let hdr = self.docs[doc_id as usize];
        DocLocator {
            doc_id,
            page: self.pool.get(hdr.page_sym).to_string(),
            tag: self.pool.get(hdr.root_tag_sym).to_string(),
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

        let mut buf = String::new();
        let ref_key_sym = {
            let rk = self.doc_ref_key(doc_id, &mut buf);
            self.pool.lookup(rk)
        };
        if let Some(rk_sym) = ref_key_sym {
            let key = (hdr.page_sym, hdr.root_tag_sym, rk_sym);
            if self.primary_index.get(&key).copied() == Some(doc_id) {
                self.primary_index.remove(&key);
            }
        }

        Self::remove_from_tag_map(&mut self.root_tag_index, hdr.root_tag_sym, doc_id);
        changed_tags.insert(hdr.root_tag_sym);

        if hdr.tag_len == TAG_IS_ROOT {
            Self::remove_from_tag_map(&mut self.tag_index, hdr.root_tag_sym, doc_id);
        } else {
            let t_start = hdr.tag_start as usize;
            let t_end = t_start + hdr.tag_len as usize;
            for i in t_start..t_end {
                let tsym = self.doc_tag_syms[i];
                Self::remove_from_tag_map(&mut self.tag_index, tsym, doc_id);
                changed_tags.insert(tsym);
            }
            self.dead_tag_slots += hdr.tag_len as usize;
        }

        self.fields[self.f_page as usize].remove_str(hdr.page_sym, doc_id);
        self.fields[self.f_page as usize].exists.remove(doc_id);
        self.fields[self.f_page as usize].str_docs.remove(doc_id);

        self.fields[self.f_tag as usize].remove_str(hdr.root_tag_sym, doc_id);
        self.fields[self.f_tag as usize].exists.remove(doc_id);
        self.fields[self.f_tag as usize].str_docs.remove(doc_id);

        let s_start = hdr.scalar_start as usize;
        let s_end = s_start + hdr.scalar_len as usize;
        for i in s_start..s_end {
            let fid = self.scalar_field[i] as usize;
            let tag = self.scalar_tag[i];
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
        }
        self.dead_arr_slots += hdr.arr_len as usize;

        if hdr.ref_pos == REF_CUSTOM {
            self.custom_refs.remove(&doc_id);
        }
        self.free_ids.push(doc_id);
    }

    fn record_overflow(&mut self, fid: u16, doc_id: u32) {
        self.fields[fid as usize].insert_overflow(doc_id);
        self.scalar_field.push(fid);
        self.scalar_tag.push(VAL_OVERFLOW);
        self.scalar_val.push(0);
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
                self.scalar_field.push(fid);
                self.scalar_tag.push(if *b { VAL_TRUE } else { VAL_FALSE });
                self.scalar_val.push(0);
            }
            Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    if (i32::MIN as i64..=i32::MAX as i64).contains(&i) {
                        let fi = &mut self.fields[fid as usize];
                        fi.insert_num(i as f64, doc_id);
                        fi.maybe_demote(exempt);
                        self.scalar_field.push(fid);
                        self.scalar_tag.push(VAL_I32);
                        self.scalar_val.push(i as i32 as u32);
                        return;
                    }
                }
                if let Some(f) = n.as_f64() {
                    let fi = &mut self.fields[fid as usize];
                    fi.insert_num(f, doc_id);
                    fi.maybe_demote(exempt);
                    let idx = self.floats.len() as u32;
                    self.floats.push(f);
                    self.scalar_field.push(fid);
                    self.scalar_tag.push(VAL_F64);
                    self.scalar_val.push(idx);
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
                self.scalar_field.push(fid);
                self.scalar_tag.push(VAL_STR);
                self.scalar_val.push(sym);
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
                    self.scalar_field.push(fid);
                    self.scalar_tag.push(VAL_EMPTY_ARR);
                    self.scalar_val.push(0);
                    return;
                }
                self.fields[fid as usize].exists.insert(doc_id);
                for item in items {
                    if let Some(s) = item.as_str() {
                        let sym = self.pool.intern(s);
                        self.fields[fid as usize].insert_str(sym, doc_id);
                        self.arr_field.push(fid);
                        self.arr_sym.push(sym);
                    }
                }
                self.fields[fid as usize].maybe_demote(exempt);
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
        let ref_key = clean_key(ref_str, page);
        let ref_key_sym = self.pool.intern(ref_key);

        if let Some(&old_id) = self
            .primary_index
            .get(&(page_sym, root_tag_sym, ref_key_sym))
        {
            if let Some(ids) = self.page_docs.get_mut(&page_sym) {
                ids.retain(|&id| id != old_id);
            }
            self.remove_doc(old_id, changed_tags);
        }

        let doc_id = self.alloc_doc_id();
        let (ref_pos, _) = self.encode_ref(doc_id, page, ref_str);
        self.primary_index
            .insert((page_sym, root_tag_sym, ref_key_sym), doc_id);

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

        let (tag_start, tag_len) = if unique_tags.len() == 1 && unique_tags[0] == root_tag_sym {
            (0, TAG_IS_ROOT)
        } else {
            let start = self.doc_tag_syms.len() as u32;
            let len = unique_tags.len().min(TAG_IS_ROOT as usize - 1) as u16;
            self.doc_tag_syms
                .extend_from_slice(&unique_tags[..len as usize]);
            (start, len)
        };

        let f_page = &mut self.fields[self.f_page as usize];
        f_page.str_docs.insert(doc_id);
        f_page.insert_str(page_sym, doc_id);

        let f_tag = &mut self.fields[self.f_tag as usize];
        f_tag.str_docs.insert(doc_id);
        f_tag.insert_str(root_tag_sym, doc_id);

        let scalar_start = self.scalar_field.len() as u32;
        let arr_start = self.arr_field.len() as u32;

        for (k, v) in map {
            self.index_value(root_tag, k, v, 1, doc_id);
        }

        let scalar_len = u16::try_from(self.scalar_field.len() as u32 - scalar_start)
            .expect("doc exceeds 65535 scalar fields");
        let arr_len = u16::try_from(self.arr_field.len() as u32 - arr_start)
            .expect("doc exceeds 65535 array entries");

        self.docs[doc_id as usize] = DocHeader {
            page_sym,
            root_tag_sym,
            ref_pos,
            scalar_start,
            scalar_len,
            arr_start,
            arr_len,
            tag_start,
            tag_len,
        };
        Some(doc_id)
    }

    fn finish_mutation(&mut self, changed_tags: FxHashSet<u32>) -> MutationResult {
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
            if let Some(doc_id) = self.insert_entry(page, page_sym, entry, changed_tags) {
                self.page_docs.entry(page_sym).or_default().push(doc_id);
            }
        }
    }

    pub fn replace_page(&mut self, page: &str, entries: &[IndexEntry]) -> MutationResult {
        let mut changed_tags = FxHashSet::default();
        let page_sym = self.pool.intern(page);
        if let Some(old_docs) = self.page_docs.remove(&page_sym) {
            for doc_id in old_docs {
                self.remove_doc(doc_id, &mut changed_tags);
            }
        }
        self.insert_entries(page, page_sym, entries, &mut changed_tags);
        self.finish_mutation(changed_tags)
    }

    pub fn upsert_page_objects(&mut self, page: &str, entries: &[IndexEntry]) -> MutationResult {
        let mut changed_tags = FxHashSet::default();
        let page_sym = self.pool.intern(page);
        self.insert_entries(page, page_sym, entries, &mut changed_tags);
        self.finish_mutation(changed_tags)
    }

    pub fn clear_page(&mut self, page: &str) -> MutationResult {
        let mut changed_tags = FxHashSet::default();
        if let Some(page_sym) = self.pool.lookup(page) {
            if let Some(old_docs) = self.page_docs.remove(&page_sym) {
                for doc_id in old_docs {
                    self.remove_doc(doc_id, &mut changed_tags);
                }
            }
        }
        self.finish_mutation(changed_tags)
    }

    pub fn delete_object(&mut self, page: &str, tag: &str, ref_str: &str) -> MutationResult {
        let mut changed_tags = FxHashSet::default();
        let ref_key = clean_key(ref_str, page);
        if let (Some(page_sym), Some(tag_sym), Some(ref_key_sym)) = (
            self.pool.lookup(page),
            self.pool.lookup(tag),
            self.pool.lookup(ref_key),
        ) {
            if let Some(&doc_id) = self.primary_index.get(&(page_sym, tag_sym, ref_key_sym)) {
                if let Some(ids) = self.page_docs.get_mut(&page_sym) {
                    ids.retain(|&id| id != doc_id);
                    if ids.is_empty() {
                        self.page_docs.remove(&page_sym);
                    }
                }
                self.remove_doc(doc_id, &mut changed_tags);
            } else if self.tag_index.contains_key(&tag_sym) {
                // Match legacy KV semantics: deleting a secondary tag unlinks only that tag
                // from `tag_index`, leaving the canonical document and its other tags alive.
                let mut matching_docs = Vec::new();
                if let Some(ids) = self.page_docs.get(&page_sym) {
                    let mut buf = String::new();
                    let tag_bm = &self.tag_index[&tag_sym];
                    for &doc_id in ids {
                        if tag_bm.contains(doc_id) && self.doc_ref_key(doc_id, &mut buf) == ref_key
                        {
                            matching_docs.push(doc_id);
                        }
                    }
                }
                for doc_id in matching_docs {
                    if Self::remove_from_tag_map(&mut self.tag_index, tag_sym, doc_id) {
                        changed_tags.insert(tag_sym);
                    }
                    let hdr = &mut self.docs[doc_id as usize];
                    if hdr.tag_len != TAG_IS_ROOT && hdr.tag_len > 0 {
                        let start = hdr.tag_start as usize;
                        let end = start + hdr.tag_len as usize;
                        if let Some(pos) = self.doc_tag_syms[start..end]
                            .iter()
                            .position(|&s| s == tag_sym)
                        {
                            self.doc_tag_syms.swap(start + pos, end - 1);
                            hdr.tag_len -= 1;
                            self.dead_tag_slots += 1;
                        }
                    }
                }
            }
        }
        self.finish_mutation(changed_tags)
    }

    pub fn get_by_ref(&self, page: &str, tag: &str, ref_str: &str) -> Option<DocLocator> {
        let page_sym = self.pool.lookup(page)?;
        let tag_sym = self.pool.lookup(tag)?;
        let ref_key = clean_key(ref_str, page);
        let ref_key_sym = self.pool.lookup(ref_key)?;

        if let Some(&doc_id) = self.primary_index.get(&(page_sym, tag_sym, ref_key_sym)) {
            return Some(self.doc_locator(doc_id));
        }

        let tag_bm = self.tag_index.get(&tag_sym)?;
        let ids = self.page_docs.get(&page_sym)?;
        let mut buf = String::new();
        for &doc_id in ids {
            if tag_bm.contains(doc_id) && self.doc_ref_key(doc_id, &mut buf) == ref_key {
                return Some(self.doc_locator(doc_id));
            }
        }
        None
    }

    pub fn get_doc_field_json(&self, doc_id: u32, field_name: &str) -> Value {
        if !self.live_docs.contains(doc_id) {
            return Value::Null;
        }
        let hdr = self.docs[doc_id as usize];
        if field_name == "page" {
            return Value::String(self.pool.get(hdr.page_sym).to_string());
        }
        if field_name == "tag" {
            return Value::String(self.pool.get(hdr.root_tag_sym).to_string());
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
            if self.scalar_field[i] == fid {
                return match self.scalar_tag[i] {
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
            + self.scalar_field.len() * 7
            + self.floats.len() * 8
            + self.arr_field.len() * 6
            + self.doc_tag_syms.len() * 4;
        IndexStats {
            generation: self.generation,
            pages: self.page_docs.len(),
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
