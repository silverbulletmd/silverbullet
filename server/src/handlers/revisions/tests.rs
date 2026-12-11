use crate::test_support::test_state;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use silverbullet_server_common::RevisionsMode;
use std::sync::Arc;
use tower::ServiceExt;

fn history_state(dir: &tempfile::TempDir) -> crate::ServerState {
    let mut state = test_state();
    let store = crate::revisions::RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
    std::fs::write(dir.path().join("note.md"), b"v1").unwrap();
    store
        .commit_batch("alice", "alice@x", "add note", &["note.md".into()])
        .unwrap();
    std::fs::write(dir.path().join("note.md"), b"v2").unwrap();
    store
        .commit_batch("bob", "bob@x", "edit note", &["note.md".into()])
        .unwrap();
    state.revisions = Some(crate::revisions::RevisionEngine::start(
        store,
        None,
        crate::revisions::Timing::default(),
        None,
    ));
    state
}

async fn get_json(router: axum::Router, uri: &str) -> (StatusCode, serde_json::Value) {
    let resp = router
        .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null),
    )
}

#[tokio::test]
async fn conflict_endpoints_enforce_preconditions_and_download_exact_stage_bytes() {
    let (_remote, _seed, work) = crate::revisions::sync::tests::conflict_fixture(
        "Café.bin",
        Some(b"base\0"),
        b"local\0",
        b"remote\0",
    );
    let mut state = test_state();
    let store = crate::revisions::RevisionStore::open(work.path(), RevisionsMode::Managed).unwrap();
    state.revisions = Some(crate::revisions::RevisionEngine::start(
        store,
        None,
        crate::revisions::Timing::default(),
        None,
    ));
    let router = crate::build_router(Arc::new(state));
    let (status, listing) = get_json(router.clone(), "/.revisions/_conflicts").await;
    assert_eq!(status, StatusCode::OK);
    let conflict = &listing["conflicts"][0];
    let id = conflict["id"].as_str().unwrap();
    let generation = listing["generation"].as_str().unwrap();
    assert_eq!(conflict["path"], "Café.bin");
    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/.revisions/_conflicts/{id}/remote?generation={generation}"
                ))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()["content-disposition"],
        "attachment; filename=conflict-remote"
    );
    assert_eq!(
        axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap()
            .as_ref(),
        b"remote\0"
    );
    let request = |body: serde_json::Value| {
        Request::builder()
            .method("POST")
            .uri(format!("/.revisions/_conflicts/{id}"))
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    };
    let response = router
        .clone()
        .oneshot(request(
            serde_json::json!({"generation":generation,"action":"remote"}),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::PRECONDITION_REQUIRED);
    let response = router
        .clone()
        .oneshot(request(
            serde_json::json!({"generation":generation,"action":"remote","contentRevision":"old"}),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CONFLICT);
    assert_eq!(
        std::fs::read(work.path().join("Café.bin")).unwrap(),
        b"local\0"
    );
    let response = router.oneshot(request(serde_json::json!({"generation":generation,"action":"remote","contentRevision":conflict["contentRevision"]}))).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        std::fs::read(work.path().join("Café.bin")).unwrap(),
        b"remote\0"
    );
}

/// Writes everywhere except `Library`, for every caller.
struct LibraryLocked;
impl crate::auth::AccessPolicy for LibraryLocked {
    fn level_for(&self, _username: Option<&str>) -> crate::auth::AccessLevel {
        crate::auth::AccessLevel::Write
    }
    fn read_only_folders(&self, _username: Option<&str>) -> Vec<String> {
        vec!["Library".to_string()]
    }
}

