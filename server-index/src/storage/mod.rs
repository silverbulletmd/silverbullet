use crate::field_index::FieldIndex;
use crate::roaring::Roaring;
use crate::snapshot::{Sections, SEC_META_POOL, SEC_TAGS_LIVEDOCS};
use crate::strings::StringPool;
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::Value;

mod lookup;
mod mutation;
mod policy;

pub use lookup::{DocLocator, IndexStats};
pub use mutation::{IndexEntry, Mutation, MutationResult};
pub(crate) use policy::is_builtin_exempt;
use policy::{is_monotonic_forward_only, is_payload_only};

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

pub fn clean_key<'a>(ref_str: &'a str, page: &str) -> &'a str {
    ref_str
        .strip_prefix(page)
        .and_then(|rest| rest.strip_prefix('@'))
        .unwrap_or(ref_str)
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

type PageDocs<'a> = FxHashMap<(&'a str, &'a str), usize>;

fn entry_identity<'a>(page: &'a str, entry: &'a IndexEntry) -> Option<(&'a str, &'a str)> {
    let root_tag = entry.object.get("tag")?.as_str()?;
    let reference = entry
        .object
        .get("ref")
        .and_then(Value::as_str)
        .unwrap_or(page);
    Some((root_tag, clean_key(reference, page)))
}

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

    pub(crate) sections: Sections,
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
            sections: Sections::new(),
        };
        engine.f_page = engine.intern_field("page");
        engine.f_tag = engine.intern_field("tag");
        engine.sections.clear_dirty();
        engine
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn pool(&self) -> &StringPool {
        &self.pool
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
        self.sections.mark(SEC_META_POOL);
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
        self.sections.mark(SEC_META_POOL);
        id
    }

    pub fn field_index(&self, name: &str) -> Option<&FieldIndex> {
        self.lookup_field(name)
            .map(|fid| &self.fields[fid as usize])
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
        self.sections.add_field(id);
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
            self.sections.cover_doc(id);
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
            self.sections.mark(SEC_META_POOL);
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
        self.sections.mark(SEC_TAGS_LIVEDOCS);
        self.sections.mark_doc(doc_id);

        self.fields[self.f_page as usize].remove_str(hdr.page_sym, doc_id);
        self.fields[self.f_page as usize].exists.remove(doc_id);
        self.fields[self.f_page as usize].str_docs.remove(doc_id);
        self.fields[self.f_page as usize]
            .overflow_docs
            .remove(doc_id);
        self.sections.mark_field(self.f_page);

        self.fields[self.f_tag as usize].remove_str(root_tag_sym, doc_id);
        self.fields[self.f_tag as usize].exists.remove(doc_id);
        self.fields[self.f_tag as usize].str_docs.remove(doc_id);
        self.sections.mark_field(self.f_tag);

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
            self.sections.mark_field(fid_u16);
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
            self.sections.mark_field(fid as u16);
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
        self.sections.mark_field(fid);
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
                self.sections.mark_field(fid);
                self.push_scalar(fid, if *b { VAL_TRUE } else { VAL_FALSE }, 0);
            }
            Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    if (i32::MIN as i64..=i32::MAX as i64).contains(&i) {
                        let fi = &mut self.fields[fid as usize];
                        fi.insert_num(i as f64, doc_id);
                        fi.maybe_demote(exempt);
                        self.sections.mark_field(fid);
                        self.push_scalar(fid, VAL_I32, i as i32 as u32);
                        return;
                    }
                }
                if let Some(f) = n.as_f64() {
                    let fi = &mut self.fields[fid as usize];
                    fi.insert_num(f, doc_id);
                    fi.maybe_demote(exempt);
                    self.sections.mark_field(fid);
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
                self.sections.mark_field(fid);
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
                    self.sections.mark_field(fid);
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
                self.sections.mark_field(fid);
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
        slot: Option<&mut Option<u32>>,
    ) -> Option<u32> {
        let map = entry.object.as_object()?;
        let root_tag = map.get("tag").and_then(|v| v.as_str())?;
        let ref_str = map.get("ref").and_then(|v| v.as_str()).unwrap_or(page);

        let root_tag_sym = self.pool.intern(root_tag);
        let root_tag_id = self.intern_root_tag_id(root_tag_sym);
        let mut old_id = None;
        if let Some(id) = &slot {
            old_id = **id;
        } else if let Some(posting) = self.fields[self.f_page as usize].get_str_posting(page_sym) {
            let ref_key = clean_key(ref_str, page);
            let parsed_num = Self::parse_canonical_u32(ref_key);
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
        if let Some(slot) = slot {
            *slot = Some(doc_id);
        }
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
                    self.sections.mark(SEC_META_POOL);
                }
            }
            Some(Value::String(s)) if s == page => {}
            Some(_) => {
                self.fields[self.f_page as usize]
                    .overflow_docs
                    .insert(doc_id);
                if self.page_field_absent.insert(doc_id) {
                    self.sections.mark(SEC_META_POOL);
                }
            }
        }
        self.sections.mark_field(self.f_page);

        let f_tag = &mut self.fields[self.f_tag as usize];
        f_tag.str_docs.insert(doc_id);
        f_tag.insert_str(root_tag_sym, doc_id);
        self.sections.mark_field(self.f_tag);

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
        self.sections.mark(SEC_TAGS_LIVEDOCS);
        self.sections.mark_doc(doc_id);
        Some(doc_id)
    }

    fn finish_mutation(
        &mut self,
        old_pool_len: usize,
        changed_tags: FxHashSet<u32>,
    ) -> MutationResult {
        if self.pool.len() != old_pool_len {
            self.sections.mark(SEC_META_POOL);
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
        if entries.len() < 128 {
            for entry in entries {
                self.insert_entry(page, page_sym, entry, changed_tags, None);
            }
            return;
        }
        // Borrow keys from the batch. One pass over the page avoids scanning
        // its growing posting per insertion, with scratch space bounded by the batch.
        let mut slots = PageDocs::with_capacity_and_hasher(entries.len(), Default::default());
        let mut ids = vec![None; entries.len()];
        for (i, entry) in entries.iter().enumerate() {
            if let Some(key) = entry_identity(page, entry) {
                slots.insert(key, i);
            }
        }
        if let Some(posting) = self.fields[self.f_page as usize].get_str_posting(page_sym) {
            posting.for_each(|id| {
                let tag = self.pool.get(self.doc_root_tag_sym(id));
                let reference = self.format_ref(id);
                if let Some(&i) = slots.get(&(tag, clean_key(&reference, page))) {
                    ids[i] = Some(id);
                }
                true
            });
        }
        for entry in entries {
            if let Some(key) = entry_identity(page, entry) {
                self.insert_entry(
                    page,
                    page_sym,
                    entry,
                    changed_tags,
                    Some(&mut ids[slots[&key]]),
                );
            }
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
                    let hdr = self.docs[doc_id as usize];
                    let root_tag_sym = self.root_tag_syms[hdr.root_tag_id as usize];
                    if Self::remove_from_tag_map(&mut self.tag_index, tag_sym, doc_id) {
                        // Queries over the root tag that also name this one
                        // (`index.pages("book")`) listen on the root tag.
                        changed_tags.insert(tag_sym);
                        changed_tags.insert(root_tag_sym);
                        self.sections.mark(SEC_TAGS_LIVEDOCS);
                    }
                    if hdr.tag_set_id != TAG_IS_ROOT {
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
                            self.sections.mark_doc(doc_id);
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
            fi.merge_delta_to_cold(&self.pool);
        }
    }
}
