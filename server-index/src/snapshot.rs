use crate::field_index::{FieldIndex, OrderedF64, PostingRef, COLD_INLINE_MAX};
use crate::reader::{corrupt, Reader};
use crate::roaring::Roaring;
use crate::storage::{
    capacity_with_headroom, push_column, unpack_scalar_field_tag, DocHeader, IndexEngine,
    REF_CUSTOM, REF_IS_PAGE, SCALAR_FID_MASK, TAG_IS_ROOT, VAL_EMPTY_ARR, VAL_F64, VAL_FALSE,
    VAL_I32, VAL_OVERFLOW, VAL_STR, VAL_TRUE,
};
use crate::strings::{cmp_utf16, StringPool};
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::BTreeMap;
use std::fmt;

const SNAPSHOT_MAGIC: [u8; 4] = *b"SBS1";
const SNAPSHOT_VERSION: u16 = 4;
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

/// The snapshot's section layout: what each section holds, where each doc
/// chunk and field lives, and which sections changed since the last save.
pub(crate) struct Sections {
    directory: Vec<SectionDesc>,
    /// Section index per doc chunk.
    doc_chunks: Vec<usize>,
    /// Section index per field id.
    fields: Vec<usize>,
    dirty: Vec<bool>,
}

impl Sections {
    pub(crate) fn new() -> Self {
        Self {
            directory: vec![SectionDesc::MetaAndPool, SectionDesc::TagsAndLiveDocs],
            doc_chunks: Vec::new(),
            fields: Vec::new(),
            dirty: vec![false, false],
        }
    }

    pub(crate) fn len(&self) -> usize {
        self.directory.len()
    }

    /// One past the highest doc id the doc chunks can hold.
    fn doc_capacity(&self) -> u64 {
        (self.doc_chunks.len() as u64) * (DOC_CHUNK_SIZE as u64)
    }

    pub(crate) fn mark(&mut self, section_idx: usize) {
        if let Some(flag) = self.dirty.get_mut(section_idx) {
            *flag = true;
        }
    }

    pub(crate) fn mark_doc(&mut self, doc_id: u32) {
        if let Some(&idx) = self.doc_chunks.get(doc_id as usize / DOC_CHUNK_SIZE) {
            self.mark(idx);
        }
    }

    pub(crate) fn mark_field(&mut self, fid: u16) {
        if let Some(&idx) = self.fields.get(fid as usize) {
            self.mark(idx);
        }
    }

    pub(crate) fn clear_dirty(&mut self) {
        self.dirty.fill(false);
    }

    fn push(&mut self, desc: SectionDesc) -> usize {
        self.directory.push(desc);
        self.dirty.push(true);
        self.mark(SEC_META_POOL);
        self.directory.len() - 1
    }

    /// Adds the section of a newly interned field.
    pub(crate) fn add_field(&mut self, fid: u16) {
        let idx = self.push(SectionDesc::Field { fid });
        self.fields.push(idx);
    }

    /// Adds the doc chunk section holding `doc_id` if there is none yet.
    pub(crate) fn cover_doc(&mut self, doc_id: u32) {
        let chunk_idx = doc_id as usize / DOC_CHUNK_SIZE;
        if chunk_idx >= self.doc_chunks.len() {
            let start_doc = (chunk_idx * DOC_CHUNK_SIZE) as u32;
            let end_doc = start_doc + DOC_CHUNK_SIZE as u32;
            let idx = self.push(SectionDesc::DocChunk { start_doc, end_doc });
            self.doc_chunks.push(idx);
        }
    }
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
                write!(f, "snapshot has no sections")
            }
            SnapshotError::CorruptData(msg) => write!(f, "corrupt snapshot data: {msg}"),
        }
    }
}

