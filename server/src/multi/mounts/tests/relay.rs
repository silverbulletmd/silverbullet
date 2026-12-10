//! Source edits reach a host's served events and search index, and never
//! its revision repository. Native watchers, so multi-thread runtimes.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{Request, StatusCode};
use tokio::sync::broadcast;
use tower::ServiceExt;

use super::storage::{create, mount};
use crate::multi::config::{Binding, MultiConfig, SpaceConfig};
use crate::multi::instance::SpaceInstance;
use crate::multi::manager::{tests::deps, MultiManager};
use crate::watcher::{FsAction, FsEvent};

const WITHIN: Duration = Duration::from_secs(5);

fn folder(root: &Path, id: &str) -> PathBuf {
    root.join("spaces").join(id)
}

/// Writes `body` at `path` in a folder, behind the server's back.
fn write(folder: &Path, path: &str, body: &str) {
    let file = folder.join(path);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, body).unwrap();
}

/// A receiver on the host's served events.
fn served(host: &SpaceInstance) -> broadcast::Receiver<FsEvent> {
    host.mounts
        .as_ref()
        .expect("host has mounts")
        .served_events()
        .subscribe()
}

/// Makes an edit with `edit` and waits for the host to serve a change for
/// `path`; returns the names of every event served meanwhile. A watcher
/// `Resync` (its startup, or native registration after polling) may absorb
/// the edit, so each one is answered with the edit again. Panics when no
/// change came within [`WITHIN`] of the last edit.
async fn served_change(
    rx: &mut broadcast::Receiver<FsEvent>,
    path: &str,
    mut edit: impl FnMut(),
) -> Vec<FsEvent> {
    let mut seen = Vec::new();
    edit();
    let mut deadline = Instant::now() + WITHIN;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        match tokio::time::timeout(left, rx.recv()).await {
            Ok(Ok(event)) if event.name == path && event.action == FsAction::Change => return seen,
            Ok(Ok(event)) if event.action == FsAction::Resync => {
                edit();
                deadline = Instant::now() + WITHIN;
            }
            Ok(Ok(event)) => seen.push(event),
            Ok(Err(broadcast::error::RecvError::Lagged(_))) => {}
            Ok(Err(e)) => panic!("served events ended waiting for {path}: {e}"),
            Err(_) => panic!("no change event for {path} within {WITHIN:?}"),
        }
    }
}

/// Every event served until `quiet` passes without one.
async fn events_until_quiet(
    rx: &mut broadcast::Receiver<FsEvent>,
    quiet: Duration,
) -> Vec<FsEvent> {
    let mut events = Vec::new();
    while let Ok(Ok(event)) = tokio::time::timeout(quiet, rx.recv()).await {
        events.push(event);
    }
    events
}

/// Writes `body` at `path` through the space's own router, as a client does.
async fn put(inst: &SpaceInstance, path: &str, body: &str) {
    let res = inst
        .router
        .clone()
        .unwrap()
        .oneshot(
            Request::builder()
                .method("PUT")
                .header("X-Sync-Mode", "true")
                .uri(format!("/.fs/{path}"))
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK, "PUT {path} in {}", inst.id);
}

