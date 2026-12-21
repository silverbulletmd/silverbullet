use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Instant;

use sha2::{Digest, Sha256};
use silverbullet_server_common::space::GitignoreMatcher;
use silverbullet_server_common::SpacePrimitives;
use silverbullet_server_search::backend::BoxFut;
use silverbullet_server_search::semantic::SemanticBackend;
use silverbullet_server_search::{
    FileStamp, FullTextBackend, IndexKind, IndexReport, Location, QueryMode, QueryRequest,
    QueryResult, RelatedRequest, RequestCx, SearchBackend, SearchError, SearchScope,
    SpaceSearchView, SpaceView, StatusResponse,
};
use tokio::sync::mpsc;

use super::SpaceSearch;

const NAME: &str = "Library/Std";

struct StdView {
    base: SpaceSearchView,
    paths: RwLock<Vec<String>>,
}

fn is_std_page(path: &str) -> bool {
    path.starts_with("Library/Std/") && path.ends_with(".md")
}

impl SpaceView for StdView {
    fn list_meta(&self) -> Option<HashMap<String, FileStamp>> {
        let mut files = self.base.list_meta()?;
        files.retain(|path, _| is_std_page(path));
        // Embedded files share a build timestamp, and a development bundle
        // can change without rebuilding the executable.
        for (path, stamp) in &mut files {
            let hash = Sha256::digest(self.base.read(path)?);
            stamp.modified = i64::from_le_bytes(hash[..8].try_into().unwrap());
        }
        *self.paths.write().unwrap() = files.keys().cloned().collect();
        Some(files)
    }

    fn read(&self, path: &str) -> Option<Vec<u8>> {
        if !is_std_page(path) {
            return None;
        }
        self.base.read(path)
    }
}

pub(super) struct StdIndex {
    view: Arc<StdView>,
    fulltext: Arc<FullTextBackend>,
    semantic: Mutex<Option<Arc<SemanticBackend>>>,
}

impl StdIndex {
    pub(super) fn drop_semantic(&self) {
        self.semantic.lock().unwrap().take();
    }
}

impl SpaceSearch {
    /// Share only the unlayered base filesystem. The space above it may
    /// contain private notes and libraries from other spaces.
    pub fn with_std(
        &self,
        local: Arc<dyn SearchBackend>,
        base: Arc<dyn SpacePrimitives>,
        ignore: GitignoreMatcher,
    ) -> Arc<dyn SearchBackend> {
        let location = self.root().map_or(Location::Memory, |r| {
            Location::Disk(r.path().join("stdlib"))
        });
        let index = self.bundled.get_or_init(|| {
            let view = Arc::new(StdView {
                base: SpaceSearchView::new(base, GitignoreMatcher::default()),
                paths: RwLock::default(),
            });
            let fulltext = Arc::new(FullTextBackend::new(
                NAME,
                location.clone(),
                view.clone(),
                mpsc::unbounded_channel().1,
            ));
            StdIndex {
                view,
                fulltext,
                semantic: Mutex::default(),
            }
        });
        let mut bundled: Arc<dyn SearchBackend> = index.fulltext.clone();
        if local.default_mode() == QueryMode::Natural {
            let service = self.semantic.read().unwrap();
            if let Some(service) = service.as_ref() {
                let mut backend = index.semantic.lock().unwrap();
                bundled = backend
                    .get_or_insert_with(|| {
                        // A slash cannot occur in a configured space id.
                        let space = service.attach(
                            NAME,
                            NAME,
                            location,
                            index.view.clone(),
                            mpsc::unbounded_channel().1,
                        );
                        Arc::new(SemanticBackend::new(
                            index.fulltext.clone(),
                            space,
                            index.view.clone(),
                        ))
                    })
                    .clone();
            }
        }
        Arc::new(LibrarySearch {
            local,
            bundled,
            view: index.view.clone(),
            ignore,
        })
    }
}

