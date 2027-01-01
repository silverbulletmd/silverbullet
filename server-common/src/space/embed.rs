use std::path::{Path, PathBuf};
use std::time::SystemTime;
use std::{fs, io::Read, io::Seek};

use walkdir::WalkDir;

use super::disk::lookup_content_type;
use crate::types::{
    is_in_folder, parent_folders, range_read_error, FileMeta, Listing, SpaceError, SpacePrimitives,
};

/// Compile-time build timestamp (unix millis), injected by build.rs.
/// Used as the constant lastModified for every file in this read-only space.
const BUILD_TIMESTAMP_MILLIS_STR: &str = env!("SB_BUILD_TIMESTAMP_MILLIS");

fn build_timestamp_millis() -> i64 {
    // Zero means "no prior hash" to EventedSpacePrimitives and can trigger a reload loop.
    BUILD_TIMESTAMP_MILLIS_STR.parse().unwrap_or(1)
}

/// The bundled base_fs paths users may change: bundled repositories, so they
/// update through share like any installed one.
pub const BUNDLED_COPY_ON_WRITE: &[&str] = &["Library/Repository/"];

/// Where repository pages live, bundled or installed.
const REPOSITORY_DIR: &str = "Library/Repository/";

/// The repositories a bundled layer ships, as page names (`.md` stripped,
/// sorted): what the Library Manager marks as built in.
pub fn bundled_repositories(base: &dyn SpacePrimitives) -> Vec<String> {
    let mut names: Vec<String> = base
        .fetch_file_list()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|file| {
            let name = file.name.strip_suffix(".md")?;
            name.starts_with(REPOSITORY_DIR).then(|| name.to_string())
        })
        .collect();
    names.sort();
    names
}

/// The `perm` of a file in a read-only layer: `"rw"` under one of the
/// `copy_on_write` prefixes, which tells [`FallthroughSpacePrimitives`] to
/// copy it into the primary layer on its first write.
pub fn layer_perm(copy_on_write: &[String], path: &str) -> String {
    if copy_on_write
        .iter()
        .any(|prefix| path.starts_with(prefix.as_str()))
    {
        "rw"
    } else {
        "ro"
    }
    .to_string()
}

/// Read-only SpacePrimitives backed by a directory on disk.
/// Used to serve the client bundle and base_fs.
pub struct ReadOnlyDirSpacePrimitives {
    root_path: PathBuf,
    fixed_mtime: i64,
    copy_on_write: Vec<String>,
}

impl ReadOnlyDirSpacePrimitives {
    pub fn new(root_path: impl AsRef<Path>) -> Result<Self, SpaceError> {
        let root = root_path.as_ref().to_path_buf();
        if !root.is_dir() {
            return Err(SpaceError::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("no such directory: {}", root.display()),
            )));
        }
        // One mtime for the whole tree, taken from its newest file: stable
        // between rebuilds of the same content.
        let fixed_mtime = newest_mtime_millis(&root).unwrap_or_else(build_timestamp_millis);
        Ok(Self {
            root_path: root,
            fixed_mtime,
            copy_on_write: Vec::new(),
        })
    }

    /// Marks files under these path prefixes copy-on-write (see [`layer_perm`]).
    pub fn with_copy_on_write(mut self, prefixes: &[&str]) -> Self {
        self.copy_on_write = prefixes.iter().map(|p| p.to_string()).collect();
        self
    }

    /// Resolve a request path under the root, rejecting lexical traversal
    /// (absolute paths and `..` components) — the same guard
    /// `DiskSpacePrimitives::safe_path` applies. Without it, a request path like
    /// `../../etc/passwd` would `join` out of the root; this layer backs the
    /// client bundle served by the (unauthenticated) SPA fallback and the
    /// base_fs fall-through, so the guard must live here too. (The deleted Go
    /// `embed.FS` implementation rejected `..` by spec; this restores that.)
    fn resolve_path(&self, path: &str) -> Result<PathBuf, SpaceError> {
        let clean = Path::new(path);
        for component in clean.components() {
            if !matches!(
                component,
                std::path::Component::Normal(_) | std::path::Component::CurDir
            ) {
                return Err(SpaceError::PathOutsideRoot);
            }
        }
        Ok(self.root_path.join(clean))
    }
}