#[tokio::test]
async fn resolving_a_conflict_in_a_locked_folder_is_refused() {
    let (_remote, _seed, work) = crate::revisions::sync::tests::conflict_fixture(
        "Library/a.md",
        Some(b"base\n"),
        b"local\n",
        b"remote\n",
    );
    let before = std::fs::read(work.path().join("Library/a.md")).unwrap();
    let mut state = test_state();
    state.access_policy = Arc::new(LibraryLocked);
    let store = crate::revisions::RevisionStore::open(work.path(), RevisionsMode::Managed).unwrap();
    state.revisions = Some(crate::revisions::RevisionEngine::start(
        store,
        None,
        crate::revisions::Timing::default(),
        None,
    ));
    let router = crate::build_router(Arc::new(state));
    let (status, listing) = get_json(router.clone(), "/.revisions/_conflicts").await;
    assert_eq!(status, StatusCode::OK);
    let conflict = &listing["conflicts"][0];
    assert_eq!(conflict["path"], "Library/a.md");
    let id = conflict["id"].as_str().unwrap();
    let body = serde_json::json!({
        "generation": listing["generation"],
        "action": "remote",
        "contentRevision": conflict["contentRevision"],
    });
    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/.revisions/_conflicts/{id}"))
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        std::fs::read(work.path().join("Library/a.md")).unwrap(),
        before
    );
    let (_, after) = get_json(router, "/.revisions/_conflicts").await;
    assert_eq!(after["conflicts"][0]["id"], conflict["id"]);
}

#[tokio::test]
async fn file_history_and_old_content_round_trip() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(history_state(&dir));
    let (status, json) = get_json(crate::build_router(state.clone()), "/.revisions/note.md").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["mode"], "managed");
    assert_eq!(json["revisions"].as_array().unwrap().len(), 2);
    let old_rev = json["revisions"][1]["rev"].as_str().unwrap().to_string();

    let resp = crate::build_router(state)
        .oneshot(
            Request::builder()
                .uri(format!("/.revisions/note.md?rev={old_rev}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers()
            .get("content-type")
            .unwrap()
            .to_str()
            .unwrap(),
        "text/markdown"
    );
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    assert_eq!(&bytes[..], b"v1");
}

#[tokio::test]
async fn rev_with_format_diff_returns_unified_diff_as_plain_text() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(history_state(&dir));
    let (status, json) = get_json(crate::build_router(state.clone()), "/.revisions/note.md").await;
    assert_eq!(status, StatusCode::OK);
    let latest_rev = json["revisions"][0]["rev"].as_str().unwrap().to_string();

    let resp = crate::build_router(state)
        .oneshot(
            Request::builder()
                .uri(format!("/.revisions/note.md?rev={latest_rev}&format=diff"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers()
            .get("content-type")
            .unwrap()
            .to_str()
            .unwrap(),
        "text/plain; charset=utf-8"
    );
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let body = String::from_utf8(bytes.to_vec()).unwrap();
    assert!(body.contains("@@"), "{body}");
}

#[tokio::test]
async fn format_diff_without_a_rev_is_the_uncommitted_change() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(history_state(&dir));
    std::fs::write(dir.path().join("note.md"), b"v3").unwrap();

    let resp = crate::build_router(state.clone())
        .oneshot(
            Request::builder()
                .uri("/.revisions/note.md?format=diff")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let body = String::from_utf8(bytes.to_vec()).unwrap();
    assert!(body.contains("+v3"), "{body}");

    std::fs::write(dir.path().join("note.md"), b"v2").unwrap();
    let resp = crate::build_router(state)
        .oneshot(
            Request::builder()
                .uri("/.revisions/note.md?format=diff")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn parent_flag_serves_the_version_before_a_deletion() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(history_state(&dir));
    std::fs::remove_file(dir.path().join("note.md")).unwrap();
    let store = state.revisions.clone().unwrap();
    let deletion = store
        .store()
        .commit_batch("carol", "carol@x", "remove note", &["note.md".into()])
        .unwrap()
        .unwrap();

    let router = crate::build_router(state.clone());
    let resp = router
        .oneshot(
            Request::builder()
                .uri(format!("/.revisions/note.md?rev={deletion}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);

    let resp = crate::build_router(state)
        .oneshot(
            Request::builder()
                .uri(format!("/.revisions/note.md?rev={deletion}&parent=1"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    assert_eq!(&bytes[..], b"v2");
}

#[tokio::test]
async fn space_log_lists_commits_with_files() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(history_state(&dir));
    let (status, json) = get_json(crate::build_router(state), "/.revisions/").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["commits"].as_array().unwrap().len(), 2);
    assert_eq!(json["commits"][0]["files"][0]["path"], "note.md");
    assert_eq!(json["commits"][0]["files"][0]["status"], "modified");
}

#[tokio::test]
async fn space_log_includes_sync_state() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(history_state(&dir));
    let (status, json) = get_json(crate::build_router(state), "/.revisions/").await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        json["sync"].is_null() || json["sync"].is_object(),
        "sync must be null-or-object: {json}"
    );
    assert_eq!(json["sync"]["state"], "idle");
}

async fn post_json(router: axum::Router, uri: &str) -> (StatusCode, serde_json::Value) {
    let resp = router
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(uri)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null),
    )
}

#[tokio::test]
async fn posting_to_the_log_snapshots_outstanding_changes() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(history_state(&dir));
    std::fs::write(dir.path().join("note.md"), b"v3").unwrap();

    let (status, json) = post_json(crate::build_router(state.clone()), "/.revisions/").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["committed"], true);

    let (_, log) = get_json(crate::build_router(state.clone()), "/.revisions/").await;
    assert_eq!(log["commits"].as_array().unwrap().len(), 3);

    let (status, json) = post_json(crate::build_router(state), "/.revisions/").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["committed"], false);
}

