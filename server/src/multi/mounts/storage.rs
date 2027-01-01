//! The host's storage with each mounted folder served from its source.

use std::collections::BTreeSet;
use std::sync::Arc;

use silverbullet_server_common::types::parent_folders;
use silverbullet_server_common::{FileMeta, Listing, SpaceError, SpacePrimitives};

use super::{HostMounts, MountTable, Owner};
use crate::multi::config::SpaceConfig;

/// A space's own files as it lets others mount them: minus its CONFIG.md,
/// Library/Config.md, index page and dot paths, and anything under its own
/// mounted folders (mounts don't chain). Read-only: writes reach a source
/// through its router. Built once with the space.
pub struct SourceView {
    files: Arc<dyn SpacePrimitives>,
    table: MountTable,
}

impl SourceView {
    pub fn new(config: &SpaceConfig, files: Arc<dyn SpacePrimitives>) -> Self {
        Self {
            files,
            table: MountTable::new(config),
        }
    }

    /// The space's own files, nothing hidden.
    pub fn own_files(&self) -> &Arc<dyn SpacePrimitives> {
        &self.files
    }

    /// Whether `path` is kept out of what others mount.
    pub fn hides(&self, path: &str) -> bool {
        self.table.host_only(path) || self.table.owner(path) != Owner::Host
    }

    /// Whether a write to `path` (a folder when it ends in `/`) would reach
    /// what this view hides: a hidden file, or a folder holding or meeting
    /// one.
    pub fn refuses(&self, path: &str) -> bool {
        match path.strip_suffix('/') {
            Some(folder) => {
                self.table.folder_meets_mount(folder) || self.table.folder_holds_host_only(folder)
            }
            None => self.hides(path),
        }
    }

    fn visible(&self, path: &str) -> Result<(), SpaceError> {
        if self.hides(path) {
            Err(SpaceError::NotFound)
        } else {
            Ok(())
        }
    }
}

impl SpacePrimitives for SourceView {
    fn fetch_file_list(&self) -> Result<Vec<FileMeta>, SpaceError> {
        let mut files = self.files.fetch_file_list()?;
        files.retain(|f| !self.hides(&f.name));
        Ok(files)
    }

    fn fetch_listing(&self) -> Result<Listing, SpaceError> {
        let mut listing = self.files.fetch_listing()?;
        listing.files.retain(|f| !self.hides(&f.name));
        if let Some(folders) = &mut listing.folders {
            folders.retain(|f| {
                !f.split('/').any(|seg| seg.starts_with('.'))
                    && self.table.owner(&format!("{f}/")) == Owner::Host
            });
        }
        Ok(listing)
    }

    fn get_file_meta(&self, path: &str) -> Result<FileMeta, SpaceError> {
        self.visible(path)?;
        self.files.get_file_meta(path)
    }

    fn read_file(&self, path: &str) -> Result<(Vec<u8>, FileMeta), SpaceError> {
        self.visible(path)?;
        self.files.read_file(path)
    }

    fn read_file_range(
        &self,
        path: &str,
        start: u64,
        length: usize,
    ) -> Result<(Vec<u8>, FileMeta), SpaceError> {
        self.visible(path)?;
        self.files.read_file_range(path, start, length)
    }

    fn write_file(
        &self,
        path: &str,
        _: &[u8],
        _: Option<&FileMeta>,
    ) -> Result<FileMeta, SpaceError> {
        Err(SpaceError::ReadOnly(path.to_string()))
    }

    fn delete_file(&self, path: &str) -> Result<(), SpaceError> {
        Err(SpaceError::ReadOnly(path.to_string()))
    }
}

/// A host's served storage: its own files, with each mounted folder served
/// from its source's view. Mounted files keep the source's permission, but
/// writes to them never reach storage here (they are forwarded to the
/// source above this layer).
pub struct MountedSpacePrimitives {
    mounts: Arc<HostMounts>,
}

impl MountedSpacePrimitives {
    pub fn new(mounts: Arc<HostMounts>) -> Self {
        Self { mounts }
    }

    fn host(&self) -> &Arc<dyn SpacePrimitives> {
        &self.mounts.host_files
    }

    /// The storage that serves `path`.
    fn serving(&self, path: &str) -> Result<Arc<dyn SpacePrimitives>, SpaceError> {
        match self.mounts.owner(path) {
            Owner::Host => Ok(self.host().clone()),
            Owner::Source(mount) => self
                .mounts
                .source_view(mount)
                .map(|view| view as Arc<dyn SpacePrimitives>)
                .ok_or(SpaceError::NotFound),
        }
    }