struct LibrarySearch {
    local: Arc<dyn SearchBackend>,
    bundled: Arc<dyn SearchBackend>,
    view: Arc<StdView>,
    ignore: GitignoreMatcher,
}

impl SearchBackend for LibrarySearch {
    fn public_modes(&self) -> &[QueryMode] {
        self.local.public_modes()
    }
    fn default_mode(&self) -> QueryMode {
        self.local.default_mode()
    }
    fn status(&self) -> StatusResponse {
        self.local.status()
    }
    fn pages(&self) -> Option<u64> {
        self.local.pages()
    }
    fn indexes(&self) -> Vec<IndexReport> {
        self.local.indexes()
    }
    fn rebuild(&self) -> Result<(), SearchError> {
        self.local.rebuild()
    }
    fn caught_up<'a>(&'a self, deadline: Instant) -> BoxFut<'a, bool> {
        self.local.caught_up(deadline)
    }

    fn related<'a>(
        &'a self,
        req: RelatedRequest,
        cx: RequestCx,
    ) -> BoxFut<'a, Result<QueryResult, SearchError>> {
        self.local.related(req, cx)
    }

    fn query<'a>(
        &'a self,
        mut req: QueryRequest,
        mut cx: RequestCx,
    ) -> BoxFut<'a, Result<QueryResult, SearchError>> {
        if req.scope != Some(SearchScope::Library) {
            return self.local.query(req, cx);
        }
        Box::pin(async move {
            let limit = req.limit();
            let local = self.local.query(req.clone(), cx.subquery()).await?;
            // A reopened store can be ready with the previous release's
            // data. Its first page count follows reconciliation.
            let reports = self.bundled.indexes();
            let pending = |kind| reports.iter().any(|r| r.kind == kind && r.pages.is_none());
            if pending(IndexKind::FullText) {
                return Ok(merge(
                    local,
                    QueryResult {
                        partial: true,
                        notice: Some("Standard library search is starting.".into()),
                        ..Default::default()
                    },
                    limit,
                ));
            }
            let fallback = pending(IndexKind::Semantic)
                && req.mode.unwrap_or_else(|| self.bundled.default_mode()) == QueryMode::Natural;
            if fallback {
                req.mode = Some(QueryMode::Words);
            }
            for path in self.view.paths.read().unwrap().iter() {
                if self.ignore.is_ignored(path, false) {
                    req.exclude
                        .get_or_insert_with(Vec::new)
                        .push(path.strip_suffix(".md").unwrap().to_string());
                }
            }
            let mut bundled =
                match tokio::time::timeout_at(cx.deadline, self.bundled.query(req, cx)).await {
                    Ok(Ok(result)) => result,
                    Ok(Err(SearchError::Canceled)) => return Err(SearchError::Canceled),
                    _ => QueryResult {
                        partial: true,
                        notice: Some("Standard library search is temporarily unavailable.".into()),
                        ..Default::default()
                    },
                };
            if fallback && bundled.notice.is_none() {
                bundled.partial = true;
                bundled.notice = Some(
                    "Showing word matches while standard library semantic search is unavailable."
                        .into(),
                );
            }
            Ok(merge(local, bundled, limit))
        })
    }
}

