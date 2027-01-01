use std::fs;
use std::io::{Read, Seek, Write};
use std::ops::ControlFlow;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use ignore::gitignore::GitignoreBuilder;
use walkdir::WalkDir;

use crate::durable;
use crate::space::case;
use crate::types::{range_read_error, FileMeta, Listing, SpaceError, SpacePrimitives};

/// A snapshot of a space's gitignore-style ignore rules, for checking whether
/// paths are visible without rebuilding the matcher on every call. See
/// [`DiskSpacePrimitives::gitignore_matcher`]. `Default` ignores nothing.
#[derive(Default, Clone)]
pub struct GitignoreMatcher(Option<ignore::gitignore::Gitignore>);

impl GitignoreMatcher {
    /// Whether `relative` (a forward-slash, space-relative path) is excluded,
    /// checking the path and all of its parent directories — the same check
    /// `fetch_file_list` applies to each candidate file.
    pub fn is_ignored(&self, relative: &str, is_dir: bool) -> bool {
        self.0
            .as_ref()
            .is_some_and(|gi| gi.matched_path_or_any_parents(relative, is_dir).is_ignore())
    }
}

impl GitignoreMatcher {
    /// The matcher for space-ignore `patterns` of the space at `root`, without
    /// opening the space.
    pub fn from_patterns(root: &Path, patterns: &str) -> Self {
        GitignoreMatcher(build_gitignore(root, patterns))
    }
}

fn build_gitignore(root: &Path, patterns: &str) -> Option<ignore::gitignore::Gitignore> {
    let mut builder = GitignoreBuilder::new(root);
    let mut has_pattern = false;
    for line in patterns.lines() {
        let line = line.trim();
        if !line.is_empty() {
            let _ = builder.add_line(None, line);
            has_pattern = true;
        }
    }
    if !has_pattern {
        return None;
    }
    builder.build().ok()
}

/// The "is this a listed space file" rule shared by `fetch_file_list` and
/// `get_file_meta_if_listable`: not a directory, and has a file extension.
fn is_listable_file(is_dir: bool, relative: &str) -> bool {
    !is_dir && Path::new(relative).extension().is_some()
}

/// Disambiguates concurrent writers within one process: `DiskSpacePrimitives`
/// is `Arc`-shared across request handlers, so two same-path writes can be in
/// flight at once. Without a per-call-unique suffix, both would target the
/// same temp file and one writer's `fs::write` could truncate the other's
/// in-progress temp file out from under it.
static WRITE_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Filesystem-backed SpacePrimitives over a space folder on disk.
pub struct DiskSpacePrimitives {
    root_path: PathBuf,
    gitignore_patterns: String,
    /// Probed once at construction. When false, every case rule below is
    /// skipped and the backend behaves exactly as it always has.
    case_insensitive: bool,
}

impl DiskSpacePrimitives {
    pub fn new(root_path: impl AsRef<Path>, gitignore: &str) -> Result<Self, SpaceError> {
        Self::open(root_path.as_ref(), gitignore, case::detect_case_insensitive)
    }

    /// For a space that is only read: detects case sensitivity without
    /// writing a probe file into the folder (see
    /// `case::detect_case_insensitive_by_reading` for when it falls back).
    pub fn for_reading(root_path: impl AsRef<Path>, gitignore: &str) -> Result<Self, SpaceError> {
        Self::open(
            root_path.as_ref(),
            gitignore,
            case::detect_case_insensitive_by_reading,
        )
    }

