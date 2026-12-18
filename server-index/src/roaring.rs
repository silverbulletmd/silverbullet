//! A minimal roaring bitmap, kept over the `roaring` crate for Wasm size and for
//! a wire format `read_into_slice_or_roaring` decodes straight into flat slices.
//! Measured once (roaring 0.10.12 with `default-features = false`, wasm-release
//! plus `wasm-opt -O3`, gzipped), on a module running these operations: 11.9 vs
//! 13.7 KiB; with (de)serialization, which needs the crate's `std`: 12.8 vs 21.2 KiB.

use crate::reader::{corrupt, Reader};
use crate::snapshot::SnapshotError;
use std::mem;

const ARRAY_MAX: usize = 4096;
const BITMAP_WORDS: usize = 1024;
const BITMAP_MAX_LEN: u32 = 65_536;

#[derive(Clone, Debug)]
enum Container {
    Array(Vec<u16>),
    Bitmap {
        words: Box<[u64; BITMAP_WORDS]>,
        len: u32,
    },
}

fn array_to_bitmap(items: &[u16]) -> Box<[u64; BITMAP_WORDS]> {
    let mut words = Box::new([0u64; BITMAP_WORDS]);
    for &x in items {
        words[(x >> 6) as usize] |= 1u64 << (x & 63);
    }
    words
}

fn bitmap_to_array(words: &[u64; BITMAP_WORDS], cap: usize) -> Vec<u16> {
    let mut arr = Vec::with_capacity(cap);
    for (wi, &word) in words.iter().enumerate() {
        let mut rem = word;
        let base = (wi as u16) << 6;
        while rem != 0 {
            let tz = rem.trailing_zeros() as u16;
            arr.push(base | tz);
            rem &= rem - 1;
        }
    }
    arr
}

fn normalize_bitmap(words: Box<[u64; BITMAP_WORDS]>, len: u32) -> Option<Container> {
    if len == 0 {
        None
    } else if (len as usize) <= ARRAY_MAX {
        Some(Container::Array(bitmap_to_array(&words, len as usize)))
    } else {
        Some(Container::Bitmap { words, len })
    }
}

impl Container {
    fn from_single(low: u16) -> Self {
        Container::Array(vec![low])
    }

    fn len(&self) -> u32 {
        match self {
            Container::Array(v) => v.len() as u32,
            Container::Bitmap { len, .. } => *len,
        }
    }

    fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn is_bitmap(&self) -> bool {
        matches!(self, Container::Bitmap { .. })
    }

    fn max(&self) -> Option<u16> {
        match self {
            Container::Array(v) => v.last().copied(),
            Container::Bitmap { words, .. } => {
                for (wi, &word) in words.iter().enumerate().rev() {
                    if word != 0 {
                        let bit = 63 - word.leading_zeros() as u16;
                        return Some(((wi as u16) << 6) | bit);
                    }
                }
                None
            }
        }
    }

    fn insert(&mut self, low: u16) -> bool {
        match self {
            Container::Array(v) => match v.binary_search(&low) {
                Ok(_) => false,
                Err(idx) => {
                    v.insert(idx, low);
                    if v.len() > ARRAY_MAX {
                        let words = array_to_bitmap(v);
                        let len = v.len() as u32;
                        *self = Container::Bitmap { words, len };
                    }
                    true
                }
            },
            Container::Bitmap { words, len } => {
                let w = &mut words[(low >> 6) as usize];
                let mask = 1u64 << (low & 63);
                if (*w & mask) != 0 {
                    false
                } else {
                    *w |= mask;
                    *len += 1;
                    true
                }
            }
        }
    }

    fn remove(&mut self, low: u16) -> bool {
        match self {
            Container::Array(v) => match v.binary_search(&low) {
                Ok(idx) => {
                    v.remove(idx);
                    if v.capacity() >= 128 && v.len() * 4 <= v.capacity() {
                        v.shrink_to(v.len().max(32));
                    }
                    true
                }
                Err(_) => false,
            },
            Container::Bitmap { words, len } => {
                let w = &mut words[(low >> 6) as usize];
                let mask = 1u64 << (low & 63);
                if (*w & mask) == 0 {
                    false
                } else {
                    *w &= !mask;
                    *len -= 1;
                    // Hysteresis at ARRAY_MAX / 2 avoids thrashing Array <-> Bitmap on churn.
                    if (*len as usize) <= ARRAY_MAX / 2 {
                        let arr = bitmap_to_array(words, *len as usize);
                        *self = Container::Array(arr);
                    }
                    true
                }
            }
        }
    }

