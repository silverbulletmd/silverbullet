//! The main listener's request dispatcher: `/.dashboard` is reserved, then Host
//! header, then longest prefix. Matched requests are forwarded to the space's
//! own (unchanged) Core router with the prefix stripped.

use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, Method, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Redirect, Response};
use axum::Router;
use tower::ServiceExt;

use crate::multi::instance::SpaceInstance;
use crate::multi::manager::MultiManager;

#[derive(Clone)]
struct MainState {
    manager: Arc<MultiManager>,
    /// Whether `/.dashboard` is mounted. The fallback only needs to know *if* the
    /// surface exists (to redirect `/` there), never to invoke it.
    dashboard_mounted: bool,
}

pub fn build_main_router(
    manager: Arc<MultiManager>,
    dashboard_router: Option<Router>,
    version: String,
) -> Router {
    // Serve before host/prefix resolution so hostname probes and Docker
    // health checks work regardless of space bindings. Only a per-boot UUID
    // is exposed across origins.
    let dashboard_mounted = dashboard_router.is_some();
    let instance_id = uuid::Uuid::new_v4().to_string();
    let body = serde_json::json!({ "instance": instance_id, "version": version }).to_string();
    let instance_handler = move || {
        let body = body.clone();
        async move {
            (
                [
                    (axum::http::header::CONTENT_TYPE, "application/json"),
                    (axum::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
                ],
                body,
            )
        }
    };
    let mut router = Router::new().route("/.instance", axum::routing::get(instance_handler));
    if let Some(dashboard) = dashboard_router {
        router = router.nest_service(crate::multi::dashboard::DASHBOARD_PREFIX, dashboard);
    }
    router
        .fallback(dispatch)
        .layer(middleware::from_fn_with_state(
            manager.clone(),
            dashboard_origin,
        ))
        .layer(middleware::from_fn_with_state(
            manager.clone(),
            runtime_origin,
        ))
        .with_state(MainState {
            manager,
            dashboard_mounted,
        })
}

async fn runtime_origin(
    State(manager): State<Arc<MultiManager>>,
    req: Request,
    next: Next,
) -> Response {
    let host = crate::auth::request_host(req.headers());
    let host = host
        .split(':')
        .next()
        .unwrap_or("")
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if !host.ends_with(".runtime.localhost") {
        return next.run(req).await;
    }
    let Some(instance) = manager.registry().current().resolve_runtime(&host) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let context = crate::auth::AuthContext {
        method: req.method(),
        path: req.uri().path(),
        query: req.uri().query(),
        headers: req.headers(),
    };
    if crate::auth::cookie_value(
        req.headers(),
        &crate::auth::headless_cookie_name(&instance.id),
    )
    .is_none()
        || !instance
            .runtime_authorizer
            .as_ref()
            .is_some_and(|auth| auth.is_authorized(&context))
        || context.path == "/.dashboard"
        || context.path.starts_with("/.dashboard/")
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    if let Some(path) = context.path.strip_prefix(&instance.prefix) {
        if path == "/.dashboard" || path.starts_with("/.dashboard/") {
            return StatusCode::FORBIDDEN.into_response();
        }
    }
    forward_to_space(&instance, &instance.prefix, req).await
}

fn primary_host_matches(primary: &str, headers: &HeaderMap) -> bool {
    let Ok(url) = reqwest::Url::parse(primary) else {
        return false;
    };
    let host = crate::auth::request_host(headers);
    if host.contains(['/', '\\', '@', '?', '#']) {
        return false;
    }
    reqwest::Url::parse(&format!("{}://{host}", url.scheme()))
        .is_ok_and(|request| request.origin() == url.origin())
}

fn same_origin_request(primary: Option<&str>, headers: &HeaderMap) -> bool {
    if let Some(site) = headers.get("sec-fetch-site") {
        if !matches!(site.to_str().ok(), Some("same-origin" | "none")) {
            return false;
        }
    }
    let expected = primary.map(str::to_owned).unwrap_or_else(|| {
        let scheme = if crate::auth::is_secure_request(headers) {
            "https"
        } else {
            "http"
        };
        format!("{scheme}://{}", crate::auth::request_host(headers))
    });
    for name in [header::ORIGIN, header::REFERER] {
        if let Some(value) = headers.get(name) {
            if value
                .to_str()
                .ok()
                .and_then(|value| reqwest::Url::parse(value).ok())
                .is_none_or(|url| url.origin().ascii_serialization() != expected)
            {
                return false;
            }
        }
    }
    true
}

pub(crate) fn dashboard_ui_path(path: &str) -> bool {
    let rest = path.strip_prefix("/.dashboard").unwrap_or("");
    if rest.is_empty() || rest == "/" || rest == "/index.html" {
        return true;
    }
    let parts: Vec<_> = rest.trim_start_matches('/').split('/').collect();
    if parts.iter().any(|part| {
        part.is_empty()
            || !part
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_' || c == b'.')
            || *part == "."
            || *part == ".."
    }) {
        return false;
    }
    !matches!(parts[0], "api" | "assets")
}

async fn dashboard_origin(
    State(manager): State<Arc<MultiManager>>,
    req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path();
    if path != "/.dashboard" && !path.starts_with("/.dashboard/") {
        return next.run(req).await;
    }
    let primary = manager.primary_url();
    let api = path.starts_with("/.dashboard/api/") || path == "/.dashboard/api";
    let mut response = if primary.as_deref().is_some_and(|origin| {
        !primary_host_matches(origin, req.headers())
            || origin.starts_with("https://") != crate::auth::is_secure_request(req.headers())
    }) {
        if req.method() == Method::GET && dashboard_ui_path(path) {
            Redirect::temporary(&format!("{}{path}", primary.as_deref().unwrap())).into_response()
        } else {
            (StatusCode::FORBIDDEN, "Use the primary server origin").into_response()
        }
    } else if (api || req.method() != Method::GET && req.method() != Method::HEAD)
        && (!same_origin_request(primary.as_deref(), req.headers())
            || primary.is_some() && req.headers().contains_key(header::AUTHORIZATION))
    {
        (
            StatusCode::FORBIDDEN,
            "Cross-origin dashboard request denied",
        )
            .into_response()
    } else {
        next.run(req).await
    };
    let headers = response.headers_mut();
    headers.insert(header::X_FRAME_OPTIONS, "DENY".parse().unwrap());
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        "frame-ancestors 'none'".parse().unwrap(),
    );
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    headers.insert(header::REFERRER_POLICY, "same-origin".parse().unwrap());
    headers.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    headers.remove(header::ACCESS_CONTROL_ALLOW_ORIGIN);
    headers.remove(header::ACCESS_CONTROL_ALLOW_CREDENTIALS);
    response
}