/// Plug files carry their actual on-disk mtime so Core's manifest cache
/// (keyed by `lastModified`) invalidates whenever a plug is rebuilt. All
/// other files share the tree's single mtime, so an unchanged bundle never
/// re-indexes and a changed one invalidates as a unit.
fn is_plug(path: &str) -> bool {
    path.ends_with(".plug.js")
}

/// The newest file mtime under `root`, in unix millis.
///
/// `None` when the tree holds no files, or when every one of them reports 0 —
/// an OSTree-backed Flatpak mount does exactly that, and 0 is the one value
/// this space must never report (see `BUILD_TIMESTAMP_MILLIS_STR`).
fn newest_mtime_millis(root: &Path) -> Option<i64> {
    let newest = WalkDir::new(root)
        .into_iter()
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.file_type().is_file())
        .filter_map(|entry| file_mtime_millis(&entry.metadata().ok()?))
        .max()?;
    (newest > 0).then_some(newest)
}

fn file_mtime_millis(metadata: &std::fs::Metadata) -> Option<i64> {
    metadata
        .modified()
        .ok()?
        .duration_since(SystemTime::UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64)
}

impl SpacePrimitives for ReadOnlyDirSpacePrimitives {
    fn fetch_file_list(&self) -> Result<Vec<FileMeta>, SpaceError> {
        let mut files = Vec::new();
        for entry in WalkDir::new(&self.root_path)
            .into_iter()
            .filter_map(|e| e.ok())
        {
            if entry.file_type().is_dir() {
                continue;
            }
            let rel = entry
                .path()
                .strip_prefix(&self.root_path)
                .unwrap_or(entry.path())
                .to_string_lossy()
                .replace('\\', "/");
            if let Ok(metadata) = entry.metadata() {
                let last_modified = if is_plug(&rel) {
                    file_mtime_millis(&metadata).unwrap_or(self.fixed_mtime)
                } else {
                    self.fixed_mtime
                };
                files.push(FileMeta {
                    name: rel.clone(),
                    created: self.fixed_mtime,
                    last_modified,
                    content_type: lookup_content_type(&rel),
                    size: metadata.len() as i64,
                    perm: layer_perm(&self.copy_on_write, &rel),
                });
            }
        }
        Ok(files)
    }

    fn get_file_meta(&self, path: &str) -> Result<FileMeta, SpaceError> {
        let full = self.resolve_path(path)?;
        let metadata = std::fs::metadata(&full).map_err(|_| SpaceError::NotFound)?;
        let last_modified = if is_plug(path) {
            file_mtime_millis(&metadata).unwrap_or(self.fixed_mtime)
        } else {
            self.fixed_mtime
        };
        Ok(FileMeta {
            name: path.to_string(),
            created: self.fixed_mtime,
            last_modified,
            content_type: lookup_content_type(path),
            size: metadata.len() as i64,
            perm: layer_perm(&self.copy_on_write, path),
        })
    }

    fn read_file(&self, path: &str) -> Result<(Vec<u8>, FileMeta), SpaceError> {
        let full = self.resolve_path(path)?;
        let data = std::fs::read(&full).map_err(|_| SpaceError::NotFound)?;
        let meta = self.get_file_meta(path)?;
        Ok((data, meta))
    }

    fn read_file_range(
        &self,
        path: &str,
        start: u64,
        length: usize,
    ) -> Result<(Vec<u8>, FileMeta), SpaceError> {
        let full = self.resolve_path(path)?;
        let mut file = fs::File::open(&full).map_err(|_| SpaceError::NotFound)?;
        let metadata = file.metadata()?;
        let length_u64 = u64::try_from(length).map_err(|_| range_read_error(path))?;
        let end = start
            .checked_add(length_u64)
            .ok_or_else(|| range_read_error(path))?;
        if end > metadata.len() {
            return Err(range_read_error(path));
        }
        file.seek(std::io::SeekFrom::Start(start))?;
        let mut data = vec![0; length];
        file.read_exact(&mut data)?;
        let meta = self.get_file_meta(path)?;
        Ok((data, meta))
    }