/// Polls the space's search until `word` finds `page`; panics after [`WITHIN`].
async fn search_finds(inst: &SpaceInstance, word: &str, page: &str) {
    let router = inst.router.clone().unwrap();
    let deadline = Instant::now() + WITHIN;
    loop {
        let res = router
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/.search/query")
                    .header("content-type", "application/json")
                    .body(Body::from(serde_json::json!({ "query": word }).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = res.status();
        let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap_or_default();
        let found = status == StatusCode::OK
            && body["items"]
                .as_array()
                .is_some_and(|items| items.iter().any(|i| i["page"] == page));
        if found {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "{word} never found {page}: {status} {body}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Waits for the host to serve a resync, which has clients and search
/// start over (dropping what is gone); panics after [`WITHIN`]. Returns the
/// changes served before it.
async fn served_resync(rx: &mut broadcast::Receiver<FsEvent>) -> Vec<FsEvent> {
    let mut changes = Vec::new();
    let deadline = Instant::now() + WITHIN;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        match tokio::time::timeout(left, rx.recv()).await {
            Ok(Ok(event)) if event.action == FsAction::Resync => return changes,
            Ok(Ok(event)) => changes.push(event),
            Ok(Err(broadcast::error::RecvError::Lagged(_))) => return changes,
            Ok(Err(e)) => panic!("served events ended: {e}"),
            Err(_) => panic!("no resync within {WITHIN:?}; served {changes:?}"),
        }
    }
}

/// An unwatched manager with "Team Library" (`lib`) and "Design" (host),
/// which mounts `lib`'s `Shared/`; the host's search has indexed
/// `lib`'s Shared/Plan.md ("roadmap").
async fn unwatched_with_plan() -> (
    tempfile::TempDir,
    Arc<MultiManager>,
    Arc<SpaceInstance>,
    Arc<SpaceInstance>,
) {
    let dir = tempfile::tempdir().unwrap();
    let m =
        MultiManager::boot(dir.path().to_path_buf(), deps(dir.path()), BTreeSet::new()).unwrap();
    let lib = m
        .instance(&create(&m, "Team Library", "/lib", vec![]))
        .unwrap();
    let host_id = create(&m, "Design", "/design", vec![mount(&lib.id, "Shared/")]);
    let host = m.instance(&host_id).unwrap();
    put(&lib, "Shared/Plan.md", "quarterly roadmap\n").await;
    search_finds(&host, "roadmap", "Shared/Plan").await;
    (dir, m, lib, host)
}

/// A watched manager with "Team Library" (`lib`) and "Design" (host), which
/// mounts `lib`'s `Shared/`.
fn watched() -> (tempfile::TempDir, Arc<MultiManager>, String, String) {
    crate::watcher::native_watcher_for_this_test();
    let dir = tempfile::tempdir().unwrap();
    let m =
        MultiManager::boot(dir.path().to_path_buf(), deps(dir.path()), BTreeSet::new()).unwrap();
    let lib = create(&m, "Team Library", "/lib", vec![]);
    let host = create(&m, "Design", "/design", vec![mount(&lib, "Shared/")]);
    (dir, m, lib, host)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_source_edit_reaches_the_hosts_events_and_search() {
    let (dir, m, lib, host) = watched();
    let host = m.instance(&host).unwrap();
    let mut rx = served(&host);
    let lib_folder = folder(dir.path(), &lib);

    served_change(&mut rx, "Shared/Widgets.md", || {
        write(
            &lib_folder,
            "Shared/Widgets.md",
            "# Widgets\nsprockets and cogs\n",
        )
    })
    .await;
    search_finds(&host, "sprockets", "Shared/Widgets").await;
}

/// Only the mounted folder's events are relayed: an edit elsewhere in the
/// source never reaches the host.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_source_edit_outside_the_mounted_folder_is_not_relayed() {
    const WIDGETS: &str = "Library/Acme/Widgets.md";
    let (dir, m, lib, host_id) = watched();
    let host = m.instance(&host_id).unwrap();
    let mut rx = served(&host);

    // Gadgets, edited with Widgets, is relayed; Widgets never is.
    let lib_folder = folder(dir.path(), &lib);
    let mut events = served_change(&mut rx, "Shared/Gadgets.md", || {
        write(&lib_folder, WIDGETS, "source widgets");
        write(&lib_folder, "Shared/Gadgets.md", "source gadgets");
    })
    .await;
    events.extend(events_until_quiet(&mut rx, Duration::from_millis(500)).await);
    let relayed: Vec<_> = events.iter().filter(|e| e.name == WIDGETS).collect();
    assert!(relayed.is_empty(), "{relayed:?}");
}

/// Unwatched host and source: their write events stand in for watchers.
/// A page written through the source's own storage (as a write forwarded
/// from the host will be) and one written through the host both reach the
/// host's search.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unwatched_writes_reach_the_hosts_search() {
    let dir = tempfile::tempdir().unwrap();
    let m =
        MultiManager::boot(dir.path().to_path_buf(), deps(dir.path()), BTreeSet::new()).unwrap();
    let lib = m
        .instance(&create(&m, "Team Library", "/lib", vec![]))
        .unwrap();
    let host_id = create(&m, "Design", "/design", vec![mount(&lib.id, "Shared/")]);
    let host = m.instance(&host_id).unwrap();

    put(&lib, "Shared/Plan.md", "quarterly roadmap\n").await;
    search_finds(&host, "roadmap", "Shared/Plan").await;
    put(&host, "Notes/Mine.md", "moodboard sketches\n").await;
    search_finds(&host, "moodboard", "Notes/Mine").await;
}

/// The host is listed first, and its source can't even start at boot (its
/// folder is missing): the host's index is built without the source's pages.
/// Once the source runs, its relay sends what it contributes. Unwatched: a
/// watcher's own startup resync would rescan the host's index anyway.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_built_before_its_source_still_indexes_mounted_pages() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut host = SpaceConfig::test(
        "Design",
        Binding::Prefix {
            prefix: "/design".into(),
        },
    );
    host.mounts = vec![mount("lib", "Library/")];
    let lib = SpaceConfig::test(
        "Team Library",
        Binding::Prefix {
            prefix: "/lib".into(),
        },
    );
    write(&folder(root, "design"), "Brief.md", "moodboard\n");
    MultiConfig {
        spaces: [("design".to_string(), host), ("lib".to_string(), lib)]
            .into_iter()
            .collect(),
    }
    .save(&root.join("spaces.json"))
    .unwrap();
    let m = MultiManager::boot(root.to_path_buf(), deps(root), BTreeSet::new()).unwrap();
    let host = m.instance("design").unwrap();
    assert!(
        m.instance("lib").unwrap().source_view.is_none(),
        "lib errored"
    );
    // The host's index is built (without anything mounted).
    search_finds(&host, "moodboard", "Brief").await;

    write(
        &folder(root, "lib"),
        "Library/Acme/Widgets.md",
        "# Widgets\nsprockets and cogs\n",
    );
    let mut patch = serde_json::Map::new();
    patch.insert("description".into(), "Shared widgets".into());
    m.patch("lib", patch).unwrap();
    assert!(
        Arc::ptr_eq(&host, &m.instance("design").unwrap()),
        "host kept"
    );

    search_finds(&host, "sprockets", "Library/Acme/Widgets").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn relayed_events_leave_the_host_repo_alone() {
    crate::watcher::native_watcher_for_this_test();
    let dir = tempfile::tempdir().unwrap();
    let m =
        MultiManager::boot(dir.path().to_path_buf(), deps(dir.path()), BTreeSet::new()).unwrap();
    let lib = create(&m, "Team Library", "/lib", vec![]);
    let mut host_cfg = SpaceConfig::test(
        "Design",
        Binding::Prefix {
            prefix: "/design".into(),
        },
    );
    host_cfg.revisions = silverbullet_server_common::RevisionsMode::Managed;
    host_cfg.mounts = vec![mount(&lib, "Shared/")];
    super::ensure_source_folders(&m, &host_cfg.mounts);
    let host_id = m
        .create(
            host_cfg,
            silverbullet_server_common::starter_kits::PreparedStarter::None,
        )
        .unwrap()
        .0;
    let host_folder = folder(dir.path(), &host_id);
    // Committed before anything relays, then hidden by the mount.
    write(&host_folder, "Shared/Old.md", "hidden");
    let host = m.instance(&host_id).unwrap();
    let engine = host.revisions.clone().expect("managed revisions");
    engine.snapshot_now().unwrap();
    let mut rx = served(&host);

    let lib_folder = folder(dir.path(), &lib);
    served_change(&mut rx, "Shared/Plan.md", || {
        write(&lib_folder, "Shared/Plan.md", "plan")
    })
    .await;
    engine.commit_now();

    let log = crate::revisions::read::space_log(engine.store(), None, 50, None).unwrap();
    let after_old: Vec<_> = log
        .commits
        .iter()
        .flat_map(|c| &c.files)
        .filter(|f| {
            f.path.starts_with("Shared/") && !(f.path == "Shared/Old.md" && f.status == "added")
        })
        .collect();
    assert!(after_old.is_empty(), "{after_old:?}");
    assert!(
        !log.uncommitted
            .iter()
            .any(|f| f.path.starts_with("Shared/")),
        "{:?}",
        log.uncommitted
    );
    assert!(host_folder.join("Shared/Old.md").exists());
    assert!(!host_folder.join("Shared/Plan.md").exists());
}

/// A relay that falls behind its source loses events, deletes among them:
/// the host starts over (a resync, on which clients resync and search
/// reconciles), so a page deleted meanwhile doesn't linger.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_lagging_relay_resyncs_its_host() {
    let (_dir, _m, lib, host) = unwatched_with_plan().await;
    let mut rx = served(&host);
    // Deleted with no event of its own, then buried under more events than
    // the relay can hold (about a file the host never serves).
    lib.source_view
        .as_ref()
        .unwrap()
        .own_files()
        .delete_file("Shared/Plan.md")
        .unwrap();
    let events = lib.own_events.as_ref().unwrap();
    for _ in 0..5000 {
        let _ = events.send(FsEvent::change("CONFIG.md".to_string(), 1));
    }
    served_resync(&mut rx).await;
}

/// A source that stops serving (here: errored, its folder gone) resyncs its
/// host, which isn't rebuilt: one resync, not an event per page.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_source_that_stops_resyncs_its_host() {
    let (dir, m, lib, host) = unwatched_with_plan().await;
    let mut rx = served(&host);
    std::fs::remove_dir_all(folder(dir.path(), &lib.id)).unwrap();
    let mut patch = serde_json::Map::new();
    patch.insert("description".into(), "Moved away".into());
    m.patch(&lib.id, patch).unwrap();
    assert!(
        m.instance(&lib.id).unwrap().source_view.is_none(),
        "lib errored"
    );
    assert!(
        Arc::ptr_eq(&host, &m.instance(&host.id).unwrap()),
        "host kept"
    );
    let before = served_resync(&mut rx).await;
    assert!(before.is_empty(), "{before:?}");
}