    fn open(
        root_path: &Path,
        gitignore: &str,
        detect_case_insensitive: fn(&Path) -> bool,
    ) -> Result<Self, SpaceError> {
        let root = root_path.canonicalize().map_err(|e| {
            SpaceError::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("failed to resolve root path: {e}"),
            ))
        })?;

        if !root.is_dir() {
            return Err(SpaceError::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "no such directory",
            )));
        }

        Ok(Self {
            case_insensitive: detect_case_insensitive(&root),
            root_path: root,
            gitignore_patterns: gitignore.to_string(),
        })
    }

    /// Resolve a request path to an absolute filesystem path under the space
    /// root, enforcing *lexical* containment only: absolute paths and `..`
    /// components are rejected so the request string itself can't escape the
    /// space.
    ///
    /// Symlinks are deliberately NOT resolved or blocked: linking an external
    /// file or folder into a space (e.g. `~/notes/shared -> /shared/docs`) is a
    /// supported workflow, so the OS follows symlinks on read/write as usual.
    ///
    /// On Windows it also refuses, as [`SpaceError::InvalidName`], every other
    /// spelling NTFS maps onto a file (streams, trailing dots, device names,
    /// 8.3 short names): the access checks above this layer compare request
    /// paths lexically and would miss them.
    pub fn safe_path(&self, path: &str) -> Result<PathBuf, SpaceError> {
        let clean = Path::new(path);

        for component in clean.components() {
            match component {
                std::path::Component::Normal(_name) => {
                    #[cfg(windows)]
                    if crate::space::windows_unsafe_component(&_name.to_string_lossy()) {
                        return Err(SpaceError::InvalidName(path.to_string()));
                    }
                }
                std::path::Component::CurDir => {}
                _ => return Err(SpaceError::PathOutsideRoot),
            }
        }

        #[cfg(windows)]
        if path.contains('~') && case::is_short_name_alias(&self.root_path, clean)? {
            return Err(SpaceError::InvalidName(path.to_string()));
        }

        Ok(self.root_path.join(clean))
    }

    pub fn is_case_insensitive(&self) -> bool {
        self.case_insensitive
    }

    /// Re-case an aliased on-disk entry to match the requested casing. Inert on
    /// case-sensitive filesystems, where a differently cased path simply
    /// doesn't resolve and creating a separate entry is correct.
    fn recase_to_requested(&self, path: &str) {
        if !self.case_insensitive {
            return;
        }
        let rel = Path::new(path);
        if let Ok(Some(actual)) = case::true_relative_path(&self.root_path, rel) {
            if actual.as_path() != rel {
                case::apply_recase(&case::plan_recase(&self.root_path, &actual, rel));
            }
            return;
        }
        // The leaf doesn't exist yet: a plain create, or the create half of a
        // rename whose delete already ran. The parent chain can still be
        // aliased, and without this the write lands inside the old-cased folder.
        let Some(parent) = rel.parent().filter(|p| !p.as_os_str().is_empty()) else {
            return;
        };
        if let Ok(Some(actual)) = case::true_relative_path(&self.root_path, parent) {
            if actual.as_path() != parent {
                case::apply_recase(&case::plan_recase(&self.root_path, &actual, parent));
            }
        }
    }

    /// Convert an absolute path back to a relative forward-slash path.
    fn path_to_filename(&self, full_path: &Path) -> String {
        let rel = full_path.strip_prefix(&self.root_path).unwrap_or(full_path);
        rel.to_string_lossy().replace('\\', "/")
    }

    /// Build FileMeta from filesystem metadata.
    fn file_info_to_meta(&self, name: &str, metadata: &fs::Metadata) -> FileMeta {
        // Birth time is unavailable on some filesystems (NFS, SMB, tmpfs, overlayfs).
        // Fall back to mtime instead of reporting the Unix epoch.
        let created = metadata
            .created()
            .ok()
            .or_else(|| metadata.modified().ok())
            .unwrap_or(SystemTime::UNIX_EPOCH)
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64;

        let last_modified = metadata
            .modified()
            .unwrap_or(SystemTime::UNIX_EPOCH)
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64;

        FileMeta {
            name: name.to_string(),
            created,
            last_modified,
            content_type: lookup_content_type(name),
            size: metadata.len() as i64,
            perm: "rw".to_string(),
        }
    }

    pub fn gitignore_matcher(&self) -> GitignoreMatcher {
        GitignoreMatcher(self.build_gitignore())
    }

    pub fn get_file_meta_if_listable(&self, path: &str) -> Result<Option<FileMeta>, SpaceError> {
        let local_path = self.safe_path(path)?;
        let metadata = fs::metadata(&local_path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound || is_syntax_error(&e) {
                SpaceError::NotFound
            } else {
                SpaceError::Io(e)
            }
        })?;
        if !is_listable_file(metadata.is_dir(), path) {
            return Ok(None);
        }
        if self.is_stale_casing(path)? {
            return Ok(None);
        }
        Ok(Some(self.file_info_to_meta(path, &metadata)))
    }

    fn is_stale_casing(&self, path: &str) -> Result<bool, SpaceError> {
        if !self.case_insensitive {
            return Ok(false);
        }
        match case::true_relative_path(&self.root_path, Path::new(path)) {
            Ok(Some(actual)) => Ok(actual.to_string_lossy().replace('\\', "/") != path),
            Ok(None) => Ok(true),
            Err(e) => Err(SpaceError::Io(e)),
        }
    }

    /// Build a matcher from the configured space-ignore patterns. A
    /// `.gitignore` file in the space is deliberately *not* consulted: it's an
    /// ordinary space file that happens to be about git, not configuration for
    /// SilverBullet.
    fn build_gitignore(&self) -> Option<ignore::gitignore::Gitignore> {
        build_gitignore(&self.root_path, &self.gitignore_patterns)
    }

    /// Walk every listable, non-ignored file (the same traversal and filters
    /// as `fetch_file_list`), stopping early when `visit` breaks.
    fn walk_listable<T>(
        &self,
        mut visit: impl FnMut(String, &walkdir::DirEntry) -> ControlFlow<T>,
    ) -> Option<T> {
        self.walk_entries(|relative, entry, is_dir| {
            if is_dir {
                ControlFlow::Continue(())
            } else {
                visit(relative, entry)
            }
        })
    }

    /// Walk every listable file and every folder (below the root) the walk
    /// enters, with `is_dir` telling them apart. Hidden and ignored folders
    /// are pruned along with everything in them.
    fn walk_entries<T>(
        &self,
        mut visit: impl FnMut(String, &walkdir::DirEntry, bool) -> ControlFlow<T>,
    ) -> Option<T> {
        let matcher = self.gitignore_matcher();

        let root_path = self.root_path.clone();
        let gi_for_filter = matcher.0.clone();
        for entry in WalkDir::new(&self.root_path)
            .follow_links(true)
            .into_iter()
            .filter_entry(move |e| {
                if e.file_type().is_dir() && e.file_name().to_string_lossy().starts_with('.') {
                    // Allow the root directory itself (which may start with .)
                    return e.depth() == 0;
                }
                if let Some(ref gi) = gi_for_filter {
                    if e.depth() > 0 && e.file_type().is_dir() {
                        let rel = e.path().strip_prefix(&root_path).unwrap_or(e.path());
                        if gi.matched(rel, true).is_ignore() {
                            return false;
                        }
                    }
                }
                true
            })
            .filter_map(|e| e.ok())
        {
            let path = entry.path();
            let is_dir = entry.file_type().is_dir();

            if is_dir {
                if entry.depth() == 0 {
                    continue;
                }
                if let ControlFlow::Break(value) = visit(self.path_to_filename(path), &entry, true)
                {
                    return Some(value);
                }
                continue;
            }

            if entry.file_name().to_string_lossy().starts_with('.') {
                continue;
            }

            let relative = self.path_to_filename(path);

            if !is_listable_file(is_dir, &relative) {
                continue;
            }

            if matcher.is_ignored(&relative, false) {
                continue;
            }

            if let ControlFlow::Break(value) = visit(relative, &entry, false) {
                return Some(value);
            }
        }
        None
    }

    /// Whether any listed file's name ends with `suffix`, without walking the
    /// whole space: stops at the first match.
    pub fn has_file_with_suffix(&self, suffix: &str) -> bool {
        self.walk_listable(|relative, _| {
            if relative.ends_with(suffix) {
                ControlFlow::Break(())
            } else {
                ControlFlow::Continue(())
            }
        })
        .is_some()
    }

    /// A folder path the folder operations accept: inside the space, and not
    /// the space itself.
    fn safe_folder_path(&self, path: &str) -> Result<PathBuf, SpaceError> {
        let trimmed = path.trim_matches('/');
        if trimmed.is_empty() {
            return Err(SpaceError::PathOutsideRoot);
        }
        self.safe_path(trimmed)
    }
}

