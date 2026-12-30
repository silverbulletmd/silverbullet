//! Making writes survive a power loss: a file is synced before it is renamed
//! into place, and the folders that got a new entry after that.

use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};

/// The folders that get a new entry when a file is written into `parent`:
/// `parent` itself, and the parent of every folder that has to be created.
pub fn folders_gaining_entries(parent: &Path) -> Vec<PathBuf> {
    let mut folders = vec![parent.to_path_buf()];
    let mut current = parent;
    while !current.exists() {
        let Some(above) = current.parent() else { break };
        folders.push(above.to_path_buf());
        current = above;
    }
    folders
}

/// Flushes `file`'s content and metadata to disk.
pub fn sync_file(file: &fs::File) -> io::Result<()> {
    tolerate_unsupported_sync(file.sync_all())
}

/// Makes the entries of `folder` durable. Windows can't open a folder to sync.
pub fn sync_folder(folder: &Path) -> io::Result<()> {
    if cfg!(not(unix)) {
        return Ok(());
    }
    match fs::File::open(folder) {
        Ok(dir) => sync_file(&dir),
        // Writable but not readable is a valid setup, just not one we can sync
        Err(e) if e.kind() == ErrorKind::PermissionDenied => Ok(()),
        // Moved or deleted since: its entries went with it
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

/// Some network and FUSE file systems have no sync. Writing there has to keep
/// working, as durable as the file system allows.
fn tolerate_unsupported_sync(result: io::Result<()>) -> io::Result<()> {
    const ENOTTY: i32 = 25;
    match result {
        Err(e)
            if matches!(e.kind(), ErrorKind::InvalidInput | ErrorKind::Unsupported)
                || (cfg!(unix) && e.raw_os_error() == Some(ENOTTY)) =>
        {
            Ok(())
        }
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use std::io::Error;

    use tempfile::tempdir;

    use super::*;

    #[test]
    fn a_write_syncs_every_folder_it_adds_an_entry_to() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        assert_eq!(folders_gaining_entries(root), [root]);
        assert_eq!(
            folders_gaining_entries(&root.join("New/Deep")),
            [root.join("New/Deep"), root.join("New"), root.to_path_buf()]
        );
    }

    #[test]
    fn only_a_missing_sync_is_tolerated() {
        assert!(tolerate_unsupported_sync(Err(ErrorKind::Unsupported.into())).is_ok());
        assert!(tolerate_unsupported_sync(Err(ErrorKind::InvalidInput.into())).is_ok());
        assert!(tolerate_unsupported_sync(Err(Error::other("disk failure"))).is_err());
        assert!(tolerate_unsupported_sync(Err(ErrorKind::StorageFull.into())).is_err());
    }
}
