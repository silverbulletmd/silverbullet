//! The change events that keep a space's indexes current: the watcher's,
//! or, without one, the space's own writes ([`WriteEvents`]), forwarded to
//! each index as a [`ChangeFeed`].

use std::sync::Arc;

use server_space_tools::ops::IndexStatus;
use silverbullet_server_common::types::is_in_folder;
use silverbullet_server_common::{FileMeta, SpaceError, SpacePrimitives};
use silverbullet_server_search::{ChangeFeed, FeedEvent, SearchBackend};
use tokio::sync::broadcast::{self, error::RecvError};
use tokio::sync::mpsc;

use crate::forwarding;
use crate::fs_guard::FsGuard;
use crate::watcher::{FsAction, FsEvent};

/// The storage an instance serves and the sender of the events that keep its
/// indexes current: with a watcher, `space` itself and the watcher's sender;
/// without one (`SB_FS_WATCH=off`, an ephemeral Desktop space), `space`
/// wrapped in [`WriteEvents`], whose own successful writes and deletes are
/// the events.
pub fn change_events(
    space: Arc<dyn SpacePrimitives>,
    watcher: Option<&broadcast::Sender<FsEvent>>,
) -> (Arc<dyn SpacePrimitives>, broadcast::Sender<FsEvent>) {
    match watcher {
        Some(tx) => (space, tx.clone()),
        None => {
            let (space, tx) = WriteEvents::wrap(space);
            (Arc::new(space), tx)
        }
    }
}

/// How far `search` got with the changes made to the space before the
/// call, by `deadline`: first the watcher's part
/// ([`ForwardTracker::caught_up`](crate::forwarding::ForwardTracker::caught_up)),
/// then the index's ([`SearchBackend::caught_up`]). `guard` is the space's,
/// the one its watcher started with. A polling watcher can't confirm that
/// edits made on disk were seen, which is `polling` once the index applied
/// what it did receive; that includes a polling watcher that had not yet
/// reported the server's own writes by `deadline`, as the runtime catch-up
/// reports it too.
pub async fn index_status(
    guard: &FsGuard,
    search: &dyn SearchBackend,
    deadline: std::time::Instant,
) -> IndexStatus {
    let forwarding = guard.forwarding();
    let forwarded = forwarding::caught_up(forwarding, deadline).await;
    if !search.caught_up(deadline).await {
        IndexStatus::Behind
    } else if forwarded {
        IndexStatus::CaughtUp
    } else if forwarding::polls(forwarding) {
        IndexStatus::Polling
    } else {
        IndexStatus::Behind
    }
}

/// Storage that reports its own successful writes and deletes as change
/// events, for an instance without a file watcher (`SB_FS_WATCH=off`): edits
/// made through the server (editor, API, runtime) reach the index at once.
/// Changes made on disk behind the server's back still wait for the index's
/// periodic reconcile.
pub struct WriteEvents {
    inner: Arc<dyn SpacePrimitives>,
    events: broadcast::Sender<FsEvent>,
}

impl WriteEvents {
    /// The wrapped storage and the sender to subscribe the index to.
    pub fn wrap(inner: Arc<dyn SpacePrimitives>) -> (Self, broadcast::Sender<FsEvent>) {
        let (events, _) = broadcast::channel(1024);
        (
            Self {
                inner,
                events: events.clone(),
            },
            events,
        )
    }

    fn report(&self, name: &str, action: FsAction, last_modified: i64) {
        let _ = self.events.send(FsEvent {
            name: name.to_string(),
            action,
            last_modified,
            revision: None,
            origin: None,
            rename: None,
        });
    }
}

impl SpacePrimitives for WriteEvents {
    fn fetch_file_list(&self) -> Result<Vec<FileMeta>, SpaceError> {
        self.inner.fetch_file_list()
    }

    fn get_file_meta(&self, path: &str) -> Result<FileMeta, SpaceError> {
        self.inner.get_file_meta(path)
    }

    fn read_file(&self, path: &str) -> Result<(Vec<u8>, FileMeta), SpaceError> {
        self.inner.read_file(path)
    }

    fn read_file_range(
        &self,
        path: &str,
        start: u64,
        length: usize,
    ) -> Result<(Vec<u8>, FileMeta), SpaceError> {
        self.inner.read_file_range(path, start, length)
    }

    fn open_file_reader(
        &self,
        path: &str,
    ) -> Result<(Box<dyn std::io::Read + Send>, FileMeta), SpaceError> {
        self.inner.open_file_reader(path)
    }

    fn write_file(
        &self,
        path: &str,
        data: &[u8],
        meta: Option<&FileMeta>,
    ) -> Result<FileMeta, SpaceError> {
        let written = self.inner.write_file(path, data, meta)?;
        self.report(path, FsAction::Change, written.last_modified);
        Ok(written)
    }

    fn write_file_from_reader(
        &self,
        path: &str,
        reader: &mut dyn std::io::Read,
        meta: Option<&FileMeta>,
    ) -> Result<(FileMeta, String), SpaceError> {
        let (written, hash) = self.inner.write_file_from_reader(path, reader, meta)?;
        self.report(path, FsAction::Change, written.last_modified);
        Ok((written, hash))
    }

    fn delete_file(&self, path: &str) -> Result<(), SpaceError> {
        self.inner.delete_file(path)?;
        self.report(path, FsAction::Delete, 0);
        Ok(())
    }

    fn fetch_listing(&self) -> Result<silverbullet_server_common::Listing, SpaceError> {
        self.inner.fetch_listing()
    }

    // A folder holds nothing to index of its own
    fn create_folder(&self, path: &str) -> Result<(), SpaceError> {
        self.inner.create_folder(path)
    }

    /// Reports each file a recursive delete took, as deleting them one by
    /// one would: listed first, since they're gone after. A listed file the
    /// storage still serves afterwards wasn't taken (another layer's, such
    /// as a mounted space's): reported as changed if what is served there
    /// now differs, and not at all otherwise.
    fn delete_folder(&self, path: &str, recursive: bool) -> Result<(), SpaceError> {
        let folder = path.trim_matches('/');
        let doomed: Vec<FileMeta> = if recursive {
            self.inner
                .fetch_file_list()?
                .into_iter()
                .filter(|file| is_in_folder(&file.name, folder))
                .collect()
        } else {
            Vec::new()
        };
        self.inner.delete_folder(path, recursive)?;
        for file in doomed {
            match self.inner.get_file_meta(&file.name) {
                Err(_) => self.report(&file.name, FsAction::Delete, 0),
                Ok(now) if now.last_modified != file.last_modified => {
                    self.report(&file.name, FsAction::Change, now.last_modified)
                }
                Ok(_) => {}
            }
        }
        Ok(())
    }
}

/// Forwards the watcher's events to the index: each event's path, and a
/// rescan for the watcher's `Resync` and when the receiver lagged and
/// events were lost. Ends when the watcher's sender closes or the index
/// stops listening.
pub(super) fn change_feed(mut events: broadcast::Receiver<FsEvent>) -> ChangeFeed {
    let (tx, feed) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        loop {
            let msg = tokio::select! {
                _ = tx.closed() => return,
                event = events.recv() => match event {
                    Ok(event) if event.action == FsAction::Resync => FeedEvent::Rescan,
                    Ok(event) => FeedEvent::Changed(event.name),
                    Err(RecvError::Lagged(_)) => FeedEvent::Rescan,
                    Err(RecvError::Closed) => return,
                },
            };
            if tx.send(msg).is_err() {
                return;
            }
        }
    });
    feed
}

#[cfg(test)]
mod tests;
