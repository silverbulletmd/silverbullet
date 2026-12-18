use super::*;

impl IndexEngine {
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
}
