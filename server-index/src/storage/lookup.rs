use super::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;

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
    /// Forward-column slots, dead ones included.
    pub scalar_slots: usize,
    pub arr_slots: usize,
    pub dead_scalar_slots: usize,
    pub dead_arr_slots: usize,
    pub tag_sets: usize,
    /// String postings in the delta overlays, merged into the cold store at
    /// the next save.
    pub delta_strings: usize,
}

impl IndexEngine {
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
            scalar_slots: self.scalar_field_tag.len(),
            arr_slots: self.arr_field.len(),
            dead_scalar_slots: self.dead_scalar_slots,
            dead_arr_slots: self.dead_arr_slots,
            tag_sets: self.tag_sets.len(),
            delta_strings: self.fields.iter().map(|f| f.delta_str.len()).sum(),
        }
    }
}