async fn dispatch(State(state): State<MainState>, mut req: Request) -> Response {
    req.extensions_mut()
        .insert(crate::handlers::bundle::ServerName(
            state.manager.server_name(),
        ));
    let table = state.manager.registry().current();
    let host = crate::auth::request_host(req.headers());
    let path = req.uri().path().to_string();
    if path.starts_with("/.spaces") {
        return Redirect::temporary(crate::multi::dashboard::DASHBOARD_PREFIX).into_response();
    }
    let Some((inst, prefix)) = table.resolve_main(&host, &path) else {
        if let Some(target) = table.resolve_former_migration_page(&host, &path) {
            return (StatusCode::FOUND, [(header::LOCATION, target)]).into_response();
        }
        if let Some(target) = table
            .resolve_former(&host, &path)
            .filter(|_| !server_wide_path(&path))
        {
            let target = match req.uri().query() {
                Some(q) => format!("{target}?{q}"),
                None => target,
            };
            return Redirect::permanent(&target).into_response();
        }
        if path == "/" {
            if state.dashboard_mounted && !table.claims_host(&host) {
                return Redirect::temporary(crate::multi::dashboard::DASHBOARD_PREFIX)
                    .into_response();
            }
            return (StatusCode::NOT_FOUND, "No space here").into_response();
        }
        return no_space_page(&path);
    };

    forward_to_space(&inst, &prefix, req).await
}

/// Server-wide surfaces that a former root prefix must never capture.
fn server_wide_path(path: &str) -> bool {
    [
        "/.dashboard",
        "/.instance",
        "/.setup",
        "/.mcp",
        "/.well-known",
        "/.auth",
    ]
    .iter()
    .any(|root| path == *root || path.starts_with(&format!("{root}/")))
}

/// The 404 for an address no space claims, in the Dashboard's look: its
/// stylesheet and logo come from the Dashboard's asset route.
///
/// `X-Space-Missing` tells a service worker whose space moved away that no
/// space is bound here anymore, unlike a 404 from a reverse proxy in front.
fn no_space_page(path: &str) -> Response {
    use crate::handlers::notice_page::{NoticeMessage, NoticePage};
    let dashboard = format!("{}/", crate::multi::dashboard::DASHBOARD_PREFIX);
    let mut response = NoticePage {
        assets: &format!("{dashboard}assets/"),
        title: "No space at this address",
        message: NoticeMessage::MissingSpace { path },
        action: Some(("Open the Dashboard", &dashboard)),
    }
    .into_response(StatusCode::NOT_FOUND);
    response
        .headers_mut()
        .insert("X-Space-Missing", "1".parse().unwrap());
    response
}