impl SpacePrimitives for DiskSpacePrimitives {
    fn fetch_file_list(&self) -> Result<Vec<FileMeta>, SpaceError> {
        let mut files = Vec::new();
        self.walk_listable::<()>(|relative, entry| {
            if let Ok(metadata) = entry.metadata() {
                files.push(self.file_info_to_meta(&relative, &metadata));
            }
            ControlFlow::Continue(())
        });
        Ok(files)
    }

    fn get_file_meta(&self, path: &str) -> Result<FileMeta, SpaceError> {
        let local_path = self.safe_path(path)?;
        let metadata = fs::metadata(&local_path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound || is_syntax_error(&e) {
                SpaceError::NotFound
            } else {
                SpaceError::Io(e)
            }
        })?;
        Ok(self.file_info_to_meta(path, &metadata))
    }

    fn read_file(&self, path: &str) -> Result<(Vec<u8>, FileMeta), SpaceError> {
        let local_path = self.safe_path(path)?;
        let mut file = fs::File::open(&local_path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound || is_syntax_error(&e) {
                SpaceError::NotFound
            } else {
                SpaceError::Io(e)
            }
        })?;
        let metadata = file.metadata().map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                SpaceError::NotFound
            } else {
                SpaceError::Io(e)
            }
        })?;
        let mut data = Vec::with_capacity(usize::try_from(metadata.len()).unwrap_or(0));
        file.read_to_end(&mut data).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                SpaceError::NotFound
            } else {
                SpaceError::Io(e)
            }
        })?;
        Ok((data, self.file_info_to_meta(path, &metadata)))
    }

    fn open_file_reader(
        &self,
        path: &str,
    ) -> Result<(Box<dyn std::io::Read + Send>, FileMeta), SpaceError> {
        let local_path = self.safe_path(path)?;
        let file = fs::File::open(&local_path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound || is_syntax_error(&e) {
                SpaceError::NotFound
            } else {
                SpaceError::Io(e)
            }
        })?;
        let metadata = file.metadata()?;
        if metadata.is_dir() {
            return Err(SpaceError::NotFound);
        }
        let meta = self.file_info_to_meta(path, &metadata);
        Ok((Box::new(file), meta))
    }

    fn read_file_range(
        &self,
        path: &str,
        start: u64,
        length: usize,
    ) -> Result<(Vec<u8>, FileMeta), SpaceError> {
        let local_path = self.safe_path(path)?;
        let mut file = fs::File::open(&local_path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound || is_syntax_error(&e) {
                SpaceError::NotFound
            } else {
                SpaceError::Io(e)
            }
        })?;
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
        Ok((data, self.file_info_to_meta(path, &metadata)))
    }

    fn write_file(
        &self,
        path: &str,
        data: &[u8],
        meta: Option<&FileMeta>,
    ) -> Result<FileMeta, SpaceError> {
        let mut cursor = std::io::Cursor::new(data);
        self.write_file_from_reader(path, &mut cursor, meta)
            .map(|(written, _)| written)
    }

    fn write_file_from_reader(
        &self,
        path: &str,
        reader: &mut dyn std::io::Read,
        meta: Option<&FileMeta>,
    ) -> Result<(FileMeta, String), SpaceError> {
        use sha2::{Digest, Sha256};

        let local_path = self.safe_path(path)?;

        // Without this, a case-insensitive filesystem truncates the aliased
        // entry but keeps its old name, so the rename never lands.
        self.recase_to_requested(path);

        let mut changed_folders = Vec::new();
        if let Some(parent) = local_path.parent() {
            changed_folders = durable::folders_gaining_entries(parent);
            fs::create_dir_all(parent)
                .map_err(|e| SpaceError::WriteError(format!("{path}: {e}")))?;
        }

        // Atomic replace: stream into a dot-prefixed sibling (invisible to /.fs
        // and the watcher) while hashing incrementally, stamp its mtime, then
        // rename over the target so multi-GB uploads use O(1) memory and no
        // reader or watcher ever observes a partial file or an mtime flap.
        let file_name = local_path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| SpaceError::WriteError(format!("{path}: invalid name")))?;
        let counter = WRITE_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let tmp_path = local_path.with_file_name(format!(
            ".{file_name}.sb-write-{}-{counter}",
            std::process::id()
        ));
        let write_result = (|| -> std::io::Result<String> {
            let mut file = fs::File::create(&tmp_path)?;
            let mut hasher = Sha256::new();
            let mut buf = [0u8; 64 * 1024];
            loop {
                let n = reader.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                hasher.update(&buf[..n]);
                file.write_all(&buf[..n])?;
            }
            if let Some(m) = meta {
                if m.last_modified > 0 {
                    let mtime = filetime::FileTime::from_unix_time(
                        m.last_modified / 1000,
                        ((m.last_modified % 1000) * 1_000_000) as u32,
                    );
                    let _ = filetime::set_file_handle_times(&file, None, Some(mtime));
                }
            }
            durable::sync_file(&file)?;
            drop(file);
            fs::rename(&tmp_path, &local_path)?;
            let digest = hasher.finalize();
            let mut hex = String::with_capacity(64);
            for b in digest {
                use std::fmt::Write as _;
                let _ = write!(hex, "{b:02x}");
            }
            Ok(hex)
        })();
        let hash = match write_result {
            Ok(hash) => hash,
            Err(e) => {
                let _ = fs::remove_file(&tmp_path);
                return Err(SpaceError::WriteError(format!("{path}: {e}")));
            }
        };
        // Reported as failed although readers already see the new content: the
        // caller keeps its copy and retries, where a success would let it drop
        // the only copy sure to survive a power loss.
        for folder in &changed_folders {
            durable::sync_folder(folder)
                .map_err(|e| SpaceError::WriteError(format!("{path}: {e}")))?;
        }

        Ok((self.get_file_meta(path)?, hash))
    }

    fn delete_file(&self, path: &str) -> Result<(), SpaceError> {
        let local_path = self.safe_path(path)?;

        // The sync engine emits create and delete as independent, unordered
        // operations, so without this guard a delete addressed to a stale
        // casing destroys the file that now lives under the new casing.
        //
        // Reports success rather than NotFound on purpose: the client's
        // `deleteFile` throws on any non-200 and `syncFile` calls it unguarded,
        // so a 404 here would abort the whole sync round.
        if self.case_insensitive {
            let rel = Path::new(path);
            match case::true_relative_path(&self.root_path, rel) {
                Ok(Some(actual)) if actual.as_path() != rel => return Ok(()),
                Ok(_) => {}
                // Falling through to a real delete here would unlink whatever
                // this path aliases, which may be the file a paired write just
                // re-cased. A failed sync round is recoverable; a lost page is
                // not.
                Err(e) => return Err(SpaceError::Io(e)),
            }
        }

        // Folders outlive their files, as in any file system: the folder a
        // deleted file leaves empty stays until it is deleted itself.
        fs::remove_file(&local_path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                SpaceError::NotFound
            } else {
                SpaceError::Io(e)
            }
        })
    }

    fn fetch_listing(&self) -> Result<Listing, SpaceError> {
        let mut files = Vec::new();
        let mut folders = Vec::new();
        self.walk_entries::<()>(|relative, entry, is_dir| {
            if is_dir {
                folders.push(relative);
            } else if let Ok(metadata) = entry.metadata() {
                files.push(self.file_info_to_meta(&relative, &metadata));
            }
            ControlFlow::Continue(())
        });
        folders.sort();
        Ok(Listing {
            files,
            folders: Some(folders),
            ..Default::default()
        })
    }

    fn create_folder(&self, path: &str) -> Result<(), SpaceError> {
        let local_path = self.safe_folder_path(path)?;
        fs::create_dir_all(&local_path).map_err(|e| SpaceError::WriteError(format!("{path}: {e}")))
    }

    fn delete_folder(&self, path: &str, recursive: bool) -> Result<(), SpaceError> {
        let local_path = self.safe_folder_path(path)?;
        if !local_path.is_dir() {
            return Err(SpaceError::NotFound);
        }
        if recursive {
            // Doesn't follow symlinks: a linked folder inside loses the link only
            return fs::remove_dir_all(&local_path).map_err(|e| match e.kind() {
                std::io::ErrorKind::NotFound => SpaceError::NotFound,
                _ => SpaceError::Io(e),
            });
        }
        remove_os_metadata_if_alone(&local_path)?;
        fs::remove_dir(&local_path).map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => SpaceError::NotFound,
            std::io::ErrorKind::DirectoryNotEmpty => SpaceError::FolderNotEmpty,
            _ => SpaceError::Io(e),
        })
    }
}

