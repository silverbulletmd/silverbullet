//! Filling in a batch's edit digests: from the store's cache where it can,
//! the rest in parallel with their after-texts read in one go.

use super::digest::{digest, Digest};
use super::{FeedEntry, FeedKind};
use crate::revisions::git;
use crate::revisions::read::{range_file_diff, RangeEnd};
use crate::revisions::store::RevisionStore;
use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

const CACHE_CAP: usize = 5000;
const WORKERS: usize = 6;

/// `from_rev`, `to_rev`, the page and where it was renamed from.
pub(super) type Key = (String, String, String, Option<String>);

/// Digests already computed for one store. Revisions never change, so
/// entries never go stale; the cap only bounds memory, dropping the oldest
/// first. A docked feed refreshes on every save, and this is what keeps
/// that from re-running git for every burst.
#[derive(Default)]
pub(crate) struct DigestCache(Mutex<CacheInner>);

#[derive(Default)]
struct CacheInner {
    map: HashMap<Key, Digest>,
    order: VecDeque<Key>,
}

impl DigestCache {
    pub(super) fn get(&self, key: &Key) -> Option<Digest> {
        let inner = self.0.lock().unwrap_or_else(|e| e.into_inner());
        inner.map.get(key).cloned()
    }

    fn insert(&self, key: Key, digest: Digest) {
        let mut inner = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if inner.map.insert(key.clone(), digest).is_some() {
            return;
        }
        inner.order.push_back(key);
        while inner.order.len() > CACHE_CAP {
            if let Some(old) = inner.order.pop_front() {
                inner.map.remove(&old);
            }
        }
    }
}

pub(super) fn key(entry: &FeedEntry) -> Key {
    (
        entry.from_rev.clone(),
        entry.to_rev.clone(),
        entry.path.clone(),
        entry.renamed_from.clone(),
    )
}

/// Puts a digest on every edit in `entries`. One that can't be read is
/// logged and left without one: one unreadable burst must not take the
/// whole feed down with it.
pub(super) fn fill(store: &RevisionStore, entries: &mut [FeedEntry]) {
    let cache = store.feed_digests();
    let mut todo: Vec<&mut FeedEntry> = Vec::new();
    for entry in entries.iter_mut().filter(|e| e.kind == FeedKind::Edit) {
        match cache.get(&key(entry)) {
            Some(d) => entry.digest = d,
            None => todo.push(entry),
        }
    }
    let Some(repo) = store.repo_root().filter(|_| !todo.is_empty()) else {
        return;
    };
    let specs: Vec<String> = todo
        .iter()
        .map(|e| format!("{}:{}", e.to_rev, store.rel(&e.path)))
        .collect();
    let afters = git::read_blobs(&repo, &specs).unwrap_or_else(|e| {
        tracing::warn!("recent changes: cat-file failed: {e}");
        vec![None; specs.len()]
    });
    let jobs = todo
        .into_iter()
        .zip(afters.into_iter().map(Option::unwrap_or_default));
    digest_all(jobs.collect(), |entry, after| {
        let diff = range_file_diff(
            store,
            &entry.path,
            entry.renamed_from.as_deref(),
            &entry.from_rev,
            &RangeEnd::Rev(entry.to_rev.clone()),
            0,
        )?
        .unwrap_or_default();
        let d = digest(&diff, &String::from_utf8_lossy(after));
        cache.insert(key(entry), d.clone());
        Ok(d)
    });
}

/// Runs `compute` on each entry and its after-text, spread over a few
/// threads.
fn digest_all<F>(jobs: Vec<(&mut FeedEntry, Vec<u8>)>, compute: F)
where
    F: Fn(&FeedEntry, &[u8]) -> Result<Digest, String> + Sync,
{
    let run = |(entry, after): (&mut FeedEntry, Vec<u8>)| match compute(entry, &after) {
        Ok(d) => entry.digest = d,
        Err(e) => tracing::warn!("recent changes: no digest for {}: {e}", entry.path),
    };
    let workers = std::thread::available_parallelism()
        .map_or(1, |n| n.get())
        .min(WORKERS)
        .min(jobs.len());
    if workers <= 1 {
        jobs.into_iter().for_each(run);
        return;
    }
    let mut shares: Vec<Vec<_>> = (0..workers).map(|_| Vec::new()).collect();
    for (i, job) in jobs.into_iter().enumerate() {
        shares[i % workers].push(job);
    }
    std::thread::scope(|scope| {
        for share in shares {
            let run = &run;
            scope.spawn(move || share.into_iter().for_each(run));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failing_digest_leaves_its_entry_without_one() {
        let mut entries: Vec<FeedEntry> = ["a.md", "b.md", "c.md"]
            .into_iter()
            .map(|path| FeedEntry {
                path: path.to_string(),
                ..FeedEntry::default()
            })
            .collect();
        let jobs = entries.iter_mut().map(|e| (e, Vec::new())).collect();
        digest_all(jobs, |entry, _| {
            if entry.path == "b.md" {
                return Err("cannot read blob".to_string());
            }
            Ok(Digest {
                added: 1,
                ..Digest::default()
            })
        });
        let counts: Vec<u64> = entries.iter().map(|e| e.digest.added).collect();
        assert_eq!(counts, vec![1, 0, 1]);
    }
}
