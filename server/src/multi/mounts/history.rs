//! History on a host space: a mounted page's own history is its source's,
//! and the space log and Recent Changes merge the host's history with its
//! sources', newest first, each entry labeled with its space's name.

use std::collections::{BTreeMap, VecDeque};
use std::sync::Arc;

use base64::Engine;
use serde::{Deserialize, Serialize};

use super::{HostMounts, Owner, SourceView};
use crate::multi::instance::SpaceInstance;
use crate::revisions::feed::{self, Feed, FeedEntry, FeedError};
use crate::revisions::read::{self, LogCommit, LogFile, SpaceLog};
use crate::revisions::RevisionEngine;

/// The host's own log in a [`MergedCursor`]; sources go by their space id.
const HOST_KEY: &str = "";

/// Merging rounds per request: a source whose recent history touches
/// nothing it mounts must not make one request walk its whole log. A short
/// page with `more` set just asks the client to load again.
const MAX_ROUNDS: usize = 8;

/// A space's history as its routes serve it: its own, or, on a host with
/// mounts, merged with its sources' (newest first, each entry labeled with
/// its space's name).
pub enum SpaceHistory {
    Plain(Arc<RevisionEngine>),
    Merged(Arc<RevisionEngine>, Arc<HostMounts>),
}

impl SpaceHistory {
    pub fn new(engine: Arc<RevisionEngine>, mounts: Option<Arc<HostMounts>>) -> Self {
        match mounts {
            Some(mounts) => SpaceHistory::Merged(engine, mounts),
            None => SpaceHistory::Plain(engine),
        }
    }

    /// The space log, `limit` commits at a time. `before` is the previous
    /// page's `cursor`: a rev on a plain log, the merged log's own cursor
    /// on a host with mounts.
    pub fn space_log(
        &self,
        before: Option<&str>,
        limit: usize,
        q: Option<&str>,
    ) -> Result<SpaceLog, FeedError> {
        match self {
            SpaceHistory::Plain(engine) => Ok(read::space_log(engine.store(), before, limit, q)?),
            SpaceHistory::Merged(engine, mounts) => {
                merged_space_log(engine, mounts, before, limit, q)
            }
        }
    }

    /// Recent Changes, `limit` entries at a time, from a previous batch's `cursor`.
    pub fn feed(&self, cursor: Option<&str>, limit: usize) -> Result<Feed, FeedError> {
        match self {
            SpaceHistory::Plain(engine) => feed::recent_changes(engine.store(), cursor, limit),
            SpaceHistory::Merged(engine, mounts) => merged_feed(engine, mounts, cursor, limit),
        }
    }
}

/// Why a page history request has no history to read.
#[derive(Debug, PartialEq)]
pub enum NoPageHistory {
    /// The path, or the path it was renamed from, is one the host's view
    /// of a source doesn't show.
    NotShown,
    /// The space the page's history comes from keeps none.
    Disabled,
}

/// The engine `path`'s page history comes from: the source's for a mounted
/// path, whose history request (and, for a range diff, the path it was
/// renamed from) must stay within what its source contributes: never the
/// source's config, index page, anything outside its mounted folders or
/// under its own mounts.
pub fn page_engine(
    host: Option<&Arc<RevisionEngine>>,
    mounts: Option<&HostMounts>,
    path: &str,
    renamed_from: Option<&str>,
) -> Result<Arc<RevisionEngine>, NoPageHistory> {
    let source = mounts.and_then(|mounts| match mounts.owner(path) {
        Owner::Host => None,
        Owner::Source(mount) => Some((mounts, mount)),
    });
    let Some((mounts, mount)) = source else {
        return host.cloned().ok_or(NoPageHistory::Disabled);
    };
    if !(mounts.contributes(mount, path)
        && renamed_from.is_none_or(|old| mounts.contributes(mount, old)))
    {
        return Err(NoPageHistory::NotShown);
    }
    mounts
        .source(mount)
        .and_then(|source| source.revisions.clone())
        .ok_or(NoPageHistory::Disabled)
}

impl HostMounts {
    /// Whether a path of mount `mount`'s source counts in the host's merged
    /// views: it lies in a folder the host mounts from that source (a source
    /// mounted twice counts under either folder).
    pub fn contributes(&self, mount: usize, path: &str) -> bool {
        self.contributes_in(mount, self.source_view(mount).as_deref(), path)
    }