async fn forward_to_space(inst: &SpaceInstance, prefix: &str, req: Request) -> Response {
    let path = req.uri().path();
    if !prefix.is_empty() && path != prefix && !path.starts_with(&format!("{prefix}/")) {
        return StatusCode::NOT_FOUND.into_response();
    }
    // When the path exactly equals a non-empty prefix (no trailing slash),
    // redirect to `<prefix>/` so relative client URLs and the document base
    // resolve consistently. Preserve the query string across the redirect.
    if !prefix.is_empty() && path == prefix {
        let target = match req.uri().query() {
            Some(q) => format!("{prefix}/?{q}"),
            None => format!("{prefix}/"),
        };
        return Redirect::temporary(&target).into_response();
    }

    let Some(router) = inst.router.clone() else {
        // The reason can name host paths, so it stays in the log (written when
        // the instance was built) and out of the anonymous response.
        return (StatusCode::SERVICE_UNAVAILABLE, "Space unavailable").into_response();
    };

    let req = if prefix.is_empty() {
        req
    } else {
        strip_prefix(req, prefix)
    };
    match router.oneshot(req).await {
        Ok(resp) => resp,
        Err(never) => match never {},
    }
}

/// Rewrite the request URI with `prefix` removed from the path (query kept).
/// `/work` -> `/`, `/work/x?q=1` -> `/x?q=1`.
fn strip_prefix(mut req: Request, prefix: &str) -> Request<Body> {
    let uri = req.uri();
    let pq = uri.path_and_query().map(|pq| pq.as_str()).unwrap_or("/");
    let rest = &pq[prefix.len()..];
    let new = if rest.is_empty() {
        "/".to_string()
    } else if rest.starts_with('?') {
        format!("/{rest}")
    } else {
        rest.to_string()
    };
    if let Ok(new_uri) = new.parse::<Uri>() {
        *req.uri_mut() = new_uri;
    }
    req
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::Authenticator;
    use crate::multi::access::SessionPolicy;
    use crate::multi::config::{Binding, SpaceAccess, SpaceConfig};
    use crate::multi::instance::{AssetFactories, InstanceAuth, InstanceDeps};
    use crate::multi::manager::MultiManager;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use silverbullet_server_common::space::MemorySpacePrimitives;
    use silverbullet_server_common::starter_kits::PreparedStarter;
    use tower::ServiceExt;

    fn deps(root: &std::path::Path) -> InstanceDeps {
        InstanceDeps {
            root: Some(root.to_path_buf()),
            assets: AssetFactories {
                client_bundle: Box::new(|| Box::new(MemorySpacePrimitives::new())),
                base_fs: Box::new(|| Box::new(MemorySpacePrimitives::new())),
            },
            runtime_enabled: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            runtime_availability: crate::runtime::RuntimeAvailability::Available,
            runtime_idle_timeout: Default::default(),
            runtime: Arc::new(|_| None),
            metrics: None,
            auth: InstanceAuth::accounts(
                crate::multi::users::UserStore::create_empty(root).unwrap(),
                Arc::new(Authenticator::from_secret_bytes(vec![8; 32], "v1".into())),
                SessionPolicy::default(),
            ),
            version: "test".into(),
            main_port: 3000,
            disable_service_worker: true,
            shell_disabled: false,
            shutdown: None,
            search: crate::search::SpaceSearch::in_memory(),
            access_extension: std::sync::Arc::new(crate::multi::policy::MountsOn),
            mount_directory: Default::default(),
            runtime_provider: None,
        }
    }

    fn payload(name: &str, binding: Binding) -> SpaceConfig {
        SpaceConfig {
            access: Some(SpaceAccess::Write),
            ..SpaceConfig::test(name, binding)
        }
    }

    /// Multi-space server with a /work space, a host-bound space, and a dummy
    /// Dashboard router answering 299 (a sentinel status).
    fn setup(dir: &tempfile::TempDir) -> axum::Router {
        let m = MultiManager::boot(
            dir.path().to_path_buf(),
            deps(dir.path()),
            std::collections::BTreeSet::new(),
        )
        .unwrap();
        m.create(
            payload(
                "Work",
                Binding::Prefix {
                    prefix: "/work".into(),
                },
            ),
            PreparedStarter::None,
        )
        .unwrap();
        m.create(
            payload(
                "Hosted",
                Binding::Host {
                    host: "notes.example.com".into(),
                    prefix: String::new(),
                },
            ),
            PreparedStarter::None,
        )
        .unwrap();
        let dashboard = axum::Router::new()
            .fallback(|| async { (StatusCode::from_u16(299).unwrap(), "dashboard") });
        build_main_router(m, Some(dashboard), "test".to_string())
    }

    async fn get(router: &axum::Router, host: &str, uri: &str) -> axum::response::Response {
        router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(uri)
                    .header("host", host)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn an_errored_space_answers_anonymous_visitors_without_the_host_path() {
        let dir = tempfile::tempdir().unwrap();
        let m = MultiManager::boot(
            dir.path().to_path_buf(),
            deps(dir.path()),
            std::collections::BTreeSet::new(),
        )
        .unwrap();
        let cfg = payload(
            "Work",
            Binding::Prefix {
                prefix: "/work".into(),
            },
        );
        let id = m.create(cfg.clone(), PreparedStarter::None).unwrap().0;
        std::fs::remove_dir_all(dir.path().join("spaces").join(&id)).unwrap();
        m.update(&id, cfg).unwrap();
        let router = build_main_router(m, None, "test".to_string());

        let response = get(&router, "localhost", "/work/").await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body = String::from_utf8_lossy(&bytes);
        assert!(!body.contains(dir.path().to_str().unwrap()), "{body}");
        assert!(body.contains("Space unavailable"), "{body}");
    }

    #[tokio::test]
    async fn only_an_unclaimed_address_is_marked_as_missing_a_space() {
        let dir = tempfile::tempdir().unwrap();
        let router = setup(&dir);
        // A worker still registered at "/" after its space moved to "/work"
        let response = get(&router, "localhost", "/.ping").await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(response.headers().get("X-Space-Missing").unwrap(), "1");
        // A 404 from a bound space is that space's answer, not a missing space
        let response = get(&router, "localhost", "/work/.fs/Missing.md").await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert!(response.headers().get("X-Space-Missing").is_none());
    }

    #[tokio::test]
    async fn legacy_spaces_urls_redirect_to_dashboard_root() {
        let dir = tempfile::tempdir().unwrap();
        let router = setup(&dir);
        for uri in ["/.spaces", "/.spaces/users?tab=accounts", "/.spaces-old"] {
            let response = get(&router, "localhost", uri).await;
            assert_eq!(response.status(), StatusCode::TEMPORARY_REDIRECT, "{uri}");
            assert_eq!(response.headers()[header::LOCATION], "/.dashboard", "{uri}");
        }
    }

    fn former_router(
        dir: &tempfile::TempDir,
        former: &[&str],
        other: Option<&str>,
    ) -> axum::Router {
        let m =
            MultiManager::boot(dir.path().into(), deps(dir.path()), Default::default()).unwrap();
        let mut notes = payload(
            "Notes",
            Binding::Prefix {
                prefix: "/notes".into(),
            },
        );
        notes.former_prefixes = former.iter().map(|p| p.to_string()).collect();
        m.create(notes, PreparedStarter::None).unwrap();
        if let Some(prefix) = other {
            let binding = Binding::Prefix {
                prefix: prefix.into(),
            };
            m.create(payload("Other", binding), PreparedStarter::None)
                .unwrap();
        }
        let dashboard = Router::new().fallback(|| async { StatusCode::from_u16(299).unwrap() });
        build_main_router(m, Some(dashboard), "test".into())
    }

    async fn redirect_of(router: &axum::Router, uri: &str) -> (StatusCode, String) {
        let response = get(router, "localhost", uri).await;
        let location = response
            .headers()
            .get(header::LOCATION)
            .map(|v| v.to_str().unwrap().to_string())
            .unwrap_or_default();
        (response.status(), location)
    }

    #[tokio::test]
    async fn former_prefix_redirects_to_current() {
        let dir = tempfile::tempdir().unwrap();
        let router = former_router(&dir, &["/"], None);
        for (from, to) in [
            ("/Some%20Page?x=1", "/notes/Some%20Page?x=1"),
            ("/.fs/a.md", "/notes/.fs/a.md"),
            ("/", "/notes/"),
        ] {
            let (status, location) = redirect_of(&router, from).await;
            assert_eq!(status, StatusCode::PERMANENT_REDIRECT, "{from}");
            assert_eq!(location, to, "{from}");
        }
        for uri in [
            "/.setup/migrate/",
            "/.setup/migrate",
            "/.setup/migrate/api/status",
        ] {
            let (status, location) = redirect_of(&router, uri).await;
            assert_eq!(status, StatusCode::FOUND, "{uri}");
            assert_eq!(location, "/notes/", "{uri}");
        }
        for uri in [
            "/.dashboard/users",
            "/.instance",
            "/.setup/",
            "/.setup/migrated",
            "/.mcp",
            "/.well-known/oauth-protected-resource",
            "/.auth/login",
        ] {
            let (status, _) = redirect_of(&router, uri).await;
            assert_ne!(status, StatusCode::PERMANENT_REDIRECT, "{uri}");
        }
    }

    #[tokio::test]
    async fn former_prefix_never_shadows_a_space() {
        let dir = tempfile::tempdir().unwrap();
        let router = former_router(&dir, &["/", "/other"], Some("/other"));
        for uri in ["/other", "/other/page"] {
            let (status, location) = redirect_of(&router, uri).await;
            assert_ne!(status, StatusCode::PERMANENT_REDIRECT, "{uri}");
            assert!(!location.starts_with("/notes"), "{uri}: {location}");
        }
        let (status, location) = redirect_of(&router, "/page").await;
        assert_eq!(status, StatusCode::PERMANENT_REDIRECT);
        assert_eq!(location, "/notes/page");
    }

    #[tokio::test]
    async fn former_prefix_wiki() {
        let dir = tempfile::tempdir().unwrap();
        let router = former_router(&dir, &["wiki/"], None);
        let (status, location) = redirect_of(&router, "/wiki/x").await;
        assert_eq!(status, StatusCode::PERMANENT_REDIRECT);
        assert_eq!(location, "/notes/x");
        let (_, location) = redirect_of(&router, "/wiki").await;
        assert_eq!(location, "/notes");
        let (status, _) = redirect_of(&router, "/wikipedia").await;
        assert_ne!(status, StatusCode::PERMANENT_REDIRECT);
        for uri in ["/wiki/.setup/migrate/", "/wiki/.setup/migrate/api/status"] {
            let (status, location) = redirect_of(&router, uri).await;
            assert_eq!(status, StatusCode::FOUND, "{uri}");
            assert_eq!(location, "/notes/", "{uri}");
        }
        let (status, _) = redirect_of(&router, "/.setup/migrate/").await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn dashboard_urls_reach_the_dashboard_router() {
        let dir = tempfile::tempdir().unwrap();
        let router = setup(&dir);
        assert_eq!(
            get(&router, "localhost", "/.dashboard/users")
                .await
                .status(),
            StatusCode::from_u16(299).unwrap()
        );
    }

    #[tokio::test]
    async fn custom_host_prefixes_route_and_publish_only_their_scope() {
        let dir = tempfile::tempdir().unwrap();
        let m =
            MultiManager::boot(dir.path().into(), deps(dir.path()), Default::default()).unwrap();
        m.create(
            payload(
                "Default",
                Binding::Prefix {
                    prefix: "/default".into(),
                },
            ),
            PreparedStarter::None,
        )
        .unwrap();
        let work = m
            .create(
                payload(
                    "Work",
                    Binding::Host {
                        host: "Notes.Example.test.".into(),
                        prefix: "/work".into(),
                    },
                ),
                PreparedStarter::None,
            )
            .unwrap()
            .0;
        let r = build_main_router(
            m.clone(),
            Some(Router::new().fallback(|| async { StatusCode::IM_A_TEAPOT })),
            "test".into(),
        );
        let original = m.instance(&work).unwrap();
        m.create(
            payload(
                "Wiki",
                Binding::Host {
                    host: "notes.example.test".into(),
                    prefix: "/wiki".into(),
                },
            ),
            PreparedStarter::None,
        )
        .unwrap();
        assert!(Arc::ptr_eq(&original, &m.instance(&work).unwrap()));
        for (host, path, expected) in [
            (
                "NOTES.example.test.",
                "/work/.config",
                serde_json::json!(["/wiki", "/work"]),
            ),
            (
                "notes.example.test",
                "/wiki/.config",
                serde_json::json!(["/wiki", "/work"]),
            ),
            (
                "localhost",
                "/default/.config",
                serde_json::json!(["/default"]),
            ),
        ] {
            let response = get(&r, host, path).await;
            assert_eq!(response.status(), StatusCode::OK, "{host}{path}");
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let config: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(config["spacePrefixes"], expected);
        }
        for (host, path) in [
            ("notes.example.test", "/missing"),
            ("notes.example.test", "/default/.config"),
            ("localhost", "/work/.config"),
        ] {
            assert_eq!(get(&r, host, path).await.status(), StatusCode::NOT_FOUND);
        }
        assert_eq!(
            get(&r, "notes.example.test", "/.instance").await.status(),
            StatusCode::OK
        );
        assert_eq!(
            get(&r, "notes.example.test", "/.dashboard/api/test")
                .await
                .status(),
            StatusCode::IM_A_TEAPOT
        );
        let response = get(&r, "notes.example.test", "/work?a=1&b=2").await;
        assert_eq!(response.status(), StatusCode::TEMPORARY_REDIRECT);
        assert_eq!(response.headers()["location"], "/work/?a=1&b=2");
    }

    #[tokio::test]
    async fn custom_host_prefix_reaches_shell_manifest_and_login() {
        use silverbullet_server_common::SpacePrimitives;
        let dir = tempfile::tempdir().unwrap();
        let mut dependencies = deps(dir.path());
        dependencies.assets.client_bundle = Box::new(|| {
            let bundle = MemorySpacePrimitives::new();
            bundle
                .write_file(
                    ".client/index.html",
                    br#"<base href="{{ host_prefix | safe }}/">"#,
                    None,
                )
                .unwrap();
            Box::new(bundle)
        });
        let users = crate::multi::users::UserStore::create_empty(dir.path()).unwrap();
        users
            .create_user("keeper", "fixture-password", true, Default::default())
            .unwrap();
        let token = users.create_token("keeper", "fixture").unwrap();
        dependencies.auth = InstanceAuth::accounts(
            users,
            Arc::new(Authenticator::from_secret_bytes(vec![8; 32], "v1".into())),
            SessionPolicy::default(),
        );
        let m = MultiManager::boot(dir.path().into(), dependencies, Default::default()).unwrap();
        m.create(
            SpaceConfig {
                access: Some(SpaceAccess::None),
                ..payload(
                    "Work",
                    Binding::Host {
                        host: "notes.example.test".into(),
                        prefix: "/work".into(),
                    },
                )
            },
            PreparedStarter::None,
        )
        .unwrap();
        let r = build_main_router(m, None, "test".into());
        let response = get(&r, "notes.example.test", "/work/Welcome?filter=a%2Bb").await;
        assert_eq!(response.status(), StatusCode::FOUND);
        assert_eq!(
            response.headers()["location"],
            "/work/.auth?from=/work/Welcome%3Ffilter%3Da%252Bb"
        );
        let response = r
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/work/")
                    .header("host", "notes.example.test")
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(String::from_utf8_lossy(&bytes).contains(r#"<base href="/work/">"#));
        let response = r
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/work/.client/manifest.json")
                    .header("host", "notes.example.test")
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let manifest: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(manifest["scope"], "/work/");
        assert_eq!(manifest["start_url"], "/work/#boot");
        assert_eq!(manifest["icons"][0]["src"], "/work/.client/logo-dock.png");
    }

    #[tokio::test]
    async fn primary_origin_serves_prefix_spaces() {
        let dir = tempfile::tempdir().unwrap();
        let manager =
            MultiManager::boot(dir.path().into(), deps(dir.path()), Default::default()).unwrap();
        manager
            .create(
                payload(
                    "Notes",
                    Binding::Prefix {
                        prefix: "/notes".into(),
                    },
                ),
                PreparedStarter::None,
            )
            .unwrap();
        manager
            .set_primary_url("https://dashboard.example.test")
            .unwrap();
        let router = build_main_router(
            manager,
            Some(Router::new().fallback(|| async { "dashboard" })),
            "test".into(),
        );
        assert_eq!(
            get(&router, "dashboard.example.test", "/notes/.config")
                .await
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            get(&router, "dashboard.example.test", "/.dashboard")
                .await
                .status(),
            StatusCode::TEMPORARY_REDIRECT
        );
        assert_eq!(
            get(&router, "notes.example.test", "/.dashboard/api/session")
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
    }

    #[tokio::test]
    async fn primary_origin_isolates_dashboard_and_rejects_sibling_requests() {
        let dir = tempfile::tempdir().unwrap();
        let m =
            MultiManager::boot(dir.path().into(), deps(dir.path()), Default::default()).unwrap();
        m.set_primary_url("https://dashboard.example.test").unwrap();
        m.create(
            payload(
                "Notes",
                Binding::Host {
                    host: "notes.example.test".into(),
                    prefix: String::new(),
                },
            ),
            PreparedStarter::None,
        )
        .unwrap();
        let dashboard = Router::new().fallback(|| async { "dashboard secret" });
        let r = build_main_router(m, Some(dashboard), "test".into());
        assert_eq!(
            get(&r, "notes.example.test", "/.dashboard/api/session")
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        let response = get(
            &r,
            "notes.example.test",
            "/.dashboard/users?redirect=//evil.test",
        )
        .await;
        assert_eq!(
            response.headers()["location"],
            "https://dashboard.example.test/.dashboard/users"
        );
        assert_eq!(
            get(&r, "dashboard.example.test", "/.config").await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            get(&r, "unknown.example.test", "/.dashboard/api/session")
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        for (method, site, origin) in [
            ("GET", "same-site", "https://notes.example.test"),
            ("POST", "cross-site", "https://other.test"),
        ] {
            let response = r
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri("/.dashboard/api/session")
                        .header("host", "dashboard.example.test")
                        .header("x-forwarded-proto", "https")
                        .header("sec-fetch-site", site)
                        .header("origin", origin)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
            assert_eq!(response.headers()["x-frame-options"], "DENY");
            assert!(!response
                .headers()
                .contains_key("access-control-allow-origin"));
        }
        let response = r
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/.dashboard/api/session")
                    .header("host", "dashboard.example.test")
                    .header("x-forwarded-proto", "https")
                    .header("sec-fetch-site", "same-origin")
                    .header("origin", "https://dashboard.example.test")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn prefix_space_gets_stripped_path() {
        let dir = tempfile::tempdir().unwrap();
        let r = setup(&dir);
        assert_eq!(
            get(&r, "localhost", "/work/.config").await.status(),
            StatusCode::OK
        );
        assert_eq!(
            get(&r, "localhost", "/work/.config?x=1").await.status(),
            StatusCode::OK
        );
    }

    #[tokio::test]
    async fn bare_prefix_url_redirects_to_trailing_slash() {
        let dir = tempfile::tempdir().unwrap();
        let r = setup(&dir);
        let resp = get(&r, "localhost", "/work").await;
        assert_eq!(resp.status(), StatusCode::TEMPORARY_REDIRECT);
        assert_eq!(resp.headers()[axum::http::header::LOCATION], "/work/");
        let resp = get(&r, "localhost", "/work?a=1&b=2").await;
        assert_eq!(resp.status(), StatusCode::TEMPORARY_REDIRECT);
        assert_eq!(
            resp.headers()[axum::http::header::LOCATION],
            "/work/?a=1&b=2"
        );
        assert_eq!(
            get(&r, "localhost", "/work/.config").await.status(),
            StatusCode::OK
        );
    }

    #[tokio::test]
    async fn config_carries_live_space_prefixes() {
        let dir = tempfile::tempdir().unwrap();
        for id in ["root", "work"] {
            std::fs::create_dir_all(dir.path().join("spaces").join(id)).unwrap();
        }
        std::fs::write(
            dir.path().join("spaces.json"),
            serde_json::json!({
                "root": payload("Root", Binding::Prefix { prefix: "/".into() }),
                "work": payload("Work", Binding::Prefix { prefix: "/work".into() }),
            })
            .to_string(),
        )
        .unwrap();
        let m = MultiManager::boot(
            dir.path().to_path_buf(),
            deps(dir.path()),
            std::collections::BTreeSet::new(),
        )
        .unwrap();
        m.create(
            payload(
                "Hosted",
                Binding::Host {
                    host: "notes.example.com".into(),
                    prefix: String::new(),
                },
            ),
            PreparedStarter::None,
        )
        .unwrap();
        let r = build_main_router(m.clone(), None, "test".to_string());

        let config_prefixes = |resp_body: &[u8]| -> Vec<String> {
            let v: serde_json::Value = serde_json::from_slice(resp_body).unwrap();
            v["spacePrefixes"]
                .as_array()
                .unwrap_or_else(|| panic!("no spacePrefixes in {v}"))
                .iter()
                .map(|p| p.as_str().unwrap().to_string())
                .collect()
        };

        let resp = get(&r, "localhost", "/.config").await;
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        // Non-empty prefix bindings only: the root space's own "" prefix is
        // never shadowable, and host bindings live on other origins.
        assert_eq!(config_prefixes(&body), vec!["/work".to_string()]);

        m.delete("root").unwrap();
        m.create(
            payload(
                "Private",
                Binding::Prefix {
                    prefix: "/private".into(),
                },
            ),
            PreparedStarter::None,
        )
        .unwrap();
        let resp = get(&r, "localhost", "/work/.config").await;
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(
            config_prefixes(&body),
            vec!["/private".to_string(), "/work".to_string()]
        );
    }

    #[tokio::test]
    async fn host_space_resolution_and_no_root_binding() {
        let dir = tempfile::tempdir().unwrap();
        let r = setup(&dir);
        assert_eq!(
            get(&r, "notes.example.com", "/.config").await.status(),
            StatusCode::OK
        );
        // This fixture has no root-bound space to handle unmatched requests.
        assert_eq!(
            get(&r, "localhost", "/.config").await.status(),
            StatusCode::NOT_FOUND
        );
    }

    #[tokio::test]
    async fn root_prefix_binding_is_accepted() {
        let dir = tempfile::tempdir().unwrap();
        let m = MultiManager::boot(
            dir.path().to_path_buf(),
            deps(dir.path()),
            std::collections::BTreeSet::new(),
        )
        .unwrap();
        assert!(m
            .create(
                payload("Root", Binding::Prefix { prefix: "/".into() }),
                PreparedStarter::None
            )
            .is_ok());
    }

    #[tokio::test]
    async fn dashboard_prefix_always_reserved() {
        let dir = tempfile::tempdir().unwrap();
        let r = setup(&dir);
        assert_eq!(
            get(&r, "localhost", "/.dashboard/anything")
                .await
                .status()
                .as_u16(),
            299
        );
    }

    #[tokio::test]
    async fn bare_dashboard_prefix_resolves_into_the_nested_router() {
        let dir = tempfile::tempdir().unwrap();
        let m = MultiManager::boot(
            dir.path().to_path_buf(),
            deps(dir.path()),
            std::collections::BTreeSet::new(),
        )
        .unwrap();
        let dashboard = axum::Router::new()
            .route("/", axum::routing::get(|| async { "DASHBOARD-ROOT" }))
            .fallback(|| async { "dashboard-fallback" });
        let r = build_main_router(m, Some(dashboard), "test".to_string());

        let resp = get(&r, "localhost", "/.dashboard").await;
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(
            &body[..],
            b"DASHBOARD-ROOT",
            "bare /.dashboard must reach the nested router's root handler"
        );
    }

    #[tokio::test]
    async fn instance_endpoint_answers_on_any_host_with_cors() {
        let dir = tempfile::tempdir().unwrap();
        let r = setup(&dir);

        async fn instance_of(r: &axum::Router, host: &str) -> (String, axum::http::HeaderMap) {
            let resp = get(r, host, "/.instance").await;
            assert_eq!(resp.status(), StatusCode::OK);
            let headers = resp.headers().clone();
            let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            (v["instance"].as_str().unwrap().to_string(), headers)
        }

        // Answers on the admin origin's host and on a space-bound host alike —
        // host resolution must not shadow it (that's the whole point: probing
        // a hostname BEFORE it is bound, and THROUGH one that is).
        let (id1, headers) = instance_of(&r, "localhost").await;
        let (id2, _) = instance_of(&r, "notes.example.com").await;
        let (id3, _) = instance_of(&r, "unbound.example.org").await;
        assert_eq!(id1, id2);
        assert_eq!(id1, id3);
        assert!(!id1.is_empty());
        assert_eq!(
            headers[axum::http::header::ACCESS_CONTROL_ALLOW_ORIGIN],
            "*"
        );

        let dir2 = tempfile::tempdir().unwrap();
        let r2 = setup(&dir2);
        let (other, _) = instance_of(&r2, "localhost").await;
        assert_ne!(id1, other);
    }

    #[tokio::test]
    async fn instance_endpoint_reports_the_server_version() {
        let dir = tempfile::tempdir().unwrap();
        let m = MultiManager::boot(
            dir.path().to_path_buf(),
            deps(dir.path()),
            std::collections::BTreeSet::new(),
        )
        .unwrap();
        let r = build_main_router(m, None, "1.2.3-test".to_string());
        let resp = get(&r, "localhost", "/.instance").await;
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["version"], "1.2.3-test");
        // The per-boot id must survive alongside it: the space form compares
        // this value across origins to verify a hostname binding reaches this
        // very server.
        assert!(
            json["instance"].as_str().is_some_and(|s| !s.is_empty()),
            "instance id missing: {json}"
        );
    }

    #[tokio::test]
    async fn root_redirects_to_dashboard_when_unbound_and_unknown_paths_404() {
        let dir = tempfile::tempdir().unwrap();
        let m = MultiManager::boot(
            dir.path().to_path_buf(),
            deps(dir.path()),
            std::collections::BTreeSet::new(),
        )
        .unwrap();
        m.create(
            payload(
                "Work",
                Binding::Prefix {
                    prefix: "/work".into(),
                },
            ),
            PreparedStarter::None,
        )
        .unwrap();
        let dashboard = axum::Router::new().fallback(|| async { "dashboard" });
        let r = build_main_router(m, Some(dashboard), "test".to_string());
        let resp = get(&r, "localhost", "/").await;
        assert_eq!(resp.status(), StatusCode::TEMPORARY_REDIRECT);
        assert_eq!(resp.headers()["location"], "/.dashboard");
        let resp = get(&r, "localhost", "/nothing/here").await;
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn claimed_prefixed_hostname_root_does_not_redirect_to_dashboard() {
        let dir = tempfile::tempdir().unwrap();
        let m = MultiManager::boot(
            dir.path().to_path_buf(),
            deps(dir.path()),
            Default::default(),
        )
        .unwrap();
        m.create(
            payload(
                "Work",
                Binding::Host {
                    host: "team.example.test".into(),
                    prefix: "/work".into(),
                },
            ),
            PreparedStarter::None,
        )
        .unwrap();
        let r = build_main_router(
            m,
            Some(Router::new().fallback(|| async { "dashboard" })),
            "test".into(),
        );
        let resp = get(&r, "team.example.test", "/").await;
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        assert!(resp.headers().get("location").is_none());
    }

    /// With no Dashboard surface mounted at all, `/` has nowhere to send the
    /// browser — it must 404 rather than redirect into a route that isn't
    /// there.
    #[tokio::test]
    async fn root_404s_when_no_dashboard_router_is_mounted() {
        let dir = tempfile::tempdir().unwrap();
        let m = MultiManager::boot(
            dir.path().to_path_buf(),
            deps(dir.path()),
            std::collections::BTreeSet::new(),
        )
        .unwrap();
        let r = build_main_router(m, None, "test".to_string());
        let resp = get(&r, "localhost", "/").await;
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    }

    /// A space bound at `/` wins over the redirect: the redirect is only the
    /// fallback for an unresolved root.
    #[tokio::test]
    async fn root_serves_the_space_when_one_is_bound() {
        let dir = tempfile::tempdir().unwrap();
        let m = MultiManager::boot(
            dir.path().to_path_buf(),
            deps(dir.path()),
            std::collections::BTreeSet::new(),
        )
        .unwrap();
        m.create(
            payload("Root", Binding::Prefix { prefix: "/".into() }),
            PreparedStarter::None,
        )
        .unwrap();
        let spaces = axum::Router::new().fallback(|| async { "spaces" });
        let r = build_main_router(m, Some(spaces), "test".to_string());
        let resp = get(&r, "localhost", "/").await;
        assert_ne!(resp.status(), StatusCode::TEMPORARY_REDIRECT);
    }

    #[test]
    fn dashboard_screens_are_dashboard_ui_paths() {
        for path in [
            "/.dashboard/settings",
            "/.dashboard/profile",
            "/.dashboard/status",
        ] {
            assert!(dashboard_ui_path(path), "{path}");
        }
        assert!(!dashboard_ui_path("/.dashboard/api/spaces"));
        assert!(!dashboard_ui_path("/.dashboard/assets/dashboard.js"));
        assert!(!dashboard_ui_path("/.dashboard/a/../b"));
    }

    #[test]
    fn dashboard_ui_path_accepts_nested_extension_paths() {
        for path in [
            "/.dashboard/groups",
            "/.dashboard/groups/abc",
            "/.dashboard/groups/new",
        ] {
            assert!(dashboard_ui_path(path), "{path}");
        }
    }
}