/// Files operating systems drop into folders they show: not content, but
/// they'd keep a folder that looks empty from being deleted.
const OS_METADATA_FILES: [&str; 3] = [".DS_Store", "Thumbs.db", "desktop.ini"];

/// Removes `dir`'s OS metadata files when they are all it holds, so the
/// folder can be deleted. Anything else in it, hidden or not, leaves it as is.
fn remove_os_metadata_if_alone(dir: &Path) -> Result<(), SpaceError> {
    let mut metadata_files = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let is_metadata = entry.file_type()?.is_file()
            && OS_METADATA_FILES.contains(&entry.file_name().to_string_lossy().as_ref());
        if !is_metadata {
            return Ok(());
        }
        metadata_files.push(entry.path());
    }
    for file in metadata_files {
        fs::remove_file(file)?;
    }
    Ok(())
}

/// Determine MIME type from file extension.
pub fn lookup_content_type(path: &str) -> String {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();

    // Merge eligibility treats this table as its sole authority, so the types
    // it depends on are pinned here rather than left to mime_guess version
    // drift.
    match ext.as_str() {
        "md" => "text/markdown".to_string(),
        "lua" => "text/x-lua".to_string(),
        "ts" => "text/typescript".to_string(),
        _ => mime_guess::from_path(path)
            .first_or_octet_stream()
            .to_string(),
    }
}

