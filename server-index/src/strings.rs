use rustc_hash::FxHasher;
use std::cmp::Ordering;
use std::hash::{Hash, Hasher};

const EMPTY_BUCKET: u32 = u32::MAX;

/// Compares strings in JavaScript UTF-16 code-unit order.
/// UTF-8 order matches UTF-16 for all scalar values `< U+E000`; divergence only
/// occurs when a leading byte `>= 0xEE` (`U+E000..=U+FFFF` vs astral `U+10000+`) appears.
pub fn cmp_utf16(a: &str, b: &str) -> Ordering {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    let len = ab.len().min(bb.len());
    for i in 0..len {
        let x = ab[i];
        let y = bb[i];
        if x >= 0xEE || y >= 0xEE {
            return a[i..].encode_utf16().cmp(b[i..].encode_utf16());
        }
        if x != y {
            return x.cmp(&y);
        }
    }
    ab.len().cmp(&bb.len())
}

pub struct StringPool {
    bytes: String,
    offsets: Vec<u32>,
    buckets: Vec<u32>,
}

impl Default for StringPool {
    fn default() -> Self {
        Self::new()
    }
}

fn hash_str(s: &str) -> u64 {
    let mut h = FxHasher::default();
    s.hash(&mut h);
    h.finish()
}

impl StringPool {
    pub fn new() -> Self {
        Self {
            bytes: String::new(),
            offsets: vec![0],
            buckets: vec![EMPTY_BUCKET; 16],
        }
    }

    pub fn len(&self) -> usize {
        self.offsets.len() - 1
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn get(&self, id: u32) -> &str {
        let idx = id as usize;
        let start = self.offsets[idx] as usize;
        let end = self.offsets[idx + 1] as usize;
        &self.bytes[start..end]
    }

    pub fn lookup(&self, s: &str) -> Option<u32> {
        if self.is_empty() {
            return None;
        }
        let mask = self.buckets.len() - 1;
        let mut idx = (hash_str(s) as usize) & mask;
        loop {
            let entry = self.buckets[idx];
            if entry == EMPTY_BUCKET {
                return None;
            }
            if self.get(entry) == s {
                return Some(entry);
            }
            idx = (idx + 1) & mask;
        }
    }

    pub fn intern(&mut self, s: &str) -> u32 {
        if (self.len() + 1) * 10 >= self.buckets.len() * 7 {
            self.grow_buckets();
        }
        let mask = self.buckets.len() - 1;
        let mut idx = (hash_str(s) as usize) & mask;
        loop {
            let entry = self.buckets[idx];
            if entry == EMPTY_BUCKET {
                let id = self.len() as u32;
                assert!(
                    self.bytes.len() + s.len() <= u32::MAX as usize,
                    "StringPool exceeded 4 GiB"
                );
                self.bytes.push_str(s);
                self.offsets.push(self.bytes.len() as u32);
                self.buckets[idx] = id;
                return id;
            }
            if self.get(entry) == s {
                return entry;
            }
            idx = (idx + 1) & mask;
        }
    }

    fn rehash(&mut self, new_cap: usize) {
        let mut new_buckets = vec![EMPTY_BUCKET; new_cap];
        let mask = new_cap - 1;
        for id in 0..self.len() {
            let s = self.get(id as u32);
            let mut idx = (hash_str(s) as usize) & mask;
            while new_buckets[idx] != EMPTY_BUCKET {
                idx = (idx + 1) & mask;
            }
            new_buckets[idx] = id as u32;
        }
        self.buckets = new_buckets;
    }

    fn grow_buckets(&mut self) {
        let new_cap = (self.buckets.len() * 2).max(16);
        self.rehash(new_cap);
    }

    pub fn heap_bytes(&self) -> usize {
        self.bytes.capacity()
            + self.offsets.capacity() * std::mem::size_of::<u32>()
            + self.buckets.capacity() * std::mem::size_of::<u32>()
    }

    pub fn write_bytes(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(&(self.len() as u32).to_le_bytes());
        out.extend_from_slice(&(self.bytes.len() as u32).to_le_bytes());
        out.extend_from_slice(self.bytes.as_bytes());
        for &off in &self.offsets[1..] {
            out.extend_from_slice(&off.to_le_bytes());
        }
    }

    pub fn try_read_bytes(data: &[u8], pos: &mut usize) -> Result<Self, &'static str> {
        let hdr_end = pos.checked_add(8).ok_or("overflow")?;
        let hdr = data
            .get(*pos..hdr_end)
            .ok_or("unexpected EOF reading StringPool header")?;
        let n = u32::from_le_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as usize;
        let bytes_len = u32::from_le_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]) as usize;
        *pos = hdr_end;

        let bytes_end = pos.checked_add(bytes_len).ok_or("overflow")?;
        let raw_bytes = data
            .get(*pos..bytes_end)
            .ok_or("unexpected EOF reading StringPool bytes")?;
        let bytes_str = std::str::from_utf8(raw_bytes)
            .map_err(|_| "invalid UTF-8 in StringPool")?
            .to_owned();
        *pos = bytes_end;

        let offs_bytes = n.checked_mul(4).ok_or("StringPool offset table overflow")?;
        let offs_end = pos.checked_add(offs_bytes).ok_or("overflow")?;
        let raw_offs = data
            .get(*pos..offs_end)
            .ok_or("unexpected EOF reading StringPool offsets")?;
        let offsets_cap = n.checked_add(1).ok_or("overflow")?;
        let mut offsets = Vec::with_capacity(offsets_cap);
        offsets.push(0);
        let mut prev = 0u32;
        for chunk in raw_offs.chunks_exact(4) {
            let off = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            if off < prev
                || (off as usize) > bytes_str.len()
                || !bytes_str.is_char_boundary(off as usize)
            {
                return Err("corrupt StringPool offset");
            }
            prev = off;
            offsets.push(off);
        }
        *pos = offs_end;

        let bucket_cap = n
            .checked_mul(10)
            .and_then(|v| (v / 7).checked_add(1))
            .and_then(usize::checked_next_power_of_two)
            .ok_or("StringPool bucket capacity overflow")?
            .max(16);
        let mut pool = Self {
            bytes: bytes_str,
            offsets,
            buckets: Vec::new(),
        };
        pool.rehash(bucket_cap);
        Ok(pool)
    }
}