    /// [`Self::contributes`], also leaving out what the source's own view
    /// hides (its index page, its own mounted folders).
    fn contributes_in(&self, mount: usize, source: Option<&SourceView>, path: &str) -> bool {
        matches!(self.owner(path), Owner::Source(m) if self.table.source(m) == self.table.source(mount))
            && source.is_none_or(|view| !view.hides(path))
    }
}

/// Where one log of a merged view continues: its own cursor (a `before`
/// rev, or a feed cursor), or `done` once it has nothing older.
#[derive(Serialize, Deserialize, Debug, Clone, Default)]
struct LogPosition {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cursor: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    done: bool,
}

#[derive(Serialize, Deserialize, Debug, Default)]
struct MergedCursor {
    logs: BTreeMap<String, LogPosition>,
}

impl MergedCursor {
    fn encode(&self) -> String {
        let json = serde_json::to_vec(self).unwrap_or_default();
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(json)
    }

    fn decode(text: &str) -> Result<MergedCursor, FeedError> {
        let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(text)
            .map_err(|_| FeedError::BadCursor("not base64url".to_string()))?;
        serde_json::from_slice(&bytes).map_err(|e| FeedError::BadCursor(e.to_string()))
    }
}

/// One history merged into a host view.
struct Log<'a> {
    key: String,
    name: String,
    engine: &'a RevisionEngine,
    /// `None` for the host's own log.
    mount: Option<usize>,
    source_view: Option<Arc<SourceView>>,
}

/// A mount's source with history, once per source.
struct Source {
    mount: usize,
    instance: Arc<SpaceInstance>,
    engine: Arc<RevisionEngine>,
}

fn sources(mounts: &HostMounts) -> Vec<Source> {
    let mut seen = std::collections::HashSet::new();
    (0..mounts.table.count())
        .filter(|&mount| seen.insert(mounts.table.source(mount).to_string()))
        .filter_map(|mount| {
            let instance = mounts.source(mount)?;
            let engine = instance.revisions.clone()?;
            Some(Source {
                mount,
                instance,
                engine,
            })
        })
        .collect()
}

fn logs<'a>(host: &'a RevisionEngine, mounts: &HostMounts, sources: &'a [Source]) -> Vec<Log<'a>> {
    let mut logs = vec![Log {
        key: HOST_KEY.to_string(),
        name: mounts.host_name().to_string(),
        engine: host,
        mount: None,
        source_view: None,
    }];
    logs.extend(sources.iter().map(|s| Log {
        key: mounts.table.source(s.mount).to_string(),
        name: s.instance.config.name.clone(),
        engine: &s.engine,
        mount: Some(s.mount),
        source_view: s.instance.source_view.clone(),
    }));
    // Window order is the tie-break between equal timestamps.
    logs.sort_by(|a, b| a.key.cmp(&b.key));
    logs
}

/// Every log's starting position. A log the cursor doesn't know (a mount
/// added since) counts as done, rather than replaying its whole history
/// below entries already shown.
fn positions(
    logs: &[Log],
    cursor: Option<&str>,
) -> Result<BTreeMap<String, LogPosition>, FeedError> {
    let known = cursor.map(MergedCursor::decode).transpose()?;
    Ok(logs
        .iter()
        .map(|log| {
            let position = match &known {
                None => LogPosition::default(),
                Some(c) => c.logs.get(&log.key).cloned().unwrap_or(LogPosition {
                    done: true,
                    ..LogPosition::default()
                }),
            };
            (log.key.clone(), position)
        })
        .collect())
}

/// One log's entries read from its position for one round.
struct Window<T> {
    entries: VecDeque<T>,
    /// The log has entries past this window.
    more: bool,
    /// The log's own cursor after the whole window.
    next: Option<String>,
    consumed: usize,
    /// The last consumed entry's rev, for a log whose entries each carry one.
    last: Option<String>,
}

impl<T> Window<T> {
    fn new(entries: VecDeque<T>, more: bool, next: Option<String>) -> Self {
        Window {
            entries,
            more,
            next,
            consumed: 0,
            last: None,
        }
    }
}

