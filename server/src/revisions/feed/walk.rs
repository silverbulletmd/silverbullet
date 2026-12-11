//! Reading the log into per-page bursts, and the cursor that resumes it.

use super::{Feed, FeedEntry, FeedError, FeedKind, BURST_GAP_SECS};
use crate::revisions::engine::SYSTEM_AUTHOR;
use crate::revisions::git;
use crate::revisions::log::{
    header_of, is_hex40, next_path, parse_header, raw_record, RawRecord, FORMAT,
};
use crate::revisions::store::RevisionStore;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::path::Path;

/// Git's empty tree: the `from_rev` of a burst that starts at the root commit.
pub(super) const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/// Where the next batch starts reading. Every batch walks the same history:
/// the first batch's `head`, in git's order. Positions count commits in
/// that walk, 0 being `head` itself. `pos` is the position of the newest
/// commit of the first entry not yet emitted, read again (inclusive).
/// Entries already emitted can reach past `pos` into older history: `skip`
/// names each such entry, and the next batch ignores its commits.
///
/// Walking from `head` rather than from the resume commit matters once
/// history has merges: `git log <commit>` only reaches that commit's
/// ancestors, which leaves out the other side's commits that `head`'s walk
/// interleaves after it.
#[derive(Serialize, Deserialize, Debug, Default)]
pub(super) struct Cursor {
    head: String,
    pos: usize,
    skip: Vec<Skip>,
}

/// An entry the cursor's batches already finished with: commits on `path`
/// from `pos` down to `oldest` belong to it. A rename entry shares its
/// commit and path with an edit burst, so the two are told apart.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
struct Skip {
    path: String,
    oldest: usize,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    rename: bool,
}

impl Cursor {
    #[cfg(test)]
    pub(super) fn at(head: String) -> Cursor {
        Cursor {
            head,
            ..Cursor::default()
        }
    }

    fn skips(&self, path: &str, seq: usize, rename: bool) -> bool {
        self.skip
            .iter()
            .any(|s| s.rename == rename && s.path == path && seq <= s.oldest)
    }

    pub(super) fn encode(&self) -> String {
        let json = serde_json::to_vec(self).unwrap_or_default();
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(json)
    }

    fn decode(text: &str) -> Result<Cursor, FeedError> {
        let bad = |e: String| FeedError::BadCursor(e);
        let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(text)
            .map_err(|_| bad("not base64url".to_string()))?;
        let cursor: Cursor = serde_json::from_slice(&bytes).map_err(|e| bad(e.to_string()))?;
        if !is_hex40(&cursor.head) {
            return Err(bad("bad revision".to_string()));
        }
        Ok(cursor)
    }
}

enum ChangeKind {
    Added,
    Modified,
    Deleted,
    Renamed { from: String },
}

/// One page a commit touched, with its content before and after as blob
/// ids (all zeros for a missing side).
struct Change {
    path: String,
    kind: ChangeKind,
    old_blob: String,
    new_blob: String,
}

struct Commit {
    rev: String,
    parent: Option<String>,
    timestamp: i64,
    people: Vec<String>,
    changes: Vec<Change>,
}

fn is_page(path: &str) -> bool {
    path.ends_with(".md") && !path.starts_with("Library/")
}

/// A raw record as a page change, or none when no page is involved. A
/// rename between a page and a non-page reads as the page appearing or
/// disappearing.
fn change_of(record: &RawRecord, from: &str, to: &str) -> Option<Change> {
    let change = |path: &str, kind| Change {
        path: path.to_string(),
        kind,
        old_blob: record.old_blob.to_string(),
        new_blob: record.new_blob.to_string(),
    };
    match record.status.as_bytes().first() {
        Some(b'R') => match (is_page(from), is_page(to)) {
            (true, true) => Some(change(
                to,
                ChangeKind::Renamed {
                    from: from.to_string(),
                },
            )),
            (false, true) => Some(change(to, ChangeKind::Added)),
            (true, false) => Some(change(from, ChangeKind::Deleted)),
            (false, false) => None,
        },
        _ if !is_page(to) => None,
        Some(b'A') | Some(b'C') => Some(change(to, ChangeKind::Added)),
        Some(b'D') => Some(change(to, ChangeKind::Deleted)),
        _ => Some(change(to, ChangeKind::Modified)),
    }
}

/// Everyone credited on a commit, author first, without duplicates or the
/// `SilverBullet` author, which only means "no account".
fn credited(author: &str, co_authors: Vec<String>) -> Vec<String> {
    let mut people: Vec<String> = Vec::new();
    for name in std::iter::once(author.trim().to_string()).chain(co_authors) {
        if !name.is_empty() && name != SYSTEM_AUTHOR && !people.contains(&name) {
            people.push(name);
        }
    }
    people
}

