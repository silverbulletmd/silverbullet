//! A host's served events: its own change events, minus the host files its
//! mounted folders hide, plus each mount's source events for the paths in
//! its folder. Search, the page catalog and `/.events` read these; the
//! host's revision engine and listing cache keep its raw watcher, so nothing
//! relayed ever reaches the host's repository.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};

use tokio::sync::broadcast::{self, error::RecvError};
use tokio::task::JoinHandle;

use super::{HostMounts, Owner};
use crate::multi::instance::SpaceInstance;
use crate::watcher::{FsAction, FsEvent};

/// Room in a host's served channel: its own events and every mount's.
pub(crate) const SERVED_CAPACITY: usize = 1024;

impl HostMounts {
    /// Whether mount `mount` serves source path `path` in the host: it lies
    /// in the mount's folder and the source's view shows it.
    fn served_by(&self, path: &str, mount: usize) -> bool {
        self.owner(path) == Owner::Source(mount)
            && self.source_view(mount).is_none_or(|view| !view.hides(path))
    }

    /// What the host serves of one of its own events: nothing for a file a
    /// mounted folder hides.
    fn own_event(&self, event: FsEvent) -> Option<FsEvent> {
        only_if(event, |path| self.owner(path) == Owner::Host)
    }

    /// What the host serves of an event from mount `mount`'s source: only
    /// paths in its folder.
    fn relayed(&self, mount: usize, event: FsEvent) -> Option<FsEvent> {
        only_if(event, |path| self.served_by(path, mount))
    }

    fn serve(&self, event: FsEvent) {
        // No receivers is fine: nobody is listening yet.
        let _ = self.served_events.send(event);
    }
}

/// `event` when `keep` holds for the path it names (for a rename, both).
fn only_if(event: FsEvent, keep: impl Fn(&str) -> bool) -> Option<FsEvent> {
    match event.action {
        FsAction::Resync => Some(event),
        FsAction::Change | FsAction::Delete => keep(&event.name).then_some(event),
        FsAction::Rename => {
            let to = &event.rename.as_ref()?.to;
            (keep(&event.name) && keep(to)).then_some(event)
        }
    }
}

/// Serves what `filter` makes of each of `events` (run off the async
/// threads: it may hold the last reference to a source instance). Events
/// lost to lag (deletes among them) can't be told apart, so the host starts over instead: one resync,
/// after which clients resync and search reconciles against what the host
/// now serves. Holds the mounts weakly: ends with them, or when `events`
/// closes.
async fn pump(
    mounts: Weak<HostMounts>,
    mut events: broadcast::Receiver<FsEvent>,
    filter: impl Fn(&HostMounts, FsEvent) -> Option<FsEvent> + Send + Sync + 'static,
) {
    let filter = Arc::new(filter);
    loop {
        let served = match events.recv().await {
            Ok(event) => {
                let Some(mounts) = mounts.upgrade() else {
                    return;
                };
                let filter = filter.clone();
                match tokio::task::spawn_blocking(move || filter(&mounts, event)).await {
                    Ok(served) => served,
                    Err(_) => return,
                }
            }
            Err(RecvError::Lagged(_)) => Some(FsEvent::resync()),
            Err(RecvError::Closed) => return,
        };
        let Some(mounts) = mounts.upgrade() else {
            return;
        };
        if let Some(event) = served {
            mounts.serve(event);
        }
    }
}

/// Forwards a host's own change events into its served events. `watched`:
/// `own` is the host's watcher, whose events about files a mounted folder
/// hides are dropped; otherwise `own` is the write events of the host's
/// served storage, which describe what the host serves by construction and pass unfiltered.
pub(super) fn serve_own_events(
    mounts: &Arc<HostMounts>,
    own: broadcast::Receiver<FsEvent>,
    watched: bool,
) {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        tracing::warn!("no runtime: a host space's own changes are not served");
        return;
    };
    let mounts = Arc::downgrade(mounts);
    if watched {
        runtime.spawn(pump(mounts, own, |m, event| m.own_event(event)));
    } else {
        runtime.spawn(pump(mounts, own, |_, event| Some(event)));
    }
}

struct Relay {
    host: Weak<SpaceInstance>,
    source: Weak<SpaceInstance>,
    mount: usize,
    /// `None` without a runtime, or for a source without events (errored).
    task: Option<JoinHandle<()>>,
}

impl Relay {
    fn stop(self) {
        if let Some(task) = self.task {
            task.abort();
        }
    }
}

/// The manager's running relays, one per (host, mount). They hold only the
/// host's mounts weakly and a receiver on the source's events, so neither
/// instance is kept alive by them.
#[derive(Default)]
pub struct MountRelays {
    relays: Mutex<Vec<Relay>>,
}

impl MountRelays {
    /// Runs one relay per (host, mount) for `instances`, keeping those whose
    /// host and source instances are both unchanged and stopping the rest.
    /// A host whose relays changed (a new host, a source rebuilt, errored or
    /// gone) is sent one resync: what its mounts serve changed in ways no
    /// single event says (a host built before its source indexed none of
    /// the source's pages; an errored source's pages are gone), and a resync
    /// has its clients and search catch up with what it serves now, without
    /// an event per mounted file.
    pub fn restart(&self, instances: &HashMap<String, Arc<SpaceInstance>>) {
        let runtime = tokio::runtime::Handle::try_current().ok();
        let mut relays = self.relays.lock().unwrap();
        let mut old = std::mem::take(&mut *relays);
        for host in instances.values() {
            let Some(mounts) = &host.mounts else {
                continue;
            };
            let (mut had, rest): (Vec<Relay>, Vec<Relay>) = old
                .into_iter()
                .partition(|r| std::ptr::eq(r.host.as_ptr(), Arc::as_ptr(host)));
            old = rest;
            let mut changed = false;
            for mount in 0..mounts.table.count() {
                let Some(source) = instances.get(mounts.table.source(mount)) else {
                    continue;
                };
                let kept = had.iter().position(|r| {
                    r.mount == mount && std::ptr::eq(r.source.as_ptr(), Arc::as_ptr(source))
                });
                if let Some(i) = kept {
                    relays.push(had.swap_remove(i));
                    continue;
                }
                changed = true;
                let task = match (&runtime, &source.own_events) {
                    (Some(runtime), Some(tx)) => Some(runtime.spawn(pump(
                        Arc::downgrade(mounts),
                        tx.subscribe(),
                        move |m, event| m.relayed(mount, event),
                    ))),
                    (None, _) => {
                        tracing::warn!("no runtime: mounted spaces' changes are not relayed");
                        None
                    }
                    (Some(_), None) => None,
                };
                relays.push(Relay {
                    host: Arc::downgrade(host),
                    source: Arc::downgrade(source),
                    mount,
                    task,
                });
            }
            changed |= !had.is_empty();
            had.into_iter().for_each(Relay::stop);
            if changed {
                mounts.serve(FsEvent::resync());
            }
        }
        old.into_iter().for_each(Relay::stop);
    }
}

impl Drop for MountRelays {
    fn drop(&mut self) {
        let relays = self.relays.get_mut().unwrap_or_else(|e| e.into_inner());
        relays.drain(..).for_each(Relay::stop);
    }
}