/// How one merged view reads, orders and filters its entries.
trait View {
    type Entry;
    fn fetch(
        &mut self,
        log: &Log,
        cursor: Option<&str>,
        n: usize,
    ) -> Result<Window<Self::Entry>, FeedError>;
    fn time(entry: &Self::Entry) -> i64;
    /// The rev to continue from after `entry`, for a log that pages by rev.
    fn mark(entry: &Self::Entry) -> Option<String>;
    /// The log's own cursor after the first `n` entries read from `cursor`,
    /// for a log whose entries carry no [`Self::mark`].
    fn cursor_after(log: &Log, cursor: Option<&str>, n: usize)
        -> Result<Option<String>, FeedError>;
    /// Labels `entry` for `log`; false drops it (a source entry with nothing
    /// the host mounts).
    fn keep(&self, mounts: &HostMounts, log: &Log, entry: &mut Self::Entry) -> bool;
}

/// Moves `position` past the entries consumed from `window`: to the last
/// one's mark, the window's own cursor when all of it was consumed, or else
/// the log's cursor after exactly that many entries.
fn advance<V: View>(
    log: &Log,
    window: Window<V::Entry>,
    position: &mut LogPosition,
) -> Result<(), FeedError> {
    if window.entries.is_empty() && !window.more {
        position.done = true;
    }
    if window.consumed == 0 {
        return Ok(());
    }
    position.cursor = match (window.last, window.entries.is_empty()) {
        (Some(last), _) => Some(last),
        (None, true) => window.next,
        (None, false) => V::cursor_after(log, position.cursor.as_deref(), window.consumed)?,
    };
    if position.cursor.is_none() {
        position.done = true;
    }
    Ok(())
}

/// Newest first across every log, `limit` at most. An entry is only taken
/// while every log that has more history still has some read: past the end
/// of a log's window, its next entry could be newer than any other's.
fn collect<V: View>(
    view: &mut V,
    mounts: &HostMounts,
    logs: &[Log],
    positions: &mut BTreeMap<String, LogPosition>,
    limit: usize,
) -> Result<Vec<V::Entry>, FeedError> {
    let mut out = Vec::new();
    for _ in 0..MAX_ROUNDS {
        let active: Vec<&Log> = logs.iter().filter(|l| !positions[&l.key].done).collect();
        if active.is_empty() || out.len() >= limit {
            break;
        }
        let mut windows = Vec::with_capacity(active.len());
        for log in &active {
            match view.fetch(log, positions[&log.key].cursor.as_deref(), limit) {
                Ok(window) => windows.push(window),
                Err(e) if log.mount.is_none() => return Err(e),
                // One source's unreadable history (no repository, a git
                // failure) must not hide the host's and every other source's.
                Err(e) => {
                    tracing::warn!("merged history: skipping {:?}: {e}", log.key);
                    windows.push(Window::new(VecDeque::new(), false, None));
                }
            }
        }
        let mut consumed = 0;
        while out.len() < limit {
            if windows.iter().any(|w| w.more && w.entries.is_empty()) {
                break;
            }
            let newest = (0..windows.len())
                .filter(|&i| !windows[i].entries.is_empty())
                .min_by_key(|&i| std::cmp::Reverse(V::time(&windows[i].entries[0])));
            let Some(i) = newest else { break };
            let window = &mut windows[i];
            let mut entry = window.entries.pop_front().expect("non-empty");
            window.consumed += 1;
            window.last = V::mark(&entry);
            consumed += 1;
            if view.keep(mounts, active[i], &mut entry) {
                out.push(entry);
            }
        }
        for (log, window) in active.iter().zip(windows) {
            let position = positions.get_mut(&log.key).expect("every log");
            match advance::<V>(log, window, position) {
                Ok(()) => {}
                Err(e) if log.mount.is_none() => return Err(e),
                Err(e) => {
                    tracing::warn!("merged history: skipping {:?}: {e}", log.key);
                    position.done = true;
                }
            }
        }
        if consumed == 0 {
            break;
        }
    }
    Ok(out)
}

/// The cursor to continue from, while any log has more.
fn next_cursor(positions: BTreeMap<String, LogPosition>) -> Option<String> {
    positions
        .values()
        .any(|p| !p.done)
        .then(|| MergedCursor { logs: positions }.encode())
}

