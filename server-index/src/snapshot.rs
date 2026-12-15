use crate::roaring::Roaring;
use crate::storage::{
    capacity_with_headroom, clean_key, push_column, unpack_scalar_field_tag, DocHeader, FieldIndex,
    IndexEngine, OrderedF64, PostingRef, COLD_INLINE_MAX, REF_CUSTOM, REF_IS_PAGE, SCALAR_FID_MASK,
    TAG_IS_ROOT, VAL_EMPTY_ARR, VAL_F64, VAL_FALSE, VAL_I32, VAL_OVERFLOW, VAL_STR, VAL_TRUE,
};
use crate::strings::StringPool;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::BTreeMap;
use std::fmt;

const SNAPSHOT_MAGIC: [u8; 4] = *b"SBS1";
const SNAPSHOT_VERSION: u16 = 2;
const HEADER_BYTES: usize = 20;

pub(crate) const DOC_CHUNK_SIZE: usize = 1024;
pub(crate) const SEC_META_POOL: usize = 0;
pub(crate) const SEC_TAGS_LIVEDOCS: usize = 1;

const KIND_META_POOL: u8 = 0;
const KIND_TAGS_LIVEDOCS: u8 = 1;
const KIND_DOC_CHUNK: u8 = 2;
const KIND_FIELD: u8 = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SectionDesc {
    MetaAndPool,
    TagsAndLiveDocs,
    DocChunk { start_doc: u32, end_doc: u32 },
    Field { fid: u16 },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SnapshotError {
    BadMagic,
    UnsupportedVersion(u16),
    UnexpectedEof,
    SectionIndexMismatch { expected: usize, actual: usize },
    SectionOutOfRange { section_idx: usize, count: usize },
    MissingHeaderSection,
    CorruptData(String),
}

impl fmt::Display for SnapshotError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SnapshotError::BadMagic => write!(f, "invalid snapshot magic"),
            SnapshotError::UnsupportedVersion(v) => write!(f, "unsupported snapshot version {v}"),
            SnapshotError::UnexpectedEof => write!(f, "unexpected end of snapshot section"),
            SnapshotError::SectionIndexMismatch { expected, actual } => {
                write!(
                    f,
                    "snapshot section index mismatch: expected {expected}, got {actual}"
                )
            }
            SnapshotError::SectionOutOfRange { section_idx, count } => {
                write!(
                    f,
                    "snapshot section index {section_idx} out of range (count: {count})"
                )
            }
            SnapshotError::MissingHeaderSection => {
                write!(f, "snapshot section 0 must be loaded first")
            }
            SnapshotError::CorruptData(msg) => write!(f, "corrupt snapshot data: {msg}"),
        }
    }
}

impl std::error::Error for SnapshotError {}

fn read_slice<'a>(data: &'a [u8], pos: &mut usize, len: usize) -> Result<&'a [u8], SnapshotError> {
    let end = pos.checked_add(len).ok_or(SnapshotError::UnexpectedEof)?;
    let slice = data.get(*pos..end).ok_or(SnapshotError::UnexpectedEof)?;
    *pos = end;
    Ok(slice)
}

fn read_u8(data: &[u8], pos: &mut usize) -> Result<u8, SnapshotError> {
    Ok(read_slice(data, pos, 1)?[0])
}

fn read_u16(data: &[u8], pos: &mut usize) -> Result<u16, SnapshotError> {
    let b = read_slice(data, pos, 2)?;
    Ok(u16::from_le_bytes([b[0], b[1]]))
}

fn read_u32(data: &[u8], pos: &mut usize) -> Result<u32, SnapshotError> {
    let b = read_slice(data, pos, 4)?;
    Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
}

fn read_u64(data: &[u8], pos: &mut usize) -> Result<u64, SnapshotError> {
    let b = read_slice(data, pos, 8)?;
    Ok(u64::from_le_bytes([
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
    ]))
}

fn read_str(data: &[u8], pos: &mut usize, len: usize) -> Result<String, SnapshotError> {
    let bytes = read_slice(data, pos, len)?;
    std::str::from_utf8(bytes)
        .map(|s| s.to_owned())
        .map_err(|_| SnapshotError::CorruptData("invalid UTF-8 string".into()))
}

fn map_decode_err(err: &'static str) -> SnapshotError {
    if err.starts_with("unexpected EOF") {
        SnapshotError::UnexpectedEof
    } else {
        SnapshotError::CorruptData(err.into())
    }
}

fn read_roaring(data: &[u8], pos: &mut usize) -> Result<Roaring, SnapshotError> {
    Roaring::try_read_bytes(data, pos).map_err(map_decode_err)
}

fn check_bitmap_bound(bm: &Roaring, limit: u64, label: &str) -> Result<(), SnapshotError> {
    if let Some(max_id) = bm.max() {
        if u64::from(max_id) >= limit {
            return Err(SnapshotError::CorruptData(format!(
                "{label} contains out-of-range doc_id {max_id} (limit {limit})"
            )));
        }
    }
    Ok(())
}

fn write_header(out: &mut Vec<u8>, kind: u8, section_idx: usize, generation: u64) {
    out.extend_from_slice(&SNAPSHOT_MAGIC);
    out.extend_from_slice(&SNAPSHOT_VERSION.to_le_bytes());
    out.push(kind);
    out.push(0);
    out.extend_from_slice(&(section_idx as u32).to_le_bytes());
    out.extend_from_slice(&generation.to_le_bytes());
}

fn parse_header(
    data: &[u8],
    expected_section_idx: usize,
) -> Result<(u8, u64, usize), SnapshotError> {
    if data.len() < 4 {
        return Err(SnapshotError::UnexpectedEof);
    }
    if data[0..4] != SNAPSHOT_MAGIC {
        return Err(SnapshotError::BadMagic);
    }
    if data.len() < HEADER_BYTES {
        return Err(SnapshotError::UnexpectedEof);
    }
    let mut pos = 4;
    let version = read_u16(data, &mut pos)?;
    if version != SNAPSHOT_VERSION {
        return Err(SnapshotError::UnsupportedVersion(version));
    }
    let kind = read_u8(data, &mut pos)?;
    let reserved = read_u8(data, &mut pos)?;
    if reserved != 0 {
        return Err(SnapshotError::CorruptData(
            "non-zero header reserved byte".into(),
        ));
    }
    let actual_idx = read_u32(data, &mut pos)? as usize;
    if actual_idx != expected_section_idx {
        return Err(SnapshotError::SectionIndexMismatch {
            expected: expected_section_idx,
            actual: actual_idx,
        });
    }
    let generation = read_u64(data, &mut pos)?;
    Ok((kind, generation, pos))
}

fn alloc_exact<T>(cap: usize) -> Result<Vec<T>, SnapshotError> {
    let mut v = Vec::new();
    v.try_reserve_exact(cap).map_err(|_| {
        SnapshotError::CorruptData("snapshot allocation exceeds memory limit".into())
    })?;
    Ok(v)
}

fn dead_placeholder_hdr() -> DocHeader {
    DocHeader {
        page_sym: 0,
        ref_pos: REF_IS_PAGE,
        scalar_start: 0,
        arr_start: 0,
        root_tag_id: 0,
        scalar_len: 0,
        arr_len: 0,
        tag_set_id: TAG_IS_ROOT,
    }
}

#[derive(Hash, PartialEq, Eq)]
enum CanonicalRefKey {
    IsPage,
    Num(u32),
    Custom(Box<str>),
}

fn canonical_ref_key(page_str: &str, ref_pos: u32, custom_ref: Option<&str>) -> CanonicalRefKey {
    match ref_pos {
        REF_IS_PAGE => match IndexEngine::parse_canonical_u32(page_str) {
            Some(p) => CanonicalRefKey::Num(p),
            None => CanonicalRefKey::IsPage,
        },
        REF_CUSTOM => {
            let full = custom_ref.unwrap_or(page_str);
            let rk = clean_key(full, page_str);
            if let Some(p) = IndexEngine::parse_canonical_u32(rk) {
                CanonicalRefKey::Num(p)
            } else if rk == page_str {
                CanonicalRefKey::IsPage
            } else {
                CanonicalRefKey::Custom(rk.into())
            }
        }
        p => CanonicalRefKey::Num(p),
    }
}