/// Largest file size, in bytes, eligible for three-way reconciliation.
pub const MERGE_SIZE_LIMIT: usize = 1_048_576;

/// Whether `path` is a text-ish file under `MERGE_SIZE_LIMIT` and thus a
/// candidate for three-way reconciliation.
pub fn is_merge_eligible(path: &str, size: usize) -> bool {
    if size > MERGE_SIZE_LIMIT {
        return false;
    }
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    if matches!(ext.as_str(), "lua" | "yaml" | "yml" | "toml") {
        return true;
    }
    let content_type = lookup_content_type(path);
    content_type.starts_with("text/") || content_type == "application/json"
}

/// Check if an IO error is due to invalid filename syntax (e.g., colons on some OSes).
fn is_syntax_error(err: &std::io::Error) -> bool {
    let msg = err.to_string();
    msg.contains("syntax is incorrect")
        || msg.contains("syntax incorrect")
        || msg.contains("invalid argument")
        || msg.contains("bad file descriptor")
}

#[cfg(test)]
mod plan_tests {
    use super::*;
    use crate::types::SpacePrimitives;
    use tempfile::tempdir;

    #[test]
    fn for_reading_agrees_with_the_probe_and_leaves_the_folder_untouched() {
        let dir = tempdir().unwrap();
        std::fs::write(dir.path().join("Index.md"), b"x").unwrap();
        let written = DiskSpacePrimitives::new(dir.path(), "")
            .unwrap()
            .is_case_insensitive();
        let before = std::fs::metadata(dir.path()).unwrap().modified().unwrap();
        let read = DiskSpacePrimitives::for_reading(dir.path(), "").unwrap();
        assert_eq!(read.is_case_insensitive(), written);
        assert_eq!(
            std::fs::metadata(dir.path()).unwrap().modified().unwrap(),
            before
        );
    }

    #[test]
    fn write_read_list_delete_roundtrip() {
        let dir = tempdir().unwrap();
        let sp = DiskSpacePrimitives::new(dir.path(), "").unwrap();

        sp.write_file("notes/a.md", b"hello", None).unwrap();
        let (data, meta) = sp.read_file("notes/a.md").unwrap();
        assert_eq!(data, b"hello");
        assert_eq!(meta.name, "notes/a.md");
        assert_eq!(meta.size, 5);

        let list = sp.fetch_file_list().unwrap();
        assert!(list.iter().any(|m| m.name == "notes/a.md"));

        sp.delete_file("notes/a.md").unwrap();
        assert!(matches!(
            sp.read_file("notes/a.md"),
            Err(crate::types::SpaceError::NotFound) | Err(crate::types::SpaceError::Io(_))
        ));
    }

