use super::*;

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