    fn contains(&self, low: u16) -> bool {
        match self {
            Container::Array(v) => v.binary_search(&low).is_ok(),
            Container::Bitmap { words, .. } => {
                (words[(low >> 6) as usize] & (1u64 << (low & 63))) != 0
            }
        }
    }

    fn intersects(&self, other: &Container) -> bool {
        match (self, other) {
            (Container::Array(a), Container::Array(b)) => {
                let (mut i, mut j) = (0, 0);
                while i < a.len() && j < b.len() {
                    if a[i] == b[j] {
                        return true;
                    } else if a[i] < b[j] {
                        i += 1;
                    } else {
                        j += 1;
                    }
                }
                false
            }
            (Container::Array(arr), Container::Bitmap { words, .. })
            | (Container::Bitmap { words, .. }, Container::Array(arr)) => arr
                .iter()
                .any(|&x| (words[(x >> 6) as usize] & (1u64 << (x & 63))) != 0),
            (Container::Bitmap { words: wa, .. }, Container::Bitmap { words: wb, .. }) => {
                wa.iter().zip(wb.iter()).any(|(&a, &b)| (a & b) != 0)
            }
        }
    }

    fn and(&self, other: &Container) -> Option<Container> {
        match (self, other) {
            (Container::Array(a), Container::Array(b)) => {
                let mut out = Vec::with_capacity(a.len().min(b.len()));
                let (mut i, mut j) = (0, 0);
                while i < a.len() && j < b.len() {
                    if a[i] == b[j] {
                        out.push(a[i]);
                        i += 1;
                        j += 1;
                    } else if a[i] < b[j] {
                        i += 1;
                    } else {
                        j += 1;
                    }
                }
                (!out.is_empty()).then_some(Container::Array(out))
            }
            (Container::Array(arr), Container::Bitmap { words, .. })
            | (Container::Bitmap { words, .. }, Container::Array(arr)) => {
                let mut out = Vec::new();
                for &x in arr {
                    if (words[(x >> 6) as usize] & (1u64 << (x & 63))) != 0 {
                        out.push(x);
                    }
                }
                (!out.is_empty()).then_some(Container::Array(out))
            }
            (Container::Bitmap { words: wa, .. }, Container::Bitmap { words: wb, .. }) => {
                let mut words = Box::new([0u64; BITMAP_WORDS]);
                let mut len = 0u32;
                for ((dst, &a), &b) in words.iter_mut().zip(wa.iter()).zip(wb.iter()) {
                    let w = a & b;
                    *dst = w;
                    len += w.count_ones();
                }
                normalize_bitmap(words, len)
            }
        }
    }

    fn or(&self, other: &Container) -> Container {
        match (self, other) {
            (Container::Array(a), Container::Array(b)) => {
                let mut out = Vec::with_capacity((a.len() + b.len()).min(ARRAY_MAX + 1));
                let (mut i, mut j) = (0, 0);
                while i < a.len() && j < b.len() {
                    if a[i] == b[j] {
                        out.push(a[i]);
                        i += 1;
                        j += 1;
                    } else if a[i] < b[j] {
                        out.push(a[i]);
                        i += 1;
                    } else {
                        out.push(b[j]);
                        j += 1;
                    }
                }
                out.extend_from_slice(&a[i..]);
                out.extend_from_slice(&b[j..]);
                if out.len() > ARRAY_MAX {
                    let words = array_to_bitmap(&out);
                    Container::Bitmap {
                        words,
                        len: out.len() as u32,
                    }
                } else {
                    Container::Array(out)
                }
            }
            (Container::Array(arr), Container::Bitmap { words, len })
            | (Container::Bitmap { words, len }, Container::Array(arr)) => {
                let mut c = Container::Bitmap {
                    words: words.clone(),
                    len: *len,
                };
                for &x in arr {
                    c.insert(x);
                }
                c
            }
            (Container::Bitmap { words: wa, .. }, Container::Bitmap { words: wb, .. }) => {
                let mut words = Box::new([0u64; BITMAP_WORDS]);
                let mut len = 0u32;
                for ((dst, &a), &b) in words.iter_mut().zip(wa.iter()).zip(wb.iter()) {
                    let w = a | b;
                    *dst = w;
                    len += w.count_ones();
                }
                Container::Bitmap { words, len }
            }
        }
    }

