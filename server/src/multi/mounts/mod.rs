//! Space mounts: a host space shows folders of other spaces at the same paths.

pub mod directory;
pub mod forward;
pub mod history;
pub mod relay;
pub mod storage;
pub mod table;
pub(crate) mod validate;

use std::sync::Arc;

use silverbullet_server_common::SpacePrimitives;
use tokio::sync::broadcast;

pub use directory::MountDirectory;
pub use forward::mount_layer;
pub use relay::MountRelays;
pub use storage::{MountedSpacePrimitives, SourceView};
pub use table::{MountTable, Owner};
pub use validate::source_has_folder;

use crate::multi::config::SpaceConfig;
use crate::multi::instance::SpaceInstance;
use crate::watcher::FsEvent;

/// A host space's mounts: its table, where it finds its sources, its own
/// files (before the overlay), shared by its storage and its readers, and the
/// change events it serves.
pub struct HostMounts {
    table: MountTable,
    /// The host space's name, labeling its entries in merged history.
    host_name: String,
    directory: Arc<MountDirectory>,
    host_files: Arc<dyn SpacePrimitives>,
    /// The host's own events that it serves plus its sources' relayed ones
    /// ([`relay`]): what its clients, search index and page catalog see.
    served_events: broadcast::Sender<FsEvent>,
}

impl HostMounts {
    pub fn new(
        host: &SpaceConfig,
        directory: Arc<MountDirectory>,
        host_files: Arc<dyn SpacePrimitives>,
    ) -> Self {
        Self {
            table: MountTable::new(host),
            host_name: host.name.clone(),
            directory,
            host_files,
            served_events: broadcast::channel(relay::SERVED_CAPACITY).0,
        }
    }

    /// Who serves `path`, from the table alone.
    pub fn owner(&self, path: &str) -> Owner {
        self.table.owner(path)
    }

    /// The running instance of mount `mount`'s source.
    pub fn source(&self, mount: usize) -> Option<Arc<SpaceInstance>> {
        self.directory.get(self.table.source(mount))
    }

    /// Every mount's running source, in mount order.
    pub fn sources(&self) -> impl Iterator<Item = Arc<SpaceInstance>> + '_ {
        (0..self.table.count()).filter_map(|mount| self.source(mount))
    }

    /// Mount `mount`'s source's mountable files ([`SourceView`]); `None`
    /// when the source is missing or errored.
    pub fn source_view(&self, mount: usize) -> Option<Arc<SourceView>> {
        self.source(mount)?.source_view.clone()
    }

    pub fn host_name(&self) -> &str {
        &self.host_name
    }

    pub fn served_events(&self) -> &broadcast::Sender<FsEvent> {
        &self.served_events
    }

    /// Host files hidden under mounted folders (they appeared after the
    /// mount was added).
    pub fn hidden_host_files(&self) -> Vec<String> {
        let Ok(files) = self.host_files.fetch_file_list() else {
            return Vec::new();
        };
        let mut hidden: Vec<String> = files
            .into_iter()
            .map(|f| f.name)
            .filter(|name| self.owner(name) != Owner::Host)
            .collect();
        hidden.sort();
        hidden
    }
}

/// A space's served storage: `own_files` as is, or with its mounts overlaid
/// when `config.mounts` is non-empty and the access extension enables mounts
/// (then also its
/// [`HostMounts`]). With mounts disabled, a space's mounts are ignored, with
/// a warning each time it is built.
pub(crate) fn overlay(
    config: &SpaceConfig,
    deps: &crate::multi::instance::InstanceDeps,
    own_files: Arc<dyn SpacePrimitives>,
) -> (Arc<dyn SpacePrimitives>, Option<Arc<HostMounts>>) {
    if config.mounts.is_empty() {
        return (own_files, None);
    }
    if !deps.access_extension.mounts_enabled() {
        tracing::warn!(
            "Space {:?} has mounts, which this server doesn't serve: ignoring them",
            config.name
        );
        return (own_files, None);
    }
    let mounts = Arc::new(HostMounts::new(
        config,
        deps.mount_directory.clone(),
        own_files,
    ));
    let served = Arc::new(MountedSpacePrimitives::new(mounts.clone()));
    (served, Some(mounts))
}

/// The events a space serves to its search and page catalog: `own` (its
/// watcher's, `watched`, or its write events), or for a host its served
/// events, into which this starts forwarding `own`.
pub(crate) fn served_events(
    mounts: Option<&Arc<HostMounts>>,
    own: &broadcast::Sender<FsEvent>,
    watched: bool,
) -> broadcast::Sender<FsEvent> {
    match mounts {
        Some(mounts) => {
            relay::serve_own_events(mounts, own.subscribe(), watched);
            mounts.served_events.clone()
        }
        None => own.clone(),
    }
}

#[cfg(test)]
pub(crate) mod tests;