fn doc_matches_canonical_ref(
    engine: &IndexEngine,
    existing_id: u32,
    page_str: &str,
    ref_pos: u32,
    custom_ref: Option<&str>,
) -> bool {
    match ref_pos {
        REF_IS_PAGE => {
            let parsed_num = IndexEngine::parse_canonical_u32(page_str);
            engine.doc_matches_ref_key(existing_id, page_str, page_str, parsed_num)
        }
        REF_CUSTOM => {
            let full = custom_ref.unwrap_or(page_str);
            let rk = clean_key(full, page_str);
            let parsed_num = IndexEngine::parse_canonical_u32(rk);
            engine.doc_matches_ref_key(existing_id, page_str, rk, parsed_num)
        }
        p => {
            let existing_pos = engine.docs[existing_id as usize].ref_pos;
            if existing_pos == p {
                true
            } else if existing_pos == REF_IS_PAGE {
                IndexEngine::parse_canonical_u32(page_str) == Some(p)
            } else if existing_pos == REF_CUSTOM {
                let full = engine
                    .custom_refs
                    .get(&existing_id)
                    .map(|s| s.as_ref())
                    .unwrap_or(page_str);
                let rk = clean_key(full, page_str);
                IndexEngine::parse_canonical_u32(rk) == Some(p)
            } else {
                false
            }
        }
    }
}

#[inline(always)]
fn take_u8(rem: &mut &[u8]) -> Result<u8, SnapshotError> {
    let (&b, tail) = rem.split_first().ok_or(SnapshotError::UnexpectedEof)?;
    *rem = tail;
    Ok(b)
}

#[inline(always)]
fn take_u16(rem: &mut &[u8]) -> Result<u16, SnapshotError> {
    if rem.len() < 2 {
        return Err(SnapshotError::UnexpectedEof);
    }
    let (b, tail) = rem.split_at(2);
    *rem = tail;
    Ok(u16::from_le_bytes([b[0], b[1]]))
}

#[inline(always)]
fn take_u32(rem: &mut &[u8]) -> Result<u32, SnapshotError> {
    if rem.len() < 4 {
        return Err(SnapshotError::UnexpectedEof);
    }
    let (b, tail) = rem.split_at(4);
    *rem = tail;
    Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
}

#[inline(always)]
fn take_u64(rem: &mut &[u8]) -> Result<u64, SnapshotError> {
    if rem.len() < 8 {
        return Err(SnapshotError::UnexpectedEof);
    }
    let (b, tail) = rem.split_at(8);
    *rem = tail;
    Ok(u64::from_le_bytes([
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
    ]))
}

fn take_str<'a>(rem: &mut &'a [u8], len: usize) -> Result<&'a str, SnapshotError> {
    if rem.len() < len {
        return Err(SnapshotError::UnexpectedEof);
    }
    let (b, tail) = rem.split_at(len);
    *rem = tail;
    std::str::from_utf8(b).map_err(|_| SnapshotError::CorruptData("invalid UTF-8 string".into()))
}

fn build_chunk_seen_set(
    pool: &StringPool,
    docs: &[DocHeader],
    start_doc: u32,
    end_doc_excl: u32,
    live_bits: &[u64; 16],
    chunk_custom_refs: &[(u32, Box<str>)],
) -> FxHashSet<(u32, u16, CanonicalRefKey)> {
    let mut set = FxHashSet::with_capacity_and_hasher(
        (end_doc_excl - start_doc) as usize,
        Default::default(),
    );
    for prev_id in start_doc..end_doc_excl {
        let lp = (prev_id - start_doc) as usize;
        if (live_bits[lp >> 6] & (1u64 << (lp & 63))) == 0 {
            continue;
        }
        let hdr = docs[prev_id as usize];
        let page_str = pool.get(hdr.page_sym);
        let custom = if hdr.ref_pos == REF_CUSTOM {
            chunk_custom_refs
                .iter()
                .rev()
                .find(|(id, _)| *id == prev_id)
                .map(|(_, s)| s.as_ref())
        } else {
            None
        };
        let rk = canonical_ref_key(page_str, hdr.ref_pos, custom);
        set.insert((hdr.page_sym, hdr.root_tag_id, rk));
    }
    set
}

impl IndexEngine {
    pub fn snapshot_section_count(&self) -> usize {
        self.section_directory.len()
    }

    pub fn dirty_sections(&self) -> Vec<usize> {
        self.dirty_flags
            .iter()
            .enumerate()
            .filter_map(|(idx, &dirty)| dirty.then_some(idx))
            .collect()
    }

    pub fn clear_dirty_sections(&mut self) {
        self.dirty_flags.fill(false);
    }

    pub fn save_snapshot_section(&self, section_idx: usize, out: &mut Vec<u8>) {
        let desc = *self
            .section_directory
            .get(section_idx)
            .unwrap_or_else(|| panic!("invalid snapshot section index {section_idx}"));

        match desc {
            SectionDesc::MetaAndPool => self.write_meta_pool_section(out),
            SectionDesc::TagsAndLiveDocs => self.write_tags_livedocs_section(out),
            SectionDesc::DocChunk { start_doc, end_doc } => {
                self.write_doc_chunk_section(section_idx, start_doc, end_doc, out);
            }
            SectionDesc::Field { fid } => {
                self.write_field_section(section_idx, fid, out);
            }
        }
    }

    pub fn load_snapshot_section(
        &mut self,
        section_idx: usize,
        data: &[u8],
    ) -> Result<u32, SnapshotError> {
        let (kind, gen, mut pos) = parse_header(data, section_idx)?;
        if section_idx == SEC_META_POOL {
            if kind != KIND_META_POOL {
                return Err(SnapshotError::CorruptData(
                    "section 0 does not have meta/pool kind".into(),
                ));
            }
            let engine = Self::parse_meta_pool_section(gen, data, &mut pos)?;
            if pos != data.len() {
                return Err(SnapshotError::CorruptData(
                    "trailing bytes in meta/pool section".into(),
                ));
            }
            *self = engine;
            return Ok(self.section_directory.len() as u32);
        }

        if !self.header_loaded {
            return Err(SnapshotError::MissingHeaderSection);
        }

        let desc =
            *self
                .section_directory
                .get(section_idx)
                .ok_or(SnapshotError::SectionOutOfRange {
                    section_idx,
                    count: self.section_directory.len(),
                })?;

        match (desc, kind) {
            (SectionDesc::TagsAndLiveDocs, KIND_TAGS_LIVEDOCS) => {
                self.load_tags_livedocs_section(gen, data, &mut pos)?;
            }
            (SectionDesc::DocChunk { start_doc, end_doc }, KIND_DOC_CHUNK) => {
                self.load_doc_chunk_section(section_idx, start_doc, end_doc, gen, data, &mut pos)?;
            }
            (SectionDesc::Field { fid }, KIND_FIELD) => {
                self.load_field_section(fid, gen, data, &mut pos)?;
            }
            _ => {
                return Err(SnapshotError::CorruptData(
                    "snapshot section kind does not match directory".into(),
                ));
            }
        }

        self.dirty_flags[section_idx] = false;
        Ok(self.section_directory.len() as u32)
    }

    fn count_live_floats(&self) -> u32 {
        if self.dead_scalar_slots == 0 {
            return self.floats.len() as u32;
        }
        let mut count = 0u32;
        self.live_docs.for_each(|doc_id| {
            let hdr = self.docs[doc_id as usize];
            let s = hdr.scalar_start as usize;
            let e = s + hdr.scalar_len as usize;
            for i in s..e {
                let (_, tag) = unpack_scalar_field_tag(self.scalar_field_tag[i]);
                if tag == VAL_F64 {
                    count += 1;
                }
            }
            true
        });
        count
    }