struct SpaceLogView<'q> {
    q: Option<&'q str>,
    /// The host's working-tree changes, from its first read.
    uncommitted: Option<Vec<LogFile>>,
}

impl View for SpaceLogView<'_> {
    type Entry = LogCommit;

    fn fetch(
        &mut self,
        log: &Log,
        cursor: Option<&str>,
        n: usize,
    ) -> Result<Window<LogCommit>, FeedError> {
        let page = read::space_log(log.engine.store(), cursor, n, self.q)?;
        if log.mount.is_none() && self.uncommitted.is_none() {
            self.uncommitted = Some(page.uncommitted);
        }
        Ok(Window::new(page.commits.into(), page.more, page.cursor))
    }

    fn time(entry: &LogCommit) -> i64 {
        entry.timestamp
    }

    fn mark(entry: &LogCommit) -> Option<String> {
        Some(entry.rev.clone())
    }

    /// Never needed: every commit is its own [`View::mark`].
    fn cursor_after(_: &Log, _: Option<&str>, _: usize) -> Result<Option<String>, FeedError> {
        Ok(None)
    }

    fn keep(&self, mounts: &HostMounts, log: &Log, entry: &mut LogCommit) -> bool {
        if let Some(mount) = log.mount {
            entry
                .files
                .retain(|f| mounts.contributes_in(mount, log.source_view.as_deref(), &f.path));
            if entry.files.is_empty() {
                return false;
            }
        }
        entry.space = Some(log.name.clone());
        true
    }
}

struct FeedView;

impl View for FeedView {
    type Entry = FeedEntry;

    fn fetch(
        &mut self,
        log: &Log,
        cursor: Option<&str>,
        n: usize,
    ) -> Result<Window<FeedEntry>, FeedError> {
        let page = feed::recent_changes(log.engine.store(), cursor, n)?;
        Ok(Window::new(page.entries.into(), page.more, page.cursor))
    }

    fn time(entry: &FeedEntry) -> i64 {
        entry.timestamp
    }

    fn mark(_: &FeedEntry) -> Option<String> {
        None
    }

    /// A feed cursor exists only at a batch's end, and a batch of `n` is the
    /// first `n` entries of any larger one from the same cursor.
    fn cursor_after(
        log: &Log,
        cursor: Option<&str>,
        n: usize,
    ) -> Result<Option<String>, FeedError> {
        feed::cursor_after(log.engine.store(), cursor, n)
    }

    fn keep(&self, mounts: &HostMounts, log: &Log, entry: &mut FeedEntry) -> bool {
        if let Some(mount) = log.mount {
            if !mounts.contributes_in(mount, log.source_view.as_deref(), &entry.path) {
                return false;
            }
        }
        entry.space = Some(log.name.clone());
        true
    }
}

/// The host's space log merged with its sources' (see [`collect`]); paged
/// by `cursor`, a previous page's.
fn merged_space_log(
    host: &RevisionEngine,
    mounts: &HostMounts,
    cursor: Option<&str>,
    limit: usize,
    q: Option<&str>,
) -> Result<SpaceLog, FeedError> {
    let sources = sources(mounts);
    let logs = logs(host, mounts, &sources);
    let mut positions = positions(&logs, cursor)?;
    let mut view = SpaceLogView {
        q,
        uncommitted: None,
    };
    let commits = collect(&mut view, mounts, &logs, &mut positions, limit)?;
    let cursor = next_cursor(positions);
    Ok(SpaceLog {
        mode: host.store().mode().as_str().to_string(),
        commits,
        more: cursor.is_some(),
        uncommitted: view.uncommitted.unwrap_or_default(),
        cursor,
    })
}

/// The host's Recent Changes merged with its sources' (see [`collect`]).
fn merged_feed(
    host: &RevisionEngine,
    mounts: &HostMounts,
    cursor: Option<&str>,
    limit: usize,
) -> Result<Feed, FeedError> {
    let sources = sources(mounts);
    let logs = logs(host, mounts, &sources);
    let mut positions = positions(&logs, cursor)?;
    let entries = collect(&mut FeedView, mounts, &logs, &mut positions, limit.max(1))?;
    let cursor = next_cursor(positions);
    Ok(Feed {
        entries,
        more: cursor.is_some(),
        cursor,
    })
}
