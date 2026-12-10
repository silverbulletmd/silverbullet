mod config;
mod folders;
mod forward;
mod history;
mod relay;
mod shared_folder;
mod storage;

use crate::multi::config::MountConfig;
use crate::multi::manager::MultiManager;

/// Creates each mount's folder in its source, as an admin would before
/// mounting it: a new mount of a folder its source doesn't have is refused.
pub(crate) fn ensure_source_folders(m: &MultiManager, mounts: &[MountConfig]) {
    let root = m.data_root().unwrap();
    for mount in mounts {
        let source = m.instance(&mount.source).unwrap();
        let folder =
            crate::multi::instance::resolve_folder(root, &mount.source, &source.config.folder);
        std::fs::create_dir_all(folder.join(&mount.folder)).unwrap();
    }
}