    fn write_meta_pool_section(&self, out: &mut Vec<u8>) {
        write_header(out, KIND_META_POOL, SEC_META_POOL, self.generation);
        self.pool.write_bytes(out);
        out.extend_from_slice(&self.f_page.to_le_bytes());
        out.extend_from_slice(&self.f_tag.to_le_bytes());
        out.extend_from_slice(&(self.field_names.len() as u16).to_le_bytes());
        for name in &self.field_names {
            let bytes = name.as_bytes();
            out.extend_from_slice(&(bytes.len() as u16).to_le_bytes());
            out.extend_from_slice(bytes);
        }

        let total_docs = self.docs.len() as u32;
        let total_scalars = (self.scalar_field_tag.len() - self.dead_scalar_slots) as u32;
        let total_arrs = (self.arr_field.len() - self.dead_arr_slots) as u32;
        let total_floats = self.count_live_floats();
        out.extend_from_slice(&total_docs.to_le_bytes());
        out.extend_from_slice(&total_scalars.to_le_bytes());
        out.extend_from_slice(&total_arrs.to_le_bytes());
        out.extend_from_slice(&total_floats.to_le_bytes());

        out.extend_from_slice(&(self.root_tag_syms.len() as u32).to_le_bytes());
        for &sym in &self.root_tag_syms {
            out.extend_from_slice(&sym.to_le_bytes());
        }

        out.extend_from_slice(&(self.tag_sets.len() as u32).to_le_bytes());
        for tset in &self.tag_sets {
            out.extend_from_slice(&(tset.len() as u16).to_le_bytes());
            for &sym in tset.iter() {
                out.extend_from_slice(&sym.to_le_bytes());
            }
        }

        self.page_field_absent.write_bytes(out);

        out.extend_from_slice(&(self.section_directory.len() as u32).to_le_bytes());
        for &desc in &self.section_directory {
            match desc {
                SectionDesc::MetaAndPool => out.push(KIND_META_POOL),
                SectionDesc::TagsAndLiveDocs => out.push(KIND_TAGS_LIVEDOCS),
                SectionDesc::DocChunk { start_doc, end_doc } => {
                    out.push(KIND_DOC_CHUNK);
                    out.extend_from_slice(&start_doc.to_le_bytes());
                    out.extend_from_slice(&end_doc.to_le_bytes());
                }
                SectionDesc::Field { fid } => {
                    out.push(KIND_FIELD);
                    out.extend_from_slice(&fid.to_le_bytes());
                }
            }
        }
    }

    fn parse_meta_pool_section(
        gen: u64,
        data: &[u8],
        pos: &mut usize,
    ) -> Result<IndexEngine, SnapshotError> {
        let pool = StringPool::try_read_bytes(data, pos).map_err(map_decode_err)?;
        let f_page = read_u16(data, pos)?;
        let f_tag = read_u16(data, pos)?;
        let field_count = read_u16(data, pos)? as usize;

        if field_count > (SCALAR_FID_MASK as usize) + 1 {
            return Err(SnapshotError::CorruptData(
                "field count exceeds 4096 limit".into(),
            ));
        }
        let max_fields = (data.len().saturating_sub(*pos)) / 2;
        if field_count > max_fields {
            return Err(SnapshotError::UnexpectedEof);
        }
        let mut field_names = Vec::with_capacity(field_count);
        let mut field_map = FxHashMap::default();
        for fid in 0..field_count {
            let name_len = read_u16(data, pos)? as usize;
            let name = read_str(data, pos, name_len)?;
            let boxed: Box<str> = name.into();
            if field_map.insert(boxed.clone(), fid as u16).is_some() {
                return Err(SnapshotError::CorruptData("duplicate field name".into()));
            }
            field_names.push(boxed);
        }
        if (f_page as usize) >= field_count || (f_tag as usize) >= field_count {
            return Err(SnapshotError::CorruptData(
                "built-in field id out of range".into(),
            ));
        }
        if field_names[f_page as usize].as_ref() != "page"
            || field_names[f_tag as usize].as_ref() != "tag"
        {
            return Err(SnapshotError::CorruptData(
                "built-in field name mismatch".into(),
            ));
        }

        let total_docs = read_u32(data, pos)?;
        let total_scalars = read_u32(data, pos)?;
        let total_arrs = read_u32(data, pos)?;
        let total_floats = read_u32(data, pos)?;

        let root_tag_count = read_u32(data, pos)? as usize;
        if root_tag_count > u16::MAX as usize + 1
            || root_tag_count > data.len().saturating_sub(*pos) / 4
        {
            return Err(SnapshotError::CorruptData(
                "invalid root_tag_syms count".into(),
            ));
        }
        let mut root_tag_syms = Vec::with_capacity(root_tag_count);
        let mut root_tag_id_map = FxHashMap::default();
        for id in 0..root_tag_count {
            let sym = read_u32(data, pos)?;
            if (sym as usize) >= pool.len() || root_tag_id_map.insert(sym, id as u16).is_some() {
                return Err(SnapshotError::CorruptData(
                    "invalid or duplicate root_tag_syms entry".into(),
                ));
            }
            root_tag_syms.push(sym);
        }

        let tag_set_count = read_u32(data, pos)? as usize;
        if tag_set_count >= TAG_IS_ROOT as usize
            || tag_set_count > data.len().saturating_sub(*pos) / 2
        {
            return Err(SnapshotError::CorruptData("invalid tag_sets count".into()));
        }
        let mut tag_sets = Vec::with_capacity(tag_set_count);
        let mut tag_set_map = FxHashMap::default();
        for id in 0..tag_set_count {
            let len = read_u16(data, pos)? as usize;
            if len > data.len().saturating_sub(*pos) / 4 {
                return Err(SnapshotError::UnexpectedEof);
            }
            let mut syms = Vec::with_capacity(len);
            let mut prev: Option<u32> = None;
            for _ in 0..len {
                let sym = read_u32(data, pos)?;
                if (sym as usize) >= pool.len() {
                    return Err(SnapshotError::CorruptData(
                        "tag_set symbol out of range".into(),
                    ));
                }
                if let Some(p) = prev {
                    if sym <= p {
                        return Err(SnapshotError::CorruptData(
                            "tag_set symbols not strictly sorted".into(),
                        ));
                    }
                }
                prev = Some(sym);
                syms.push(sym);
            }
            let boxed: Box<[u32]> = syms.into_boxed_slice();
            if tag_set_map.insert(boxed.clone(), id as u16).is_some() {
                return Err(SnapshotError::CorruptData("duplicate tag_set".into()));
            }
            tag_sets.push(boxed);
        }

        let page_field_absent = read_roaring(data, pos)?;

        let dir_len = read_u32(data, pos)? as usize;
        if dir_len < 2 || dir_len > data.len().saturating_sub(*pos) {
            return Err(SnapshotError::CorruptData(
                "invalid section directory length".into(),
            ));
        }

        let mut section_directory = Vec::with_capacity(dir_len);
        let mut doc_chunk_sections = Vec::new();
        let mut field_sections = vec![usize::MAX; field_count];
        let mut next_doc_start = 0u32;

        for idx in 0..dir_len {
            let kind = read_u8(data, pos)?;
            match kind {
                KIND_META_POOL => {
                    if idx != SEC_META_POOL {
                        return Err(SnapshotError::CorruptData(
                            "unexpected meta/pool descriptor position".into(),
                        ));
                    }
                    section_directory.push(SectionDesc::MetaAndPool);
                }
                KIND_TAGS_LIVEDOCS => {
                    if idx != SEC_TAGS_LIVEDOCS {
                        return Err(SnapshotError::CorruptData(
                            "unexpected tags descriptor position".into(),
                        ));
                    }
                    section_directory.push(SectionDesc::TagsAndLiveDocs);
                }
                KIND_DOC_CHUNK => {
                    if idx < 2 {
                        return Err(SnapshotError::CorruptData(
                            "doc chunk descriptor in reserved slot".into(),
                        ));
                    }
                    let start_doc = read_u32(data, pos)?;
                    let end_doc = read_u32(data, pos)?;
                    if start_doc != next_doc_start
                        || end_doc <= start_doc
                        || (end_doc - start_doc) as usize != DOC_CHUNK_SIZE
                    {
                        return Err(SnapshotError::CorruptData(
                            "invalid or non-contiguous doc chunk bounds".into(),
                        ));
                    }
                    next_doc_start = end_doc;
                    doc_chunk_sections.push(idx);
                    section_directory.push(SectionDesc::DocChunk { start_doc, end_doc });
                }
                KIND_FIELD => {
                    if idx < 2 {
                        return Err(SnapshotError::CorruptData(
                            "field descriptor in reserved slot".into(),
                        ));
                    }
                    let fid = read_u16(data, pos)?;
                    let slot = field_sections.get_mut(fid as usize).ok_or_else(|| {
                        SnapshotError::CorruptData("field id out of range".into())
                    })?;
                    if *slot != usize::MAX {
                        return Err(SnapshotError::CorruptData(
                            "duplicate field section descriptor".into(),
                        ));
                    }
                    *slot = idx;
                    section_directory.push(SectionDesc::Field { fid });
                }
                _ => {
                    return Err(SnapshotError::CorruptData(
                        "unknown section descriptor kind".into(),
                    ));
                }
            }
        }

        if field_sections.contains(&usize::MAX) {
            return Err(SnapshotError::CorruptData(
                "missing field section descriptor".into(),
            ));
        }

        let max_doc_cap = (doc_chunk_sections.len() as u64) * (DOC_CHUNK_SIZE as u64);
        if u64::from(total_docs) > max_doc_cap {
            return Err(SnapshotError::CorruptData(
                "total_docs exceeds doc chunk capacity".into(),
            ));
        }
        if total_docs == 0 && (total_scalars > 0 || total_arrs > 0 || total_floats > 0) {
            return Err(SnapshotError::CorruptData(
                "non-zero forward column totals with zero docs".into(),
            ));
        }
        if u64::from(total_scalars) > u64::from(total_docs) * u64::from(u16::MAX)
            || u64::from(total_arrs) > u64::from(total_docs) * u64::from(u16::MAX)
            || total_floats > total_scalars
        {
            return Err(SnapshotError::CorruptData(
                "forward column totals exceed document limits".into(),
            ));
        }
        check_bitmap_bound(&page_field_absent, max_doc_cap, "page_field_absent")?;

        // Columns that grow with every edit get headroom (`push_column`).
        let docs = alloc_exact(capacity_with_headroom(total_docs as usize))?;
        let scalar_field_tag = alloc_exact(capacity_with_headroom(total_scalars as usize))?;
        let scalar_val = alloc_exact(capacity_with_headroom(total_scalars as usize))?;
        let arr_field = alloc_exact(capacity_with_headroom(total_arrs as usize))?;
        let arr_sym = alloc_exact(capacity_with_headroom(total_arrs as usize))?;
        let floats = alloc_exact(capacity_with_headroom(total_floats as usize))?;

        let mut fields = Vec::with_capacity(field_count);
        fields.resize_with(field_count, FieldIndex::default);
        let dirty_flags = vec![false; section_directory.len()];
        let mut chunk_loaded = vec![false; section_directory.len()];
        chunk_loaded[SEC_META_POOL] = true;

        Ok(IndexEngine {
            generation: gen,
            pool,
            field_names,
            field_map,
            fields,
            tag_index: FxHashMap::default(),
            root_tag_index: FxHashMap::default(),
            root_tag_syms,
            root_tag_id_map,
            tag_sets,
            tag_set_map,
            page_field_absent,
            live_docs: Roaring::new(),
            free_ids: Vec::new(),
            docs,
            custom_refs: FxHashMap::default(),
            scalar_field_tag,
            scalar_val,
            floats,
            arr_field,
            arr_sym,
            dead_scalar_slots: 0,
            dead_arr_slots: 0,
            f_page,
            f_tag,
            section_directory,
            doc_chunk_sections,
            field_sections,
            dirty_flags,
            header_loaded: true,
            chunk_loaded,
            loaded_chunk_live_docs: Roaring::new(),
        })
    }

