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

    fn try_read_bytes(data: &[u8], pos: &mut usize) -> Result<Self, &'static str> {
        let kind = *data
            .get(*pos)
            .ok_or("unexpected EOF reading container kind")?;
        *pos += 1;
        match kind {
            0 => {
                let end = pos.checked_add(2).ok_or("overflow")?;
                let bytes = data
                    .get(*pos..end)
                    .ok_or("unexpected EOF reading array len")?;
                let n = u16::from_le_bytes([bytes[0], bytes[1]]) as usize;
                *pos = end;
                if n == 0 || n > ARRAY_MAX {
                    return Err("invalid array container length");
                }
                let data_end = pos.checked_add(n * 2).ok_or("overflow")?;
                let raw = data
                    .get(*pos..data_end)
                    .ok_or("unexpected EOF reading array items")?;
                let mut v = Vec::with_capacity(n);
                for chunk in raw.chunks_exact(2) {
                    let item = u16::from_le_bytes([chunk[0], chunk[1]]);
                    if let Some(&prev) = v.last() {
                        if item <= prev {
                            return Err("array container not strictly sorted");
                        }
                    }
                    v.push(item);
                }
                *pos = data_end;
                Ok(Container::Array(v))
            }
            1 => {
                let end = pos.checked_add(4).ok_or("overflow")?;
                let len_bytes = data
                    .get(*pos..end)
                    .ok_or("unexpected EOF reading bitmap len")?;
                let len =
                    u32::from_le_bytes([len_bytes[0], len_bytes[1], len_bytes[2], len_bytes[3]]);
                *pos = end;
                if len == 0 || len > BITMAP_MAX_LEN {
                    return Err("invalid bitmap container length");
                }
                let data_end = pos.checked_add(BITMAP_WORDS * 8).ok_or("overflow")?;
                let raw = data
                    .get(*pos..data_end)
                    .ok_or("unexpected EOF reading bitmap words")?;
                let mut words = Box::new([0u64; BITMAP_WORDS]);
                let mut actual_len = 0u32;
                for (dst, chunk) in words.iter_mut().zip(raw.chunks_exact(8)) {
                    let w = u64::from_le_bytes([
                        chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6],
                        chunk[7],
                    ]);
                    *dst = w;
                    actual_len += w.count_ones();
                }
                if actual_len != len {
                    return Err("bitmap container len mismatch");
                }
                *pos = data_end;
                Ok(Container::Bitmap { words, len })
            }
            _ => Err("unknown roaring container kind"),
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

    pub fn is_bitmap_chunk(&self, high: u16) -> Option<bool> {
        self.chunks
            .binary_search_by_key(&high, |&(h, _)| h)
            .ok()
            .map(|idx| self.chunks[idx].1.is_bitmap())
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

    pub(crate) fn insert_chunk_bitmask(&mut self, start_doc: u32, bits: &[u64; 16]) {
        let total_ones: u32 = bits.iter().map(|w| w.count_ones()).sum();
        if total_ones == 0 {
            return;
        }
        if !start_doc.is_multiple_of(1024) {
            for (wi, &w) in bits.iter().enumerate() {
                let mut rem = w;
                let base = start_doc + ((wi as u32) << 6);
                while rem != 0 {
                    let tz = rem.trailing_zeros();
                    self.insert(base + tz);
                    rem &= rem - 1;
                }
            }
            return;
        }
        let high = (start_doc >> 16) as u16;
        let low_start = start_doc as u16;
        let base_word = (low_start >> 6) as usize;
        let idx = if self.chunks.last().is_some_and(|&(h, _)| h == high) {
            Ok(self.chunks.len() - 1)
        } else {
            self.chunks.binary_search_by_key(&high, |&(h, _)| h)
        };
        match idx {
            Ok(c_idx) => {
                let c = &mut self.chunks[c_idx].1;
                match c {
                    Container::Bitmap { words, len } => {
                        for (wi, &w) in bits.iter().enumerate() {
                            if w != 0 {
                                let dst = &mut words[base_word + wi];
                                let added = w & !*dst;
                                if added != 0 {
                                    *dst |= w;
                                    *len += added.count_ones();
                                }
                            }
                        }
                    }
                    Container::Array(v) => {
                        if v.len() + (total_ones as usize) <= ARRAY_MAX {
                            if v.last().is_none_or(|&last| last < low_start) {
                                v.reserve(total_ones as usize);
                                for (wi, &w) in bits.iter().enumerate() {
                                    let mut rem = w;
                                    let base = low_start + ((wi as u16) << 6);
                                    while rem != 0 {
                                        let tz = rem.trailing_zeros() as u16;
                                        v.push(base | tz);
                                        rem &= rem - 1;
                                    }
                                }
                            } else {
                                for (wi, &w) in bits.iter().enumerate() {
                                    let mut rem = w;
                                    let base = low_start + ((wi as u16) << 6);
                                    while rem != 0 {
                                        let tz = rem.trailing_zeros() as u16;
                                        c.insert(base | tz);
                                        rem &= rem - 1;
                                    }
                                }
                            }
                        } else {
                            let mut words = array_to_bitmap(v);
                            let mut len = v.len() as u32;
                            for (wi, &w) in bits.iter().enumerate() {
                                if w != 0 {
                                    let dst = &mut words[base_word + wi];
                                    let added = w & !*dst;
                                    if added != 0 {
                                        *dst |= w;
                                        len += added.count_ones();
                                    }
                                }
                            }
                            *c = Container::Bitmap { words, len };
                        }
                    }
                }
            }
            Err(ins_idx) => {
                let mut arr = Vec::with_capacity(total_ones as usize);
                for (wi, &w) in bits.iter().enumerate() {
                    let mut rem = w;
                    let base = low_start + ((wi as u16) << 6);
                    while rem != 0 {
                        let tz = rem.trailing_zeros() as u16;
                        arr.push(base | tz);
                        rem &= rem - 1;
                    }
                }
                self.chunks.insert(ins_idx, (high, Container::Array(arr)));
            }
        }
    }

    pub(crate) fn matches_chunk_bitmask(
        &self,
        start_doc: u32,
        desc_count: usize,
        expected_bits: &[u64; 16],
    ) -> bool {
        if !start_doc.is_multiple_of(1024) || desc_count > 1024 {
            for offset in 0..desc_count {
                let expected = (expected_bits[offset >> 6] & (1u64 << (offset & 63))) != 0;
                if self.contains(start_doc + offset as u32) != expected {
                    return false;
                }
            }
            return true;
        }
        let high = (start_doc >> 16) as u16;
        let low_start = start_doc as u16;
        let base_word = (low_start >> 6) as usize;
        match self.find_high_idx(high) {
            None => expected_bits.iter().all(|&w| w == 0),
            Some(idx) => match &self.chunks[idx].1 {
                Container::Bitmap { words, .. } => {
                    if desc_count == 1024 {
                        words[base_word..base_word + 16] == *expected_bits
                    } else {
                        for (wi, &exp_w) in expected_bits.iter().enumerate() {
                            let bit_lo = wi * 64;
                            if bit_lo >= desc_count {
                                break;
                            }
                            let valid = desc_count - bit_lo;
                            if valid >= 64 {
                                if words[base_word + wi] != exp_w {
                                    return false;
                                }
                            } else {
                                let mask = (1u64 << valid) - 1;
                                if (words[base_word + wi] & mask) != (exp_w & mask) {
                                    return false;
                                }
                            }
                        }
                        true
                    }
                }
                Container::Array(arr) => {
                    let mut actual = [0u64; 16];
                    let low_end = (low_start as u32) + (desc_count as u32);
                    let start_i = arr.partition_point(|&x| x < low_start);
                    for &low in &arr[start_i..] {
                        if (low as u32) >= low_end {
                            break;
                        }
                        let local = (low - low_start) as usize;
                        actual[local >> 6] |= 1u64 << (local & 63);
                    }
                    for (wi, (&act_w, &exp_w)) in
                        actual.iter().zip(expected_bits.iter()).enumerate()
                    {
                        let bit_lo = wi * 64;
                        if bit_lo >= desc_count {
                            break;
                        }
                        let valid = desc_count - bit_lo;
                        if valid >= 64 {
                            if act_w != exp_w {
                                return false;
                            }
                        } else {
                            let mask = (1u64 << valid) - 1;
                            if act_w != (exp_w & mask) {
                                return false;
                            }
                        }
                    }
                    true
                }
            },
        }
    }

    #[inline]
    pub(crate) fn find_high_idx(&self, high: u16) -> Option<usize> {
        self.chunks.binary_search_by_key(&high, |&(h, _)| h).ok()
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
    /// allocating a temporary `Roaring` or `Container`, falling back to `Roaring::try_read_bytes`.
    pub fn try_read_into_slice_or_roaring(
        data: &[u8],
        pos: &mut usize,
        inline_limit: usize,
        dst: &mut Vec<u32>,
    ) -> Result<Option<Self>, &'static str> {
        let start_pos = *pos;
        let start_dst = dst.len();

        let end = pos.checked_add(2).ok_or("overflow")?;
        let n_bytes = data
            .get(*pos..end)
            .ok_or("unexpected EOF reading chunk count")?;
        let n = u16::from_le_bytes([n_bytes[0], n_bytes[1]]) as usize;
        *pos = end;

        let mut prev_high: Option<u16> = None;
        let mut total_added = 0usize;

        for _ in 0..n {
            let h_end = pos.checked_add(2).ok_or("overflow")?;
            let h_bytes = data
                .get(*pos..h_end)
                .ok_or("unexpected EOF reading chunk key")?;
            let high = u16::from_le_bytes([h_bytes[0], h_bytes[1]]);
            if let Some(prev) = prev_high {
                if high <= prev {
                    dst.truncate(start_dst);
                    return Err("roaring chunks not strictly sorted");
                }
            }
            prev_high = Some(high);
            *pos = h_end;

            let kind = *data
                .get(*pos)
                .ok_or("unexpected EOF reading container kind")?;
            *pos += 1;
            if kind != 0 {
                dst.truncate(start_dst);
                *pos = start_pos;
                return Self::try_read_bytes(data, pos).map(Some);
            }

            let cnt_end = pos.checked_add(2).ok_or("overflow")?;
            let cnt_bytes = data
                .get(*pos..cnt_end)
                .ok_or("unexpected EOF reading array len")?;
            let cnt = u16::from_le_bytes([cnt_bytes[0], cnt_bytes[1]]) as usize;
            *pos = cnt_end;
            if cnt == 0 || cnt > ARRAY_MAX {
                dst.truncate(start_dst);
                return Err("invalid array container length");
            }
            if total_added + cnt > inline_limit {
                dst.truncate(start_dst);
                *pos = start_pos;
                return Self::try_read_bytes(data, pos).map(Some);
            }

            let data_end = pos.checked_add(cnt * 2).ok_or("overflow")?;
            let raw = data
                .get(*pos..data_end)
                .ok_or("unexpected EOF reading array items")?;
            let base = (high as u32) << 16;
            let mut prev_low: Option<u16> = None;
            dst.reserve(cnt);
            for chunk in raw.chunks_exact(2) {
                let low = u16::from_le_bytes([chunk[0], chunk[1]]);
                if let Some(prev) = prev_low {
                    if low <= prev {
                        dst.truncate(start_dst);
                        return Err("array container not strictly sorted");
                    }
                }
                prev_low = Some(low);
                dst.push(base | (low as u32));
            }
            total_added += cnt;
            *pos = data_end;
        }

        Ok(None)
    }

    pub fn try_read_bytes(data: &[u8], pos: &mut usize) -> Result<Self, &'static str> {
        let end = pos.checked_add(2).ok_or("overflow")?;
        let n_bytes = data
            .get(*pos..end)
            .ok_or("unexpected EOF reading chunk count")?;
        let n = u16::from_le_bytes([n_bytes[0], n_bytes[1]]) as usize;
        *pos = end;
        let mut chunks = Vec::with_capacity(n.min((data.len() - *pos) / 4));
        for _ in 0..n {
            let h_end = pos.checked_add(2).ok_or("overflow")?;
            let h_bytes = data
                .get(*pos..h_end)
                .ok_or("unexpected EOF reading chunk key")?;
            let h = u16::from_le_bytes([h_bytes[0], h_bytes[1]]);
            if let Some(&(prev_h, _)) = chunks.last() {
                if h <= prev_h {
                    return Err("roaring chunks not strictly sorted");
                }
            }
            *pos = h_end;
            let c = Container::try_read_bytes(data, pos)?;
            chunks.push((h, c));
        }
        Ok(Roaring { chunks })
    }

    pub fn read_bytes(data: &[u8], pos: &mut usize) -> Self {
        Self::try_read_bytes(data, pos).expect("invalid roaring bytes")
    }
}
