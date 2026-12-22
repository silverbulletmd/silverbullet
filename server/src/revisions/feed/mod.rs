//! The Recent Changes feed: the space's history as per-page editing bursts.
//!
//! [`walk`] reads the log into entries and decides which are listed; the
//! digests ([`digest`], filled in by [`digests`]) only add detail to the
//! edits that made it.

mod digest;
mod digests;
mod walk;

#[cfg(test)]
mod tests;

pub use digest::Digest;
pub(crate) use digests::DigestCache;

use super::store::RevisionStore;
use serde::Serialize;

/// Commits on one page less than this far apart form one burst.
pub const BURST_GAP_SECS: i64 = 3600;

#[derive(Serialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub enum FeedKind {
    #[default]
    Edit,
    Delete,
    Rename,
}

#[derive(Serialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct FeedEntry {
    pub kind: FeedKind,
    pub path: String,
    /// On a rename, the page's previous path.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    pub from_rev: String,
    pub to_rev: String,
    pub timestamp: i64,
    pub first_timestamp: i64,
    pub saves: u32,
    /// Who edited, most recent first; the `SilverBullet` author (no
    /// account) is left out.
    pub people: Vec<String>,
    pub is_new: bool,
    /// On an edit, the page's path before its burst's oldest commit renamed
    /// it: the digest, and the client's preview, diff from there so only the
    /// content change shows rather than a whole new page.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub renamed_from: Option<String>,
    /// The name of the space this change belongs to, on a host's merged feed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub space: Option<String>,
    /// Empty on deletes and renames: a rename's content change is counted
    /// on the edit entry under the new name.
    #[serde(flatten)]
    pub digest: Digest,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Feed {
    pub entries: Vec<FeedEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    pub more: bool,
}

#[derive(Debug, PartialEq)]
pub enum FeedError {
    /// The cursor is garbled, or names history this repository lacks.
    BadCursor(String),
    Git(String),
}

impl std::fmt::Display for FeedError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            FeedError::BadCursor(e) => write!(f, "invalid cursor: {e}"),
            FeedError::Git(e) => f.write_str(e),
        }
    }
}

impl From<String> for FeedError {
    fn from(e: String) -> Self {
        FeedError::Git(e)
    }
}

const DEFAULT_LIMIT: usize = 50;
const MAX_LIMIT: usize = 100;

/// The batch size for a requested `limit`: every server that answers the feed
/// (the space's own, and a desktop's offline fallback) agrees on it.
pub fn batch_limit(requested: Option<usize>) -> usize {
    requested.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT)
}

/// The space's history as page editing bursts, newest first, `limit` at a
/// time. `cursor` is a previous batch's, to continue from.
pub fn recent_changes(
    store: &RevisionStore,
    cursor: Option<&str>,
    limit: usize,
) -> Result<Feed, FeedError> {
    let mut feed = walk_batch(store, cursor, limit)?;
    digests::fill(store, &mut feed.entries);
    Ok(feed)
}

/// The cursor a batch of `limit` from `cursor` ends at, without its digests.
/// A batch is the start of any larger one from the same cursor (entries are
/// listed in walk order, each once its burst is closed), so this is also
/// where a larger batch's first `limit` entries end.
pub fn cursor_after(
    store: &RevisionStore,
    cursor: Option<&str>,
    limit: usize,
) -> Result<Option<String>, FeedError> {
    Ok(walk_batch(store, cursor, limit)?.cursor)
}

fn walk_batch(
    store: &RevisionStore,
    cursor: Option<&str>,
    limit: usize,
) -> Result<Feed, FeedError> {
    let limit = limit.max(1);
    let chunk = (limit * 10).max(200);
    walk::collect(store, cursor, limit, chunk)
}