impl std::error::Error for SnapshotError {}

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
    r: &mut Reader<'_>,
    expected_section_idx: usize,
) -> Result<(u8, u64), SnapshotError> {
    if r.bytes(4)? != SNAPSHOT_MAGIC {
        return Err(SnapshotError::BadMagic);
    }
    if r.remaining() < HEADER_BYTES - 4 {
        return Err(SnapshotError::UnexpectedEof);
    }
    let version = r.u16()?;
    if version != SNAPSHOT_VERSION {
        return Err(SnapshotError::UnsupportedVersion(version));
    }
    let kind = r.u8()?;
    if r.u8()? != 0 {
        return Err(corrupt("non-zero header reserved byte"));
    }
    let actual_idx = r.u32()? as usize;
    if actual_idx != expected_section_idx {
        return Err(SnapshotError::SectionIndexMismatch {
            expected: expected_section_idx,
            actual: actual_idx,
        });
    }
    let generation = r.u64()?;
    Ok((kind, generation))
}

/// Reads a field's string sym order: indices into `cold_syms`, which must
/// cover every sym once and list them in UTF-16 order.
fn read_sorted_syms(
    r: &mut Reader<'_>,
    cold_syms: &[u32],
    pool: &StringPool,
) -> Result<Vec<u32>, SnapshotError> {
    let count = r.u32()? as usize;
    if count != cold_syms.len() {
        return Err(corrupt("field string order length mismatch"));
    }
    if count > r.remaining() / 4 {
        return Err(SnapshotError::UnexpectedEof);
    }
    let mut seen = vec![0u64; count.div_ceil(64)];
    let mut sorted = alloc_exact(count)?;
    let mut prev: Option<&str> = None;
    for _ in 0..count {
        let rank = r.u32()? as usize;
        let sym = *cold_syms
            .get(rank)
            .ok_or_else(|| corrupt("field string order index out of range"))?;
        let (word, bit) = (rank / 64, 1u64 << (rank % 64));
        if seen[word] & bit != 0 {
            return Err(corrupt("field string order repeats a sym"));
        }
        seen[word] |= bit;
        let s = pool.get(sym);
        if prev.is_some_and(|p| cmp_utf16(p, s).is_gt()) {
            return Err(corrupt("field string order not sorted"));
        }
        prev = Some(s);
        sorted.push(sym);
    }
    Ok(sorted)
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

/// Builds an engine from its snapshot sections, fed in order (section 0
/// first). Hosts that stream sections use this directly; others call
/// [`IndexEngine::from_snapshot`]. After an error the loader is unusable:
/// drop it and rebuild the index.
#[derive(Default)]
pub struct SnapshotLoader {
    engine: Option<IndexEngine>,
    next: usize,
    total_docs: u32,
}

impl SnapshotLoader {
    pub fn new() -> Self {
        Self::default()
    }

    /// Loads the next section. Returns the snapshot's section count.
    pub fn push(&mut self, data: &[u8]) -> Result<usize, SnapshotError> {
        let idx = self.next;
        let mut r = Reader::new(data);
        let (kind, gen) = parse_header(&mut r, idx)?;
        let engine = match &mut self.engine {
            None => {
                if kind != KIND_META_POOL {
                    return Err(SnapshotError::CorruptData(
                        "section 0 does not have meta/pool kind".into(),
                    ));
                }
                let (engine, total_docs) = IndexEngine::parse_meta_pool_section(gen, &mut r)?;
                self.total_docs = total_docs;
                self.engine.insert(engine)
            }
            Some(engine) => {
                let count = engine.sections.len();
                let desc = *engine.sections.directory.get(idx).ok_or(
                    SnapshotError::SectionOutOfRange {
                        section_idx: idx,
                        count,
                    },
                )?;
                match (desc, kind) {
                    (SectionDesc::TagsAndLiveDocs, KIND_TAGS_LIVEDOCS) => {
                        engine.load_tags_livedocs_section(&mut r)?;
                    }
                    (SectionDesc::DocChunk { start_doc, end_doc }, KIND_DOC_CHUNK) => {
                        engine.load_doc_chunk_section(start_doc, end_doc, &mut r)?;
                    }
                    (SectionDesc::Field { fid }, KIND_FIELD) => {
                        engine.load_field_section(fid, &mut r)?;
                    }
                    _ => {
                        return Err(SnapshotError::CorruptData(
                            "snapshot section kind does not match directory".into(),
                        ));
                    }
                }
                engine.generation = engine.generation.max(gen);
                engine
            }
        };
        if !r.is_empty() {
            return Err(SnapshotError::CorruptData(format!(
                "trailing bytes in snapshot section {idx}"
            )));
        }
        self.next += 1;
        Ok(engine.sections.len())
    }

    /// The loaded engine, once every section is in.
    pub fn finish(self) -> Result<IndexEngine, SnapshotError> {
        let mut engine = self.engine.ok_or(SnapshotError::MissingHeaderSection)?;
        if self.next != engine.sections.len() {
            return Err(SnapshotError::CorruptData(format!(
                "snapshot has {} of {} sections",
                self.next,
                engine.sections.len()
            )));
        }
        if engine.docs.len() != self.total_docs as usize {
            return Err(SnapshotError::CorruptData(
                "doc chunks do not cover total_docs".into(),
            ));
        }
        check_bitmap_bound(&engine.live_docs, u64::from(self.total_docs), "live_docs")?;
        engine.saved_generation = engine.generation;
        Ok(engine)
    }
}

impl IndexEngine {
    /// Loads an engine from every section [`IndexEngine::save_snapshot`]
    /// wrote, in index order.
    pub fn from_snapshot<'a>(
        sections: impl IntoIterator<Item = &'a [u8]>,
    ) -> Result<IndexEngine, SnapshotError> {
        let mut loader = SnapshotLoader::new();
        for data in sections {
            loader.push(data)?;
        }
        loader.finish()
    }

    /// Number of sections the snapshot has; stored sections at or past it
    /// are stale.
    pub fn section_count(&self) -> usize {
        self.sections.len()
    }

    /// Compacts the engine, then returns the sections a store must rewrite
    /// (every section when `full`) and clears the dirty flags. When nothing
    /// changed but the generation, section 0 alone carries the new one.
    pub fn save_snapshot(&mut self, full: bool) -> Vec<(usize, Vec<u8>)> {
        self.compact();
        let mut out: Vec<(usize, Vec<u8>)> = (0..self.sections.len())
            .filter(|&idx| full || self.sections.dirty[idx])
            .map(|idx| (idx, self.write_section(idx)))
            .collect();
        if out.is_empty() && self.generation != self.saved_generation {
            out.push((SEC_META_POOL, self.write_section(SEC_META_POOL)));
        }
        self.sections.clear_dirty();
        self.saved_generation = self.generation;
        out
    }

    fn write_section(&self, section_idx: usize) -> Vec<u8> {
        let mut out = Vec::new();
        match self.sections.directory[section_idx] {
            SectionDesc::MetaAndPool => self.write_meta_pool_section(&mut out),
            SectionDesc::TagsAndLiveDocs => self.write_tags_livedocs_section(&mut out),
            SectionDesc::DocChunk { start_doc, end_doc } => {
                self.write_doc_chunk_section(section_idx, start_doc, end_doc, &mut out);
            }
            SectionDesc::Field { fid } => self.write_field_section(section_idx, fid, &mut out),
        }
        out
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

        out.extend_from_slice(&(self.sections.len() as u32).to_le_bytes());
        for &desc in &self.sections.directory {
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
        r: &mut Reader<'_>,
    ) -> Result<(IndexEngine, u32), SnapshotError> {
        let pool = StringPool::read(r)?;
        let f_page = r.u16()?;
        let f_tag = r.u16()?;
        let field_count = r.u16()? as usize;

        if field_count > (SCALAR_FID_MASK as usize) + 1 {
            return Err(SnapshotError::CorruptData(
                "field count exceeds 4096 limit".into(),
            ));
        }
        let max_fields = r.remaining() / 2;
        if field_count > max_fields {
            return Err(SnapshotError::UnexpectedEof);
        }
        let mut field_names = Vec::with_capacity(field_count);
        let mut field_map = FxHashMap::default();
        for fid in 0..field_count {
            let name_len = r.u16()? as usize;
            let boxed: Box<str> = r.str(name_len)?.into();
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

        let total_docs = r.u32()?;
        let total_scalars = r.u32()?;
        let total_arrs = r.u32()?;
        let total_floats = r.u32()?;

        let root_tag_count = r.u32()? as usize;
        if root_tag_count > u16::MAX as usize + 1 || root_tag_count > r.remaining() / 4 {
            return Err(SnapshotError::CorruptData(
                "invalid root_tag_syms count".into(),
            ));
        }
        let mut root_tag_syms = Vec::with_capacity(root_tag_count);
        let mut root_tag_id_map = FxHashMap::default();
        for id in 0..root_tag_count {
            let sym = r.u32()?;
            if (sym as usize) >= pool.len() || root_tag_id_map.insert(sym, id as u16).is_some() {
                return Err(SnapshotError::CorruptData(
                    "invalid or duplicate root_tag_syms entry".into(),
                ));
            }
            root_tag_syms.push(sym);
        }

        let tag_set_count = r.u32()? as usize;
        if tag_set_count >= TAG_IS_ROOT as usize || tag_set_count > r.remaining() / 2 {
            return Err(SnapshotError::CorruptData("invalid tag_sets count".into()));
        }
        let mut tag_sets = Vec::with_capacity(tag_set_count);
        let mut tag_set_map = FxHashMap::default();
        for id in 0..tag_set_count {
            let len = r.u16()? as usize;
            if len > r.remaining() / 4 {
                return Err(SnapshotError::UnexpectedEof);
            }
            let mut syms = Vec::with_capacity(len);
            let mut prev: Option<u32> = None;
            for _ in 0..len {
                let sym = r.u32()?;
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

        let page_field_absent = Roaring::read(r)?;

        let dir_len = r.u32()? as usize;
        if dir_len < 2 || dir_len > r.remaining() {
            return Err(SnapshotError::CorruptData(
                "invalid section directory length".into(),
            ));
        }

        let mut section_directory = Vec::with_capacity(dir_len);
        let mut doc_chunk_sections = Vec::new();
        let mut field_sections = vec![usize::MAX; field_count];
        let mut next_doc_start = 0u32;

        for idx in 0..dir_len {
            let kind = r.u8()?;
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
                    let start_doc = r.u32()?;
                    let end_doc = r.u32()?;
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
                    let fid = r.u16()?;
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
        let sections = Sections {
            dirty: vec![false; section_directory.len()],
            directory: section_directory,
            doc_chunks: doc_chunk_sections,
            fields: field_sections,
        };

        let engine = IndexEngine {
            generation: gen,
            saved_generation: gen,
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
            sections,
        };
        Ok((engine, total_docs))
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

    fn load_tags_livedocs_section(&mut self, r: &mut Reader<'_>) -> Result<(), SnapshotError> {
        let max_doc_cap = self.sections.doc_capacity();
        let live_docs = Roaring::read(r)?;
        check_bitmap_bound(&live_docs, max_doc_cap, "live_docs")?;

        let root_count = r.u32()? as usize;
        let max_root = r.remaining() / 6;
        if root_count > max_root {
            return Err(SnapshotError::UnexpectedEof);
        }
        let mut root_tag_index = FxHashMap::default();
        let mut seen_root = FxHashSet::default();
        for _ in 0..root_count {
            let sym = r.u32()?;
            if (sym as usize) >= self.pool.len() || !seen_root.insert(sym) {
                return Err(SnapshotError::CorruptData(
                    "invalid or duplicate root tag symbol".into(),
                ));
            }
            let bm = Roaring::read(r)?;
            check_bitmap_bound(&bm, max_doc_cap, "root_tag_index")?;
            if !bm.and_not(&live_docs).is_empty() {
                return Err(SnapshotError::CorruptData(
                    "root_tag_index references non-live doc".into(),
                ));
            }
            root_tag_index.insert(sym, bm);
        }

        let tag_count = r.u32()? as usize;
        let max_tag = r.remaining() / 6;
        if tag_count > max_tag {
            return Err(SnapshotError::UnexpectedEof);
        }
        let mut tag_index = FxHashMap::default();
        let mut seen_tag = FxHashSet::default();
        for _ in 0..tag_count {
            let sym = r.u32()?;
            if (sym as usize) >= self.pool.len() || !seen_tag.insert(sym) {
                return Err(SnapshotError::CorruptData(
                    "invalid or duplicate tag symbol".into(),
                ));
            }
            let bm = Roaring::read(r)?;
            check_bitmap_bound(&bm, max_doc_cap, "tag_index")?;
            if !bm.and_not(&live_docs).is_empty() {
                return Err(SnapshotError::CorruptData(
                    "tag_index references non-live doc".into(),
                ));
            }
            tag_index.insert(sym, bm);
        }

        if !self.page_field_absent.and_not(&live_docs).is_empty() {
            return Err(SnapshotError::CorruptData(
                "page_field_absent references non-live doc".into(),
            ));
        }

        self.live_docs = live_docs;
        self.root_tag_index = root_tag_index;
        self.tag_index = tag_index;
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
        desc_start_doc: u32,
        desc_end_doc: u32,
        r: &mut Reader<'_>,
    ) -> Result<(), SnapshotError> {
        let start_doc = r.u32()?;
        let actual_end = r.u32()?;
        if start_doc != desc_start_doc
            || start_doc as usize != self.docs.len()
            || actual_end <= start_doc
            || actual_end > desc_end_doc
        {
            return Err(SnapshotError::CorruptData(
                "doc chunk range mismatch".into(),
            ));
        }
        if (actual_end - start_doc) as usize > r.remaining() {
            return Err(SnapshotError::UnexpectedEof);
        }

        let pool_len = self.pool.len();
        let field_count = self.field_names.len();
        let root_tag_count = self.root_tag_syms.len();
        let tag_set_count = self.tag_sets.len();

        for doc_id in start_doc..actual_end {
            let is_live = match r.u8()? {
                0 => false,
                1 => true,
                _ => {
                    return Err(SnapshotError::CorruptData("invalid doc live marker".into()));
                }
            };
            if is_live != self.live_docs.contains(doc_id) {
                return Err(SnapshotError::CorruptData(
                    "doc chunk live/dead slots mismatch live_docs bitmap".into(),
                ));
            }
            if !is_live {
                push_column(&mut self.docs, dead_placeholder_hdr());
                self.free_ids.push(doc_id);
                continue;
            }

            let page_sym = r.u32()?;
            let root_tag_id = r.u16()?;
            let tag_set_id = r.u16()?;
            if (page_sym as usize) >= pool_len
                || (root_tag_id as usize) >= root_tag_count
                || (tag_set_id != TAG_IS_ROOT && (tag_set_id as usize) >= tag_set_count)
            {
                return Err(SnapshotError::CorruptData(
                    "doc page/root_tag_id/tag_set_id out of range".into(),
                ));
            }
            let ref_pos = r.u32()?;
            if ref_pos == REF_CUSTOM {
                let clen = r.u32()? as usize;
                self.custom_refs.insert(doc_id, r.str(clen)?.into());
            }

            let scalar_start = self.scalar_field_tag.len() as u32;
            let scalar_len = r.u16()?;
            if (scalar_len as usize) > r.remaining() / 2 {
                return Err(SnapshotError::UnexpectedEof);
            }
            for _ in 0..scalar_len {
                let packed = r.u16()?;
                let (fid, tag) = unpack_scalar_field_tag(packed);
                if (fid as usize) >= field_count {
                    return Err(SnapshotError::CorruptData(
                        "scalar field id out of range".into(),
                    ));
                }
                let val = match tag {
                    VAL_FALSE | VAL_TRUE | VAL_OVERFLOW | VAL_EMPTY_ARR => 0,
                    VAL_STR => {
                        let sym = r.u32()?;
                        if (sym as usize) >= pool_len {
                            return Err(SnapshotError::CorruptData(
                                "scalar string sym out of range".into(),
                            ));
                        }
                        sym
                    }
                    VAL_I32 => r.u32()?,
                    VAL_F64 => {
                        let bits = r.u64()?;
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
            let arr_len = r.u16()?;
            if (arr_len as usize) > r.remaining() / 6 {
                return Err(SnapshotError::UnexpectedEof);
            }
            for _ in 0..arr_len {
                let fid = r.u16()?;
                let sym = r.u32()?;
                if (fid as usize) >= field_count || (sym as usize) >= pool_len {
                    return Err(SnapshotError::CorruptData(
                        "array entry field/sym out of range".into(),
                    ));
                }
                push_column(&mut self.arr_field, fid);
                push_column(&mut self.arr_sym, sym);
            }

            push_column(
                &mut self.docs,
                DocHeader {
                    page_sym,
                    ref_pos,
                    scalar_start,
                    arr_start,
                    root_tag_id,
                    scalar_len,
                    arr_len,
                    tag_set_id,
                },
            );
        }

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

        debug_assert!(fi.delta_str.is_empty(), "save_snapshot compacts first");
        let str_entries: Vec<(u32, PostingRef<'_>)> = (0..fi.cold_syms.len())
            .map(|idx| (fi.cold_syms[idx], fi.cold_posting_at(idx)))
            .collect();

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

        // The UTF-16 order of the string syms, as indices into the list above,
        // so loading sorts nothing.
        out.extend_from_slice(&(fi.sorted_syms.len() as u32).to_le_bytes());
        for sym in &fi.sorted_syms {
            let rank = fi
                .cold_syms
                .binary_search(sym)
                .expect("sorted_syms mirrors cold_syms");
            out.extend_from_slice(&(rank as u32).to_le_bytes());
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
        r: &mut Reader<'_>,
    ) -> Result<(), SnapshotError> {
        let fid = r.u16()?;
        if fid != expected_fid || (fid as usize) >= self.fields.len() {
            return Err(SnapshotError::CorruptData("field id mismatch".into()));
        }
        let demoted_byte = r.u8()?;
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

        let max_doc_cap = self.sections.doc_capacity();
        let exists = Roaring::read(r)?;
        check_bitmap_bound(&exists, max_doc_cap, "field exists")?;
        if !exists.and_not(&self.live_docs).is_empty() {
            return Err(SnapshotError::CorruptData(
                "field exists bitmap references non-live doc".into(),
            ));
        }

        let str_docs = Roaring::read(r)?;
        let num_docs = Roaring::read(r)?;
        let bool_docs = Roaring::read(r)?;
        let overflow_docs = Roaring::read(r)?;
        let bool_true = Roaring::read(r)?;
        let bool_false = Roaring::read(r)?;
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

        let inline_doc_id_count = r.u32()? as usize;
        let str_count = r.u32()? as usize;
        if demoted_forward_only && (str_count > 0 || inline_doc_id_count > 0) {
            return Err(SnapshotError::CorruptData(
                "demoted field has string postings".into(),
            ));
        }
        let rem = r.remaining();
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
            let sym = r.u32()?;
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
            match Roaring::read_into_slice_or_roaring(r, COLD_INLINE_MAX, &mut cold_doc_ids)? {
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

        let sorted_syms = read_sorted_syms(r, &cold_syms, &self.pool)?;

        let num_count = r.u32()? as usize;
        if demoted_forward_only && num_count > 0 {
            return Err(SnapshotError::CorruptData(
                "demoted field has numeric postings".into(),
            ));
        }
        let max_num = r.remaining() / 10;
        if num_count > max_num {
            return Err(SnapshotError::UnexpectedEof);
        }
        let mut nums = BTreeMap::new();
        let mut prev_num: Option<OrderedF64> = None;
        for _ in 0..num_count {
            let key = OrderedF64(r.u64()?);
            if let Some(prev) = prev_num {
                if key <= prev {
                    return Err(SnapshotError::CorruptData(
                        "field nums not strictly sorted".into(),
                    ));
                }
            }
            prev_num = Some(key);
            let bm = Roaring::read(r)?;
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

        let str_unique_count = cold_syms.len();
        let fi = FieldIndex {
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
            sorted_syms,
        };
        self.fields[fid as usize] = fi;
        Ok(())
    }
}