    fn or_in_place(&mut self, other: &Container) {
        match (self, other) {
            (Container::Bitmap { words, len }, Container::Bitmap { words: wb, .. }) => {
                let mut count = 0u32;
                for (a, &b) in words.iter_mut().zip(wb.iter()) {
                    *a |= b;
                    count += a.count_ones();
                }
                *len = count;
            }
            (Container::Bitmap { words, len }, Container::Array(arr)) => {
                for &x in arr {
                    let w = &mut words[(x >> 6) as usize];
                    let mask = 1u64 << (x & 63);
                    if (*w & mask) == 0 {
                        *w |= mask;
                        *len += 1;
                    }
                }
            }
            (this, other) => {
                *this = this.or(other);
            }
        }
    }

    fn and_not(&self, other: &Container) -> Option<Container> {
        match (self, other) {
            (Container::Array(a), Container::Array(b)) => {
                let mut out = Vec::with_capacity(a.len());
                let (mut i, mut j) = (0, 0);
                while i < a.len() && j < b.len() {
                    if a[i] == b[j] {
                        i += 1;
                        j += 1;
                    } else if a[i] < b[j] {
                        out.push(a[i]);
                        i += 1;
                    } else {
                        j += 1;
                    }
                }
                out.extend_from_slice(&a[i..]);
                (!out.is_empty()).then_some(Container::Array(out))
            }
            (Container::Array(arr), Container::Bitmap { words, .. }) => {
                let mut out = Vec::new();
                for &x in arr {
                    if (words[(x >> 6) as usize] & (1u64 << (x & 63))) == 0 {
                        out.push(x);
                    }
                }
                (!out.is_empty()).then_some(Container::Array(out))
            }
            (Container::Bitmap { words, len }, Container::Array(arr)) => {
                let mut w = words.clone();
                let mut l = *len;
                for &x in arr {
                    let slot = &mut w[(x >> 6) as usize];
                    let mask = 1u64 << (x & 63);
                    if (*slot & mask) != 0 {
                        *slot &= !mask;
                        l -= 1;
                    }
                }
                normalize_bitmap(w, l)
            }
            (Container::Bitmap { words: wa, .. }, Container::Bitmap { words: wb, .. }) => {
                let mut words = Box::new([0u64; BITMAP_WORDS]);
                let mut len = 0u32;
                for ((dst, &a), &b) in words.iter_mut().zip(wa.iter()).zip(wb.iter()) {
                    let w = a & !b;
                    *dst = w;
                    len += w.count_ones();
                }
                normalize_bitmap(words, len)
            }
        }
    }

    fn for_each(&self, high: u16, f: &mut impl FnMut(u32) -> bool) -> bool {
        let base = (high as u32) << 16;
        match self {
            Container::Array(v) => {
                for &low in v {
                    if !f(base | (low as u32)) {
                        return false;
                    }
                }
                true
            }
            Container::Bitmap { words, .. } => {
                for (wi, &word) in words.iter().enumerate() {
                    let mut rem = word;
                    let wbase = base | ((wi as u32) << 6);
                    while rem != 0 {
                        let tz = rem.trailing_zeros();
                        if !f(wbase | tz) {
                            return false;
                        }
                        rem &= rem - 1;
                    }
                }
                true
            }
        }
    }

    fn heap_bytes(&self) -> usize {
        match self {
            Container::Array(v) => v.capacity() * mem::size_of::<u16>(),
            Container::Bitmap { .. } => BITMAP_WORDS * mem::size_of::<u64>(),
        }
    }

    fn write_bytes(&self, out: &mut Vec<u8>) {
        match self {
            Container::Array(v) => {
                out.push(0u8);
                out.extend_from_slice(&(v.len() as u16).to_le_bytes());
                for &x in v {
                    out.extend_from_slice(&x.to_le_bytes());
                }
            }
            Container::Bitmap { words, len } => {
                out.push(1u8);
                out.extend_from_slice(&len.to_le_bytes());
                for &w in words.iter() {
                    out.extend_from_slice(&w.to_le_bytes());
                }
            }
        }
    }