    fn write_file(
        &self,
        path: &str,
        _data: &[u8],
        _meta: Option<&FileMeta>,
    ) -> Result<FileMeta, SpaceError> {
        Err(SpaceError::ReadOnly(format!(
            "Cannot write to read-only space: {path}"
        )))
    }

    fn delete_file(&self, path: &str) -> Result<(), SpaceError> {
        Err(SpaceError::ReadOnly(format!(
            "Cannot delete from read-only space: {path}"
        )))
    }
}

/// Combines two SpacePrimitives: reads from primary first, falls through to secondary.
/// Used to layer base_fs on top of the user's space.
pub struct FallthroughSpacePrimitives {
    primary: Box<dyn SpacePrimitives>,
    fallback: Box<dyn SpacePrimitives>,
}

impl FallthroughSpacePrimitives {
    pub fn new(primary: Box<dyn SpacePrimitives>, fallback: Box<dyn SpacePrimitives>) -> Self {
        Self { primary, fallback }
    }
}

impl SpacePrimitives for FallthroughSpacePrimitives {
    fn fetch_file_list(&self) -> Result<Vec<FileMeta>, SpaceError> {
        let mut files = self.primary.fetch_file_list()?;
        let existing: std::collections::HashSet<String> =
            files.iter().map(|f| f.name.clone()).collect();
        let fallback_files = self.fallback.fetch_file_list()?;
        files.extend(
            fallback_files
                .into_iter()
                .filter(|f| !existing.contains(&f.name)),
        );
        Ok(files)
    }

    fn get_file_meta(&self, path: &str) -> Result<FileMeta, SpaceError> {
        self.primary
            .get_file_meta(path)
            .or_else(|_| self.fallback.get_file_meta(path))
    }

    fn read_file(&self, path: &str) -> Result<(Vec<u8>, FileMeta), SpaceError> {
        self.primary
            .read_file(path)
            .or_else(|_| self.fallback.read_file(path))
    }

    fn open_file_reader(
        &self,
        path: &str,
    ) -> Result<(Box<dyn std::io::Read + Send>, FileMeta), SpaceError> {
        self.primary
            .open_file_reader(path)
            .or_else(|_| self.fallback.open_file_reader(path))
    }

    fn read_file_range(
        &self,
        path: &str,
        start: u64,
        length: usize,
    ) -> Result<(Vec<u8>, FileMeta), SpaceError> {
        self.primary
            .read_file_range(path, start, length)
            .or_else(|_| self.fallback.read_file_range(path, start, length))
    }

    fn write_file(
        &self,
        path: &str,
        data: &[u8],
        meta: Option<&FileMeta>,
    ) -> Result<FileMeta, SpaceError> {
        // Fallback-only paths are read-only unless the fallback marks them
        // copy-on-write ("rw"): then this write is the copy. Existing primary
        // overrides remain writable.
        if self.primary.get_file_meta(path).is_err()
            && self
                .fallback
                .get_file_meta(path)
                .is_ok_and(|meta| meta.perm != "rw")
        {
            return Err(SpaceError::ReadOnly(format!(
                "Cannot write file {path}: read-only"
            )));
        }
        self.primary.write_file(path, data, meta)
    }

    fn write_file_from_reader(
        &self,
        path: &str,
        reader: &mut dyn std::io::Read,
        meta: Option<&FileMeta>,
    ) -> Result<(FileMeta, String), SpaceError> {
        if self.primary.get_file_meta(path).is_err()
            && self
                .fallback
                .get_file_meta(path)
                .is_ok_and(|meta| meta.perm != "rw")
        {
            return Err(SpaceError::ReadOnly(format!(
                "Cannot write file {path}: read-only"
            )));
        }
        self.primary.write_file_from_reader(path, reader, meta)
    }

    fn delete_file(&self, path: &str) -> Result<(), SpaceError> {
        // Same read-only enforcement as write_file: only reject when the
        // path exists *only* in the fallback layer.
        if self.primary.get_file_meta(path).is_err() && self.fallback.get_file_meta(path).is_ok() {
            return Err(SpaceError::ReadOnly(format!(
                "Cannot delete file {path}: read-only"
            )));
        }
        self.primary.delete_file(path)
    }

