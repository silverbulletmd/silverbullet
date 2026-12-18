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

mod load;
mod save;

pub use load::SnapshotLoader;

impl IndexEngine {
    /// Number of sections the snapshot has; stored sections at or past it
    /// are stale.
    pub fn section_count(&self) -> usize {
        self.sections.len()
    }
}