    fn read(r: &mut Reader<'_>) -> Result<Self, SnapshotError> {
        match r.u8()? {
            0 => {
                let n = r.u16()? as usize;
                if n == 0 || n > ARRAY_MAX {
                    return Err(corrupt("invalid array container length"));
                }
                let raw = r.bytes(n * 2)?;
                let mut v = Vec::with_capacity(n);
                for chunk in raw.chunks_exact(2) {
                    let item = u16::from_le_bytes([chunk[0], chunk[1]]);
                    if let Some(&prev) = v.last() {
                        if item <= prev {
                            return Err(corrupt("array container not strictly sorted"));
                        }
                    }
                    v.push(item);
                }
                Ok(Container::Array(v))
            }
            1 => {
                let len = r.u32()?;
                if len == 0 || len > BITMAP_MAX_LEN {
                    return Err(corrupt("invalid bitmap container length"));
                }
                let raw = r.bytes(BITMAP_WORDS * 8)?;
                let mut words = Box::new([0u64; BITMAP_WORDS]);
                let mut actual_len = 0u32;
                for (dst, chunk) in words.iter_mut().zip(raw.chunks_exact(8)) {
                    let w = u64::from_le_bytes(chunk.try_into().unwrap());
                    *dst = w;
                    actual_len += w.count_ones();
                }
                if actual_len != len {
                    return Err(corrupt("bitmap container len mismatch"));
                }
                Ok(Container::Bitmap { words, len })
            }
            _ => Err(corrupt("unknown roaring container kind")),
        }
    }
}

#[derive(Clone, Default, Debug)]
pub struct Roaring {
    chunks: Vec<(u16, Container)>,
}

impl Roaring {
    pub fn new() -> Self {
        Self { chunks: Vec::new() }
    }

    pub fn len(&self) -> u32 {
        self.chunks.iter().map(|(_, c)| c.len()).sum()
    }

    pub fn is_empty(&self) -> bool {
        self.chunks.is_empty()
    }

    pub fn max(&self) -> Option<u32> {
        self.chunks
            .last()
            .and_then(|(high, c)| c.max().map(|low| ((*high as u32) << 16) | (low as u32)))
    }

    pub fn chunks_all_array(&self) -> bool {
        !self.chunks.iter().any(|(_, c)| c.is_bitmap())
    }

    pub fn from_sorted_slice(ids: &[u32]) -> Self {
        if ids.is_empty() {
            return Self::new();
        }
        let mut chunks = Vec::new();
        let mut i = 0;
        while i < ids.len() {
            let high = (ids[i] >> 16) as u16;
            let mut j = i + 1;
            while j < ids.len() && ((ids[j] >> 16) as u16) == high {
                j += 1;
            }
            let len = j - i;
            if len > ARRAY_MAX {
                let mut words = Box::new([0u64; BITMAP_WORDS]);
                for &id in &ids[i..j] {
                    let low = id as u16;
                    words[(low >> 6) as usize] |= 1u64 << (low & 63);
                }
                chunks.push((
                    high,
                    Container::Bitmap {
                        words,
                        len: len as u32,
                    },
                ));
            } else {
                let mut arr = Vec::with_capacity(len);
                for &id in &ids[i..j] {
                    arr.push(id as u16);
                }
                chunks.push((high, Container::Array(arr)));
            }
            i = j;
        }
        Self { chunks }
    }

    pub fn insert(&mut self, id: u32) -> bool {
        let high = (id >> 16) as u16;
        let low = id as u16;
        match self.chunks.binary_search_by_key(&high, |&(h, _)| h) {
            Ok(idx) => self.chunks[idx].1.insert(low),
            Err(idx) => {
                self.chunks.insert(idx, (high, Container::from_single(low)));
                true
            }
        }
    }

    pub fn remove(&mut self, id: u32) -> bool {
        let high = (id >> 16) as u16;
        let low = id as u16;
        if let Ok(idx) = self.chunks.binary_search_by_key(&high, |&(h, _)| h) {
            let removed = self.chunks[idx].1.remove(low);
            if self.chunks[idx].1.is_empty() {
                self.chunks.remove(idx);
            }
            removed
        } else {
            false
        }
    }

    pub fn contains(&self, id: u32) -> bool {
        let high = (id >> 16) as u16;
        let low = id as u16;
        if let Ok(idx) = self.chunks.binary_search_by_key(&high, |&(h, _)| h) {
            self.chunks[idx].1.contains(low)
        } else {
            false
        }
    }

