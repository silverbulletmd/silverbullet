//! A `SpacePrimitives` wrapper that makes any inner space read-only: reads pass
//! through; writes and deletes are rejected. Used for `SB_READ_ONLY` servers.

use crate::types::{FileMeta, Listing, SpaceError, SpacePrimitives};

pub struct ReadOnlySpacePrimitives {
    inner: Box<dyn SpacePrimitives>,
}

impl ReadOnlySpacePrimitives {
    pub fn new(inner: Box<dyn SpacePrimitives>) -> Self {
        Self { inner }
    }
}

impl SpacePrimitives for ReadOnlySpacePrimitives {
    fn fetch_file_list(&self) -> Result<Vec<FileMeta>, SpaceError> {
        self.inner.fetch_file_list()
    }
    fn get_file_meta(&self, path: &str) -> Result<FileMeta, SpaceError> {
        self.inner.get_file_meta(path)
    }
    fn read_file(&self, path: &str) -> Result<(Vec<u8>, FileMeta), SpaceError> {
        self.inner.read_file(path)
    }
    fn open_file_reader(
        &self,
        path: &str,
    ) -> Result<(Box<dyn std::io::Read + Send>, FileMeta), SpaceError> {
        self.inner.open_file_reader(path)
    }
    fn read_file_range(
        &self,
        path: &str,
        start: u64,
        length: usize,
    ) -> Result<(Vec<u8>, FileMeta), SpaceError> {
        self.inner.read_file_range(path, start, length)
    }
    fn write_file(
        &self,
        path: &str,
        _data: &[u8],
        _meta: Option<&FileMeta>,
    ) -> Result<FileMeta, SpaceError> {
        Err(SpaceError::ReadOnly(format!(
            "Cannot write file {path}: read-only mode"
        )))
    }
    fn write_file_from_reader(
        &self,
        path: &str,
        _reader: &mut dyn std::io::Read,
        _meta: Option<&FileMeta>,
    ) -> Result<(FileMeta, String), SpaceError> {
        Err(SpaceError::ReadOnly(format!(
            "Cannot write file {path}: read-only mode"
        )))
    }
    fn delete_file(&self, path: &str) -> Result<(), SpaceError> {
        Err(SpaceError::ReadOnly(format!(
            "Cannot delete file {path}: read-only mode"
        )))
    }
    fn fetch_listing(&self) -> Result<Listing, SpaceError> {
        self.inner.fetch_listing()
    }
    fn create_folder(&self, path: &str) -> Result<(), SpaceError> {
        Err(SpaceError::ReadOnly(format!(
            "Cannot create folder {path}: read-only mode"
        )))
    }
    fn delete_folder(&self, path: &str, _recursive: bool) -> Result<(), SpaceError> {
        Err(SpaceError::ReadOnly(format!(
            "Cannot delete folder {path}: read-only mode"
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::space::MemorySpacePrimitives;

    fn ro() -> ReadOnlySpacePrimitives {
        let inner = MemorySpacePrimitives::new();
        inner.write_file("a.md", b"hi", None).unwrap();
        ReadOnlySpacePrimitives::new(Box::new(inner))
    }

    #[test]
    fn reads_pass_through() {
        let ro = ro();
        let (data, _) = ro.read_file("a.md").unwrap();
        assert_eq!(data, b"hi");
        assert_eq!(ro.fetch_file_list().unwrap().len(), 1);
    }

    #[test]
    fn range_reads_pass_through() {
        let inner = MemorySpacePrimitives::new();
        inner.write_file("range.bin", b"0123456789", None).unwrap();
        let ro = ReadOnlySpacePrimitives::new(Box::new(inner));

        let (data, meta) = ro.read_file_range("range.bin", 2, 5).unwrap();
        assert_eq!(data, b"23456");
        assert_eq!(meta.size, 10);
    }

    #[test]
    fn writes_and_deletes_are_rejected() {
        let ro = ro();
        assert!(ro.write_file("b.md", b"x", None).is_err());
        assert!(ro.delete_file("a.md").is_err());
        for recursive in [false, true] {
            assert!(matches!(
                ro.delete_folder("Notes", recursive),
                Err(SpaceError::ReadOnly(_))
            ));
        }
        assert!(ro.read_file("a.md").is_ok());
    }
}
