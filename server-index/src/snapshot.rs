use crate::roaring::Roaring;
use crate::storage::{
    clean_key, DocHeader, FieldIndex, IndexEngine, OrderedF64, REF_CUSTOM, REF_IS_PAGE,
    TAG_IS_ROOT, VAL_EMPTY_ARR, VAL_F64, VAL_FALSE, VAL_I32, VAL_OVERFLOW, VAL_STR, VAL_TRUE,
};
use crate::strings::StringPool;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::BTreeMap;
use std::fmt;
use std::fmt::Write as _;

const SNAPSHOT_MAGIC: [u8; 4] = *b"SBS1";
const SNAPSHOT_VERSION: u16 = 1;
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

fn dead_placeholder_hdr() -> DocHeader {
    DocHeader {
        page_sym: 0,
        root_tag_sym: 0,
        ref_pos: REF_IS_PAGE,
        scalar_start: 0,
        scalar_len: 0,
        arr_start: 0,
        arr_len: 0,
        tag_start: 0,
        tag_len: TAG_IS_ROOT,
    }
}

struct ParsedScalar {
    fid: u16,
    tag: u8,
    val: u32,
    float_val: Option<f64>,
}

struct ParsedLiveDoc {
    doc_id: u32,
    page_sym: u32,
    root_tag_sym: u32,
    ref_pos: u32,
    ref_key_sym: u32,
    custom_ref: Option<Box<str>>,
    scalars: Vec<ParsedScalar>,
    arrays: Vec<(u16, u32)>,
    tags: Option<Vec<u32>>,
}

enum ParsedDocSlot {
    Dead(u32),
    Live(ParsedLiveDoc),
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

        let mut fields = Vec::with_capacity(field_count);
        fields.resize_with(field_count, FieldIndex::default);
        let dirty_flags = vec![false; section_directory.len()];
        let chunk_loaded = vec![false; section_directory.len()];