#[tokio::test]
async fn snapshotting_an_unmanaged_space_is_a_409() {
    let dir = tempfile::tempdir().unwrap();
    let mut state = test_state();
    std::process::Command::new("git")
        .args(["init", "-q"])
        .current_dir(dir.path())
        .output()
        .unwrap();
    let store =
        crate::revisions::RevisionStore::open(dir.path(), RevisionsMode::Unmanaged).unwrap();
    state.revisions = Some(crate::revisions::RevisionEngine::start(
        store,
        None,
        crate::revisions::Timing::default(),
        None,
    ));

    let (status, _) = post_json(crate::build_router(Arc::new(state)), "/.revisions/").await;

    assert_eq!(status, StatusCode::CONFLICT);
}

/// An upgrade onto a machine with no `git` leaves an Unmanaged space whose
/// reads cannot work. That is "no history here", not a server fault -- a
/// 500 would just fill the log on every panel open.
#[test]
fn a_missing_git_binary_reads_as_unavailable_not_a_server_error() {
    let resp = super::revisions_error("git is not installed".to_string());
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn snapshotting_a_disabled_space_reports_404() {
    let state = Arc::new(test_state()); // revisions: None
    let (status, json) = post_json(crate::build_router(state), "/.revisions/").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "revisions disabled");
}

#[tokio::test]
async fn disabled_space_reports_404() {
    let state = Arc::new(test_state()); // revisions: None
    let (status, json) = get_json(crate::build_router(state), "/.revisions/note.md").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "revisions disabled");
}

#[tokio::test]
async fn activity_returns_commits_and_top_files() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(history_state(&dir));
    let (status, json) = get_json(
        crate::build_router(state),
        "/.revisions/_activity?since=0&filesSince=0",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!json["commits"].as_array().unwrap().is_empty());
    assert!(json["topFiles"].is_array());
    assert!(json["authors"].is_array());
}

#[tokio::test]
async fn activity_on_disabled_space_reports_404() {
    let state = Arc::new(test_state());
    let (status, json) = get_json(crate::build_router(state), "/.revisions/_activity").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "revisions disabled");
}