    #[test]
    fn reads_exact_file_range_with_complete_metadata() {
        let dir = tempdir().unwrap();
        let sp = DiskSpacePrimitives::new(dir.path(), "").unwrap();
        sp.write_file("range.bin", b"0123456789", None).unwrap();

        let (data, meta) = sp.read_file_range("range.bin", 3, 4).unwrap();
        assert_eq!(data, b"3456");
        assert_eq!(meta.size, 10);
        assert!(sp.read_file_range("range.bin", 9, 2).is_err());
    }

    #[test]
    fn has_file_with_suffix_matches_fetch_file_list_semantics() {
        let dir = tempdir().unwrap();
        let sp = DiskSpacePrimitives::new(dir.path(), "ignored.md").unwrap();

        assert!(!sp.has_file_with_suffix(".md"));

        sp.write_file("ignored.md", b"x", None).unwrap();
        sp.write_file(".hidden.md", b"x", None).unwrap();
        assert!(!sp.has_file_with_suffix(".md"));

        sp.write_file("notes/deep/a.md", b"x", None).unwrap();
        assert!(sp.has_file_with_suffix(".md"));
        assert!(!sp.has_file_with_suffix(".txt"));
    }

    #[test]
    fn dot_gitignore_in_the_space_is_not_applied() {
        // Regression (#2074): a `.gitignore` in the space root is a user's git
        // config, not SilverBullet's — only SB_SPACE_IGNORE/spaceIgnore hides
        // files. Its own name still starts with a dot, so it stays unlisted.
        let dir = tempdir().unwrap();
        std::fs::write(dir.path().join(".gitignore"), "Library/\n_plug/\n").unwrap();
        let sp = DiskSpacePrimitives::new(dir.path(), "").unwrap();

        sp.write_file("Library/Std/Config.md", b"x", None).unwrap();
        sp.write_file("_plug/foo.plug.js", b"x", None).unwrap();

        let names: Vec<String> = sp
            .fetch_file_list()
            .unwrap()
            .into_iter()
            .map(|m| m.name)
            .collect();
        assert!(names.contains(&"Library/Std/Config.md".to_string()));
        assert!(names.contains(&"_plug/foo.plug.js".to_string()));
        assert!(!names.contains(&".gitignore".to_string()));
    }

    #[test]
    fn rejects_path_traversal() {
        let dir = tempdir().unwrap();
        let sp = DiskSpacePrimitives::new(dir.path(), "").unwrap();
        assert!(matches!(
            sp.read_file("../escape.md"),
            Err(crate::types::SpaceError::PathOutsideRoot)
        ));
    }

    #[cfg(windows)]
    #[test]
    fn rejects_windows_escapes() {
        let dir = tempdir().unwrap();
        let sp = DiskSpacePrimitives::new(dir.path(), "").unwrap();
        for evil in ["C:escape.md", "\\escape.md", "/escape.md"] {
            assert!(
                matches!(
                    sp.safe_path(evil),
                    Err(crate::types::SpaceError::PathOutsideRoot)
                ),
                "safe_path({evil:?}) must be PathOutsideRoot"
            );
        }
    }

    /// Whether `dir` has an 8.3 short name for `long` (short names can be
    /// off per volume), and what it is.
    #[cfg(windows)]
    fn short_name(dir: &Path, long: &str) -> Option<String> {
        let out = std::process::Command::new("cmd")
            .args(["/c", "dir", "/x", "/a"])
            .arg(dir)
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .find_map(|line| {
                let line = line.trim_end();
                let rest = line.strip_suffix(long)?.trim_end();
                let short = rest.rsplit(' ').next()?;
                short.contains('~').then(|| short.to_string())
            })
    }

    #[cfg(windows)]
    #[test]
    fn refuses_windows_aliases_of_existing_files() {
        let dir = tempdir().unwrap();
        std::fs::write(dir.path().join("users.json"), "{}").unwrap();
        std::fs::create_dir(dir.path().join("git-keys")).unwrap();
        std::fs::write(dir.path().join("git-keys").join("sample"), "key").unwrap();
        std::fs::create_dir(dir.path().join("Templates")).unwrap();
        std::fs::write(dir.path().join("Templates").join("a.md"), "t").unwrap();
        let sp = DiskSpacePrimitives::new(dir.path(), "").unwrap();

        let mut aliases = vec![
            "users.json.".to_string(),
            "users.json ".to_string(),
            "users.json...".to_string(),
            "users.json::$DATA".to_string(),
            "users.json:secret".to_string(),
            "git-keys./sample".to_string(),
            "git-keys /sample".to_string(),
            "git-keys::$INDEX_ALLOCATION/sample".to_string(),
            "CON.md".to_string(),
            "nul".to_string(),
            "a?b.md".to_string(),
            "Test: Page.md".to_string(),
        ];
        if let Some(short) = short_name(dir.path(), "users.json") {
            aliases.push(short.clone());
            aliases.push(short.to_ascii_lowercase());
        }
        if let Some(short) = short_name(dir.path(), "Templates") {
            aliases.push(format!("{short}/a.md"));
        }

        for alias in &aliases {
            assert!(
                matches!(sp.read_file(alias), Err(SpaceError::InvalidName(_))),
                "read {alias:?} must be InvalidName"
            );
            assert!(
                matches!(sp.get_file_meta(alias), Err(SpaceError::InvalidName(_))),
                "meta {alias:?} must be InvalidName"
            );
            assert!(
                matches!(
                    sp.write_file(alias, b"pwned", None),
                    Err(SpaceError::InvalidName(_))
                ),
                "write {alias:?} must be InvalidName"
            );
            assert!(
                matches!(sp.delete_file(alias), Err(SpaceError::InvalidName(_))),
                "delete {alias:?} must be InvalidName"
            );
        }
        // The 8.3 write used to re-case users.json to its short name and
        // overwrite it.
        assert_eq!(
            std::fs::read_to_string(dir.path().join("users.json")).unwrap(),
            "{}"
        );
        let names: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        let mut names = names;
        names.sort();
        assert_eq!(names, ["Templates", "git-keys", "users.json"]);
    }

