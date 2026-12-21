use super::*;

/// One request through `router`; the body is parsed as JSON (`Null` if it isn't).
async fn request(
    router: axum::Router,
    method: &str,
    path: &str,
    body: &str,
    headers: &[(&str, String)],
) -> (StatusCode, serde_json::Value) {
    use tower::ServiceExt;
    let mut req = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    for (name, value) in headers {
        req = req.header(*name, value.as_str());
    }
    let res = router
        .oneshot(req.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = res.status();
    let bytes = axum::body::to_bytes(res.into_body(), 1 << 22)
        .await
        .unwrap();
    let json = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
    (status, json)
}

/// Waits up to 10 s for the space's first index build.
async fn wait_ready(state: &ServerState) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !state.search.status().ready {
        assert!(
            std::time::Instant::now() < deadline,
            "the index never became ready: {:?}",
            state.search.status()
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

const PUBLIC: &str = "Search isn't available to public visitors";

/// A signed-in or trusted caller: every mode the index has, Fern found,
/// Regex refused as invalid, related unsupported (400, not a refusal).
fn assert_searches(results: &[(&str, StatusCode, serde_json::Value)]) {
    for (i, (path, status, body)) in results.iter().enumerate() {
        assert_ne!(body["message"], PUBLIC, "{path}: {body}");
        match (i, *path) {
            (_, "/.search/status") => {
                assert_eq!(body["backend"], "fulltext", "{body}");
                assert_eq!(
                    body["capabilities"]["modes"],
                    serde_json::json!(["words", "phrase"])
                );
            }
            (3, _) => assert_eq!(body["error"], "invalid", "regex: {body}"),
            (_, "/.search/query") => {
                assert_eq!(*status, StatusCode::OK, "{body}");
                assert_eq!(body["items"][0]["page"], "Fern", "{body}");
            }
            _ => assert_eq!(body["error"], "unsupported", "{path}: {body}"),
        }
    }
}

/// A public visitor: Words and Phrase find Fern, status lists only them,
/// and related is refused before admission (Regex is not a mode: invalid).
fn assert_public_searches(results: &[(&str, StatusCode, serde_json::Value)]) {
    for (i, (path, status, body)) in results.iter().enumerate() {
        match (i, *path) {
            (_, "/.search/status") => {
                assert_eq!(*status, StatusCode::OK);
                assert_eq!(body["backend"], "fulltext", "{body}");
                assert_eq!(body["reason"], serde_json::Value::Null, "{body}");
                assert_eq!(
                    body["capabilities"],
                    serde_json::json!({"modes": ["words", "phrase"], "related": false})
                );
            }
            (1 | 2, _) => {
                assert_eq!(*status, StatusCode::OK, "{i}: {body}");
                assert_eq!(body["items"][0]["page"], "Fern", "{i}: {body}");
            }
            (3, _) => {
                assert_eq!(*status, StatusCode::BAD_REQUEST, "{body}");
                assert_eq!(body["error"], "invalid", "regex: {body}");
            }
            _ => {
                assert_eq!(*status, StatusCode::NOT_FOUND, "{i} {path}: {body}");
                assert_eq!(
                    *body,
                    serde_json::json!({"error": "unavailable", "message": PUBLIC}),
                    "{i} {path}"
                );
            }
        }
    }
}

#[tokio::test]
async fn published_multi_user_spaces_search_for_anonymous_visitors() {
    for access in [SpaceAccess::Write, SpaceAccess::Read] {
        let (dir, state) = state_with_access(access);
        std::fs::write(dir.path().join("space/Fern.md"), "fern fronds\n").unwrap();
        let state = Arc::new(state);
        // Found through the watcher: the file came after the instance.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let mut results = vec![];
        for (path, body) in [
            ("/.search/status", ""),
            ("/.search/query", r#"{"query":"fern"}"#),
            (
                "/.search/query",
                r#"{"query":"fern fronds","mode":"phrase"}"#,
            ),
            ("/.search/query", r#"{"query":"fern","mode":"regex"}"#),
            ("/.search/related", r#"{"page":"Fern"}"#),
        ] {
            let method = if body.is_empty() { "GET" } else { "POST" };
            let result = loop {
                let router = crate::build_router(state.clone());
                let (status, json) = request(router, method, path, body, &[]).await;
                let found = path != "/.search/query"
                    || json["items"][0]["page"] == "Fern"
                    || status != StatusCode::OK;
                if found || std::time::Instant::now() >= deadline {
                    break (path, status, json);
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            };
            results.push(result);
        }
        if access == SpaceAccess::Write {
            // An anonymous writer isn't a public visitor.
            assert_searches(&results);
        } else {
            assert_public_searches(&results);
        }
    }
}

#[tokio::test]
async fn a_page_written_after_boot_is_found_within_two_seconds() {
    crate::watcher::native_watcher_for_this_test();
    let (dir, state) = state_with_access(SpaceAccess::Write);
    let state = Arc::new(state);
    assert!(state.fs_events.is_some(), "the test needs the real watcher");
    wait_ready(&state).await;
    std::fs::write(dir.path().join("space/Bracken.md"), "bracken uncurls\n").unwrap();
    let started = std::time::Instant::now();
    loop {
        let router = crate::build_router(state.clone());
        let (status, body) = request(
            router,
            "POST",
            "/.search/query",
            r#"{"query":"bracken"}"#,
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        if body["items"][0]["page"] == "Bracken" {
            break;
        }
        assert!(
            started.elapsed() < std::time::Duration::from_secs(2),
            "not found after 2 s: {body}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

/// The data root as a multi-user space's folder: the index lives under
/// `search/indexes/<id>/<SCHEMA_DIR>/` and the space never shows it
/// (Review Focus 3).
#[tokio::test]
async fn multi_user_indexes_live_under_the_data_root_hidden_from_a_root_folder_space() {
    let dir = tempfile::tempdir().unwrap();
    let mut deps = test_deps(dir.path());
    deps.search = crate::search::SpaceSearch::in_root(crate::search::search_root(dir.path()));
    let store = crate::multi::users::UserStore::create_empty(dir.path()).unwrap();
    store
        .create_user("admin", "adminpw1", true, Profile::default())
        .unwrap();
    let authenticator = Arc::new(Authenticator::from_secret_bytes(vec![8; 32], "v1".into()));
    deps.auth = InstanceAuth::accounts(
        store.clone(),
        authenticator.clone(),
        SessionPolicy::default(),
    );
    std::fs::write(dir.path().join("Fern.md"), "fern fronds\n").unwrap();
    let cfg = space_users_model(
        Binding::Prefix { prefix: "/".into() },
        SpaceAccess::None,
        Default::default(),
        dir.path().to_str().unwrap(),
    );
    crate::watcher::native_watcher_for_this_test();
    let state = Arc::new(try_build_state("root", &cfg, "", &deps).unwrap());
    crate::test_support::wait_for_native_watcher(&state.fs_guard).await;
    // What `/.events` clients, the listing cache and the index's forwarder see.
    let mut events = state.fs_events.as_ref().unwrap().subscribe();
    std::fs::create_dir_all(dir.path().join("git-keys")).unwrap();
    std::fs::write(dir.path().join("git-keys/sample"), "private state").unwrap();
    wait_ready(&state).await;

    let index = dir
        .path()
        .join("search/indexes/root")
        .join(silverbullet_server_search::fulltext::SCHEMA_DIR);
    assert!(index.join("meta.json").is_file(), "{}", index.display());
    #[cfg(unix)]
    for d in ["search", "search/indexes", "search/indexes/root"] {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(dir.path().join(d))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o700, "{d}");
    }

    let version = store.credential_version("admin").unwrap();
    let jwt = authenticator
        .issue_jwt_with_version("admin", version, 3600)
        .unwrap();
    let headers = [
        ("host", "localhost".to_string()),
        ("cookie", format!("auth_localhost={jwt}")),
        ("sec-fetch-site", "same-origin".to_string()),
    ];
    let router = || crate::build_router(state.clone());
    let (status, listing) = request(router(), "GET", "/.fs", "", &headers).await;
    assert_eq!(status, StatusCode::OK, "{listing}");
    let names: Vec<&str> = listing
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|file| file["name"].as_str())
        .collect();
    assert!(names.contains(&"Fern.md"), "{names:?}");
    assert!(
        names
            .iter()
            .all(|name| !name.to_ascii_lowercase().starts_with("search/")),
        "{names:?}"
    );
    let schema = silverbullet_server_search::fulltext::SCHEMA_DIR;
    for path in [
        format!("/.fs/search/indexes/root/{schema}/meta.json"),
        format!("/.fs/Search/indexes/root/{schema}/meta.json"),
    ] {
        let (status, _) = request(router(), "GET", &path, "", &headers).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
    }
    let (status, body) = request(
        router(),
        "POST",
        "/.search/query",
        r#"{"query":"fern"}"#,
        &headers,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["total"], 1, "{body}");
    assert_eq!(body["items"][0]["page"], "Fern");

    // An edit commits to the index again; only the edit is reported.
    std::fs::write(dir.path().join("Bracken.md"), "bracken uncurls\n").unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let (_, body) = request(
            router(),
            "POST",
            "/.search/query",
            r#"{"query":"bracken"}"#,
            &headers,
        )
        .await;
        if body["items"][0]["page"] == "Bracken" {
            break;
        }
        assert!(std::time::Instant::now() < deadline, "{body}");
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    // Let the commit's file events (if any leaked) reach the channel.
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    let mut seen = vec![];
    loop {
        match events.try_recv() {
            Ok(event) => seen.push((event.name, event.action)),
            Err(tokio::sync::broadcast::error::TryRecvError::Empty) => break,
            Err(error) => panic!("{error:?}"),
        }
    }
    assert!(
        seen.iter().any(|(name, _)| name == "Bracken.md"),
        "the watcher reports the edit: {seen:?}"
    );
    for (name, action) in &seen {
        assert!(
            name.ends_with(".md") && *action != crate::FsAction::Resync,
            "only page events, no rescans: {seen:?}"
        );
    }
}

#[tokio::test]
async fn default_search_leaves_out_bundled_fallback_files() {
    let dir = tempfile::tempdir().unwrap();
    let mut deps = test_deps(dir.path());
    deps.assets.base_fs = Box::new(|| {
        let bundled = MemorySpacePrimitives::new();
        bundled
            .write_file("Library/Std/Fern Guide.md", b"fern lore\n", None)
            .unwrap();
        Box::new(bundled)
    });
    let folder = dir.path().join("space");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("Fern.md"), "fern fronds\n").unwrap();
    let mut cfg = space(
        Binding::Prefix { prefix: "/".into() },
        folder.to_str().unwrap(),
    );
    cfg.access = Some(SpaceAccess::Write);
    let state = Arc::new(try_build_state("own", &cfg, "", &deps).unwrap());
    wait_ready(&state).await;
    let router = || crate::build_router(state.clone());
    let (status, _) = request(router(), "GET", "/.fs/Library/Std/Fern%20Guide.md", "", &[]).await;
    assert_eq!(status, StatusCode::OK, "the fallback layer is served");
    let (status, body) = request(
        router(),
        "POST",
        "/.search/query",
        r#"{"query":"fern"}"#,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["total"], 1, "{body}");
    assert_eq!(body["items"][0]["page"], "Fern");
}

#[tokio::test]
async fn bundled_std_only_joins_explicit_library_search() {
    let dir = tempfile::tempdir().unwrap();
    let mut deps = test_deps(dir.path());
    deps.assets.base_fs = Box::new(|| {
        let base = MemorySpacePrimitives::new();
        for path in [
            "Library/Std/Plants.md",
            "Library/Std/Hidden.md",
            "Library/Repository/Other.md",
            "Extras.md",
        ] {
            base.write_file(path, b"orchid garden", None).unwrap();
        }
        Box::new(base)
    });
    let folder = dir.path().join("notes");
    std::fs::create_dir_all(folder.join("Library")).unwrap();
    std::fs::write(folder.join("Library/Mine.md"), "orchid garden").unwrap();
    let mut cfg = space(
        Binding::Prefix { prefix: "".into() },
        folder.to_str().unwrap(),
    );
    cfg.access = Some(SpaceAccess::Write);
    cfg.space_ignore = "Library/Std/Hidden.md".into();
    let state = Arc::new(try_build_state("notes", &cfg, "", &deps).unwrap());
    wait_ready(&state).await;
    let router = crate::build_router(state.clone());
    let ask = |body: &'static str| request(router.clone(), "POST", "/.search/query", body, &[]);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let result = loop {
        let (status, body) = ask(r#"{"query":"orchid","scope":"library","limit":1}"#).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        if body["partial"] != true {
            break body;
        }
        assert!(std::time::Instant::now() < deadline, "{body}");
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    };
    assert_eq!(result["total"], 2, "{result}");
    assert_eq!(result["items"][0]["page"], "Library/Mine");
    assert_eq!(result["items"].as_array().unwrap().len(), 1);
    assert_eq!(state.search.pages(), Some(1));
    for (body, count) in [
        (r#"{"query":"orchid"}"#, 1),
        (r#"{"query":"orchid","scope":"all"}"#, 1),
        (r#"{"query":"orchid","scope":"pages"}"#, 0),
        (r#"{"query":"orchid","scope":"meta"}"#, 2),
        (
            r#"{"query":"orchid","scope":"library","exclude":["Library/Std/Plants"]}"#,
            1,
        ),
        (r#"{"query":"orchid","include":["Library/Std/Plants"]}"#, 0),
    ] {
        let (_, result) = ask(body).await;
        assert_eq!(result["total"], count, "{body}: {result}");
    }
    let (_, result) = ask(
        r#"{"query":"orchid garden","mode":"phrase","scope":"library","include":["Library/Std/Plants"]}"#,
    ).await;
    assert_eq!(result["items"][0]["page"], "Library/Std/Plants", "{result}");
    assert_eq!(result["items"][0]["line"], 1);
}