#[tokio::test]
async fn unknown_or_invalid_rev_is_a_404_not_a_500() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(history_state(&dir));
    let (status, _) = get_json(
        crate::build_router(state.clone()),
        &format!("/.revisions/note.md?rev={}", "0".repeat(40)),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = get_json(crate::build_router(state), "/.revisions/note.md?rev=nothex").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn traversal_and_empty_segment_paths_are_rejected() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(history_state(&dir));
    for uri in ["/.revisions/docs/../x.md", "/.revisions/a//b.md"] {
        let (status, _) = get_json(crate::build_router(state.clone()), uri).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}");
    }
    let (status, _) = get_json(
        crate::build_router(state),
        &format!("/.revisions/docs/../x.md?rev={}", "a".repeat(40)),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn a_bad_range_end_is_a_400_not_a_500() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(history_state(&dir));
    let rev = "a".repeat(40);
    let resp = crate::build_router(state)
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/.revisions/note.md?rev={rev}&to=HEAD~3&format=diff"
                ))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn dormant_store_404_body_is_the_plain_read_error() {
    let dir = tempfile::tempdir().unwrap();
    let mut state = test_state();
    let store =
        crate::revisions::RevisionStore::open(dir.path(), RevisionsMode::Unmanaged).unwrap();
    state.revisions = Some(crate::revisions::RevisionEngine::start(
        store,
        None,
        crate::revisions::Timing::default(),
        None,
    ));
    let resp = crate::build_router(Arc::new(state))
        .oneshot(
            Request::builder()
                .uri("/.revisions/note.md")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let body = String::from_utf8(bytes.to_vec()).unwrap();
    assert!(body.contains("no repository"), "{body}");
    assert!(!body.contains("Could not write file"), "{body}");
}

fn feed_state(dir: &tempfile::TempDir, pages: &[&str]) -> crate::ServerState {
    let mut state = test_state();
    let store = crate::revisions::RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
    for page in pages {
        std::fs::write(dir.path().join(page), b"hello\n").unwrap();
        store
            .commit_batch("alice", "alice@x", "add", &[(*page).to_string()])
            .unwrap();
    }
    state.revisions = Some(crate::revisions::RevisionEngine::start(
        store,
        None,
        crate::revisions::Timing::default(),
        None,
    ));
    state
}

#[tokio::test]
async fn feed_lists_entries() {
    let dir = tempfile::tempdir().unwrap();
    let router = crate::build_router(Arc::new(feed_state(&dir, &["a.md"])));
    let (status, json) = get_json(router, "/.revisions/_feed").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["entries"][0]["path"], "a.md");
    assert_eq!(json["more"], false);
}

#[tokio::test]
async fn feed_is_404_without_revisions() {
    let router = crate::build_router(Arc::new(test_state()));
    let (status, json) = get_json(router, "/.revisions/_feed").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json["error"], "revisions disabled");
}

#[tokio::test]
async fn feed_rejects_a_bad_cursor() {
    let dir = tempfile::tempdir().unwrap();
    let router = crate::build_router(Arc::new(feed_state(&dir, &["a.md"])));
    let (status, _) = get_json(router, "/.revisions/_feed?cursor=nope").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

async fn get_text(router: axum::Router, uri: &str) -> (StatusCode, String) {
    let resp = router
        .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

#[tokio::test]
async fn a_range_diff_follows_a_rename_from_renamed_from() {
    let dir = tempfile::tempdir().unwrap();
    let store = crate::revisions::RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
    std::fs::create_dir_all(dir.path().join("Old")).unwrap();
    std::fs::write(dir.path().join("Old/a.md"), b"one\ntwo\nthree\n").unwrap();
    store
        .commit_batch("alice", "alice@x", "add", &["Old/a.md".into()])
        .unwrap();
    let repo = store.repo_root().unwrap();
    let before = crate::revisions::git::run(&repo, &["rev-parse", "HEAD"], &[])
        .unwrap()
        .trim()
        .to_string();
    std::fs::remove_file(dir.path().join("Old/a.md")).unwrap();
    std::fs::write(dir.path().join("b.md"), b"one\ntwo\nthree\nfour\n").unwrap();
    store
        .commit_batch(
            "bob",
            "bob@x",
            "rename",
            &["Old/a.md".into(), "b.md".into()],
        )
        .unwrap();
    let after = crate::revisions::git::run(&repo, &["rev-parse", "HEAD"], &[])
        .unwrap()
        .trim()
        .to_string();
    let mut state = test_state();
    state.revisions = Some(crate::revisions::RevisionEngine::start(
        store,
        None,
        crate::revisions::Timing::default(),
        None,
    ));
    let router = crate::build_router(Arc::new(state));
    // Without it, the new path's diff is the whole page as added.
    let (status, plain) = get_text(
        router.clone(),
        &format!("/.revisions/b.md?rev={before}&to={after}"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(plain.contains("+one"), "{plain}");
    let (status, diff) = get_text(
        router.clone(),
        &format!("/.revisions/b.md?rev={before}&to={after}&renamedFrom=Old%2Fa.md"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(diff.contains("rename from Old/a.md"), "{diff}");
    assert!(diff.contains("+four"), "{diff}");
    assert!(!diff.contains("+one"), "{diff}");
    let (status, _) = get_text(
        router,
        &format!("/.revisions/b.md?rev={before}&to={after}&renamedFrom=..%2Fx.md"),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}