        Ok(IndexEngine {
            generation: gen,
            pool,
            field_names,
            field_map,
            fields,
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
            out.extend_from_slice(&hdr.root_tag_sym.to_le_bytes());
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
                out.extend_from_slice(&self.scalar_field[i].to_le_bytes());
                let tag = self.scalar_tag[i];
                out.push(tag);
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

            out.extend_from_slice(&hdr.tag_len.to_le_bytes());
            if hdr.tag_len != TAG_IS_ROOT {
                let t_start = hdr.tag_start as usize;
                let t_end = t_start + hdr.tag_len as usize;
                for i in t_start..t_end {
                    out.extend_from_slice(&self.doc_tag_syms[i].to_le_bytes());
                }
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
        let start_doc = read_u32(data, pos)?;
        let actual_end = read_u32(data, pos)?;
        if start_doc != desc_start_doc || actual_end <= start_doc || actual_end > desc_end_doc {
            return Err(SnapshotError::CorruptData(
                "doc chunk range mismatch".into(),
            ));
        }
        let doc_count = (actual_end - start_doc) as usize;
        if doc_count > data.len().saturating_sub(*pos) {
            return Err(SnapshotError::UnexpectedEof);
        }

        let pool_len = self.pool.len();
        let field_count = self.field_names.len();
        let mut parsed_slots = Vec::with_capacity(doc_count);
        let mut ref_buf = String::new();
        let mut seen_keys = FxHashSet::default();

        for doc_id in start_doc..actual_end {
            let is_live = read_u8(data, pos)?;
            match is_live {
                0 => parsed_slots.push(ParsedDocSlot::Dead(doc_id)),
                1 => {
                    let page_sym = read_u32(data, pos)?;
                    let root_tag_sym = read_u32(data, pos)?;
                    if (page_sym as usize) >= pool_len || (root_tag_sym as usize) >= pool_len {
                        return Err(SnapshotError::CorruptData(
                            "doc page/tag sym out of range".into(),
                        ));
                    }
                    let ref_pos = read_u32(data, pos)?;
                    let custom_ref = if ref_pos == REF_CUSTOM {
                        let clen = read_u32(data, pos)? as usize;
                        let s = read_str(data, pos, clen)?;
                        Some(s.into_boxed_str())
                    } else {
                        None
                    };

                    let page_str = self.pool.get(page_sym);
                    let ref_key_sym = match ref_pos {
                        REF_IS_PAGE => page_sym,
                        REF_CUSTOM => {
                            let full = custom_ref.as_deref().unwrap_or(page_str);
                            let rk = clean_key(full, page_str);
                            self.pool.lookup(rk).ok_or_else(|| {
                                SnapshotError::CorruptData(
                                    "custom ref key missing from pool".into(),
                                )
                            })?
                        }
                        p => {
                            ref_buf.clear();
                            let _ = write!(ref_buf, "{p}");
                            self.pool.lookup(&ref_buf).ok_or_else(|| {
                                SnapshotError::CorruptData(
                                    "numeric ref key missing from pool".into(),
                                )
                            })?
                        }
                    };
                    let pk = (page_sym, root_tag_sym, ref_key_sym);
                    if !seen_keys.insert(pk) {
                        return Err(SnapshotError::CorruptData(
                            "duplicate canonical primary key in doc chunk".into(),
                        ));
                    }

                    let scalar_len = read_u16(data, pos)? as usize;
                    let max_scalars = (data.len().saturating_sub(*pos)) / 3;
                    if scalar_len > max_scalars {
                        return Err(SnapshotError::UnexpectedEof);
                    }
                    let mut scalars = Vec::with_capacity(scalar_len);
                    for _ in 0..scalar_len {
                        let fid = read_u16(data, pos)?;
                        if (fid as usize) >= field_count {
                            return Err(SnapshotError::CorruptData(
                                "scalar field id out of range".into(),
                            ));
                        }
                        let tag = read_u8(data, pos)?;
                        match tag {
                            VAL_FALSE | VAL_TRUE | VAL_OVERFLOW | VAL_EMPTY_ARR => {
                                scalars.push(ParsedScalar {
                                    fid,
                                    tag,
                                    val: 0,
                                    float_val: None,
                                });
                            }
                            VAL_STR => {
                                let sym = read_u32(data, pos)?;
                                if (sym as usize) >= pool_len {
                                    return Err(SnapshotError::CorruptData(
                                        "scalar string sym out of range".into(),
                                    ));
                                }
                                scalars.push(ParsedScalar {
                                    fid,
                                    tag,
                                    val: sym,
                                    float_val: None,
                                });
                            }
                            VAL_I32 => {
                                let v = read_u32(data, pos)?;
                                scalars.push(ParsedScalar {
                                    fid,
                                    tag,
                                    val: v,
                                    float_val: None,
                                });
                            }
                            VAL_F64 => {
                                let bits = read_u64(data, pos)?;
                                scalars.push(ParsedScalar {
                                    fid,
                                    tag,
                                    val: 0,
                                    float_val: Some(f64::from_bits(bits)),
                                });
                            }
                            _ => {
                                return Err(SnapshotError::CorruptData(
                                    "unknown scalar value tag".into(),
                                ));
                            }
                        }
                    }

                    let arr_len = read_u16(data, pos)? as usize;
                    let max_arr = (data.len().saturating_sub(*pos)) / 6;
                    if arr_len > max_arr {
                        return Err(SnapshotError::UnexpectedEof);
                    }
                    let mut arrays = Vec::with_capacity(arr_len);
                    for _ in 0..arr_len {
                        let fid = read_u16(data, pos)?;
                        let sym = read_u32(data, pos)?;
                        if (fid as usize) >= field_count || (sym as usize) >= pool_len {
                            return Err(SnapshotError::CorruptData(
                                "array entry field/sym out of range".into(),
                            ));
                        }
                        arrays.push((fid, sym));
                    }

                    let tag_len = read_u16(data, pos)?;
                    let tags = if tag_len == TAG_IS_ROOT {
                        None
                    } else {
                        let tlen = tag_len as usize;
                        let max_tags = (data.len().saturating_sub(*pos)) / 4;
                        if tlen > max_tags {
                            return Err(SnapshotError::UnexpectedEof);
                        }
                        let mut tv = Vec::with_capacity(tlen);
                        for _ in 0..tlen {
                            let tsym = read_u32(data, pos)?;
                            if (tsym as usize) >= pool_len {
                                return Err(SnapshotError::CorruptData(
                                    "doc tag sym out of range".into(),
                                ));
                            }
                            tv.push(tsym);
                        }
                        Some(tv)
                    };

                    parsed_slots.push(ParsedDocSlot::Live(ParsedLiveDoc {
                        doc_id,
                        page_sym,
                        root_tag_sym,
                        ref_pos,
                        ref_key_sym,
                        custom_ref,
                        scalars,
                        arrays,
                        tags,
                    }));
                }
                _ => {
                    return Err(SnapshotError::CorruptData("invalid doc live marker".into()));
                }
            }
        }

        if *pos != data.len() {
            return Err(SnapshotError::CorruptData(
                "trailing bytes in doc chunk section".into(),
            ));
        }

        if self.chunk_loaded[SEC_TAGS_LIVEDOCS] {
            for slot in &parsed_slots {
                match slot {
                    ParsedDocSlot::Dead(doc_id) => {
                        if self.live_docs.contains(*doc_id) {
                            return Err(SnapshotError::CorruptData(
                                "dead doc slot marked live in live_docs".into(),
                            ));
                        }
                    }
                    ParsedDocSlot::Live(d) => {
                        if !self.live_docs.contains(d.doc_id) {
                            return Err(SnapshotError::CorruptData(
                                "live doc slot missing from live_docs".into(),
                            ));
                        }
                    }
                }
            }
            for doc_id in actual_end..desc_end_doc {
                if self.live_docs.contains(doc_id) {
                    return Err(SnapshotError::CorruptData(
                        "live_docs contains doc_id past chunk actual_end".into(),
                    ));
                }
            }
        }

        let reloading = self.chunk_loaded[section_idx];
        for slot in &parsed_slots {
            if let ParsedDocSlot::Live(d) = slot {
                if let Some(&existing_id) =
                    self.primary_index
                        .get(&(d.page_sym, d.root_tag_sym, d.ref_key_sym))
                {
                    if !reloading || existing_id < desc_start_doc || existing_id >= desc_end_doc {
                        return Err(SnapshotError::CorruptData(
                            "duplicate canonical primary key across chunks".into(),
                        ));
                    }
                }
            }
        }

        if reloading {
            let old_end = self.docs.len().min(desc_end_doc as usize) as u32;
            let mut buf = String::new();
            for doc_id in desc_start_doc..old_end {
                if !self.loaded_chunk_live_docs.contains(doc_id) {
                    continue;
                }
                let hdr = self.docs[doc_id as usize];
                self.dead_scalar_slots += hdr.scalar_len as usize;
                self.dead_arr_slots += hdr.arr_len as usize;
                if hdr.tag_len != TAG_IS_ROOT {
                    self.dead_tag_slots += hdr.tag_len as usize;
                }
                if let Some(ids) = self.page_docs.get_mut(&hdr.page_sym) {
                    ids.retain(|&id| id != doc_id);
                    if ids.is_empty() {
                        self.page_docs.remove(&hdr.page_sym);
                    }
                }
                let rk_opt = {
                    let rk = self.doc_ref_key(doc_id, &mut buf);
                    self.pool.lookup(rk)
                };
                if let Some(rk_sym) = rk_opt {
                    let key = (hdr.page_sym, hdr.root_tag_sym, rk_sym);
                    if self.primary_index.get(&key).copied() == Some(doc_id) {
                        self.primary_index.remove(&key);
                    }
                }
                self.custom_refs.remove(&doc_id);
                self.loaded_chunk_live_docs.remove(doc_id);
                self.docs[doc_id as usize] = dead_placeholder_hdr();
            }
            self.free_ids
                .retain(|&id| id < desc_start_doc || id >= desc_end_doc);
        }

        if self.docs.len() < actual_end as usize {
            self.docs
                .resize(actual_end as usize, dead_placeholder_hdr());
        }

        for slot in parsed_slots {
            match slot {
                ParsedDocSlot::Dead(doc_id) => {
                    self.docs[doc_id as usize] = dead_placeholder_hdr();
                    self.loaded_chunk_live_docs.remove(doc_id);
                    self.free_ids.push(doc_id);
                }
                ParsedDocSlot::Live(d) => {
                    let doc_id = d.doc_id;
                    if let Some(custom) = d.custom_ref {
                        self.custom_refs.insert(doc_id, custom);
                    }
                    let scalar_start = self.scalar_field.len() as u32;
                    let scalar_len = d.scalars.len() as u16;
                    for s in d.scalars {
                        self.scalar_field.push(s.fid);
                        self.scalar_tag.push(s.tag);
                        if let Some(f) = s.float_val {
                            let f_idx = self.floats.len() as u32;
                            self.floats.push(f);
                            self.scalar_val.push(f_idx);
                        } else {
                            self.scalar_val.push(s.val);
                        }
                    }

                    let arr_start = self.arr_field.len() as u32;
                    let arr_len = d.arrays.len() as u16;
                    for (fid, sym) in d.arrays {
                        self.arr_field.push(fid);
                        self.arr_sym.push(sym);
                    }

                    let (tag_start, tag_len) = match d.tags {
                        None => (0, TAG_IS_ROOT),
                        Some(tv) => {
                            let start = self.doc_tag_syms.len() as u32;
                            let len = tv.len() as u16;
                            self.doc_tag_syms.extend(tv);
                            (start, len)
                        }
                    };

                    self.docs[doc_id as usize] = DocHeader {
                        page_sym: d.page_sym,
                        root_tag_sym: d.root_tag_sym,
                        ref_pos: d.ref_pos,
                        scalar_start,
                        scalar_len,
                        arr_start,
                        arr_len,
                        tag_start,
                        tag_len,
                    };
                    self.primary_index
                        .insert((d.page_sym, d.root_tag_sym, d.ref_key_sym), doc_id);
                    self.page_docs.entry(d.page_sym).or_default().push(doc_id);
                    self.loaded_chunk_live_docs.insert(doc_id);
                }
            }
        }

        self.chunk_loaded[section_idx] = true;
        self.generation = self.generation.max(gen);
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

        let mut str_entries = Vec::with_capacity(fi.str_unique_count);
        if fi.delta_str.is_empty() {
            for (sym, bm) in &fi.cold_str {
                str_entries.push((*sym, bm));
            }
        } else {
            let mut delta_sorted: Vec<(u32, Option<&Roaring>)> =
                fi.delta_str.iter().map(|(&s, o)| (s, o.as_ref())).collect();
            delta_sorted.sort_unstable_by_key(|&(s, _)| s);
            let mut cold_iter = fi.cold_str.iter().peekable();
            let mut delta_iter = delta_sorted.into_iter().peekable();
            loop {
                match (cold_iter.peek(), delta_iter.peek()) {
                    (Some(&&(cs, _)), Some(&(ds, _))) => {
                        if cs < ds {
                            let (sym, bm) = cold_iter.next().unwrap();
                            str_entries.push((*sym, bm));
                        } else if cs == ds {
                            let _ = cold_iter.next().unwrap();
                            let (sym, opt) = delta_iter.next().unwrap();
                            if let Some(bm) = opt {
                                if !bm.is_empty() {
                                    str_entries.push((sym, bm));
                                }
                            }
                        } else {
                            let (sym, opt) = delta_iter.next().unwrap();
                            if let Some(bm) = opt {
                                if !bm.is_empty() {
                                    str_entries.push((sym, bm));
                                }
                            }
                        }
                    }
                    (Some(_), None) => {
                        for (sym, bm) in cold_iter {
                            str_entries.push((*sym, bm));
                        }
                        break;
                    }
                    (None, Some(_)) => {
                        for (sym, opt) in delta_iter {
                            if let Some(bm) = opt {
                                if !bm.is_empty() {
                                    str_entries.push((sym, bm));
                                }
                            }
                        }
                        break;
                    }
                    (None, None) => break,
                }
            }
        }

        out.extend_from_slice(&(str_entries.len() as u32).to_le_bytes());
        for (sym, bm) in str_entries {
            out.extend_from_slice(&sym.to_le_bytes());
            bm.write_bytes(out);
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

        let str_count = read_u32(data, pos)? as usize;
        if demoted_forward_only && str_count > 0 {
            return Err(SnapshotError::CorruptData(
                "demoted field has string postings".into(),
            ));
        }
        let max_str = (data.len().saturating_sub(*pos)) / 6;
        if str_count > max_str {
            return Err(SnapshotError::UnexpectedEof);
        }
        let mut cold_str = Vec::with_capacity(str_count);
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
            let bm = read_roaring(data, pos)?;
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
            cold_str.push((sym, bm));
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

        let str_unique_count = cold_str.len();
        let sorted_dirty = !cold_str.is_empty();
        self.fields[fid as usize] = FieldIndex {
            exists,
            str_docs,
            num_docs,
            bool_docs,
            overflow_docs,
            bool_true,
            bool_false,
            cold_str,
            delta_str: FxHashMap::default(),
            str_unique_count,
            nums,
            demoted_forward_only,
            sorted_syms: Vec::new(),
            sorted_dirty,
        };
        self.generation = self.generation.max(gen);
        Ok(())
    }
}