    pub fn intersects(&self, other: &Roaring) -> bool {
        let (mut i, mut j) = (0, 0);
        while i < self.chunks.len() && j < other.chunks.len() {
            let (ha, ca) = &self.chunks[i];
            let (hb, cb) = &other.chunks[j];
            if ha == hb {
                if ca.intersects(cb) {
                    return true;
                }
                i += 1;
                j += 1;
            } else if ha < hb {
                i += 1;
            } else {
                j += 1;
            }
        }
        false
    }

    pub fn and(&self, other: &Roaring) -> Roaring {
        let mut out = Vec::new();
        let (mut i, mut j) = (0, 0);
        while i < self.chunks.len() && j < other.chunks.len() {
            let (ha, ca) = &self.chunks[i];
            let (hb, cb) = &other.chunks[j];
            if ha == hb {
                if let Some(c) = ca.and(cb) {
                    out.push((*ha, c));
                }
                i += 1;
                j += 1;
            } else if ha < hb {
                i += 1;
            } else {
                j += 1;
            }
        }
        Roaring { chunks: out }
    }

    pub fn or(&self, other: &Roaring) -> Roaring {
        let mut out = Vec::with_capacity(self.chunks.len() + other.chunks.len());
        let (mut i, mut j) = (0, 0);
        while i < self.chunks.len() && j < other.chunks.len() {
            let (ha, ca) = &self.chunks[i];
            let (hb, cb) = &other.chunks[j];
            if ha == hb {
                out.push((*ha, ca.or(cb)));
                i += 1;
                j += 1;
            } else if ha < hb {
                out.push((*ha, ca.clone()));
                i += 1;
            } else {
                out.push((*hb, cb.clone()));
                j += 1;
            }
        }
        out.extend_from_slice(&self.chunks[i..]);
        out.extend_from_slice(&other.chunks[j..]);
        Roaring { chunks: out }
    }

    pub fn or_in_place(&mut self, other: &Roaring) {
        if other.chunks.is_empty() {
            return;
        }
        if self.chunks.is_empty() {
            self.chunks = other.chunks.clone();
            return;
        }
        if other.chunks.len() == 1 {
            let (hb, cb) = &other.chunks[0];
            match self.chunks.binary_search_by_key(hb, |&(h, _)| h) {
                Ok(idx) => self.chunks[idx].1.or_in_place(cb),
                Err(idx) => self.chunks.insert(idx, (*hb, cb.clone())),
            }
            return;
        }
        let old = mem::take(&mut self.chunks);
        let mut out = Vec::with_capacity(old.len() + other.chunks.len());
        let mut iter_a = old.into_iter().peekable();
        let mut j = 0;
        while let Some(&(ha, _)) = iter_a.peek() {
            if j >= other.chunks.len() {
                break;
            }
            let (hb, cb) = &other.chunks[j];
            if ha == *hb {
                let (_, mut ca) = iter_a.next().unwrap();
                ca.or_in_place(cb);
                out.push((ha, ca));
                j += 1;
            } else if ha < *hb {
                out.push(iter_a.next().unwrap());
            } else {
                out.push((*hb, cb.clone()));
                j += 1;
            }
        }
        out.extend(iter_a);
        out.extend_from_slice(&other.chunks[j..]);
        self.chunks = out;
    }

    pub fn and_not(&self, other: &Roaring) -> Roaring {
        let mut out = Vec::with_capacity(self.chunks.len());
        let (mut i, mut j) = (0, 0);
        while i < self.chunks.len() && j < other.chunks.len() {
            let (ha, ca) = &self.chunks[i];
            let (hb, cb) = &other.chunks[j];
            if ha == hb {
                if let Some(c) = ca.and_not(cb) {
                    out.push((*ha, c));
                }
                i += 1;
                j += 1;
            } else if ha < hb {
                out.push((*ha, ca.clone()));
                i += 1;
            } else {
                j += 1;
            }
        }
        out.extend_from_slice(&self.chunks[i..]);
        Roaring { chunks: out }
    }

    pub fn for_each(&self, mut f: impl FnMut(u32) -> bool) {
        for (high, c) in &self.chunks {
            if !c.for_each(*high, &mut f) {
                break;
            }
        }
    }

    pub fn to_vec(&self) -> Vec<u32> {
        let mut out = Vec::with_capacity(self.len() as usize);
        self.for_each(|id| {
            out.push(id);
            true
        });
        out
    }

    pub fn heap_bytes(&self) -> usize {
        self.chunks.capacity() * mem::size_of::<(u16, Container)>()
            + self
                .chunks
                .iter()
                .map(|(_, c)| c.heap_bytes())
                .sum::<usize>()
    }