    fn write_tags_livedocs_section(&self, out: &mut Vec<u8>) {
        write_header(out, KIND_TAGS_LIVEDOCS, SEC_TAGS_LIVEDOCS, self.generation);
        self.live_docs.write_bytes(out);

        let mut root_entries: Vec<(u32, &Roaring)> =
            self.root_tag_index.iter().map(|(&s, b)| (s, b)).collect();
        root_entries.sort_unstable_by_key(|&(s, _)| s);
        out.extend_from_slice(&(root_entries.len() as u32).to_le_bytes());
        for (sym, bm) in root_entries {
            out.extend_from_slice(&sym.to_le_bytes());
            bm.write_bytes(out);
        }

        let mut tag_entries: Vec<(u32, &Roaring)> =
            self.tag_index.iter().map(|(&s, b)| (s, b)).collect();
        tag_entries.sort_unstable_by_key(|&(s, _)| s);
        out.extend_from_slice(&(tag_entries.len() as u32).to_le_bytes());
        for (sym, bm) in tag_entries {
            out.extend_from_slice(&sym.to_le_bytes());
            bm.write_bytes(out);
        }
    }

    fn load_tags_livedocs_section(
        &mut self,
        gen: u64,
        data: &[u8],
        pos: &mut usize,
    ) -> Result<(), SnapshotError> {
        let max_doc_cap = (self.doc_chunk_sections.len() as u64) * (DOC_CHUNK_SIZE as u64);
        let live_docs = read_roaring(data, pos)?;
        check_bitmap_bound(&live_docs, max_doc_cap, "live_docs")?;

        let root_count = read_u32(data, pos)? as usize;
        let max_root = (data.len().saturating_sub(*pos)) / 6;
        if root_count > max_root {
            return Err(SnapshotError::UnexpectedEof);
        }
        let mut root_tag_index = FxHashMap::default();
        let mut seen_root = FxHashSet::default();
        for _ in 0..root_count {
            let sym = read_u32(data, pos)?;
            if (sym as usize) >= self.pool.len() || !seen_root.insert(sym) {
                return Err(SnapshotError::CorruptData(
                    "invalid or duplicate root tag symbol".into(),
                ));
            }
            let bm = read_roaring(data, pos)?;
            check_bitmap_bound(&bm, max_doc_cap, "root_tag_index")?;
            if !bm.and_not(&live_docs).is_empty() {
                return Err(SnapshotError::CorruptData(
                    "root_tag_index references non-live doc".into(),
                ));
            }
            root_tag_index.insert(sym, bm);
        }

        let tag_count = read_u32(data, pos)? as usize;
        let max_tag = (data.len().saturating_sub(*pos)) / 6;
        if tag_count > max_tag {
            return Err(SnapshotError::UnexpectedEof);
        }
        let mut tag_index = FxHashMap::default();
        let mut seen_tag = FxHashSet::default();
        for _ in 0..tag_count {
            let sym = read_u32(data, pos)?;
            if (sym as usize) >= self.pool.len() || !seen_tag.insert(sym) {
                return Err(SnapshotError::CorruptData(
                    "invalid or duplicate tag symbol".into(),
                ));
            }
            let bm = read_roaring(data, pos)?;
            check_bitmap_bound(&bm, max_doc_cap, "tag_index")?;
            if !bm.and_not(&live_docs).is_empty() {
                return Err(SnapshotError::CorruptData(
                    "tag_index references non-live doc".into(),
                ));
            }
            tag_index.insert(sym, bm);
        }

        if *pos != data.len() {
            return Err(SnapshotError::CorruptData(
                "trailing bytes in tags section".into(),
            ));
        }

        if !self.page_field_absent.and_not(&live_docs).is_empty() {
            return Err(SnapshotError::CorruptData(
                "page_field_absent references non-live doc".into(),
            ));
        }

        for fi in &self.fields {
            if !fi.exists.and_not(&live_docs).is_empty() {
                return Err(SnapshotError::CorruptData(
                    "loaded field exists bitmap references non-live doc".into(),
                ));
            }
        }

        for &sec_idx in &self.doc_chunk_sections {
            if !self.chunk_loaded[sec_idx] {
                continue;
            }
            if let SectionDesc::DocChunk { start_doc, end_doc } = self.section_directory[sec_idx] {
                for doc_id in start_doc..end_doc {
                    if live_docs.contains(doc_id) != self.loaded_chunk_live_docs.contains(doc_id) {
                        return Err(SnapshotError::CorruptData(
                            "live_docs does not match loaded doc chunk slots".into(),
                        ));
                    }
                }
            }
        }

        self.live_docs = live_docs;
        self.root_tag_index = root_tag_index;
        self.tag_index = tag_index;
        self.chunk_loaded[SEC_TAGS_LIVEDOCS] = true;
        self.generation = self.generation.max(gen);
        Ok(())
    }

