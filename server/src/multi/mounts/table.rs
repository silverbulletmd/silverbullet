//! Who owns a path in a host space that mounts folders of other spaces.

use silverbullet_server_common::types::is_in_folder;

use crate::multi::config::SpaceConfig;

/// A space's configuration files: always its own, never mounted.
pub(crate) const CONFIG_FILES: [&str; 2] = ["CONFIG.md", "Library/Config.md"];

/// Which side serves a path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Owner {
    Host,
    /// The path lies in mount `.0`'s folder.
    Source(usize),
}

/// One host space's mounts (source id, folder) plus its index page file.
pub struct MountTable {
    mounts: Vec<(String, String)>,
    index_file: String,
}

impl MountTable {
    pub fn new(host: &SpaceConfig) -> Self {
        Self {
            mounts: host
                .mounts
                .iter()
                .map(|m| (m.source.clone(), m.folder.clone()))
                .collect(),
            index_file: format!("{}.md", host.index_page),
        }
    }

    /// How many mounts the host has.
    pub fn count(&self) -> usize {
        self.mounts.len()
    }

    /// Source space id of mount `mount`.
    pub fn source(&self, mount: usize) -> &str {
        &self.mounts[mount].0
    }

    /// Mount `mount`'s folder, without its trailing slash.
    pub fn folder(&self, mount: usize) -> &str {
        self.mounts[mount].1.trim_end_matches('/')
    }

    /// Who serves `path`: the mount whose folder holds it, unless the path
    /// is host-only. Decided by the table alone.
    pub fn owner(&self, path: &str) -> Owner {
        if self.host_only(path) {
            return Owner::Host;
        }
        match self
            .mounts
            .iter()
            .position(|(_, folder)| path.starts_with(folder.as_str()))
        {
            Some(mount) => Owner::Source(mount),
            None => Owner::Host,
        }
    }

    /// Whether `path` names one of the mounted folders themselves
    /// (`Shared/`), however many trailing slashes it has: the fs handlers
    /// trim them all.
    pub fn is_mount_folder(&self, path: &str) -> bool {
        let folder = path.trim_end_matches('/');
        self.mounts
            .iter()
            .any(|(_, f)| f.trim_end_matches('/') == folder)
    }

    /// Paths that always stay in the host: config, index page, dot paths.
    /// Names match ignoring case: a case-insensitive disk opens
    /// `Library/Config.md` for `library/config.md`, so a mount must not serve
    /// the source's file under another casing.
    pub fn host_only(&self, path: &str) -> bool {
        CONFIG_FILES
            .iter()
            .any(|file| file.eq_ignore_ascii_case(path))
            || path.eq_ignore_ascii_case(&self.index_file)
            || path.split('/').any(|seg| seg.starts_with('.'))
    }

    /// Whether `folder` (no slashes at either end, `""` for the root) lies in
    /// a mounted folder or contains one.
    pub fn folder_meets_mount(&self, folder: &str) -> bool {
        let dir = if folder.is_empty() {
            String::new()
        } else {
            format!("{folder}/")
        };
        self.mounts
            .iter()
            .any(|(_, f)| f.starts_with(&dir) || dir.starts_with(f.as_str()))
    }

    /// Whether `folder` (as for [`Self::folder_meets_mount`]) is a dot folder
    /// or holds one of the host-only files.
    pub fn folder_holds_host_only(&self, folder: &str) -> bool {
        folder.split('/').any(|seg| seg.starts_with('.'))
            || [CONFIG_FILES[0], CONFIG_FILES[1], self.index_file.as_str()]
                .into_iter()
                .any(|file| folder.is_empty() || is_in_folder(file, folder))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::multi::config::{Binding, MountConfig};

    fn table(mounts: &[(&str, &str)]) -> MountTable {
        let mut host = SpaceConfig::test(
            "Host",
            Binding::Prefix {
                prefix: "host".into(),
            },
        );
        host.index_page = "index".into();
        host.mounts = mounts
            .iter()
            .map(|(source, folder)| MountConfig {
                source: source.to_string(),
                folder: folder.to_string(),
            })
            .collect();
        MountTable::new(&host)
    }

    #[test]
    fn a_path_in_a_mounted_folder_is_its_sources_and_any_other_the_hosts() {
        let t = table(&[("a", "Shared/"), ("a", "Specs/"), ("b", "Team/Kb/")]);
        assert_eq!(t.owner("Shared/x.md"), Owner::Source(0));
        assert_eq!(t.owner("Shared/Sub/new.md"), Owner::Source(0));
        assert_eq!(t.owner("Specs/x.md"), Owner::Source(1));
        assert_eq!(t.owner("Team/Kb/x.md"), Owner::Source(2));
        for path in ["Notes/x.md", "SharedNotes/x.md", "Team/x.md", "Shared.md"] {
            assert_eq!(t.owner(path), Owner::Host, "{path}");
        }
        assert_eq!(t.count(), 3);
        assert_eq!(t.source(2), "b");
    }

    #[test]
    fn config_index_and_dot_paths_are_always_host() {
        let t = table(&[("a", "Library/")]);
        for p in [
            "CONFIG.md",
            "Library/Config.md",
            "index.md",
            "Library/.x/y.md",
        ] {
            assert!(t.host_only(p), "{p}");
            assert_eq!(t.owner(p), Owner::Host, "{p}");
        }
        assert!(!t.host_only("Library/Other.md"));
        assert!(!t.host_only("Notes/index.md"));
    }

    #[test]
    fn host_only_names_match_in_any_casing() {
        let t = table(&[("a", "Library/")]);
        for p in [
            "config.md",
            "Library/config.md",
            "Library/CONFIG.MD",
            "INDEX.md",
        ] {
            assert!(t.host_only(p), "{p}");
            assert_eq!(t.owner(p), Owner::Host, "{p}");
        }
    }

    #[test]
    fn mount_folders_and_folders_that_meet_them() {
        let t = table(&[("a", "Team/Shared/")]);
        for path in ["Team/Shared", "Team/Shared/", "Team/Shared//"] {
            assert!(t.is_mount_folder(path), "{path}");
        }
        assert!(!t.is_mount_folder("Team/Shared/Sub"));
        for folder in ["", "Team", "Team/Shared", "Team/Shared/Sub"] {
            assert!(t.folder_meets_mount(folder), "{folder}");
        }
        assert!(!t.folder_meets_mount("Notes"));
        assert!(!t.folder_meets_mount("Team/SharedNotes"));
        for folder in ["", "Library", ".trash"] {
            assert!(t.folder_holds_host_only(folder), "{folder}");
        }
        assert!(!t.folder_holds_host_only("Notes"));
    }
}