fn merge(local: QueryResult, bundled: QueryResult, limit: usize) -> QueryResult {
    let mut result = QueryResult {
        partial: local.partial || bundled.partial,
        total: local.total + bundled.total,
        notice: match (local.notice, bundled.notice) {
            (Some(a), Some(b)) if a != b => Some(format!("{a} {b}")),
            (a, b) => a.or(b),
        },
        ..Default::default()
    };
    // Index scores are corpus-dependent. Compare ranks within the same
    // match tier, keeping all the passages of each page together.
    let mut groups = Vec::new();
    let mut seen = HashSet::new();
    for hits in [&local.items, &bundled.items] {
        let mut ranks = [0; 2];
        for page in hits.chunk_by(|a, b| a.page == b.page) {
            if !seen.insert(&page[0].page) {
                result.total -= 1;
                continue;
            }
            let tier = usize::from(page.iter().all(|hit| hit.relaxed));
            groups.push((tier, ranks[tier], page));
            ranks[tier] += 1;
        }
    }
    groups.sort_by_key(|&(tier, rank, _)| (tier, rank));
    for (_, _, page) in groups.into_iter().take(limit) {
        result.items.extend_from_slice(page);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use silverbullet_server_common::space::MemorySpacePrimitives;
    use silverbullet_server_search::Match;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn bundled_std_reconciles_a_reopened_index_before_answering() {
        use crate::search::{in_memory_full_text, search_root};
        use std::time::Duration;

        let dir = tempfile::tempdir().unwrap();
        let path = "Library/Std/Herbs.md";
        for word in ["mint", "sage"] {
            let base = Arc::new(MemorySpacePrimitives::new());
            base.write_file(path, word.as_bytes(), None).unwrap();
            let search = SpaceSearch::in_root(search_root(dir.path()));
            let (own, _) = in_memory_full_text(Arc::new(MemorySpacePrimitives::new()));
            let backend = search.with_std(own, base, GitignoreMatcher::default());
            let req = QueryRequest {
                query: word.into(),
                scope: Some(SearchScope::Library),
                mode: Some(QueryMode::Phrase),
                ..Default::default()
            };
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                let result = backend
                    .query(req.clone(), RequestCx::unlimited(Duration::from_secs(2)))
                    .await
                    .unwrap();
                if !result.partial {
                    assert_eq!(result.total, 1, "{word}: {result:?}");
                    assert_eq!(result.items[0].excerpt, word);
                    break;
                }
                assert!(Instant::now() < deadline, "{result:?}");
                tokio::task::yield_now().await;
            }
        }
    }

    #[test]
    fn bundled_std_keeps_passages_together_and_relaxed_hits_last() {
        let hit = |name: &str, line, relaxed| Match {
            page: name.into(),
            pos: 0,
            line,
            heading: None,
            excerpt: String::new(),
            highlights: vec![],
            relaxed,
            name_only: false,
        };
        let local = QueryResult {
            items: vec![
                hit("A", 1, false),
                hit("A", 4, false),
                hit("B", 1, false),
                hit("C", 1, true),
            ],
            total: 3,
            partial: false,
            notice: None,
        };
        let bundled = QueryResult {
            items: vec![hit("D", 1, false), hit("E", 1, false), hit("F", 1, false)],
            total: 3,
            partial: true,
            notice: Some("Building".into()),
        };
        let result = merge(local, bundled, 5);
        assert_eq!(
            result
                .items
                .iter()
                .map(|m| (m.page.as_str(), m.line))
                .collect::<Vec<_>>(),
            [("A", 1), ("A", 4), ("D", 1), ("B", 1), ("E", 1), ("F", 1)]
        );
        assert_eq!(result.total, 6);
        assert!(result.partial);
        assert_eq!(result.notice.as_deref(), Some("Building"));
    }

    #[test]
    fn bundled_std_notices_same_length_edits_and_restricts_reads() {
        let base = Arc::new(MemorySpacePrimitives::new());
        let path = "Library/Std/Example.md";
        let original = base.write_file(path, b"fern", None).unwrap();
        base.write_file("Library/Other.md", b"fern", None).unwrap();
        let view = StdView {
            base: SpaceSearchView::new(base.clone(), GitignoreMatcher::default()),
            paths: RwLock::default(),
        };
        let before = view.list_meta().unwrap();
        assert_eq!(before.len(), 1);
        base.write_file(path, b"mint", Some(&original)).unwrap();
        assert_ne!(before, view.list_meta().unwrap());
        assert!(view.read("Library/Other.md").is_none());
    }
}
