//! Server settings over the admin API: `server-config` (the runtime
//! toggle, validation, the server name) and `server-info`.

use super::*;

#[tokio::test]
async fn runtime_server_toggle_persists_and_preserves_other_settings() {
    let dir = tempfile::tempdir().unwrap();
    let (router, _manager, users) = admin_router(&dir);
    let cookie = session_cookie(&users, "admin");
    let response = authed(
        &router,
        "PUT",
        "/api/server-config",
        r#"{"runtimeApi":false}"#,
        &cookie,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body_json(response).await["runtimeApi"], false);
    let stored =
        crate::multi::server_config::ServerConfig::load(&dir.path().join("server.json")).unwrap();
    assert!(!stored.runtime_api);
    let response = authed(
        &router,
        "PUT",
        "/api/server-config",
        // What the dashboard's Server settings form sends
        r#"{"primaryUrl":"https://manager.example.test","serverName":"Notebook"}"#,
        &cookie,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body_json(response).await["runtimeApi"], false);
    let stored =
        crate::multi::server_config::ServerConfig::load(&dir.path().join("server.json")).unwrap();
    assert!(!stored.runtime_api);
    let response = authed(
        &router,
        "PUT",
        "/api/server-config",
        r#"{"runtimeApi":"yes"}"#,
        &cookie,
    )
    .await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn runtime_idle_timeout_persists_and_rejects_bad_values_without_saving() {
    let dir = tempfile::tempdir().unwrap();
    let (router, manager, users) = admin_router(&dir);
    let cookie = session_cookie(&users, "admin");
    assert_eq!(manager.runtime_idle_timeout(), 30);
    let response = authed(
        &router,
        "PUT",
        "/api/server-config",
        r#"{"runtimeIdleTimeout":5}"#,
        &cookie,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body_json(response).await["runtimeIdleTimeout"], 5);
    let stored =
        crate::multi::server_config::ServerConfig::load(&dir.path().join("server.json")).unwrap();
    assert_eq!(stored.runtime_idle_timeout, 5);
    for bad in [r#"-1"#, r#"1.5"#, r#""10""#, r#"10081"#] {
        let response = authed(
            &router,
            "PUT",
            "/api/server-config",
            &format!(r#"{{"serverName":"Changed","runtimeIdleTimeout":{bad}}}"#),
            &cookie,
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{bad}");
    }
    assert_eq!(manager.runtime_idle_timeout(), 5);
    assert_eq!(manager.server_name(), "SilverBullet", "nothing saved");
}

#[tokio::test]
async fn mcp_is_off_by_default_and_the_toggle_persists_and_round_trips() {
    let dir = tempfile::tempdir().unwrap();
    let (router, manager, users) = admin_router(&dir);
    let cookie = session_cookie(&users, "admin");
    assert!(!manager.mcp_enabled(), "a fresh config leaves MCP off");
    let response = authed(&router, "GET", "/api/server-config", "", &cookie).await;
    assert_eq!(body_json(response).await["mcp"], false);
    let response = authed(
        &router,
        "PUT",
        "/api/server-config",
        r#"{"mcp":true}"#,
        &cookie,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body = body_json(response).await;
    assert_eq!(body["mcp"], true);
    assert_eq!(body["runtimeApi"], true);
    assert!(manager.mcp_enabled());
    let stored =
        crate::multi::server_config::ServerConfig::load(&dir.path().join("server.json")).unwrap();
    assert!(stored.mcp);
    let response = authed(
        &router,
        "PUT",
        "/api/server-config",
        r#"{"serverName":"Notebook"}"#,
        &cookie,
    )
    .await;
    assert_eq!(body_json(response).await["mcp"], true);
    let response = authed(
        &router,
        "PUT",
        "/api/server-config",
        r#"{"mcp":"yes"}"#,
        &cookie,
    )
    .await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let response = authed(
        &router,
        "PUT",
        "/api/server-config",
        r#"{"mcp":false}"#,
        &cookie,
    )
    .await;
    assert_eq!(body_json(response).await["mcp"], false);
    assert!(!manager.mcp_enabled());
}

#[tokio::test]
async fn server_config_is_admin_gated_and_reports_validation_errors() {
    let dir = tempfile::tempdir().unwrap();
    let (router, manager, users) = admin_router(&dir);
    assert_eq!(
        send(&router, get("/api/server-config")).await.status(),
        StatusCode::UNAUTHORIZED
    );
    let cookie = session_cookie(&users, "admin");
    let response = authed(&router, "GET", "/api/server-config", "", &cookie).await;
    assert_eq!(
        body_json(response).await,
        json!({ "primaryUrl": null, "serverName": "SilverBullet", "runtimeApi": true, "runtimeIdleTimeout": 30, "mcp": false, "proxy": { "allowHosts": [] } })
    );
    let response = authed(
        &router,
        "PUT",
        "/api/server-config",
        r#"{"primaryUrl":"ftp://notes.example.test"}"#,
        &cookie,
    )
    .await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        body_json(response).await["errors"][0]["field"],
        "primaryUrl"
    );
    let response = authed(
        &router,
        "PUT",
        "/api/server-config",
        r#"{"primaryUrl":"https://Manager.Example.test/"}"#,
        &cookie,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        body_json(response).await["primaryUrl"],
        "https://manager.example.test"
    );
    assert_eq!(
        manager.primary_url().as_deref(),
        Some("https://manager.example.test")
    );
}

#[tokio::test]
async fn server_name_updates_preserve_primary_url_and_omitted_name() {
    let dir = tempfile::tempdir().unwrap();
    let (router, manager, users) = admin_router(&dir);
    let cookie = session_cookie(&users, "admin");
    manager
        .set_primary_url("https://manager.example.test")
        .unwrap();
    let response = authed(
        &router,
        "PUT",
        "/api/server-config",
        r#"{"serverName":"  Notebook Server  "}"#,
        &cookie,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        body_json(response).await,
        json!({"primaryUrl":"https://manager.example.test", "serverName":"Notebook Server", "runtimeApi":true, "runtimeIdleTimeout":30, "mcp":false, "proxy":{"allowHosts":[]}})
    );
    let response = authed(
        &router,
        "PUT",
        "/api/server-config",
        r#"{"primaryUrl":"https://other.example.test"}"#,
        &cookie,
    )
    .await;
    assert_eq!(body_json(response).await["serverName"], "Notebook Server");
    for value in [
        json!({"serverName":"  "}),
        json!({"serverName":null}),
        json!({"serverName":"x".repeat(101)}),
    ] {
        let response = authed(
            &router,
            "PUT",
            "/api/server-config",
            &value.to_string(),
            &cookie,
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            body_json(response).await["errors"][0]["field"],
            "serverName"
        );
    }
    assert_eq!(manager.server_name(), "Notebook Server");
}

#[tokio::test]
async fn server_info_reports_runtime_availability_and_is_admin_gated() {
    let dir = tempfile::tempdir().unwrap();
    let (router, _manager, users) =
        admin_router_with_runtime(&dir, crate::runtime::RuntimeAvailability::NoChrome);

    let resp = send(&router, get("/api/server-info")).await;
    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);

    let cookie = session_cookie(&users, "admin");
    let resp = authed(&router, "GET", "/api/server-info", "", &cookie).await;
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        body_json(resp).await,
        serde_json::json!({ "runtimeApi": { "status": "no_chrome" }, "runtimeApiEnabled": true, "chromeSandbox": null, "mcp": { "status": "available" }, "mcpEnabled": false, "primaryUrl": null, "searchModel": null, "updateCheck": { "update": null, "security": [] } }),
    );
}

fn router_with_state(
    dir: &tempfile::TempDir,
    with: impl FnOnce(AdminState) -> AdminState,
) -> (axum::Router, Arc<UserStore>) {
    let users = UserStore::create_empty(dir.path()).unwrap();
    users
        .create_user("admin", "adminpw1", true, Profile::default())
        .unwrap();
    let authenticator = test_authenticator();
    let manager = MultiManager::boot(
        dir.path().to_path_buf(),
        deps(dir.path(), users.clone(), authenticator.clone()),
        std::collections::BTreeSet::new(),
    )
    .unwrap();
    let state = Arc::new(with(AdminState::new(
        manager,
        users.clone(),
        authenticator,
        crate::runtime::RuntimeAvailability::Available,
    )));
    (
        axum::Router::new().nest("/api", build_admin_api_router(state, axum::Router::new())),
        users,
    )
}

#[tokio::test]
async fn server_info_reports_update_check_disabled() {
    let dir = tempfile::tempdir().unwrap();
    let (router, _manager, users) = admin_router(&dir);
    let cookie = session_cookie(&users, "admin");
    let resp = authed(&router, "GET", "/api/server-info", "", &cookie).await;
    assert_eq!(
        body_json(resp).await["updateCheck"],
        serde_json::json!({ "update": null, "security": [] })
    );
}

#[tokio::test]
async fn server_info_reports_stored_update() {
    let dir = tempfile::tempdir().unwrap();
    let state_dir = tempfile::tempdir().unwrap();
    std::fs::write(
        state_dir.path().join(crate::update_check::STATE_FILE),
        serde_json::json!({
            "version": "2.8.0-0-g4d5eac537-2026-11-02T07-41-34Z",
            "checkedAt": 1_700_000_000u64,
            "answer": {
                "update": { "version": "2.9.0", "url": "https://example.test/release", "title": "SilverBullet 2.9" },
                "security": [{ "id": "SB-1", "fixedIn": "2.8.1", "severity": "high", "summary": "Bad", "url": "https://example.test/SB-1" }]
            }
        })
        .to_string(),
    )
    .unwrap();
    let update_check = crate::update_check::UpdateCheck::load(
        state_dir.path(),
        "2.8.0-0-g4d5eac537-2026-11-02T07-41-34Z",
        "http://127.0.0.1:1/unused".into(),
        "binary".into(),
        "server".into(),
    );
    let (router, users) = router_with_state(&dir, |state| state.with_update_check(update_check));
    let cookie = session_cookie(&users, "admin");
    let resp = authed(&router, "GET", "/api/server-info", "", &cookie).await;
    let info = body_json(resp).await["updateCheck"].clone();
    assert_eq!(info["update"]["version"], "2.9.0");
    assert_eq!(info["security"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn server_info_reports_the_chrome_sandbox() {
    let dir = tempfile::tempdir().unwrap();
    let sandbox = Arc::new(std::sync::Mutex::new(None));
    let status = sandbox.clone();
    let (router, users) = router_with_state(&dir, |state| {
        state.with_chrome_sandbox(Arc::new(move || status.lock().unwrap().clone()))
    });
    let cookie = session_cookie(&users, "admin");
    let info = |router: axum::Router, cookie: String| async move {
        body_json(authed(&router, "GET", "/api/server-info", "", &cookie).await).await
    };
    assert_eq!(
        info(router.clone(), cookie.clone()).await["chromeSandbox"],
        serde_json::Value::Null
    );
    *sandbox.lock().unwrap() = Some(crate::runtime::ChromeSandbox::Unsandboxed {
        reason: "Chrome runs as root".into(),
    });
    assert_eq!(
        info(router, cookie).await["chromeSandbox"],
        serde_json::json!({ "status": "unsandboxed", "reason": "Chrome runs as root" })
    );
}

#[tokio::test]
async fn server_info_names_the_search_model() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("server.json"),
        r#"{"search":{"model":"multilingual-e5-small"}}"#,
    )
    .unwrap();
    let (router, _manager, users) = admin_router_on(
        &dir,
        crate::runtime::RuntimeAvailability::Available,
        SpaceSearch::in_root(crate::search::search_root(dir.path())),
    );
    let cookie = session_cookie(&users, "admin");
    let resp = authed(&router, "GET", "/api/server-info", "", &cookie).await;
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        body_json(resp).await["searchModel"],
        serde_json::json!({ "id": "multilingual-e5-small", "displayName": "Multilingual E5 Small" })
    );
}

#[tokio::test]
async fn a_rejected_field_saves_nothing_else_from_the_same_request() {
    let dir = tempfile::tempdir().unwrap();
    let (router, manager, users) = admin_router(&dir);
    let cookie = session_cookie(&users, "admin");
    let response = authed(
        &router,
        "PUT",
        "/api/server-config",
        r#"{"serverName":"Garden","runtimeIdleTimeout":5,"primaryUrl":"ftp://notes.example.test"}"#,
        &cookie,
    )
    .await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(manager.server_name(), "SilverBullet");
    assert_eq!(manager.runtime_idle_timeout(), 30);
    let stored =
        crate::multi::server_config::ServerConfig::load(&dir.path().join("server.json")).unwrap();
    assert_eq!(stored.server_name, "SilverBullet");
}

#[tokio::test]
async fn proxy_allow_hosts_persist_apply_live_and_reject_bad_entries() {
    let dir = tempfile::tempdir().unwrap();
    let (router, manager, users) = admin_router(&dir);
    let cookie = session_cookie(&users, "admin");
    let policy = silverbullet_server_common::egress::EgressPolicy::process();
    assert!(manager.proxy_allow_hosts().is_empty());

    let response = authed(
        &router,
        "PUT",
        "/api/server-config",
        r#"{"proxy":{"allowHosts":["Admin-Nas.test:8123","10.9.8.7","192.168.7.9/24"]}}"#,
        &cookie,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        body_json(response).await["proxy"]["allowHosts"],
        serde_json::json!(["admin-nas.test:8123", "10.9.8.7", "192.168.7.0/24"])
    );
    assert!(
        policy.allows("admin-nas.test:8123"),
        "applies without a restart"
    );
    assert!(policy.allows("192.168.7.50:80"), "a range applies too");
    let stored =
        crate::multi::server_config::ServerConfig::load(&dir.path().join("server.json")).unwrap();
    assert_eq!(
        stored.proxy.allow_hosts,
        ["admin-nas.test:8123", "10.9.8.7", "192.168.7.0/24"]
    );

    // A request that leaves `proxy` out keeps the list.
    let response = authed(
        &router,
        "PUT",
        "/api/server-config",
        r#"{"mcp":true}"#,
        &cookie,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(manager.proxy_allow_hosts().len(), 3);

    let response = authed(
        &router,
        "PUT",
        "/api/server-config",
        r#"{"proxy":{"allowHosts":[]}}"#,
        &cookie,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(!policy.allows("admin-nas.test:8123"));
}

fn policy_allows_loopback() -> bool {
    silverbullet_server_common::egress::EgressPolicy::process()
        .check("x.test", "127.0.0.1".parse().unwrap())
        .is_ok()
}

#[tokio::test]
async fn a_loopback_allow_host_without_a_port_is_rejected_with_the_fix() {
    let dir = tempfile::tempdir().unwrap();
    let (router, manager, users) = admin_router(&dir);
    let cookie = session_cookie(&users, "admin");
    for bare in [
        "localhost",
        "127.0.0.1",
        "[::1]",
        "app.localhost",
        "127.0.0.0/8",
    ] {
        let body = serde_json::json!({"proxy": {"allowHosts": [bare]}});
        let response = authed(
            &router,
            "PUT",
            "/api/server-config",
            &body.to_string(),
            &cookie,
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{bare}");
        let text = body_json(response).await.to_string();
        assert!(text.contains("proxy.allowHosts"), "{text}");
        assert!(text.contains("every local port"), "{text}");
        assert!(text.contains("localhost:11434"), "{text}");
    }
    assert!(!policy_allows_loopback(), "a refused range is not applied");
    assert!(manager.proxy_allow_hosts().is_empty(), "nothing saved");
    let response = authed(
        &router,
        "PUT",
        "/api/server-config",
        r#"{"proxy":{"allowHosts":["localhost:11434","nas.local"]}}"#,
        &cookie,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
}

#[tokio::test]
async fn invalid_allow_host_is_rejected() {
    let dir = tempfile::tempdir().unwrap();
    let (router, manager, users) = admin_router(&dir);
    let cookie = session_cookie(&users, "admin");
    for bad in ["http://x", "x/y", ""] {
        let body =
            serde_json::json!({"serverName": "Changed", "proxy": {"allowHosts": ["ok.test", bad]}});
        let response = authed(
            &router,
            "PUT",
            "/api/server-config",
            &body.to_string(),
            &cookie,
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{bad:?}");
        let text = body_json(response).await.to_string();
        assert!(text.contains("proxy.allowHosts"), "{text}");
        assert!(
            text.contains(&format!("{bad:?}").replace('"', "\\\"")) || text.contains(bad),
            "{text}"
        );
    }
    assert!(manager.proxy_allow_hosts().is_empty(), "nothing saved");
    assert_eq!(manager.server_name(), "SilverBullet");
    let response = authed(
        &router,
        "PUT",
        "/api/server-config",
        r#"{"proxy":{"allowHosts":"nas.test"}}"#,
        &cookie,
    )
    .await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn login_protection_updates_are_live_atomic_and_persistent() {
    let dir = tempfile::tempdir().unwrap();
    let (router, _manager, users) = admin_router(&dir);
    let cookie = session_cookie(&users, "admin");
    let path = "/api/login-protection";
    let timer = users.login_limits(Default::default());
    let update = |body: &'static str| authed(&router, "PUT", path, body, &cookie);
    let response =
        update(r#"{"changes":{"limit":1,"trustedProxies":["127.0.0.1"]},"confirmProxies":true}"#)
            .await;
    assert_eq!(response.status(), StatusCode::OK);
    let status = body_json(response).await;
    assert_eq!(status["values"]["ipLimit"], 3);
    let headers = axum::http::HeaderMap::new();
    timer.begin(None, &headers, "reader").unwrap().finish(false);
    assert!(timer.begin(None, &headers, "reader").is_err());
    let file = dir.path().join("server.json");
    let saved = std::fs::read(&file).unwrap();
    let json: serde_json::Value = serde_json::from_slice(&saved).unwrap();
    assert_eq!(
        json["loginProtection"],
        json!({"limit":1,"trustedProxies":["127.0.0.1"]})
    );
    for body in [
        r#"{"changes":{"limit":0}}"#,
        r#"{"changes":{"maxKeys":2}}"#,
        r#"{"changes":{"ipTime":1.5}}"#,
        r#"{"changes":{"enabled":"yes"}}"#,
        r#"{"changes":{"time":10,"trustedProxies":["192.0.2.1"]}}"#,
        r#"{"changes":{"trustedProxies":["invalid"]},"confirmProxies":true}"#,
        r#"{"changes":{"unknown":true}}"#,
    ] {
        assert_eq!(
            update(body).await.status(),
            StatusCode::BAD_REQUEST,
            "{body}"
        );
        assert_eq!(std::fs::read(&file).unwrap(), saved);
    }
    assert_eq!(
        update(r#"{"changes":{"maxConcurrent":2}}"#).await.status(),
        StatusCode::OK
    );
    assert!(timer.begin(None, &headers, "reader").is_err());
    let reset = body_json(update(r#"{"reset":true}"#).await).await;
    assert_eq!(reset["values"]["limit"], 10);
    assert!(timer.begin(None, &headers, "reader").is_err());
    let json: serde_json::Value = serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
    assert!(json.get("loginProtection").is_none());
}

#[tokio::test]
async fn login_protection_loads_saved_settings_at_boot() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("server.json"),
        r#"{"loginProtection":{"enabled":false,"limit":6}}"#,
    )
    .unwrap();
    let (router, _, users) = admin_router(&dir);
    let response = authed(
        &router,
        "GET",
        "/api/login-protection",
        "",
        &session_cookie(&users, "admin"),
    )
    .await;
    let values = &body_json(response).await["values"];
    assert_eq!(values["enabled"], false);
    assert_eq!(values["limit"], 6);
    assert_eq!(values["ipLimit"], 18);
}