    fn host_owned(&self, path: &str) -> Result<(), SpaceError> {
        match self.mounts.owner(path) {
            Owner::Host => Ok(()),
            Owner::Source(_) => Err(SpaceError::ReadOnly(path.to_string())),
        }
    }

    /// Mount `mount`'s files and folders from its source's view: only what
    /// lies in its folder. `None` while the source can't be listed.
    fn mounted(&self, mount: usize) -> Option<Listing> {
        let view = self.mounts.source_view(mount)?;
        let listing = view
            .fetch_listing()
            .map_err(|e| {
                let source = self.mounts.table.source(mount);
                tracing::warn!(source, "mounted space unlisted: {e}");
            })
            .ok()?;
        let mine = |path: &str| self.mounts.owner(path) == Owner::Source(mount);
        Some(Listing {
            files: listing
                .files
                .into_iter()
                .filter(|f| mine(&f.name))
                .collect(),
            folders: listing.folders.map(|folders| {
                folders
                    .into_iter()
                    .filter(|f| mine(&format!("{f}/")))
                    .collect()
            }),
            ..Default::default()
        })
    }

    /// The host's own listing minus what lies under mounted folders, plus
    /// each mount's files and (when the host lists folders) folders.
    fn overlay(&self, host: Listing) -> Listing {
        let read_only_folders = host.read_only_folders;
        let mut files = host.files;
        files.retain(|f| self.mounts.owner(&f.name) == Owner::Host);
        let mut folders: Option<BTreeSet<String>> = host.folders.map(|host_folders| {
            host_folders
                .into_iter()
                .filter(|f| self.mounts.owner(&format!("{f}/")) == Owner::Host)
                .collect()
        });
        for mount in 0..self.mounts.table.count() {
            let Some(listing) = self.mounted(mount) else {
                continue;
            };
            if let (Some(folders), Some(mounted)) = (&mut folders, listing.folders) {
                for folder in mounted {
                    folders.extend(parent_folders(&folder).map(str::to_string));
                    folders.insert(folder);
                }
            }
            files.extend(listing.files);
        }
        let folders = folders.map(|mut folders| {
            for file in &files {
                folders.extend(parent_folders(&file.name).map(str::to_string));
            }
            folders.into_iter().collect()
        });
        Listing {
            files,
            folders,
            read_only_folders,
        }
    }
}

impl SpacePrimitives for MountedSpacePrimitives {
    fn fetch_file_list(&self) -> Result<Vec<FileMeta>, SpaceError> {
        let host = Listing {
            files: self.host().fetch_file_list()?,
            folders: None,
            ..Default::default()
        };
        Ok(self.overlay(host).files)
    }

    fn get_file_meta(&self, path: &str) -> Result<FileMeta, SpaceError> {
        self.serving(path)?.get_file_meta(path)
    }

    fn read_file(&self, path: &str) -> Result<(Vec<u8>, FileMeta), SpaceError> {
        self.serving(path)?.read_file(path)
    }

    fn read_file_range(
        &self,
        path: &str,
        start: u64,
        length: usize,
    ) -> Result<(Vec<u8>, FileMeta), SpaceError> {
        self.serving(path)?.read_file_range(path, start, length)
    }

    fn open_file_reader(
        &self,
        path: &str,
    ) -> Result<(Box<dyn std::io::Read + Send>, FileMeta), SpaceError> {
        self.serving(path)?.open_file_reader(path)
    }

    fn write_file(
        &self,
        path: &str,
        data: &[u8],
        meta: Option<&FileMeta>,
    ) -> Result<FileMeta, SpaceError> {
        self.host_owned(path)?;
        self.host().write_file(path, data, meta)
    }

    fn write_file_from_reader(
        &self,
        path: &str,
        reader: &mut dyn std::io::Read,
        meta: Option<&FileMeta>,
    ) -> Result<(FileMeta, String), SpaceError> {
        self.host_owned(path)?;
        self.host().write_file_from_reader(path, reader, meta)
    }

    fn delete_file(&self, path: &str) -> Result<(), SpaceError> {
        self.host_owned(path)?;
        self.host().delete_file(path)
    }

    fn fetch_listing(&self) -> Result<Listing, SpaceError> {
        Ok(self.overlay(self.host().fetch_listing()?))
    }

    fn create_folder(&self, path: &str) -> Result<(), SpaceError> {
        self.host_owned(&format!("{path}/"))?;
        self.host().create_folder(path)
    }

    /// A folder that meets a mounted folder is refused: deleting it would
    /// reach host files the mount hides.
    fn delete_folder(&self, path: &str, recursive: bool) -> Result<(), SpaceError> {
        if self.mounts.table.folder_meets_mount(path) {
            return Err(SpaceError::ReadOnly(path.to_string()));
        }
        self.host().delete_folder(path, recursive)
    }
}