    pub fn write_bytes(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(&(self.chunks.len() as u16).to_le_bytes());
        for (h, c) in &self.chunks {
            out.extend_from_slice(&h.to_le_bytes());
            c.write_bytes(out);
        }
    }

    /// Serializes a strictly sorted `u32` slice in exact `Roaring` wire format without allocating.
    pub fn write_slice_bytes(ids: &[u32], out: &mut Vec<u8>) {
        if ids.is_empty() {
            out.extend_from_slice(&0u16.to_le_bytes());
            return;
        }
        let mut n_chunks = 0u16;
        let mut prev_h = 0u16;
        for (i, &id) in ids.iter().enumerate() {
            let h = (id >> 16) as u16;
            if i == 0 || h != prev_h {
                n_chunks += 1;
                prev_h = h;
            }
        }
        out.extend_from_slice(&n_chunks.to_le_bytes());

        let mut i = 0;
        while i < ids.len() {
            let high = (ids[i] >> 16) as u16;
            let mut j = i + 1;
            while j < ids.len() && ((ids[j] >> 16) as u16) == high {
                j += 1;
            }
            let chunk = &ids[i..j];
            out.extend_from_slice(&high.to_le_bytes());
            if chunk.len() > ARRAY_MAX {
                let mut words = Box::new([0u64; BITMAP_WORDS]);
                for &id in chunk {
                    let low = id as u16;
                    words[(low >> 6) as usize] |= 1u64 << (low & 63);
                }
                out.push(1u8);
                out.extend_from_slice(&(chunk.len() as u32).to_le_bytes());
                for &w in words.iter() {
                    out.extend_from_slice(&w.to_le_bytes());
                }
            } else {
                out.push(0u8);
                out.extend_from_slice(&(chunk.len() as u16).to_le_bytes());
                for &id in chunk {
                    out.extend_from_slice(&(id as u16).to_le_bytes());
                }
            }
            i = j;
        }
    }

    /// Decodes `Array`-only postings with `len <= inline_limit` straight into `dst` without
    /// allocating a temporary `Roaring` or `Container`, falling back to `Roaring::read`.
    pub fn read_into_slice_or_roaring(
        r: &mut Reader<'_>,
        inline_limit: usize,
        dst: &mut Vec<u32>,
    ) -> Result<Option<Self>, SnapshotError> {
        let start = *r;
        let start_dst = dst.len();
        let fail = |dst: &mut Vec<u32>, msg: &str| {
            dst.truncate(start_dst);
            Err(corrupt(msg))
        };

        let n = r.u16()? as usize;
        let mut prev_high: Option<u16> = None;
        let mut total_added = 0usize;

        for _ in 0..n {
            let high = r.u16()?;
            if prev_high.is_some_and(|prev| high <= prev) {
                return fail(dst, "roaring chunks not strictly sorted");
            }
            prev_high = Some(high);

            if r.u8()? != 0 {
                dst.truncate(start_dst);
                *r = start;
                return Self::read(r).map(Some);
            }
            let cnt = r.u16()? as usize;
            if cnt == 0 || cnt > ARRAY_MAX {
                return fail(dst, "invalid array container length");
            }
            if total_added + cnt > inline_limit {
                dst.truncate(start_dst);
                *r = start;
                return Self::read(r).map(Some);
            }

            let raw = r.bytes(cnt * 2)?;
            let base = (high as u32) << 16;
            let mut prev_low: Option<u16> = None;
            dst.reserve(cnt);
            for chunk in raw.chunks_exact(2) {
                let low = u16::from_le_bytes([chunk[0], chunk[1]]);
                if prev_low.is_some_and(|prev| low <= prev) {
                    return fail(dst, "array container not strictly sorted");
                }
                prev_low = Some(low);
                dst.push(base | (low as u32));
            }
            total_added += cnt;
        }

        Ok(None)
    }

    pub fn read(r: &mut Reader<'_>) -> Result<Self, SnapshotError> {
        let n = r.u16()? as usize;
        let mut chunks: Vec<(u16, Container)> = Vec::with_capacity(n.min(r.remaining() / 4));
        for _ in 0..n {
            let h = r.u16()?;
            if chunks.last().is_some_and(|&(prev_h, _)| h <= prev_h) {
                return Err(corrupt("roaring chunks not strictly sorted"));
            }
            chunks.push((h, Container::read(r)?));
        }
        Ok(Roaring { chunks })
    }
}