/// Reads up to `count` commits, newest first, from `start` after skipping
/// `skip` of them.
fn read_commits(
    repo: &Path,
    start: &str,
    skip: usize,
    count: usize,
    prefix: Option<&str>,
) -> Result<Vec<Commit>, String> {
    let count_arg = format!("-n{count}");
    let skip_arg = format!("--skip={skip}");
    let format = format!("--format=%x1e%P%x1f{FORMAT}");
    let pathspec = prefix.map(|p| format!(":(literal){p}"));
    let mut args: Vec<&str> = vec![
        "log",
        "--no-merges",
        "-M",
        "--raw",
        "--no-abbrev",
        "-z",
        &count_arg,
        &skip_arg,
        &format,
        start,
        "--",
    ];
    if let Some(p) = &pathspec {
        args.push(p);
    }
    let out = git::run(repo, &args, &[])?;
    let relative = |name: &str| -> Option<String> {
        match prefix {
            Some(p) => name.strip_prefix(p).map(str::to_string),
            None => Some(name.to_string()),
        }
    };
    let mut commits: Vec<Commit> = Vec::new();
    let mut chunks = out.split('\0').peekable();
    while let Some(chunk) = chunks.next() {
        if let Some(header) = header_of(chunk) {
            let (parents, rest) = header.split_once('\u{1f}').unwrap_or_default();
            let Some(header) = parse_header(rest) else {
                continue;
            };
            commits.push(Commit {
                rev: header.rev,
                parent: parents.split_whitespace().next().map(str::to_string),
                timestamp: header.timestamp,
                people: credited(&header.author, header.co_authors),
                changes: Vec::new(),
            });
            continue;
        }
        let line = chunk.strip_prefix('\n').unwrap_or(chunk);
        let Some(record) = raw_record(line) else {
            continue;
        };
        let first = next_path(&mut chunks);
        let (from, to) = if record.status.starts_with(['R', 'C']) {
            (first, next_path(&mut chunks))
        } else {
            (first, first)
        };
        let Some(commit) = commits.last_mut() else {
            continue;
        };
        let from = relative(from).unwrap_or_default();
        let Some(to) = relative(to) else {
            continue;
        };
        if let Some(change) = change_of(&record, &from, &to) {
            commit.changes.push(change);
        }
    }
    Ok(commits)
}

/// An entry being built, in the order entries are emitted.
struct Pending {
    entry: FeedEntry,
    open: bool,
    /// Walk positions of its newest and oldest commit.
    newest_seq: usize,
    oldest_seq: usize,
    /// The page's blob before the burst and after it.
    before: String,
    after: String,
}

impl Pending {
    /// Nothing to show: a page created and deleted within the burst, or an
    /// edit that left the page as it found it (a pure rename, a revert).
    fn is_noop(&self) -> bool {
        match self.entry.kind {
            FeedKind::Delete => self.entry.is_new,
            FeedKind::Edit => !self.entry.is_new && self.before == self.after,
            FeedKind::Rename => false,
        }
    }

    fn skip(&self) -> Skip {
        Skip {
            path: self.entry.path.clone(),
            oldest: self.oldest_seq,
            rename: self.entry.kind == FeedKind::Rename,
        }
    }
}

#[derive(Default)]
struct Walk {
    queue: VecDeque<Pending>,
    /// Index of `queue[0]` in creation order.
    base: usize,
    /// Path → creation index of its open burst.
    open: HashMap<String, usize>,
    /// Entries this batch finished with, listed or not.
    done: Vec<Skip>,
    entries: Vec<FeedEntry>,
}

impl Walk {
    fn push(&mut self, pending: Pending) -> usize {
        self.queue.push_back(pending);
        self.base + self.queue.len() - 1
    }

    fn read(&mut self, seq: usize, commit: Commit, cursor: &Cursor) {
        let ts = commit.timestamp;
        let from_rev = commit
            .parent
            .clone()
            .unwrap_or_else(|| EMPTY_TREE.to_string());
        let mut changes = commit.changes;
        changes.sort_by_key(|c| !matches!(c.kind, ChangeKind::Renamed { .. }));
        for change in changes {
            let renamed_from = match &change.kind {
                ChangeKind::Renamed { from } => Some(from.clone()),
                _ => None,
            };
            if let Some(from) = &renamed_from {
                if !cursor.skips(&change.path, seq, true) {
                    self.push(Pending {
                        entry: FeedEntry {
                            kind: FeedKind::Rename,
                            path: change.path.clone(),
                            from: Some(from.clone()),
                            from_rev: from_rev.clone(),
                            to_rev: commit.rev.clone(),
                            timestamp: ts,
                            first_timestamp: ts,
                            saves: 1,
                            people: commit.people.clone(),
                            ..FeedEntry::default()
                        },
                        open: false,
                        newest_seq: seq,
                        oldest_seq: seq,
                        before: change.old_blob.clone(),
                        after: change.new_blob.clone(),
                    });
                }
            }
            if cursor.skips(&change.path, seq, false) {
                continue;
            }
            let is_new = matches!(change.kind, ChangeKind::Added);
            if let Some(&id) = self.open.get(&change.path) {
                let burst = &mut self.queue[id - self.base];
                if burst.entry.first_timestamp - ts < BURST_GAP_SECS {
                    let entry = &mut burst.entry;
                    entry.saves += 1;
                    entry.first_timestamp = ts;
                    entry.from_rev = from_rev.clone();
                    entry.is_new = is_new;
                    entry.renamed_from = renamed_from;
                    for name in &commit.people {
                        if !entry.people.contains(name) {
                            entry.people.push(name.clone());
                        }
                    }
                    burst.oldest_seq = seq;
                    burst.before = change.old_blob;
                    continue;
                }
                burst.open = false;
            }
            let kind = match change.kind {
                ChangeKind::Deleted => FeedKind::Delete,
                _ => FeedKind::Edit,
            };
            let id = self.push(Pending {
                entry: FeedEntry {
                    kind,
                    path: change.path.clone(),
                    from_rev: from_rev.clone(),
                    to_rev: commit.rev.clone(),
                    timestamp: ts,
                    first_timestamp: ts,
                    saves: 1,
                    people: commit.people.clone(),
                    is_new,
                    renamed_from,
                    ..FeedEntry::default()
                },
                open: true,
                newest_seq: seq,
                oldest_seq: seq,
                before: change.old_blob,
                after: change.new_blob,
            });
            self.open.insert(change.path, id);
        }
        let base = self.base;
        let queue = &mut self.queue;
        self.open.retain(|_, id| {
            let burst = &mut queue[*id - base];
            burst.open = burst.open && burst.entry.first_timestamp - ts < BURST_GAP_SECS;
            burst.open
        });
    }