    fn write_doc_chunk_section(
        &self,
        section_idx: usize,
        start_doc: u32,
        end_doc: u32,
        out: &mut Vec<u8>,
    ) {
        write_header(out, KIND_DOC_CHUNK, section_idx, self.generation);
        let actual_end = (end_doc as usize).min(self.docs.len()) as u32;
        out.extend_from_slice(&start_doc.to_le_bytes());
        out.extend_from_slice(&actual_end.to_le_bytes());

        for doc_id in start_doc..actual_end {
            if !self.live_docs.contains(doc_id) {
                out.push(0);
                continue;
            }
            out.push(1);
            let hdr = self.docs[doc_id as usize];
            out.extend_from_slice(&hdr.page_sym.to_le_bytes());
            out.extend_from_slice(&hdr.root_tag_id.to_le_bytes());
            out.extend_from_slice(&hdr.tag_set_id.to_le_bytes());
            out.extend_from_slice(&hdr.ref_pos.to_le_bytes());
            if hdr.ref_pos == REF_CUSTOM {
                let custom = self
                    .custom_refs
                    .get(&doc_id)
                    .map(|s| s.as_bytes())
                    .unwrap_or(&[]);
                out.extend_from_slice(&(custom.len() as u32).to_le_bytes());
                out.extend_from_slice(custom);
            }

            out.extend_from_slice(&hdr.scalar_len.to_le_bytes());
            let s_start = hdr.scalar_start as usize;
            let s_end = s_start + hdr.scalar_len as usize;
            for i in s_start..s_end {
                let packed = self.scalar_field_tag[i];
                out.extend_from_slice(&packed.to_le_bytes());
                let (_, tag) = unpack_scalar_field_tag(packed);
                match tag {
                    VAL_STR | VAL_I32 => {
                        out.extend_from_slice(&self.scalar_val[i].to_le_bytes());
                    }
                    VAL_F64 => {
                        let f = self.floats[self.scalar_val[i] as usize];
                        out.extend_from_slice(&f.to_bits().to_le_bytes());
                    }
                    _ => {}
                }
            }

            out.extend_from_slice(&hdr.arr_len.to_le_bytes());
            let a_start = hdr.arr_start as usize;
            let a_end = a_start + hdr.arr_len as usize;
            for i in a_start..a_end {
                out.extend_from_slice(&self.arr_field[i].to_le_bytes());
                out.extend_from_slice(&self.arr_sym[i].to_le_bytes());
            }
        }
    }