    /// The primary's listing plus the fallback files it doesn't shadow. A
    /// primary with folders of its own also lists the folders those fallback
    /// files imply; one without keeps `None`.
    fn fetch_listing(&self) -> Result<Listing, SpaceError> {
        let Listing {
            mut files,
            folders,
            read_only_folders,
        } = self.primary.fetch_listing()?;
        let existing: std::collections::HashSet<String> =
            files.iter().map(|f| f.name.clone()).collect();
        let fallback_files: Vec<FileMeta> = self
            .fallback
            .fetch_file_list()?
            .into_iter()
            .filter(|f| !existing.contains(&f.name))
            .collect();
        let folders = folders.map(|folders| {
            let mut all: std::collections::BTreeSet<String> = folders.into_iter().collect();
            for file in &fallback_files {
                all.extend(parent_folders(&file.name).map(str::to_string));
            }
            all.into_iter().collect()
        });
        files.extend(fallback_files);
        Ok(Listing {
            files,
            folders,
            read_only_folders,
        })
    }

    fn create_folder(&self, path: &str) -> Result<(), SpaceError> {
        self.primary.create_folder(path)
    }

    /// Only ever touches the primary: bundled files can't be deleted, so a
    /// folder holding any isn't empty, and a recursive delete leaves them.
    fn delete_folder(&self, path: &str, recursive: bool) -> Result<(), SpaceError> {
        if !recursive {
            let folder = path.trim_matches('/');
            if self
                .fallback
                .fetch_file_list()?
                .iter()
                .any(|f| is_in_folder(&f.name, folder))
            {
                return Err(SpaceError::FolderNotEmpty);
            }
        }
        self.primary.delete_folder(path, recursive)
    }
}

/// A SpacePrimitives that contains no files. Used as a no-op fallback
/// when base_fs is missing.
#[derive(Default)]
pub struct EmptySpacePrimitives;