    fn close_all(&mut self) {
        for burst in &mut self.queue {
            burst.open = false;
        }
        self.open.clear();
    }

    /// Lists finished entries from the front, up to `limit`. An entry taken
    /// is done for the next batch's cursor whether or not it is listed.
    fn take(&mut self, limit: usize) {
        while self.entries.len() < limit && self.queue.front().is_some_and(|p| !p.open) {
            let Some(pending) = self.queue.pop_front() else {
                break;
            };
            self.base += 1;
            self.done.push(pending.skip());
            if !pending.is_noop() {
                self.entries.push(pending.entry);
            }
        }
    }

    /// A batch's worth listed, with more left to read after it.
    fn full(&self, limit: usize) -> bool {
        self.entries.len() >= limit && !self.queue.is_empty()
    }

    /// The cursor resuming at the first entry not emitted.
    fn cursor(&self, head: &str, incoming: &Cursor) -> Option<Cursor> {
        let pos = self.queue.front()?.newest_seq;
        let mut cursor = Cursor {
            head: head.to_string(),
            pos,
            skip: Vec::new(),
        };
        // Skips carried in still matter while their burst reaches past `pos`.
        for skip in self.done.iter().chain(&incoming.skip) {
            if skip.oldest >= pos && !cursor.skip.contains(skip) {
                cursor.skip.push(skip.clone());
            }
        }
        Some(cursor)
    }
}

/// The commit `spec` names, if any.
fn resolve_commit(repo: &Path, spec: &str) -> Result<Option<String>, String> {
    let spec = format!("{spec}^{{commit}}");
    if !git::check(repo, &["rev-parse", "--verify", "--quiet", &spec], 1)? {
        return Ok(None);
    }
    Ok(Some(
        git::run(repo, &["rev-parse", "--verify", &spec], &[])?
            .trim()
            .to_string(),
    ))
}

/// One batch of entries, without digests, reading the log `chunk` commits
/// at a time.
pub(super) fn collect(
    store: &RevisionStore,
    cursor: Option<&str>,
    limit: usize,
    chunk: usize,
) -> Result<Feed, FeedError> {
    let incoming = cursor.map(Cursor::decode).transpose()?.unwrap_or_default();
    let repo = store.repo_root().ok_or("no repository".to_string())?;
    let head = match cursor {
        Some(_) => resolve_commit(&repo, &incoming.head)?
            .ok_or_else(|| FeedError::BadCursor("unknown revision".to_string()))?,
        None => match resolve_commit(&repo, "HEAD")? {
            Some(head) => head,
            None => {
                return Ok(Feed {
                    entries: Vec::new(),
                    cursor: None,
                    more: false,
                })
            }
        },
    };
    let prefix = store.space_prefix();
    let mut walk = Walk::default();
    // `seq` is the walk position of the next commit to read, `next_read`
    // that of the next one to fetch from git.
    let mut seq = incoming.pos;
    let mut next_read = seq;
    let mut buffer: VecDeque<Commit> = VecDeque::new();
    let mut exhausted = false;
    loop {
        walk.take(limit);
        if walk.full(limit) {
            break;
        }
        if buffer.is_empty() && !exhausted {
            let commits = read_commits(&repo, &head, next_read, chunk, prefix.as_deref())?;
            exhausted = commits.len() < chunk;
            next_read += commits.len();
            buffer.extend(commits);
        }
        let Some(commit) = buffer.pop_front() else {
            walk.close_all();
            walk.take(limit);
            break;
        };
        walk.read(seq, commit, &incoming);
        seq += 1;
    }
    let next = walk.cursor(&head, &incoming);
    Ok(Feed {
        more: next.is_some(),
        cursor: next.as_ref().map(Cursor::encode),
        entries: walk.entries,
    })
}