    fn load_doc_chunk_section(
        &mut self,
        section_idx: usize,
        desc_start_doc: u32,
        desc_end_doc: u32,
        gen: u64,
        data: &[u8],
        pos: &mut usize,
    ) -> Result<(), SnapshotError> {
        let mut rem = &data[*pos..];
        let start_doc = take_u32(&mut rem)?;
        let actual_end = take_u32(&mut rem)?;
        if start_doc != desc_start_doc || actual_end <= start_doc || actual_end > desc_end_doc {
            return Err(SnapshotError::CorruptData(
                "doc chunk range mismatch".into(),
            ));
        }
        let doc_count = (actual_end - start_doc) as usize;
        if doc_count > rem.len() {
            return Err(SnapshotError::UnexpectedEof);
        }

        let reloading = self.chunk_loaded[section_idx];
        let orig_docs_len = self.docs.len();
        let orig_scalars_len = self.scalar_field_tag.len();
        let orig_arrs_len = self.arr_field.len();
        let orig_floats_len = self.floats.len();
        let saved_old_docs: Option<Vec<DocHeader>> = if reloading {
            let old_end = orig_docs_len.min(desc_end_doc as usize);
            if (start_doc as usize) < old_end {
                Some(self.docs[start_doc as usize..old_end].to_vec())
            } else {
                Some(Vec::new())
            }
        } else {
            None
        };

        if self.docs.len() < actual_end as usize {
            self.docs
                .resize(actual_end as usize, dead_placeholder_hdr());
        }

        let res = self.load_doc_chunk_inner(
            section_idx,
            desc_start_doc,
            desc_end_doc,
            start_doc,
            actual_end,
            doc_count,
            reloading,
            saved_old_docs.as_deref(),
            &mut rem,
        );
        match res {
            Ok(()) => {
                *pos = data.len() - rem.len();
                self.chunk_loaded[section_idx] = true;
                self.generation = self.generation.max(gen);
                Ok(())
            }
            Err(e) => {
                self.scalar_field_tag.truncate(orig_scalars_len);
                self.scalar_val.truncate(orig_scalars_len);
                self.arr_field.truncate(orig_arrs_len);
                self.arr_sym.truncate(orig_arrs_len);
                self.floats.truncate(orig_floats_len);
                if let Some(old) = saved_old_docs {
                    let restore_end = start_doc as usize + old.len();
                    self.docs[start_doc as usize..restore_end].copy_from_slice(&old);
                    if orig_docs_len < self.docs.len() {
                        self.docs.truncate(orig_docs_len);
                    }
                } else {
                    if orig_docs_len < self.docs.len() {
                        self.docs.truncate(orig_docs_len);
                    }
                    let wipe_end = (actual_end as usize).min(orig_docs_len);
                    for hdr in &mut self.docs[start_doc as usize..wipe_end] {
                        *hdr = dead_placeholder_hdr();
                    }
                }
                Err(e)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn load_doc_chunk_inner(
        &mut self,
        _section_idx: usize,
        desc_start_doc: u32,
        desc_end_doc: u32,
        start_doc: u32,
        actual_end: u32,
        doc_count: usize,
        reloading: bool,
        saved_old_docs: Option<&[DocHeader]>,
        rem: &mut &[u8],
    ) -> Result<(), SnapshotError> {
        let pool_len = self.pool.len();
        let field_count = self.field_names.len();
        let root_tag_count = self.root_tag_syms.len();
        let tag_set_count = self.tag_sets.len();
        let reloading_section = reloading;
        let check_cross_chunk = reloading_section || !self.loaded_chunk_live_docs.is_empty();
        let f_page_loaded = self.chunk_loaded[self.field_sections[self.f_page as usize]];

        let mut live_bits = [0u64; 16];
        let mut live_count = 0usize;
        let mut chunk_custom_refs: Vec<(u32, Box<str>)> = Vec::new();
        let mut external_check_slots: Vec<u32> = Vec::new();

        let mut cur_page_sym = u32::MAX;
        let mut cur_page_run_start = start_doc;
        let mut completed_pages: Option<FxHashSet<u32>> = None;
        let mut fallback_seen: Option<FxHashSet<(u32, u16, CanonicalRefKey)>> = None;

        let mut cur_ext_page_sym = u32::MAX;
        let mut cur_page_has_external = false;

        for doc_id in start_doc..actual_end {
            let is_live = take_u8(rem)?;
            match is_live {
                0 => {
                    self.docs[doc_id as usize] = dead_placeholder_hdr();
                }
                1 => {
                    let local = (doc_id - start_doc) as usize;
                    live_bits[local >> 6] |= 1u64 << (local & 63);
                    live_count += 1;

                    let page_sym = take_u32(rem)?;
                    let root_tag_id = take_u16(rem)?;
                    let tag_set_id = take_u16(rem)?;
                    if (page_sym as usize) >= pool_len
                        || (root_tag_id as usize) >= root_tag_count
                        || (tag_set_id != TAG_IS_ROOT && (tag_set_id as usize) >= tag_set_count)
                    {
                        return Err(SnapshotError::CorruptData(
                            "doc page/root_tag_id/tag_set_id out of range".into(),
                        ));
                    }
                    let ref_pos = take_u32(rem)?;
                    let custom_ref: Option<Box<str>> = if ref_pos == REF_CUSTOM {
                        let clen = take_u32(rem)? as usize;
                        Some(take_str(rem, clen)?.into())
                    } else {
                        None
                    };

                    if check_cross_chunk && f_page_loaded && page_sym != cur_ext_page_sym {
                        cur_ext_page_sym = page_sym;
                        let f_page = &self.fields[self.f_page as usize];
                        cur_page_has_external = match f_page.get_str_posting(page_sym) {
                            None => false,
                            Some(PostingRef::Slice(slice)) => {
                                if slice.is_empty()
                                    || (slice[0] >= desc_start_doc
                                        && slice[slice.len() - 1] < desc_end_doc)
                                {
                                    false
                                } else {
                                    let mut ext = false;
                                    for &existing_id in slice {
                                        if existing_id >= desc_start_doc
                                            && existing_id < desc_end_doc
                                        {
                                            continue;
                                        }
                                        let chunk_idx = (existing_id as usize) / DOC_CHUNK_SIZE;
                                        if self
                                            .doc_chunk_sections
                                            .get(chunk_idx)
                                            .is_some_and(|&sec| self.chunk_loaded[sec])
                                            && self.loaded_chunk_live_docs.contains(existing_id)
                                        {
                                            ext = true;
                                            break;
                                        }
                                    }
                                    ext
                                }
                            }
                            Some(posting) => {
                                let mut ext = false;
                                posting.for_each(|existing_id| {
                                    if existing_id >= desc_start_doc && existing_id < desc_end_doc {
                                        return true;
                                    }
                                    let chunk_idx = (existing_id as usize) / DOC_CHUNK_SIZE;
                                    if self
                                        .doc_chunk_sections
                                        .get(chunk_idx)
                                        .is_some_and(|&sec| self.chunk_loaded[sec])
                                        && self.loaded_chunk_live_docs.contains(existing_id)
                                    {
                                        ext = true;
                                        return false;
                                    }
                                    true
                                });
                                ext
                            }
                        };
                    }

                    if fallback_seen.is_none() && page_sym != cur_page_sym {
                        if cur_page_sym != u32::MAX {
                            completed_pages
                                .get_or_insert_with(FxHashSet::default)
                                .insert(cur_page_sym);
                        }
                        if completed_pages
                            .as_ref()
                            .is_some_and(|s| s.contains(&page_sym))
                        {
                            fallback_seen = Some(build_chunk_seen_set(
                                &self.pool,
                                &self.docs,
                                start_doc,
                                doc_id,
                                &live_bits,
                                &chunk_custom_refs,
                            ));
                        } else {
                            cur_page_sym = page_sym;
                            cur_page_run_start = doc_id;
                        }
                    }

                    if fallback_seen.is_none() && (doc_id - cur_page_run_start) >= 32 {
                        fallback_seen = Some(build_chunk_seen_set(
                            &self.pool,
                            &self.docs,
                            start_doc,
                            doc_id,
                            &live_bits,
                            &chunk_custom_refs,
                        ));
                    }

                    if let Some(seen) = &mut fallback_seen {
                        let page_str = self.pool.get(page_sym);
                        let rk = canonical_ref_key(page_str, ref_pos, custom_ref.as_deref());
                        if !seen.insert((page_sym, root_tag_id, rk)) {
                            return Err(SnapshotError::CorruptData(
                                "duplicate canonical primary key in doc chunk".into(),
                            ));
                        }
                    } else {
                        for prev_id in cur_page_run_start..doc_id {
                            let lp = (prev_id - start_doc) as usize;
                            if (live_bits[lp >> 6] & (1u64 << (lp & 63))) == 0 {
                                continue;
                            }
                            let prev = self.docs[prev_id as usize];
                            if prev.root_tag_id == root_tag_id {
                                let is_dup = if ref_pos < REF_CUSTOM && prev.ref_pos < REF_CUSTOM {
                                    ref_pos == prev.ref_pos
                                } else {
                                    let page_str = self.pool.get(page_sym);
                                    let rk_cur =
                                        canonical_ref_key(page_str, ref_pos, custom_ref.as_deref());
                                    let prev_custom = if prev.ref_pos == REF_CUSTOM {
                                        chunk_custom_refs
                                            .iter()
                                            .rev()
                                            .find(|(id, _)| *id == prev_id)
                                            .map(|(_, s)| s.as_ref())
                                    } else {
                                        None
                                    };
                                    let rk_prev =
                                        canonical_ref_key(page_str, prev.ref_pos, prev_custom);
                                    rk_cur == rk_prev
                                };
                                if is_dup {
                                    return Err(SnapshotError::CorruptData(
                                        "duplicate canonical primary key in doc chunk".into(),
                                    ));
                                }
                            }
                        }
                    }

                    if cur_page_has_external {
                        external_check_slots.push(doc_id);
                    }
                    if let Some(custom) = custom_ref {
                        chunk_custom_refs.push((doc_id, custom));
                    }

                    let scalar_start = self.scalar_field_tag.len() as u32;
                    let scalar_len = take_u16(rem)?;
                    if (scalar_len as usize) > rem.len() / 2 {
                        return Err(SnapshotError::UnexpectedEof);
                    }
                    for _ in 0..scalar_len {
                        let packed = take_u16(rem)?;
                        let (fid, tag) = unpack_scalar_field_tag(packed);
                        if (fid as usize) >= field_count {
                            return Err(SnapshotError::CorruptData(
                                "scalar field id out of range".into(),
                            ));
                        }
                        let val = match tag {
                            VAL_FALSE | VAL_TRUE | VAL_OVERFLOW | VAL_EMPTY_ARR => 0,
                            VAL_STR => {
                                let sym = take_u32(rem)?;
                                if (sym as usize) >= pool_len {
                                    return Err(SnapshotError::CorruptData(
                                        "scalar string sym out of range".into(),
                                    ));
                                }
                                sym
                            }
                            VAL_I32 => take_u32(rem)?,
                            VAL_F64 => {
                                let bits = take_u64(rem)?;
                                let f_idx = self.floats.len() as u32;
                                push_column(&mut self.floats, f64::from_bits(bits));
                                f_idx
                            }
                            _ => {
                                return Err(SnapshotError::CorruptData(
                                    "unknown scalar value tag".into(),
                                ));
                            }
                        };
                        push_column(&mut self.scalar_field_tag, packed);
                        push_column(&mut self.scalar_val, val);
                    }

                    let arr_start = self.arr_field.len() as u32;
                    let arr_len = take_u16(rem)?;
                    if (arr_len as usize) > rem.len() / 6 {
                        return Err(SnapshotError::UnexpectedEof);
                    }
                    for _ in 0..arr_len {
                        let fid = take_u16(rem)?;
                        let sym = take_u32(rem)?;
                        if (fid as usize) >= field_count || (sym as usize) >= pool_len {
                            return Err(SnapshotError::CorruptData(
                                "array entry field/sym out of range".into(),
                            ));
                        }
                        push_column(&mut self.arr_field, fid);
                        push_column(&mut self.arr_sym, sym);
                    }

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
                }
                _ => {
                    return Err(SnapshotError::CorruptData("invalid doc live marker".into()));
                }
            }
        }

        if !rem.is_empty() {
            return Err(SnapshotError::CorruptData(
                "trailing bytes in doc chunk section".into(),
            ));
        }

        if self.chunk_loaded[SEC_TAGS_LIVEDOCS]
            && !self.live_docs.matches_chunk_bitmask(
                start_doc,
                (desc_end_doc - start_doc) as usize,
                &live_bits,
            )
        {
            return Err(SnapshotError::CorruptData(
                "doc chunk live/dead slots mismatch live_docs bitmap".into(),
            ));
        }

        if check_cross_chunk {
            if f_page_loaded {
                let f_page = &self.fields[self.f_page as usize];
                for &doc_id in &external_check_slots {
                    let hdr = self.docs[doc_id as usize];
                    if let Some(posting) = f_page.get_str_posting(hdr.page_sym) {
                        let page_str = self.pool.get(hdr.page_sym);
                        let custom = if hdr.ref_pos == REF_CUSTOM {
                            chunk_custom_refs
                                .iter()
                                .rev()
                                .find(|(id, _)| *id == doc_id)
                                .map(|(_, s)| s.as_ref())
                        } else {
                            None
                        };
                        let mut collision = false;
                        posting.for_each(|existing_id| {
                            if existing_id >= desc_start_doc && existing_id < desc_end_doc {
                                return true;
                            }
                            let chunk_idx = (existing_id as usize) / DOC_CHUNK_SIZE;
                            if !self
                                .doc_chunk_sections
                                .get(chunk_idx)
                                .is_some_and(|&sec| self.chunk_loaded[sec])
                                || !self.loaded_chunk_live_docs.contains(existing_id)
                            {
                                return true;
                            }
                            if self.docs[existing_id as usize].root_tag_id == hdr.root_tag_id
                                && doc_matches_canonical_ref(
                                    self,
                                    existing_id,
                                    page_str,
                                    hdr.ref_pos,
                                    custom,
                                )
                            {
                                collision = true;
                                return false;
                            }
                            true
                        });
                        if collision {
                            return Err(SnapshotError::CorruptData(
                                "duplicate canonical primary key across chunks".into(),
                            ));
                        }
                    }
                }
            } else {
                let mut by_page: FxHashMap<u32, Vec<u32>> = FxHashMap::default();
                for doc_id in start_doc..actual_end {
                    let local = (doc_id - start_doc) as usize;
                    if (live_bits[local >> 6] & (1u64 << (local & 63))) != 0 {
                        by_page
                            .entry(self.docs[doc_id as usize].page_sym)
                            .or_default()
                            .push(doc_id);
                    }
                }
                let mut collision = false;
                self.loaded_chunk_live_docs.for_each(|existing_id| {
                    if reloading_section
                        && existing_id >= desc_start_doc
                        && existing_id < desc_end_doc
                    {
                        return true;
                    }
                    let existing_hdr = self.docs[existing_id as usize];
                    if let Some(slot_ids) = by_page.get(&existing_hdr.page_sym) {
                        let page_str = self.pool.get(existing_hdr.page_sym);
                        for &doc_id in slot_ids {
                            let hdr = self.docs[doc_id as usize];
                            if existing_hdr.root_tag_id == hdr.root_tag_id {
                                let custom = if hdr.ref_pos == REF_CUSTOM {
                                    chunk_custom_refs
                                        .iter()
                                        .rev()
                                        .find(|(id, _)| *id == doc_id)
                                        .map(|(_, s)| s.as_ref())
                                } else {
                                    None
                                };
                                if doc_matches_canonical_ref(
                                    self,
                                    existing_id,
                                    page_str,
                                    hdr.ref_pos,
                                    custom,
                                ) {
                                    collision = true;
                                    return false;
                                }
                            }
                        }
                    }
                    true
                });
                if collision {
                    return Err(SnapshotError::CorruptData(
                        "duplicate canonical primary key across chunks".into(),
                    ));
                }
            }
        }

        if let Some(old_docs) = saved_old_docs {
            let old_end = (start_doc as usize + old_docs.len()) as u32;
            for doc_id in start_doc..old_end {
                if !self.loaded_chunk_live_docs.contains(doc_id) {
                    continue;
                }
                let old_hdr = old_docs[(doc_id - start_doc) as usize];
                self.dead_scalar_slots += old_hdr.scalar_len as usize;
                self.dead_arr_slots += old_hdr.arr_len as usize;
                self.custom_refs.remove(&doc_id);
                self.loaded_chunk_live_docs.remove(doc_id);
                if doc_id >= actual_end {
                    self.docs[doc_id as usize] = dead_placeholder_hdr();
                }
            }
            self.free_ids
                .retain(|&id| id < desc_start_doc || id >= desc_end_doc);
        }

        for (doc_id, custom) in chunk_custom_refs {
            self.custom_refs.insert(doc_id, custom);
        }

        if live_count < doc_count {
            for offset in 0..doc_count {
                if (live_bits[offset >> 6] & (1u64 << (offset & 63))) == 0 {
                    self.free_ids.push(start_doc + offset as u32);
                }
            }
        }

        self.loaded_chunk_live_docs
            .insert_chunk_bitmask(start_doc, &live_bits);

        Ok(())
    }

    fn write_field_section(&self, section_idx: usize, fid: u16, out: &mut Vec<u8>) {
        write_header(out, KIND_FIELD, section_idx, self.generation);
        let fi = &self.fields[fid as usize];
        out.extend_from_slice(&fid.to_le_bytes());
        out.push(u8::from(fi.demoted_forward_only));

        fi.exists.write_bytes(out);
        fi.str_docs.write_bytes(out);
        fi.num_docs.write_bytes(out);
        fi.bool_docs.write_bytes(out);
        fi.overflow_docs.write_bytes(out);
        fi.bool_true.write_bytes(out);
        fi.bool_false.write_bytes(out);

        let mut str_entries: Vec<(u32, PostingRef<'_>)> = Vec::with_capacity(fi.str_unique_count);
        if fi.delta_str.is_empty() {
            for idx in 0..fi.cold_syms.len() {
                str_entries.push((fi.cold_syms[idx], fi.cold_posting_at(idx)));
            }
        } else {
            let mut delta_sorted: Vec<(u32, Option<&Roaring>)> =
                fi.delta_str.iter().map(|(&s, o)| (s, o.as_ref())).collect();
            delta_sorted.sort_unstable_by_key(|&(s, _)| s);

            let mut ci = 0usize;
            let mut di = 0usize;
            while ci < fi.cold_syms.len() && di < delta_sorted.len() {
                let cs = fi.cold_syms[ci];
                let ds = delta_sorted[di].0;
                if cs < ds {
                    str_entries.push((cs, fi.cold_posting_at(ci)));
                    ci += 1;
                } else if cs == ds {
                    ci += 1;
                    if let Some(bm) = delta_sorted[di].1 {
                        if !bm.is_empty() {
                            str_entries.push((ds, PostingRef::Bitmap(bm)));
                        }
                    }
                    di += 1;
                } else {
                    if let Some(bm) = delta_sorted[di].1 {
                        if !bm.is_empty() {
                            str_entries.push((ds, PostingRef::Bitmap(bm)));
                        }
                    }
                    di += 1;
                }
            }
            while ci < fi.cold_syms.len() {
                str_entries.push((fi.cold_syms[ci], fi.cold_posting_at(ci)));
                ci += 1;
            }
            while di < delta_sorted.len() {
                let ds = delta_sorted[di].0;
                if let Some(bm) = delta_sorted[di].1 {
                    if !bm.is_empty() {
                        str_entries.push((ds, PostingRef::Bitmap(bm)));
                    }
                }
                di += 1;
            }
        }

        let inline_doc_id_count: u32 = str_entries
            .iter()
            .filter(|(_, p)| p.is_inline_eligible())
            .map(|(_, p)| p.len())
            .sum();
        out.extend_from_slice(&inline_doc_id_count.to_le_bytes());
        out.extend_from_slice(&(str_entries.len() as u32).to_le_bytes());
        for (sym, posting) in str_entries {
            out.extend_from_slice(&sym.to_le_bytes());
            posting.write_bytes(out);
        }

        out.extend_from_slice(&(fi.nums.len() as u32).to_le_bytes());
        for (ord_f, bm) in &fi.nums {
            out.extend_from_slice(&ord_f.0.to_le_bytes());
            bm.write_bytes(out);
        }
    }

    fn load_field_section(
        &mut self,
        expected_fid: u16,
        gen: u64,
        data: &[u8],
        pos: &mut usize,
    ) -> Result<(), SnapshotError> {
        let fid = read_u16(data, pos)?;
        if fid != expected_fid || (fid as usize) >= self.fields.len() {
            return Err(SnapshotError::CorruptData("field id mismatch".into()));
        }
        let demoted_byte = read_u8(data, pos)?;
        let demoted_forward_only = match demoted_byte {
            0 => false,
            1 => true,
            _ => {
                return Err(SnapshotError::CorruptData(
                    "invalid field demotion flag".into(),
                ));
            }
        };
        if fid == self.f_page && demoted_forward_only {
            return Err(SnapshotError::CorruptData(
                "page field cannot be demoted".into(),
            ));
        }

        let max_doc_cap = (self.doc_chunk_sections.len() as u64) * (DOC_CHUNK_SIZE as u64);
        let exists = read_roaring(data, pos)?;
        check_bitmap_bound(&exists, max_doc_cap, "field exists")?;
        if self.chunk_loaded[SEC_TAGS_LIVEDOCS] && !exists.and_not(&self.live_docs).is_empty() {
            return Err(SnapshotError::CorruptData(
                "field exists bitmap references non-live doc".into(),
            ));
        }

        let str_docs = read_roaring(data, pos)?;
        let num_docs = read_roaring(data, pos)?;
        let bool_docs = read_roaring(data, pos)?;
        let overflow_docs = read_roaring(data, pos)?;
        let bool_true = read_roaring(data, pos)?;
        let bool_false = read_roaring(data, pos)?;
        for (name, bm) in [
            ("str_docs", &str_docs),
            ("num_docs", &num_docs),
            ("bool_docs", &bool_docs),
            ("overflow_docs", &overflow_docs),
            ("bool_true", &bool_true),
            ("bool_false", &bool_false),
        ] {
            check_bitmap_bound(bm, max_doc_cap, name)?;
            if !bm.and_not(&exists).is_empty() {
                return Err(SnapshotError::CorruptData(format!(
                    "field {name} bitmap references doc missing from exists"
                )));
            }
        }

        let inline_doc_id_count = read_u32(data, pos)? as usize;
        let str_count = read_u32(data, pos)? as usize;
        if demoted_forward_only && (str_count > 0 || inline_doc_id_count > 0) {
            return Err(SnapshotError::CorruptData(
                "demoted field has string postings".into(),
            ));
        }
        let rem = data.len().saturating_sub(*pos);
        if str_count > rem / 6 || inline_doc_id_count > rem / 2 {
            return Err(SnapshotError::UnexpectedEof);
        }

        let mut cold_syms = alloc_exact(str_count)?;
        let mut cold_pos = alloc_exact(str_count)?;
        let mut cold_len = alloc_exact(str_count)?;
        let mut cold_doc_ids = alloc_exact(inline_doc_id_count)?;
        let mut cold_large = Vec::new();
        let mut prev_sym: Option<u32> = None;

        for _ in 0..str_count {
            let sym = read_u32(data, pos)?;
            if (sym as usize) >= self.pool.len() {
                return Err(SnapshotError::CorruptData(
                    "field string sym out of range".into(),
                ));
            }
            if let Some(prev) = prev_sym {
                if sym <= prev {
                    return Err(SnapshotError::CorruptData(
                        "field cold_str not strictly sorted".into(),
                    ));
                }
            }
            prev_sym = Some(sym);

            let start_doc_idx = cold_doc_ids.len();
            match Roaring::try_read_into_slice_or_roaring(
                data,
                pos,
                COLD_INLINE_MAX,
                &mut cold_doc_ids,
            )
            .map_err(map_decode_err)?
            {
                None => {
                    let slice = &cold_doc_ids[start_doc_idx..];
                    if slice.is_empty() {
                        return Err(SnapshotError::CorruptData(
                            "empty roaring bitmap in field string postings".into(),
                        ));
                    }
                    let max_id = *slice.last().unwrap();
                    if u64::from(max_id) >= max_doc_cap {
                        return Err(SnapshotError::CorruptData(format!(
                            "field cold_str contains out-of-range doc_id {max_id} (limit {max_doc_cap})"
                        )));
                    }
                    for &id in slice {
                        if !exists.contains(id) {
                            return Err(SnapshotError::CorruptData(
                                "field cold_str bitmap references doc missing from exists".into(),
                            ));
                        }
                    }
                    cold_syms.push(sym);
                    cold_pos.push(start_doc_idx as u32);
                    cold_len.push(slice.len() as u16);
                }
                Some(bm) => {
                    if bm.is_empty() {
                        return Err(SnapshotError::CorruptData(
                            "empty roaring bitmap in field string postings".into(),
                        ));
                    }
                    check_bitmap_bound(&bm, max_doc_cap, "field cold_str")?;
                    if !bm.and_not(&exists).is_empty() {
                        return Err(SnapshotError::CorruptData(
                            "field cold_str bitmap references doc missing from exists".into(),
                        ));
                    }
                    cold_syms.push(sym);
                    cold_pos.push(cold_large.len() as u32);
                    cold_len.push(u16::MAX);
                    cold_large.push(bm);
                }
            }
        }

        let num_count = read_u32(data, pos)? as usize;
        if demoted_forward_only && num_count > 0 {
            return Err(SnapshotError::CorruptData(
                "demoted field has numeric postings".into(),
            ));
        }
        let max_num = (data.len().saturating_sub(*pos)) / 10;
        if num_count > max_num {
            return Err(SnapshotError::UnexpectedEof);
        }
        let mut nums = BTreeMap::new();
        let mut prev_num: Option<OrderedF64> = None;
        for _ in 0..num_count {
            let key = OrderedF64(read_u64(data, pos)?);
            if let Some(prev) = prev_num {
                if key <= prev {
                    return Err(SnapshotError::CorruptData(
                        "field nums not strictly sorted".into(),
                    ));
                }
            }
            prev_num = Some(key);
            let bm = read_roaring(data, pos)?;
            if bm.is_empty() {
                return Err(SnapshotError::CorruptData(
                    "empty roaring bitmap in field numeric postings".into(),
                ));
            }
            check_bitmap_bound(&bm, max_doc_cap, "field nums")?;
            if !bm.and_not(&exists).is_empty() {
                return Err(SnapshotError::CorruptData(
                    "field nums bitmap references doc missing from exists".into(),
                ));
            }
            nums.insert(key, bm);
        }

        if *pos != data.len() {
            return Err(SnapshotError::CorruptData(
                "trailing bytes in field section".into(),
            ));
        }

        let str_unique_count = cold_syms.len();
        let sorted_dirty = !cold_syms.is_empty();
        self.fields[fid as usize] = FieldIndex {
            exists,
            str_docs,
            num_docs,
            bool_docs,
            overflow_docs,
            bool_true,
            bool_false,
            cold_syms,
            cold_pos,
            cold_len,
            cold_doc_ids,
            cold_large,
            delta_str: FxHashMap::default(),
            str_unique_count,
            nums,
            demoted_forward_only,
            sorted_syms: Vec::new(),
            sorted_dirty,
        };
        self.chunk_loaded[self.field_sections[fid as usize]] = true;
        self.generation = self.generation.max(gen);
        Ok(())
    }
}