impl SpacePrimitives for EmptySpacePrimitives {
    fn fetch_file_list(&self) -> Result<Vec<FileMeta>, SpaceError> {
        Ok(Vec::new())
    }
    fn get_file_meta(&self, _path: &str) -> Result<FileMeta, SpaceError> {
        Err(SpaceError::NotFound)
    }
    fn read_file(&self, _path: &str) -> Result<(Vec<u8>, FileMeta), SpaceError> {
        Err(SpaceError::NotFound)
    }
    fn write_file(
        &self,
        path: &str,
        _data: &[u8],
        _meta: Option<&FileMeta>,
    ) -> Result<FileMeta, SpaceError> {
        Err(SpaceError::ReadOnly(format!(
            "Cannot write file {path}: read-only"
        )))
    }
    fn delete_file(&self, path: &str) -> Result<(), SpaceError> {
        Err(SpaceError::ReadOnly(format!(
            "Cannot delete file {path}: read-only"
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_repositories_lists_markdown_pages_under_the_repository_folder() {
        let base = crate::space::MemorySpacePrimitives::new();
        for path in [
            "Library/Repository/Std.md",
            "Library/Repository/Extra.md",
            "Library/Repository/logo.png",
            "Library/Std/Thing.md",
            "Repositories/Old.md",
        ] {
            base.write_file(path, b"x", None).unwrap();
        }
        assert_eq!(
            bundled_repositories(&base),
            vec!["Library/Repository/Extra", "Library/Repository/Std"]
        );
    }
    use crate::space::disk::DiskSpacePrimitives;
    use tempfile::TempDir;

    fn make_disk(dir: &TempDir) -> Box<dyn SpacePrimitives> {
        Box::new(DiskSpacePrimitives::new(dir.path(), "").unwrap())
    }

    fn make_readonly_with_file(name: &str, contents: &[u8]) -> (TempDir, Box<dyn SpacePrimitives>) {
        let td = TempDir::new().unwrap();
        let full_path = td.path().join(name);
        if let Some(parent) = full_path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(&full_path, contents).unwrap();
        let p: Box<dyn SpacePrimitives> =
            Box::new(ReadOnlyDirSpacePrimitives::new(td.path()).unwrap());
        (td, p)
    }

    #[test]
    fn read_only_dir_mtime_tracks_the_newest_file() {
        // Bundle rebuilds can happen without rebuilding the server, so sync needs
        // a content-dependent mtime to invalidate cached files.
        let td = TempDir::new().unwrap();
        std::fs::write(td.path().join("page.md"), b"before").unwrap();
        let before = ReadOnlyDirSpacePrimitives::new(td.path())
            .unwrap()
            .get_file_meta("page.md")
            .unwrap()
            .last_modified;

        // Rewrite with a definitively later mtime, the way a rebuild does.
        let path = td.path().join("page.md");
        std::fs::write(&path, b"after").unwrap();
        let later = SystemTime::now() + std::time::Duration::from_secs(60);
        std::fs::File::open(&path)
            .unwrap()
            .set_modified(later)
            .unwrap();

        let after = ReadOnlyDirSpacePrimitives::new(td.path())
            .unwrap()
            .get_file_meta("page.md")
            .unwrap()
            .last_modified;
        assert!(
            after > before,
            "rebuilt content must report a newer mtime ({after} !> {before})"
        );
    }

    #[test]
    fn read_only_dir_mtime_is_shared_and_never_zero() {
        // One mtime for the whole tree: every non-plug file reports the
        // newest, so a single changed file invalidates the bundle as a unit.
        // 0 is the one value this space must never report -- Core's
        // `EventedSpacePrimitives` read it as "no prior hash" and re-fired
        // file:changed on every listing.
        let td = TempDir::new().unwrap();
        std::fs::write(td.path().join("old.md"), b"old").unwrap();
        std::fs::write(td.path().join("new.md"), b"new").unwrap();
        std::fs::File::open(td.path().join("old.md"))
            .unwrap()
            .set_modified(SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1))
            .unwrap();

        let p = ReadOnlyDirSpacePrimitives::new(td.path()).unwrap();
        let old = p.get_file_meta("old.md").unwrap().last_modified;
        let new = p.get_file_meta("new.md").unwrap().last_modified;
        assert_eq!(old, new, "the whole tree shares one mtime");
        assert!(old > 0, "mtime must never be 0");
    }

    #[test]
    fn read_only_dir_falls_back_when_every_mtime_is_zero() {
        // What the build timestamp was introduced for: an OSTree-backed
        // Flatpak mount reports 0 for every file.
        let td = TempDir::new().unwrap();
        std::fs::write(td.path().join("page.md"), b"x").unwrap();
        std::fs::File::open(td.path().join("page.md"))
            .unwrap()
            .set_modified(SystemTime::UNIX_EPOCH)
            .unwrap();

        let meta = ReadOnlyDirSpacePrimitives::new(td.path())
            .unwrap()
            .get_file_meta("page.md")
            .unwrap();
        assert_eq!(meta.last_modified, build_timestamp_millis());
    }

    #[test]
    fn read_only_dir_rejects_path_traversal() {
        // The read-only dir backs the (unauthenticated) client bundle, so a
        // `..`/absolute request path must not escape the root.
        let (_td, p) = make_readonly_with_file("ok.txt", b"hi");
        assert!(p.read_file("ok.txt").is_ok());
        for evil in ["../../etc/passwd", "/etc/passwd", "a/../../b"] {
            assert!(
                matches!(p.read_file(evil), Err(SpaceError::PathOutsideRoot)),
                "read_file({evil:?}) must be PathOutsideRoot"
            );
            assert!(
                matches!(p.get_file_meta(evil), Err(SpaceError::PathOutsideRoot)),
                "get_file_meta({evil:?}) must be PathOutsideRoot"
            );
        }
    }

    /// Same Windows gap as `DiskSpacePrimitives::safe_path`.
    #[cfg(windows)]
    #[test]
    fn rejects_windows_escapes() {
        let (_td, p) = make_readonly_with_file("ok.txt", b"hi");
        for evil in ["C:ok.txt", "\\ok.txt"] {
            assert!(
                matches!(p.get_file_meta(evil), Err(SpaceError::PathOutsideRoot)),
                "get_file_meta({evil:?}) must be PathOutsideRoot"
            );
        }
    }

    #[test]
    fn read_only_dir_reads_exact_file_range() {
        let (_td, p) = make_readonly_with_file("range.bin", b"0123456789");
        let (data, meta) = p.read_file_range("range.bin", 2, 5).unwrap();
        assert_eq!(data, b"23456");
        assert_eq!(meta.size, 10);
        assert!(p.read_file_range("range.bin", 8, 5).is_err());
    }

    #[test]
    fn fallthrough_range_reads_use_primary_then_fallback() {
        let primary_td = TempDir::new().unwrap();
        std::fs::write(primary_td.path().join("primary.bin"), b"abcdefghij").unwrap();
        let primary = make_disk(&primary_td);
        let (_fallback_td, fallback) = make_readonly_with_file("fallback.bin", b"0123456789");
        let ft = FallthroughSpacePrimitives::new(primary, fallback);

        assert_eq!(ft.read_file_range("primary.bin", 2, 5).unwrap().0, b"cdefg");
        let (data, meta) = ft.read_file_range("fallback.bin", 2, 5).unwrap();
        assert_eq!(data, b"23456");
        assert_eq!(meta.size, 10);
    }

    #[test]
    fn fallthrough_write_rejected_when_path_in_fallback() {
        let primary_td = TempDir::new().unwrap();
        let primary = make_disk(&primary_td);
        let (_fallback_td, fallback) = make_readonly_with_file("LIBRARY/foo.md", b"hi");
        let ft = FallthroughSpacePrimitives::new(primary, fallback);

        let err = ft
            .write_file("LIBRARY/foo.md", b"shadow", None)
            .unwrap_err();
        match err {
            SpaceError::ReadOnly(_) => {}
            other => panic!("expected ReadOnly, got {other:?}"),
        }
        assert!(!primary_td.path().join("LIBRARY/foo.md").exists());
    }

    #[test]
    fn fallthrough_write_allowed_for_fresh_path() {
        let primary_td = TempDir::new().unwrap();
        let primary = make_disk(&primary_td);
        let (_fallback_td, fallback) = make_readonly_with_file("LIBRARY/foo.md", b"hi");
        let ft = FallthroughSpacePrimitives::new(primary, fallback);

        ft.write_file("fresh.md", b"new", None).unwrap();
        assert!(primary_td.path().join("fresh.md").exists());
    }

    #[test]
    fn fallthrough_write_allowed_when_path_already_in_primary() {
        let primary_td = TempDir::new().unwrap();
        std::fs::write(primary_td.path().join("page.md"), b"v1").unwrap();
        let primary = make_disk(&primary_td);
        let (_fallback_td, fallback) = make_readonly_with_file("LIBRARY/foo.md", b"hi");
        let ft = FallthroughSpacePrimitives::new(primary, fallback);

        ft.write_file("page.md", b"v2", None).unwrap();
        let data = std::fs::read(primary_td.path().join("page.md")).unwrap();
        assert_eq!(data, b"v2");
    }

    #[test]
    fn fallthrough_delete_rejected_when_only_in_fallback() {
        let primary_td = TempDir::new().unwrap();
        let primary = make_disk(&primary_td);
        let (_fallback_td, fallback) = make_readonly_with_file("LIBRARY/foo.md", b"hi");
        let ft = FallthroughSpacePrimitives::new(primary, fallback);

        let err = ft.delete_file("LIBRARY/foo.md").unwrap_err();
        match err {
            SpaceError::ReadOnly(_) => {}
            other => panic!("expected ReadOnly, got {other:?}"),
        }
    }

    fn make_copy_on_write_with_file(
        name: &str,
        contents: &[u8],
    ) -> (TempDir, Box<dyn SpacePrimitives>) {
        let td = TempDir::new().unwrap();
        let full_path = td.path().join(name);
        std::fs::create_dir_all(full_path.parent().unwrap()).unwrap();
        std::fs::write(&full_path, contents).unwrap();
        let p = ReadOnlyDirSpacePrimitives::new(td.path())
            .unwrap()
            .with_copy_on_write(&["Library/Repository/"]);
        (td, Box::new(p))
    }

    #[test]
    fn read_only_dir_marks_copy_on_write_prefixes_rw() {
        let (_td, p) = make_copy_on_write_with_file("Library/Repository/Foo.md", b"v1");
        assert_eq!(
            p.get_file_meta("Library/Repository/Foo.md").unwrap().perm,
            "rw"
        );
        assert_eq!(p.fetch_file_list().unwrap()[0].perm, "rw");
        assert!(p
            .write_file("Library/Repository/Foo.md", b"v2", None)
            .is_err());

        let (_td, p) = make_copy_on_write_with_file("Library/Std/Foo.md", b"v1");
        assert_eq!(p.get_file_meta("Library/Std/Foo.md").unwrap().perm, "ro");

        let (_td, p) = make_readonly_with_file("Library/Repository/Foo.md", b"v1");
        assert_eq!(
            p.get_file_meta("Library/Repository/Foo.md").unwrap().perm,
            "ro"
        );
    }

    #[test]
    fn fallthrough_copies_copy_on_write_file_on_first_write() {
        let primary_td = TempDir::new().unwrap();
        let primary = make_disk(&primary_td);
        let (_fallback_td, fallback) =
            make_copy_on_write_with_file("Library/Repository/Foo.md", b"v1");
        let ft = FallthroughSpacePrimitives::new(primary, fallback);

        ft.write_file("Library/Repository/Foo.md", b"v2", None)
            .unwrap();
        assert_eq!(
            std::fs::read(primary_td.path().join("Library/Repository/Foo.md")).unwrap(),
            b"v2"
        );
        assert_eq!(ft.read_file("Library/Repository/Foo.md").unwrap().0, b"v2");
    }

    #[test]
    fn fallthrough_delete_of_copied_file_restores_bundled() {
        let primary_td = TempDir::new().unwrap();
        let primary = make_disk(&primary_td);
        let (_fallback_td, fallback) =
            make_copy_on_write_with_file("Library/Repository/Foo.md", b"v1");
        let ft = FallthroughSpacePrimitives::new(primary, fallback);

        assert!(matches!(
            ft.delete_file("Library/Repository/Foo.md"),
            Err(SpaceError::ReadOnly(_))
        ));
        ft.write_file("Library/Repository/Foo.md", b"v2", None)
            .unwrap();
        ft.delete_file("Library/Repository/Foo.md").unwrap();
        assert_eq!(ft.read_file("Library/Repository/Foo.md").unwrap().0, b"v1");
    }

    #[test]
    fn fallthrough_delete_allowed_when_path_in_primary() {
        let primary_td = TempDir::new().unwrap();
        std::fs::write(primary_td.path().join("page.md"), b"v1").unwrap();
        let primary = make_disk(&primary_td);
        let (_fallback_td, fallback) = make_readonly_with_file("LIBRARY/foo.md", b"hi");
        let ft = FallthroughSpacePrimitives::new(primary, fallback);

        ft.delete_file("page.md").unwrap();
        assert!(!primary_td.path().join("page.md").exists());
    }

    #[test]
    fn folders_combine_with_the_fallback_and_deletes_only_touch_the_primary() {
        use crate::space::MemorySpacePrimitives;
        let primary = MemorySpacePrimitives::new();
        primary.write_file("Library/Mine.md", b"x", None).unwrap();
        primary.create_folder("Empty").unwrap();
        let fallback = MemorySpacePrimitives::new();
        fallback
            .write_file("Library/Std/Bundled.md", b"x", None)
            .unwrap();
        let ft = FallthroughSpacePrimitives::new(Box::new(primary), Box::new(fallback));

        let folders = |ft: &FallthroughSpacePrimitives| ft.fetch_listing().unwrap().folders;
        assert_eq!(folders(&ft).unwrap(), ["Empty", "Library", "Library/Std"]);
        assert!(matches!(
            ft.delete_folder("Library", false),
            Err(SpaceError::FolderNotEmpty)
        ));
        ft.delete_folder("Library", true).unwrap();
        assert!(matches!(
            ft.read_file("Library/Mine.md"),
            Err(SpaceError::NotFound)
        ));
        assert!(ft.read_file("Library/Std/Bundled.md").is_ok());

        // A primary without folders of its own keeps the listing without any
        let ft = FallthroughSpacePrimitives::new(
            Box::new(EmptySpacePrimitives),
            Box::new(MemorySpacePrimitives::new()),
        );
        assert!(folders(&ft).is_none());
    }
}
