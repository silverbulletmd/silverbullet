//! Little-endian decoding of snapshot bytes.

use crate::snapshot::SnapshotError;

/// A cursor over the bytes still to decode. Running out of bytes is
/// [`SnapshotError::UnexpectedEof`]; anything else wrong is
/// [`SnapshotError::CorruptData`].
#[derive(Clone, Copy)]
pub struct Reader<'a> {
    rest: &'a [u8],
}

impl<'a> Reader<'a> {
    pub fn new(bytes: &'a [u8]) -> Self {
        Self { rest: bytes }
    }

    pub fn remaining(&self) -> usize {
        self.rest.len()
    }

    pub fn is_empty(&self) -> bool {
        self.rest.is_empty()
    }

    #[inline]
    pub fn bytes(&mut self, len: usize) -> Result<&'a [u8], SnapshotError> {
        if self.rest.len() < len {
            return Err(SnapshotError::UnexpectedEof);
        }
        let (head, tail) = self.rest.split_at(len);
        self.rest = tail;
        Ok(head)
    }

    #[inline]
    fn array<const N: usize>(&mut self) -> Result<[u8; N], SnapshotError> {
        let (head, tail) = self
            .rest
            .split_first_chunk::<N>()
            .ok_or(SnapshotError::UnexpectedEof)?;
        self.rest = tail;
        Ok(*head)
    }

    #[inline]
    pub fn u8(&mut self) -> Result<u8, SnapshotError> {
        Ok(self.array::<1>()?[0])
    }

    #[inline]
    pub fn u16(&mut self) -> Result<u16, SnapshotError> {
        Ok(u16::from_le_bytes(self.array()?))
    }

    #[inline]
    pub fn u32(&mut self) -> Result<u32, SnapshotError> {
        Ok(u32::from_le_bytes(self.array()?))
    }

    #[inline]
    pub fn u64(&mut self) -> Result<u64, SnapshotError> {
        Ok(u64::from_le_bytes(self.array()?))
    }

    pub fn str(&mut self, len: usize) -> Result<&'a str, SnapshotError> {
        std::str::from_utf8(self.bytes(len)?).map_err(|_| corrupt("invalid UTF-8 string"))
    }
}

pub(crate) fn corrupt(msg: &str) -> SnapshotError {
    SnapshotError::CorruptData(msg.into())
}