    #[cfg(windows)]
    #[test]
    fn genuine_tilde_names_still_work() {
        let dir = tempdir().unwrap();
        let sp = DiskSpacePrimitives::new(dir.path(), "").unwrap();
        sp.write_file("Draft~2.md", b"draft", None).unwrap();
        sp.write_file("Old~Notes/Page~1.md", b"page", None).unwrap();
        assert_eq!(sp.read_file("Draft~2.md").unwrap().0, b"draft");
        assert_eq!(sp.read_file("draft~2.md").unwrap().0, b"draft");
        assert_eq!(sp.read_file("Old~Notes/Page~1.md").unwrap().0, b"page");
        assert!(matches!(
            sp.read_file("Missing~1.md"),
            Err(SpaceError::NotFound)
        ));
        sp.delete_file("Draft~2.md").unwrap();
    }

    #[test]
    fn passes_read_write_conformance() {
        let dir = tempdir().unwrap();
        let sp = DiskSpacePrimitives::new(dir.path(), "").unwrap();
        crate::space::conformance::run_read_write_conformance(&sp);
    }

    #[test]
    fn write_is_atomic_and_leaves_no_temp_files() {
        let dir = tempdir().unwrap();
        let sp = DiskSpacePrimitives::new(dir.path(), "").unwrap();
        sp.write_file("note.md", b"v1", None).unwrap();
        let meta = FileMeta {
            name: "note.md".to_string(),
            created: 0,
            last_modified: 1_700_000_000_000,
            content_type: "text/markdown".to_string(),
            size: 2,
            perm: "rw".to_string(),
        };
        let written = sp.write_file("note.md", b"v2", Some(&meta)).unwrap();
        assert_eq!(written.last_modified, 1_700_000_000_000);
        let (data, _) = sp.read_file("note.md").unwrap();
        assert_eq!(&data, b"v2");
        let leftovers: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.contains("sb-write"))
            .collect();
        assert!(leftovers.is_empty(), "temp files left: {leftovers:?}");
    }

    fn names(sp: &DiskSpacePrimitives) -> Vec<String> {
        let mut v: Vec<String> = sp
            .fetch_file_list()
            .unwrap()
            .into_iter()
            .map(|m| m.name)
            .collect();
        v.sort();
        v
    }

    /// A genuinely missing file must still report NotFound — only a *case
    /// mismatch* is silently ignored.
    #[test]
    fn delete_of_missing_file_still_reports_not_found() {
        let dir = tempdir().unwrap();
        let sp = DiskSpacePrimitives::new(dir.path(), "").unwrap();

        assert!(matches!(
            sp.delete_file("nope.md"),
            Err(crate::types::SpaceError::NotFound)
        ));
    }

    /// Tests needing a filesystem that actually aliases casings. Gated to macOS
    /// so they are absent on Linux rather than present and vacuous.
    ///
    /// A case-sensitive APFS volume is possible but opt-in at format time; the
    /// `is_case_insensitive` guard covers that rare case.
    #[cfg(target_os = "macos")]
    mod fs_tests {
        use super::*;

        #[test]
        fn write_recases_an_aliased_file() {
            let dir = tempdir().unwrap();
            let sp = DiskSpacePrimitives::new(dir.path(), "").unwrap();
            if !sp.is_case_insensitive() {
                return;
            }

            sp.write_file("OldName.md", b"body", None).unwrap();
            sp.write_file("oldname.md", b"body", None).unwrap();

            assert_eq!(names(&sp), vec!["oldname.md".to_string()]);
        }

        #[test]
        fn write_recases_an_aliased_folder() {
            let dir = tempdir().unwrap();
            let sp = DiskSpacePrimitives::new(dir.path(), "").unwrap();
            if !sp.is_case_insensitive() {
                return;
            }

            sp.write_file("Notes/a.md", b"body", None).unwrap();
            sp.write_file("notes/a.md", b"body", None).unwrap();

            assert_eq!(names(&sp), vec!["notes/a.md".to_string()]);
        }

        /// A re-case that can't be applied must never fail the user's save —
        /// the write still lands through the case-insensitive alias.
        #[test]
        fn write_succeeds_when_recasing_is_skipped() {
            let dir = tempdir().unwrap();
            let outside = tempdir().unwrap();
            std::os::unix::fs::symlink(outside.path(), dir.path().join("Linked")).unwrap();
            let sp = DiskSpacePrimitives::new(dir.path(), "").unwrap();
            if !sp.is_case_insensitive() {
                return;
            }
            sp.write_file("Linked/a.md", b"one", None).unwrap();

            sp.write_file("linked/a.md", b"two", None).unwrap();

            // Inspect the directory entry: a case-insensitive lookup would accept either casing.
            let entries: Vec<String> = std::fs::read_dir(dir.path())
                .unwrap()
                .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                .collect();
            assert_eq!(entries, vec!["Linked".to_string()]);
            assert_eq!(sp.read_file("linked/a.md").unwrap().0, b"two");
        }

        /// After a re-case, a delete addressed to the *old* casing must not
        /// touch the file — this is what stops the sync engine's unordered
        /// create/delete pair from destroying the page.
        #[test]
        fn delete_ignores_a_stale_casing() {
            let dir = tempdir().unwrap();
            let sp = DiskSpacePrimitives::new(dir.path(), "").unwrap();
            if !sp.is_case_insensitive() {
                return;
            }

            sp.write_file("OldName.md", b"body", None).unwrap();
            sp.write_file("oldname.md", b"body", None).unwrap();

            sp.delete_file("OldName.md").unwrap();

            assert_eq!(names(&sp), vec!["oldname.md".to_string()]);
            assert_eq!(sp.read_file("oldname.md").unwrap().0, b"body");
        }

        /// A case-only rename reaches the server as an unordered create/delete
        /// pair; both orders must end with exactly one file, under the new
        /// casing. Also one level up, which is where the whole-path comparison
        /// matters: the file component matches exactly, only the folder differs.
        #[test]
        fn folder_sync_pair_converges_in_both_orders() {
            for delete_first in [false, true] {
                let dir = tempdir().unwrap();
                let sp = DiskSpacePrimitives::new(dir.path(), "").unwrap();
                if !sp.is_case_insensitive() {
                    return;
                }
                sp.write_file("OldName.md", b"body", None).unwrap();
                if delete_first {
                    sp.delete_file("OldName.md").unwrap();
                    sp.write_file("oldname.md", b"body", None).unwrap();
                } else {
                    sp.write_file("oldname.md", b"body", None).unwrap();
                    sp.delete_file("OldName.md").unwrap();
                }
                assert_eq!(
                    names(&sp),
                    vec!["oldname.md".to_string()],
                    "delete_first={delete_first}"
                );
                assert_eq!(sp.read_file("oldname.md").unwrap().0, b"body");
                sp.delete_file("oldname.md").unwrap();

                sp.write_file("Notes/a.md", b"body", None).unwrap();
                sp.write_file("Notes/keep.md", b"keep", None).unwrap();

                if delete_first {
                    sp.delete_file("Notes/a.md").unwrap();
                    sp.write_file("notes/a.md", b"body", None).unwrap();
                } else {
                    sp.write_file("notes/a.md", b"body", None).unwrap();
                    sp.delete_file("Notes/a.md").unwrap();
                }

                assert_eq!(
                    names(&sp),
                    vec!["notes/a.md".to_string(), "notes/keep.md".to_string()],
                    "delete_first={delete_first}"
                );
                assert_eq!(sp.read_file("notes/a.md").unwrap().0, b"body");
            }
        }
    }
}

#[cfg(test)]
mod merge_eligible_tests {
    use super::*;

    #[test]
    fn truth_table() {
        assert!(is_merge_eligible("a.md", 3));
        assert!(is_merge_eligible("a.lua", 3));
        assert!(is_merge_eligible("a.json", 3));
        assert!(is_merge_eligible("a.yaml", 3));
        assert!(!is_merge_eligible("a.png", 3));
        assert!(!is_merge_eligible("a.bin", 3));
    }

    #[test]
    fn size_boundary() {
        assert!(is_merge_eligible("a.md", MERGE_SIZE_LIMIT));
        assert!(!is_merge_eligible("a.md", MERGE_SIZE_LIMIT + 1));
    }
}

/// Tree-walk behavior around symlinks and unreadable directories. Unix-only:
/// relies on `std::os::unix` symlink + permission APIs. Mirrors the behavior of
/// the filesystem traversal contract (follow symlinks; skip-and-continue on
/// errors; terminate on cycles).
#[cfg(all(test, unix))]
#[path = "disk_walk_tests.rs"]
mod unix_walk_tests;

#[cfg(test)]
#[path = "disk_folder_tests.rs"]
mod folder_tests;
