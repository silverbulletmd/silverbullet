//! Per-field postings: presence bitmaps, string postings (a sorted cold
//! store plus a delta overlay) and numeric postings.

use crate::roaring::Roaring;
use crate::strings::{cmp_utf16, StringPool};
use rustc_hash::FxHashMap;
use std::borrow::Cow;
use std::collections::BTreeMap;

pub(crate) const COLD_INLINE_MAX: usize = 256;
const DEMOTION_MIN_DOCS: usize = 2000;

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

    /// Inverts `from_f64` (negative zero comes back as positive zero).
    pub(crate) fn to_f64(self) -> f64 {
        let mask = if (self.0 >> 63) != 0 {
            1u64 << 63
        } else {
            !0u64
        };
        f64::from_bits(self.0 ^ mask)
    }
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
    /// `cold_syms` in UTF-16 string order, kept current by every change to
    /// the cold store (loading and `merge_delta_to_cold`).
    pub(crate) sorted_syms: Vec<u32>,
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

    pub(crate) fn merge_delta_to_cold(&mut self, pool: &StringPool) {
        if self.delta_str.is_empty() {
            return;
        }
        let fresh = self.fresh_sorted_syms(pool);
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

        let mut kept = std::mem::take(&mut self.sorted_syms);
        kept.retain(|sym| self.cold_syms.binary_search(sym).is_ok());
        self.sorted_syms = merge_sorted(&kept, &fresh, pool);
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
            }
        }
    }

    /// The cold syms in UTF-16 order. It may hold syms whose postings the
    /// delta overlay emptied; `get_str_posting` returns `None` for those.
    pub(crate) fn sorted_cold_syms(&self) -> &[u32] {
        &self.sorted_syms
    }

    /// Syms only the delta overlay holds, unordered.
    pub(crate) fn fresh_syms(&self) -> impl Iterator<Item = u32> + '_ {
        self.delta_str
            .iter()
            .filter(|&(sym, posting)| {
                posting.is_some() && self.cold_syms.binary_search(sym).is_err()
            })
            .map(|(&sym, _)| sym)
    }

    /// Syms only the delta overlay holds, in UTF-16 order.
    fn fresh_sorted_syms(&self, pool: &StringPool) -> Vec<u32> {
        let mut fresh: Vec<u32> = self.fresh_syms().collect();
        fresh.sort_unstable_by(|&a, &b| cmp_utf16(pool.get(a), pool.get(b)));
        fresh
    }

    /// Every string sym in UTF-16 order. It may hold syms whose postings
    /// the delta overlay emptied; `get_str_posting` returns `None` for those.
    pub fn sorted_str_syms(&self, pool: &StringPool) -> Cow<'_, [u32]> {
        let fresh = self.fresh_sorted_syms(pool);
        if fresh.is_empty() {
            Cow::Borrowed(&self.sorted_syms)
        } else {
            Cow::Owned(merge_sorted(&self.sorted_syms, &fresh, pool))
        }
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

/// Merges two sym lists sorted in UTF-16 order.
fn merge_sorted(a: &[u32], b: &[u32], pool: &StringPool) -> Vec<u32> {
    let mut out = Vec::with_capacity(a.len() + b.len());
    let (mut i, mut j) = (0, 0);
    while i < a.len() && j < b.len() {
        if cmp_utf16(pool.get(b[j]), pool.get(a[i])).is_lt() {
            out.push(b[j]);
            j += 1;
        } else {
            out.push(a[i]);
            i += 1;
        }
    }
    out.extend_from_slice(&a[i..]);
    out.extend_from_slice(&b[j..]);
    out
}
