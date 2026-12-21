use std::sync::Arc;

use axum::extract::DefaultBodyLimit;
use axum::extract::Request;
use axum::http::Method;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, delete, get, post, put};
use axum::Router;
use silverbullet_server_common::SpaceError;
use tower_http::compression::predicate::{DefaultPredicate, NotForContentType, Predicate};
use tower_http::compression::CompressionLayer;

use crate::auth::{AccessLevel, AuthOutcome};
use crate::handlers::{
    accounts, bundle, control, fs, lua_bundle, merge, pull, revisions, search, tooling,
};
use crate::state::ServerState;

/// Run a synchronous `SpacePrimitives` operation on the blocking thread pool so
/// it never stalls an async worker. This is the single async↔sync seam; handler
/// bodies otherwise read as straight-line synchronous code. A panic in the
/// blocking closure is surfaced as `SpaceError::Io` rather than unwound.
pub(crate) async fn run_blocking<F, T>(f: F) -> Result<T, SpaceError>
where
    F: FnOnce() -> Result<T, SpaceError> + Send + 'static,
    T: Send + 'static,
{
    match tokio::task::spawn_blocking(f).await {
        Ok(result) => result,
        Err(join_err) => {
            tracing::error!("blocking task failed: {join_err}");
            Err(SpaceError::Io(std::io::Error::other(format!(
                "blocking task join error: {join_err}"
            ))))
        }
    }
}

/// POSTs that only read the space: Read access suffices.
const READ_POSTS: &[&str] = &[search::QUERY_PATH, search::RELATED_PATH, pull::PATH];

/// Read routes that still refuse cross-origin cookie requests, like writes:
/// every search endpoint, and every read POST.
fn needs_same_origin(path: &str) -> bool {
    path.starts_with("/.search/") || READ_POSTS.contains(&path)
}

/// Publishing current content does not publish its history; history reads
/// require Write, while sync metadata is available to authenticated readers.
pub(crate) fn required_level(method: &Method, path: &str) -> AccessLevel {
    let safe = matches!(*method, Method::GET | Method::HEAD);
    if safe
        && (matches!(path, "/.revisions/_sync" | "/.revisions/_conflicts")
            || (path.starts_with("/.revisions/_conflicts/")
                && path.split('/').count() == 5
                && matches!(path.rsplit('/').next(), Some("local" | "remote"))))
    {
        return AccessLevel::Read;
    }

    if *method == Method::POST && READ_POSTS.contains(&path) {
        return AccessLevel::Read;
    }

    if path.starts_with("/.shell")
        || path.starts_with("/.proxy/")
        || path.starts_with("/.runtime/")
        || path.starts_with("/.revisions")
    {
        return AccessLevel::Write;
    }
    if !safe {
        return AccessLevel::Write;
    }
    AccessLevel::Read
}

/// Routes a public space's anonymous visitors may not use even though they
/// can read its files: history, and the help meant for signed-in assistants.
fn requires_account(path: &str) -> bool {
    path.starts_with("/.revisions") || path == "/.help"
}

/// A cookie whose name starts with this prefix is a SilverBullet session cookie
/// (`auth_<host>` / `auth_<host><prefix>`), so its presence marks a browser
/// session request — the only requests subject to the confused-deputy.
fn has_session_cookie(headers: &axum::http::HeaderMap) -> bool {
    headers
        .get(axum::http::header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .map(|h| {
            h.split(';')
                .filter_map(|pair| pair.trim().split_once('='))
                .any(|(name, _)| name.starts_with("auth_"))
        })
        .unwrap_or(false)
}

fn has_bearer(headers: &axum::http::HeaderMap) -> bool {
    headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.trim_start().to_ascii_lowercase().starts_with("bearer "))
        .unwrap_or(false)
}

/// The request's own origin (`scheme://host`) as the browser would compute it.
pub(crate) fn own_origin(headers: &axum::http::HeaderMap) -> String {
    let scheme = if crate::auth::is_secure_request(headers) {
        "https"
    } else {
        "http"
    };
    format!("{scheme}://{}", crate::auth::request_host(headers))
}

pub(crate) fn cross_origin_refused(
    headers: &axum::http::HeaderMap,
    method: &Method,
    path: &str,
) -> bool {
    if required_level(method, path) != AccessLevel::Write && !needs_same_origin(path) {
        return false;
    }
    if has_bearer(headers) || !has_session_cookie(headers) {
        return false;
    }
    match headers
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.trim().to_ascii_lowercase())
    {
        Some(ref s) if s == "cross-site" || s == "same-site" => true,
        Some(_) => false, // same-origin, none, or any unrecognized value: allow
        None => {
            // Legacy client without Sec-Fetch-*: fall back to Origin.
            match headers
                .get(axum::http::header::ORIGIN)
                .and_then(|v| v.to_str().ok())
            {
                Some(origin) => !origin.eq_ignore_ascii_case(&own_origin(headers)),
                None => false,
            }
        }
    }
}

#[derive(Clone)]
pub(crate) struct RevisionAccess(pub bool);

/// The request came from a "Shared computer" browser session.
#[derive(Clone)]
pub(crate) struct SharedSession(pub bool);

async fn require_authorization(
    axum::extract::State(state): axum::extract::State<Arc<ServerState>>,
    mut req: Request,
    next: Next,
) -> Response {
    // An outcome already on the request was put there in-process (a host
    // forwarding a write to a mounted space); extensions never come off the
    // network.
    let preset = req
        .extensions()
        .get::<crate::auth::authorizer::Forwarded>()
        .map(|f| f.outcome());
    let outcome = match (preset, state.authorizer.clone()) {
        (Some(preset), _) => Some(preset),
        (None, None) => Some(AuthOutcome::trusted()),
        (None, Some(authorizer)) => {
            let ctx = crate::auth::AuthContext {
                method: req.method(),
                path: req.uri().path(),
                query: req.uri().query(),
                headers: req.headers(),
            };
            authorizer.authorize(&ctx)
        }
    };

    // The authorizer itself refusing the request (`None`) is not gradeable —
    // it never reaches the access policy, or an anonymous grade from a
    // permissive policy could paper over an outright denial.
    let Some(AuthOutcome {
        username,
        grant,
        credential_version,
        shared_session,
    }) = outcome
    else {
        return refuse(&state, false);
    };
    let origin = req.extensions().get::<crate::auth::McpOrigin>().cloned();
    let mut level = grant.unwrap_or_else(|| state.access_policy.level_for(username.as_deref()));
    if let Some(cap) = origin.as_ref().and_then(|o| o.level_cap) {
        level = level.min(cap);
    }
    let is_account = username.is_some() || grant.is_some();

    if requires_account(req.uri().path()) && !is_account {
        return refuse(&state, false);
    }

    if level < required_level(req.method(), req.uri().path()) {
        return refuse(&state, is_account);
    }

    if cross_origin_refused(req.headers(), req.method(), req.uri().path()) {
        return (
            axum::http::StatusCode::FORBIDDEN,
            "Cross-origin request refused",
        )
            .into_response();
    }

    req.extensions_mut().insert(RevisionAccess(is_account));
    req.extensions_mut().insert(SharedSession(shared_session));
    let profile = state.identity.resolve(username.as_deref());
    let mut actor = actor_from(profile, level);
    actor.credential_version = credential_version;
    actor.agent = origin
        .and_then(|o| o.agent)
        .or_else(|| is_account.then(|| declared_agent(req.headers())).flatten());
    req.extensions_mut().insert(actor);
    next.run(req).await
}

/// The agent a signed-in client says made this request, from
/// [`silverbullet_server_common::AGENT_HEADER`]: Desktop sync sends it for
/// files an MCP app changed. It only adds a label after the caller's own
/// name, so it is taken at the client's word once it passes the same check
/// as a grant's label; anything else is ignored.
fn declared_agent(headers: &axum::http::HeaderMap) -> Option<String> {
    let value = headers
        .get(silverbullet_server_common::AGENT_HEADER)?
        .to_str()
        .ok()?;
    crate::auth::mcp::grants::clean_label(value)
}

/// An anonymous caller is sent to the login page, because signing in is the
/// remedy. An account that simply lacks the level is not: it is already past
/// the login page, so bouncing it there is a dead end.
fn refuse(state: &ServerState, is_account: bool) -> Response {
    if is_account {
        return (
            axum::http::StatusCode::FORBIDDEN,
            "Insufficient access to this space",
        )
            .into_response();
    }
    let location = format!("{}/.auth", state.host_url_prefix);
    (
        axum::http::StatusCode::UNAUTHORIZED,
        [(axum::http::header::LOCATION, location)],
        "Unauthorized",
    )
        .into_response()
}

fn actor_from(profile: crate::auth::UserProfile, level: AccessLevel) -> crate::auth::Actor {
    crate::auth::Actor {
        username: profile.username,
        credential_version: None,
        full_name: profile.full_name,
        email: profile.email,
        level,
        agent: None,
    }
}

async fn count_requests(
    axum::extract::State(state): axum::extract::State<Arc<ServerState>>,
    req: Request,
    next: Next,
) -> Response {
    if let Some(metrics) = state.metrics.as_ref() {
        metrics.http_requests.inc();
    }
    next.run(req).await
}

async fn refuse_hidden_fs_paths(
    axum::extract::Path(path): axum::extract::Path<String>,
    req: Request,
    next: Next,
) -> Response {
    // Use the handler's decoded path; encoded separators must not hide components.
    if is_hidden_path(&path) {
        return axum::http::StatusCode::NOT_FOUND.into_response();
    }
    next.run(req).await
}

/// Whether a decoded space path names a dotfile or lies inside a dot-folder,
/// which is never served. Splits on `\` too: it is a separator on Windows.
pub(crate) fn is_hidden_path(path: &str) -> bool {
    path.split(['/', '\\']).any(|part| part.starts_with('.'))
}

/// Refuses `/.fs` paths that aren't canonical: an empty segment (`a//b`,
/// a leading `/`) or a backslash. Rule and mount checks compare raw path
/// prefixes, while the disk collapses `//`, so such a path would reach a
/// ruled or mounted file without matching its rule. Only a single trailing
/// `/` (a folder) is allowed. Answers 404, like hidden paths.
async fn refuse_non_canonical_fs_paths(
    axum::extract::Path(path): axum::extract::Path<String>,
    req: Request,
    next: Next,
) -> Response {
    let trimmed = path.strip_suffix('/').unwrap_or(&path);
    if has_empty_segment_or_backslash(trimmed) {
        return axum::http::StatusCode::NOT_FOUND.into_response();
    }
    next.run(req).await
}

/// Whether `path` has an empty segment (`a//b`, a leading or trailing `/`)
/// or a backslash: not a canonical space path.
pub(crate) fn has_empty_segment_or_backslash(path: &str) -> bool {
    path.contains('\\') || path.split('/').any(str::is_empty)
}

async fn default_no_store(req: Request, next: Next) -> Response {
    let mut response = next.run(req).await;
    response
        .headers_mut()
        .entry(axum::http::header::CACHE_CONTROL)
        .or_insert(axum::http::HeaderValue::from_static("no-store"));
    response
}

/// Build the HTTP router for the file/config/bundle endpoints. Protected routes
/// require authorization when an authorizer is configured.
pub fn build_router(state: Arc<ServerState>) -> Router {
    // x-content-length must retain the uncompressed file size.
    let fs_compression = CompressionLayer::new().compress_when(DefaultPredicate::new().and(
        |status: axum::http::StatusCode,
         _version: axum::http::Version,
         _headers: &axum::http::HeaderMap,
         _extensions: &axum::http::Extensions| {
            status != axum::http::StatusCode::PARTIAL_CONTENT
        },
    ));
    let fs_files = Router::new()
        .route(
            "/.fs/{*path}",
            get(fs::handle_fs_get)
                .head(fs::handle_fs_head)
                .layer(fs_compression),
        )
        .route("/.fs/{*path}", put(fs::handle_fs_put))
        .route("/.fs/{*path}", delete(fs::handle_fs_delete))
        .route(
            "/.fs/{*path}",
            post(fs::handle_fs_reconcile).layer(DefaultBodyLimit::max(8 * 1024 * 1024)),
        )
        .route_layer(middleware::from_fn(refuse_hidden_fs_paths))
        // Inner to `mount_layer`, which forwards mounted paths' writes to
        // their source (whose own rules then apply).
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            crate::path_rules::path_rules_layer,
        ))
        // Inner to `require_authorization` (merged under it below), so it
        // sees the caller's `Actor`.
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            crate::multi::mounts::mount_layer,
        ))
        // Outermost, so neither rules nor mounts ever see a non-canonical path.
        .route_layer(middleware::from_fn(refuse_non_canonical_fs_paths));
    let protected = Router::new()
        .route("/.config", get(control::handle_config))
        .route(
            "/.tooling",
            get(tooling::handle_tooling).layer(CompressionLayer::new()),
        )
        .route("/.lua-bundle", get(lua_bundle::handle_manifest))
        .route(
            "/.lua-bundle/entries",
            post(lua_bundle::handle_upload)
                .layer(DefaultBodyLimit::max(lua_bundle::UPLOAD_BODY_LIMIT)),
        )
        .route(
            "/.lua-bundle/{codegen}/{id}",
            get(lua_bundle::handle_bundle).layer(CompressionLayer::new()),
        )
        .route(
            "/.lua-bundle/{codegen}/chunk/{file}",
            get(lua_bundle::handle_chunk).layer(CompressionLayer::new()),
        )
        .route("/.client/manifest.json", get(control::handle_manifest))
        .route("/.accounts", get(accounts::handle_accounts))
        .route(
            pull::PATH,
            post(pull::handle_pull)
                .layer::<_, std::convert::Infallible>(DefaultBodyLimit::max(pull::REQUEST_BYTES))
                .layer(CompressionLayer::new()),
        )
        .route(
            "/.fs",
            get(fs::handle_fs_list).layer(CompressionLayer::new()),
        )
        .route(
            "/.fs/",
            get(fs::handle_fs_list).layer(CompressionLayer::new()),
        )
        .merge(fs_files)
        .route("/.help", get(crate::handlers::help::handle_help))
        .route(
            "/.merge",
            post(merge::handle_merge).layer(DefaultBodyLimit::max(merge::MERGE_BODY_LIMIT)),
        )
        .merge(search::routes(&state))
        .route("/.events", get(crate::handlers::events::handle_events))
        .route(
            "/.events/rename",
            post(crate::handlers::events::handle_rename_announcement),
        )
        .route(
            "/.revisions/_sync",
            get(revisions::handle_sync_status).post(revisions::handle_sync_now),
        )
        .route("/.revisions/_conflicts", get(revisions::handle_conflicts))
        .route("/.revisions/_activity", get(revisions::handle_activity))
        .route(
            "/.revisions/_feed",
            get(revisions::handle_feed).layer(CompressionLayer::new()),
        )
        .route(
            "/.revisions/_conflicts/{id}",
            post(revisions::handle_resolve_conflict).layer(DefaultBodyLimit::max(16 * 1024)),
        )
        .route(
            "/.revisions/_conflicts/{id}/{side}",
            get(revisions::handle_conflict_side),
        )
        .route(
            "/.revisions/",
            get(revisions::handle_space_log)
                .post(revisions::handle_snapshot)
                .layer(CompressionLayer::new()),
        )
        .route(
            "/.revisions/{*path}",
            get(revisions::handle_file_revisions).layer(CompressionLayer::new()),
        )
        .route("/.shell", post(crate::handlers::shell::handle_shell))
        .route("/.proxy/{*path}", any(crate::handlers::proxy::handle_proxy))
        .route(
            "/.runtime/lua",
            post(crate::handlers::runtime::handle_runtime_lua),
        )
        .route(
            "/.runtime/lua_script",
            post(crate::handlers::runtime::handle_runtime_lua_script),
        )
        .route(
            "/.runtime/logs",
            get(crate::handlers::runtime::handle_runtime_logs),
        )
        .route(
            "/.runtime/screenshot",
            get(crate::handlers::runtime::handle_runtime_screenshot),
        )
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            require_authorization,
        ));

    // Unauthenticated POST bodies are otherwise buffered (via `Form<...>`)
    // before any auth/CSRF check runs, and the global body limit below is
    // disabled — so authentication routes get their own cap.
    let auth_routes = Router::new()
        .route(
            "/.auth",
            get(crate::handlers::auth::handle_auth_get)
                .post(crate::handlers::auth::handle_auth_post),
        )
        .route(
            "/.auth/authorize",
            get(crate::handlers::oauth::authorize::handle_authorize_get)
                .post(crate::handlers::oauth::authorize::handle_authorize_post),
        )
        .route(
            "/.auth/device/code",
            post(crate::handlers::oauth::device::issue),
        )
        .route(
            "/.auth/device",
            get(crate::handlers::oauth::device::verify)
                .post(crate::handlers::oauth::device::decide),
        )
        .route(
            "/.auth/token",
            post(crate::handlers::oauth::token::handle_token),
        )
        .route_layer(DefaultBodyLimit::max(64 * 1024));

    // Open: liveness + the SPA shell/assets must always load.
    let open = Router::new()
        .route("/.ping", get(control::handle_ping))
        .route("/robots.txt", get(crate::handlers::seo::handle_robots))
        .route("/sitemap.xml", get(crate::handlers::seo::handle_sitemap))
        .route("/.logout", get(crate::handlers::auth::handle_logout))
        .merge(auth_routes);

    let bundle_compression = CompressionLayer::new()
        .compress_when(DefaultPredicate::new().and(NotForContentType::const_new("font/")));

    open.merge(protected)
        .fallback(get(bundle::handle_client_bundle).layer(bundle_compression))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            count_requests,
        ))
        .layer(DefaultBodyLimit::disable())
        .layer(middleware::from_fn(default_no_store))
        .with_state(state)
}

/// A minimal router exposing `/metrics` in Prometheus text format. The
/// standalone binary binds this on its own port. Returns 503 when no metrics
/// are configured.
pub fn metrics_router(state: Arc<ServerState>) -> Router {
    Router::new()
        .route("/metrics", get(handle_metrics))
        .with_state(state)
}

async fn handle_metrics(
    axum::extract::State(state): axum::extract::State<Arc<ServerState>>,
) -> Response {
    match state.metrics.as_ref() {
        Some(metrics) => (
            [(
                axum::http::header::CONTENT_TYPE,
                "text/plain; version=0.0.4",
            )],
            metrics.gather(),
        )
            .into_response(),
        None => (
            axum::http::StatusCode::SERVICE_UNAVAILABLE,
            "Metrics disabled",
        )
            .into_response(),
    }
}

#[cfg(test)]
mod auth_tests {
    use crate::auth::{AccessLevel, Actor, AuthContext, AuthOutcome, RequestAuthorizer};
    use crate::state::ServerState;
    use crate::test_support::test_state;
    use axum::body::Body;
    use axum::http::{Method, Request, StatusCode};
    use std::sync::Arc;
    use tower::ServiceExt;

    struct Always(bool);
    impl RequestAuthorizer for Always {
        fn authorize(&self, _ctx: &AuthContext) -> Option<AuthOutcome> {
            self.0.then_some(AuthOutcome::anonymous())
        }
    }

    fn state_with(authz: Option<Arc<dyn RequestAuthorizer>>) -> Arc<ServerState> {
        let mut s = test_state();
        s.authorizer = authz;
        Arc::new(s)
    }

    #[tokio::test]
    async fn responses_without_a_cache_policy_default_to_no_store() {
        let cache_control = |state: Arc<ServerState>, uri: &'static str| async move {
            let resp = crate::build_router(state)
                .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            let value = resp.headers().get("cache-control").unwrap().clone();
            (resp.status(), value)
        };
        let open = state_with(Some(Arc::new(Always(true))));
        assert_eq!(
            cache_control(open.clone(), "/.fs/missing.png").await,
            (StatusCode::NOT_FOUND, "no-store".parse().unwrap())
        );
        // A handler's own policy is kept.
        assert_eq!(
            cache_control(open, "/.ping").await,
            (StatusCode::OK, "no-cache".parse().unwrap())
        );
        let closed = state_with(Some(Arc::new(Always(false))));
        closed
            .client_bundle
            .write_file(".client/index.html", b"<html></html>", None)
            .unwrap();
        assert_eq!(
            cache_control(closed, "/notes.pdf").await,
            (StatusCode::FOUND, "no-store".parse().unwrap())
        );
    }

    async fn status(state: Arc<ServerState>, uri: &str) -> StatusCode {
        crate::build_router(state)
            .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
            .await
            .unwrap()
            .status()
    }

    #[tokio::test]
    async fn no_authorizer_leaves_protected_routes_open() {
        let st = state_with(None);
        assert_eq!(status(st, "/.config").await, StatusCode::OK);
    }

    #[tokio::test]
    async fn fs_hidden_paths_are_inaccessible_and_cannot_be_mutated() {
        use silverbullet_server_common::space::DiskSpacePrimitives;

        let dir = tempfile::tempdir().unwrap();
        let mut state = test_state();
        state.space = Arc::new(DiskSpacePrimitives::new(dir.path(), "").unwrap());
        for path in [
            ".git/config",
            ".gitattributes",
            "folder/.hidden/note.md",
            "folder/.hidden.md",
        ] {
            state.space.write_file(path, b"private", None).unwrap();
        }
        let router = crate::build_router(Arc::new(state));
        for path in [
            ".git/config",
            ".gitattributes",
            "folder/.hidden/note.md",
            "folder/.hidden.md",
            "%2egit/config",
            ".git%2fconfig",
            "folder%2f%2ehidden%2fnote.md",
            "folder%5c.hidden%5cnote.md",
            ".new.md",
            "folder/.new/note.md",
            "./.git/config",
            "folder/../.git/config",
        ] {
            for method in [
                Method::GET,
                Method::HEAD,
                Method::PUT,
                Method::DELETE,
                Method::POST,
            ] {
                let response = router
                    .clone()
                    .oneshot(
                        Request::builder()
                            .method(method.clone())
                            .uri(format!("/.fs/{path}"))
                            .body(Body::from("replacement"))
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                assert_eq!(response.status(), StatusCode::NOT_FOUND, "{method} {path}");
            }
            for header in ["X-Get-Meta", "Range"] {
                let response = router
                    .clone()
                    .oneshot(
                        Request::builder()
                            .uri(format!("/.fs/{path}"))
                            .header(
                                header,
                                if header == "Range" {
                                    "bytes=0-2"
                                } else {
                                    "cheap"
                                },
                            )
                            .body(Body::empty())
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                assert_eq!(response.status(), StatusCode::NOT_FOUND, "{header} {path}");
            }
        }
        for path in [
            ".git/config",
            ".gitattributes",
            "folder/.hidden/note.md",
            "folder/.hidden.md",
        ] {
            assert_eq!(std::fs::read(dir.path().join(path)).unwrap(), b"private");
        }
        assert!(!dir.path().join(".new.md").exists());
        assert!(!dir.path().join("folder/.new").exists());
    }

    #[tokio::test]
    async fn fs_visible_paths_allow_dots_and_decode_only_once() {
        let state = test_state();
        for path in ["folder/note.md", "version.2/note.md", "%2ehidden.md"] {
            state.space.write_file(path, b"visible", None).unwrap();
        }
        let router = crate::build_router(Arc::new(state));
        for path in ["folder/note.md", "version.2/note.md", "%252ehidden.md"] {
            let response = router
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(format!("/.fs/{path}"))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK, "{path}");
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            assert_eq!(&body[..], b"visible");
        }
    }

    #[tokio::test]
    async fn fs_refuses_non_canonical_paths_but_serves_canonical_ones() {
        let state = test_state();
        state
            .space
            .write_file("My Notes/a.md", b"kept", None)
            .unwrap();
        let router = crate::build_router(Arc::new(state));
        let send = |method: Method, uri: String| {
            let router = router.clone();
            async move {
                router
                    .oneshot(
                        Request::builder()
                            .method(method)
                            .uri(uri)
                            .body(Body::from("x"))
                            .unwrap(),
                    )
                    .await
                    .unwrap()
                    .status()
            }
        };
        for path in [
            "My%20Notes//a.md",
            "My%20Notes%2F%2Fa.md",
            "/My%20Notes/a.md",
            "My%20Notes%5Ca.md",
            "My%20Notes//",
            "My%20Notes/a.md//",
        ] {
            for method in [Method::GET, Method::PUT, Method::DELETE] {
                assert_eq!(
                    send(method.clone(), format!("/.fs/{path}")).await,
                    StatusCode::NOT_FOUND,
                    "{method} {path}"
                );
            }
        }
        assert_eq!(
            send(Method::GET, "/.fs/My%20Notes/a.md".into()).await,
            StatusCode::OK
        );
        assert_eq!(send(Method::GET, "/.fs/".into()).await, StatusCode::OK);
        assert_eq!(
            send(Method::PUT, "/.fs/My%20Notes/b.md".into()).await,
            StatusCode::OK
        );
        assert!(send(Method::DELETE, "/.fs/My%20Notes/?recursive=1".into())
            .await
            .is_success());
    }

    #[tokio::test]
    async fn hidden_fs_guard_does_not_block_client_bundle_assets() {
        let state = test_state();
        state
            .client_bundle
            .write_file(".client/sample.js", b"bundle", None)
            .unwrap();
        let response = crate::build_router(Arc::new(state))
            .oneshot(
                Request::builder()
                    .uri("/.client/sample.js")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(&body[..], b"bundle");
    }

    /// `/.accounts` emits the space's roster, so an unauthenticated request
    /// must never reach it.
    #[tokio::test]
    async fn accounts_requires_authorization() {
        let st = state_with(Some(Arc::new(Always(false))));
        assert_eq!(status(st, "/.accounts").await, StatusCode::UNAUTHORIZED);

        let st = state_with(Some(Arc::new(Always(true))));
        assert_eq!(status(st, "/.accounts").await, StatusCode::OK);
    }

    #[tokio::test]
    async fn ping_stays_open_even_when_authorizer_denies_all() {
        let st = state_with(Some(Arc::new(Always(false))));
        assert_eq!(status(st, "/.ping").await, StatusCode::OK);
    }

    #[tokio::test]
    async fn jwt_authorizer_guards_fs_end_to_end() {
        use crate::auth::authenticator::Authenticator;
        use crate::auth::JwtAuthorizer;

        let auth = std::sync::Arc::new(Authenticator::from_secret_bytes(vec![5u8; 32], "h".into()));
        let token = auth.issue_jwt("alice", 3600).unwrap();
        let authz = JwtAuthorizer::new(auth, "tok".into());
        let st = state_with(Some(Arc::new(authz)));

        let r = crate::build_router(st.clone())
            .oneshot(Request::builder().uri("/.fs").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::UNAUTHORIZED);

        let r = crate::build_router(st.clone())
            .oneshot(
                Request::builder()
                    .uri("/.fs")
                    .header("authorization", "Bearer tok")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK);

        let r = crate::build_router(st)
            .oneshot(
                Request::builder()
                    .uri("/.fs")
                    .header("host", "localhost")
                    .header("cookie", format!("auth_localhost={token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK);
    }

    /// An authenticated JWT (cookie session) request's verified username
    /// reaches downstream handlers via `Extension<Actor>`.
    #[tokio::test]
    async fn jwt_cookie_session_exposes_username_via_actor_extension() {
        use crate::auth::authenticator::Authenticator;
        use crate::auth::JwtAuthorizer;
        use axum::routing::get;
        use axum::Extension;

        async fn probe(Extension(actor): Extension<Actor>) -> String {
            actor.username.unwrap_or_default()
        }

        let auth = std::sync::Arc::new(Authenticator::from_secret_bytes(vec![5u8; 32], "h".into()));
        let token = auth.issue_jwt("alice", 3600).unwrap();
        let authz = JwtAuthorizer::new(auth, "tok".into());
        let st = state_with(Some(Arc::new(authz)));

        let probe_router = axum::Router::new()
            .route("/probe", get(probe))
            .route_layer(axum::middleware::from_fn_with_state(
                st.clone(),
                super::require_authorization,
            ))
            .with_state(st);

        let resp = probe_router
            .oneshot(
                Request::builder()
                    .uri("/probe")
                    .header("host", "localhost")
                    .header("cookie", format!("auth_localhost={token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(&body[..], b"alice");
    }

    /// The resolver runs on every request, including on an open server
    /// (`state.authorizer == None`) -- see `ServerState.identity`.
    #[tokio::test]
    async fn actor_carries_the_resolved_profile() {
        use axum::routing::get;
        use axum::Extension;

        struct FixedProfile;
        impl crate::auth::IdentityResolver for FixedProfile {
            fn resolve(&self, username: Option<&str>) -> crate::auth::UserProfile {
                crate::auth::UserProfile {
                    username: username.map(str::to_string),
                    full_name: Some("Ada Lovelace".into()),
                    email: Some("ada@example.org".into()),
                }
            }
        }

        async fn probe(Extension(actor): Extension<Actor>) -> String {
            assert_eq!(actor.level, AccessLevel::Write);
            format!(
                "{}|{}",
                actor.full_name.unwrap_or_default(),
                actor.email.unwrap_or_default()
            )
        }

        let mut s = test_state();
        s.authorizer = None;
        s.identity = Arc::new(FixedProfile);
        let st = Arc::new(s);

        let probe_router = axum::Router::new()
            .route("/probe", get(probe))
            .route_layer(axum::middleware::from_fn_with_state(
                st.clone(),
                super::require_authorization,
            ))
            .with_state(st);

        let resp = probe_router
            .oneshot(
                Request::builder()
                    .uri("/probe")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(&body[..], b"Ada Lovelace|ada@example.org");
    }

    /// Bearer-token auth is a valid credential but carries no verified
    /// identity (constraint 4): `Actor.username` is `None`.
    #[tokio::test]
    async fn bearer_token_auth_yields_actor_with_no_username() {
        use crate::auth::authenticator::Authenticator;
        use crate::auth::JwtAuthorizer;
        use axum::routing::get;
        use axum::Extension;

        async fn probe(Extension(actor): Extension<Actor>) -> StatusCode {
            assert_eq!(actor.username, None);
            StatusCode::OK
        }

        let auth = std::sync::Arc::new(Authenticator::from_secret_bytes(vec![5u8; 32], "h".into()));
        let authz = JwtAuthorizer::new(auth, "tok".into());
        let st = state_with(Some(Arc::new(authz)));

        let probe_router = axum::Router::new()
            .route("/probe", get(probe))
            .route_layer(axum::middleware::from_fn_with_state(
                st.clone(),
                super::require_authorization,
            ))
            .with_state(st);

        let resp = probe_router
            .oneshot(
                Request::builder()
                    .uri("/probe")
                    .header("authorization", "Bearer tok")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
    }

    /// Regression guard: every write method on `/.fs`, and even an undeclared
    /// method, must be rejected by the auth layer — a future router refactor
    /// must not let a verb skate past it into an open handler/fallback.
    #[tokio::test]
    async fn all_fs_methods_are_guarded() {
        let st = state_with(Some(Arc::new(Always(false))));
        for (method, uri) in [
            ("PUT", "/.fs/x.md"),
            ("DELETE", "/.fs/x.md"),
            ("POST", "/.fs/x.md"),
        ] {
            let status = crate::build_router(st.clone())
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri(uri)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap()
                .status();
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {uri} must 401");
        }
    }

    #[tokio::test]
    async fn shell_and_proxy_require_authorization() {
        let st = state_with(Some(Arc::new(Always(false))));
        let shell = crate::build_router(st.clone())
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/.shell")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(shell.status(), StatusCode::UNAUTHORIZED, "/.shell must 401");

        let proxy = crate::build_router(st)
            .oneshot(
                Request::builder()
                    .uri("/.proxy/example.com/x")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(proxy.status(), StatusCode::UNAUTHORIZED, "/.proxy must 401");
    }

    /// `/.runtime/*` is sensitive and must sit behind auth too.
    #[tokio::test]
    async fn runtime_routes_require_authorization() {
        let st = state_with(Some(Arc::new(Always(false))));
        for (method, uri) in [
            ("POST", "/.runtime/lua"),
            ("POST", "/.runtime/lua_script"),
            ("GET", "/.runtime/logs"),
            ("GET", "/.runtime/screenshot"),
        ] {
            let status = crate::build_router(st.clone())
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri(uri)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap()
                .status();
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {uri} must 401");
        }
    }

    #[test]
    fn revisions_activity_requires_write() {
        assert_eq!(
            super::required_level(&Method::GET, "/.revisions/_activity"),
            AccessLevel::Write
        );
    }

    #[test]
    fn capability_routes_require_write() {
        for path in ["/.shell", "/.proxy/https://example.com", "/.runtime/lua"] {
            assert_eq!(
                super::required_level(&Method::GET, path),
                AccessLevel::Write,
                "{path}"
            );
        }
    }

    #[test]
    fn reads_and_writes_of_fs_are_graded_separately() {
        assert_eq!(
            super::required_level(&Method::GET, "/.fs/index.md"),
            AccessLevel::Read
        );
        assert_eq!(
            super::required_level(&Method::PUT, "/.fs/index.md"),
            AccessLevel::Write
        );
        assert_eq!(
            super::required_level(&Method::POST, "/.fs/index.md"),
            AccessLevel::Write
        );
    }

    #[test]
    fn revisions_require_write_in_both_directions() {
        assert_eq!(
            super::required_level(&Method::GET, "/.revisions/index.md"),
            AccessLevel::Write
        );
        assert_eq!(
            super::required_level(&Method::POST, "/.revisions/"),
            AccessLevel::Write
        );
    }

    #[test]
    fn plain_reads_need_only_read() {
        for path in ["/.config", "/.accounts", "/.events", "/.fs"] {
            assert_eq!(
                super::required_level(&Method::GET, path),
                AccessLevel::Read,
                "{path}"
            );
        }
    }

    /// An unrecognized protected path defaults to `Write` for any mutating
    /// method, so a future route that forgets to special-case itself fails
    /// closed rather than silently opening up to `Read`-level callers.
    #[test]
    fn unknown_mutating_route_defaults_to_write() {
        assert_eq!(
            super::required_level(&Method::PUT, "/.something-new"),
            AccessLevel::Write
        );
    }

    struct AsUser(&'static str);
    impl RequestAuthorizer for AsUser {
        fn authorize(&self, _ctx: &AuthContext) -> Option<AuthOutcome> {
            Some(AuthOutcome::user(self.0.to_string()))
        }
    }

    struct FixedPolicy(AccessLevel);
    impl crate::auth::AccessPolicy for FixedPolicy {
        fn level_for(&self, _username: Option<&str>) -> AccessLevel {
            self.0
        }
    }

    #[tokio::test]
    async fn sync_metadata_is_readable_to_members_but_mutations_require_write() {
        let mut state = test_state();
        state.authorizer = Some(Arc::new(AsUser("reader")));
        state.access_policy = Arc::new(FixedPolicy(AccessLevel::Read));
        let (engine, _dir) = crate::revisions::engine::engine_with_sync_for_test();
        state.revisions = Some(engine);
        let router = crate::build_router(Arc::new(state));
        for path in ["/.revisions/_sync", "/.revisions/_conflicts"] {
            let response = router
                .clone()
                .oneshot(Request::builder().uri(path).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK, "{path}");
            let response = router
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri(path)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "{path}");
        }
    }

    struct Anonymous;
    impl RequestAuthorizer for Anonymous {
        fn authorize(&self, _: &AuthContext) -> Option<AuthOutcome> {
            Some(AuthOutcome::anonymous())
        }
    }

    #[tokio::test]
    async fn anonymous_public_visitors_cannot_read_sync_metadata() {
        let mut state = test_state();
        state.authorizer = Some(Arc::new(Anonymous));
        state.access_policy = Arc::new(FixedPolicy(AccessLevel::Read));
        let router = crate::build_router(Arc::new(state));
        for path in ["/.revisions/_sync", "/.revisions/_conflicts"] {
            let response = router
                .clone()
                .oneshot(Request::builder().uri(path).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{path}");
        }
    }

    #[tokio::test]
    async fn read_only_space_rejects_sync_mutation_even_for_a_writer() {
        let mut state = test_state();
        state.boot_config.read_only = true;
        let response = crate::build_router(Arc::new(state))
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/.revisions/_sync")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn account_below_required_level_is_403_without_location() {
        let mut s = test_state();
        s.authorizer = Some(Arc::new(AsUser("sam")));
        s.access_policy = Arc::new(FixedPolicy(AccessLevel::Read));
        let response = crate::build_router(Arc::new(s))
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri("/.fs/index.md")
                    .body(Body::from("hello"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert!(response.headers().get("location").is_none());
    }

    #[tokio::test]
    async fn denied_request_is_401_with_location() {
        let mut s = test_state();
        s.authorizer = Some(Arc::new(Always(false)));
        s.access_policy = Arc::new(FixedPolicy(AccessLevel::Read));
        let response = crate::build_router(Arc::new(s))
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri("/.fs/index.md")
                    .body(Body::from("hello"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert!(response.headers().get("location").is_some());
    }

    /// Accepted anonymous identities still need an access-policy check.
    #[tokio::test]
    async fn approved_anonymous_below_required_level_is_401_with_location() {
        let mut s = test_state();
        s.authorizer = Some(Arc::new(Always(true)));
        s.access_policy = Arc::new(FixedPolicy(AccessLevel::Read));
        let response = crate::build_router(Arc::new(s))
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri("/.fs/index.md")
                    .body(Body::from("hello"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert!(response.headers().get("location").is_some());
    }

    fn state_for(level: AccessLevel) -> Arc<ServerState> {
        let mut s = test_state();
        s.authorizer = Some(Arc::new(AsUser("sam")));
        s.access_policy = Arc::new(FixedPolicy(level));
        Arc::new(s)
    }

    async fn send_as(
        state: Arc<ServerState>,
        method: &str,
        uri: &str,
        origin: Option<crate::auth::McpOrigin>,
    ) -> StatusCode {
        let mut req = Request::builder().method(method).uri(uri);
        if let Some(origin) = origin {
            req = req.extension(origin);
        }
        crate::build_router(state)
            .oneshot(req.body(Body::from("hello")).unwrap())
            .await
            .unwrap()
            .status()
    }

    fn read_cap() -> crate::auth::McpOrigin {
        crate::auth::McpOrigin {
            agent: None,
            level_cap: Some(AccessLevel::Read),
        }
    }

    #[tokio::test]
    async fn cap_lowers_writer_to_read() {
        let st = state_for(AccessLevel::Write);
        st.space.write_file("a.md", b"hello", None).unwrap();
        assert_eq!(
            send_as(st.clone(), "PUT", "/.fs/a.md", Some(read_cap())).await,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            send_as(st, "GET", "/.fs/a.md", Some(read_cap())).await,
            StatusCode::OK
        );
    }

    #[tokio::test]
    async fn cap_never_raises_level() {
        let origin = crate::auth::McpOrigin {
            agent: None,
            level_cap: Some(AccessLevel::Write),
        };
        assert_eq!(
            send_as(
                state_for(AccessLevel::Read),
                "PUT",
                "/.fs/a.md",
                Some(origin)
            )
            .await,
            StatusCode::FORBIDDEN
        );
    }

    #[tokio::test]
    async fn capped_actor_gets_no_runtime() {
        let st = state_for(AccessLevel::Write);
        for (method, uri) in [
            ("POST", "/.runtime/lua"),
            ("POST", "/.runtime/lua_script"),
            ("GET", "/.runtime/logs"),
            ("GET", "/.runtime/screenshot"),
        ] {
            assert_eq!(
                send_as(st.clone(), method, uri, Some(read_cap())).await,
                StatusCode::FORBIDDEN,
                "{method} {uri} with a read cap"
            );
            assert_ne!(
                send_as(st.clone(), method, uri, None).await,
                StatusCode::FORBIDDEN,
                "{method} {uri} without a cap"
            );
        }
    }

    #[tokio::test]
    async fn origin_agent_reaches_actor() {
        use axum::routing::get;
        use axum::Extension;

        async fn probe(Extension(actor): Extension<Actor>) -> String {
            format!("{:?}|{:?}", actor.agent, actor.level)
        }

        let st = state_for(AccessLevel::Write);
        let probe_router = axum::Router::new()
            .route("/probe", get(probe))
            .route_layer(axum::middleware::from_fn_with_state(
                st.clone(),
                super::require_authorization,
            ))
            .with_state(st);
        let resp = probe_router
            .oneshot(
                Request::builder()
                    .uri("/probe")
                    .extension(crate::auth::McpOrigin {
                        agent: Some("Notes Helper".into()),
                        level_cap: None,
                    })
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(&body[..], b"Some(\"Notes Helper\")|Write");
    }

    #[test]
    fn cross_origin_refused_policy() {
        use axum::http::{HeaderMap, HeaderValue, Method};
        let sensitive = "/.shell";
        let read = "/some/page"; // GET here is required_level Read

        fn h(pairs: &[(&str, &str)]) -> HeaderMap {
            let mut m = HeaderMap::new();
            for (k, v) in pairs {
                m.insert(
                    k.parse::<axum::http::HeaderName>().unwrap(),
                    HeaderValue::from_str(v).unwrap(),
                );
            }
            m
        }
        let post = &Method::POST;
        let get = &Method::GET;
        let cookie = ("cookie", "auth_localhost_4137=jwt");

        assert!(!super::cross_origin_refused(
            &h(&[cookie, ("sec-fetch-site", "cross-site")]),
            get,
            read
        ));

        assert!(!super::cross_origin_refused(
            &h(&[
                ("authorization", "Bearer abc"),
                ("sec-fetch-site", "cross-site")
            ]),
            post,
            sensitive
        ));

        assert!(!super::cross_origin_refused(
            &h(&[("sec-fetch-site", "cross-site")]),
            post,
            sensitive
        ));

        assert!(!super::cross_origin_refused(
            &h(&[
                cookie,
                ("authorization", "Bearer abc"),
                ("sec-fetch-site", "cross-site")
            ]),
            post,
            sensitive
        ));

        assert!(super::cross_origin_refused(
            &h(&[cookie, ("sec-fetch-site", "cross-site")]),
            post,
            sensitive
        ));
        assert!(super::cross_origin_refused(
            &h(&[cookie, ("sec-fetch-site", "same-site")]),
            post,
            sensitive
        ));

        assert!(!super::cross_origin_refused(
            &h(&[cookie, ("sec-fetch-site", "same-origin")]),
            post,
            sensitive
        ));
        assert!(!super::cross_origin_refused(
            &h(&[cookie, ("sec-fetch-site", "none")]),
            post,
            sensitive
        ));

        // Unknown sec-fetch-site value -> lenient allow.
        assert!(!super::cross_origin_refused(
            &h(&[cookie, ("sec-fetch-site", "weird")]),
            post,
            sensitive
        ));

        // No sec-fetch-site -> Origin fallback. Mismatch refuses; match/absent allow.
        assert!(super::cross_origin_refused(
            &h(&[
                cookie,
                ("host", "a.example.com"),
                ("origin", "https://evil.example.com")
            ]),
            post,
            sensitive
        ));
        assert!(!super::cross_origin_refused(
            &h(&[
                cookie,
                ("host", "a.example.com"),
                ("x-forwarded-proto", "https"),
                ("origin", "https://a.example.com")
            ]),
            post,
            sensitive
        ));
        assert!(!super::cross_origin_refused(
            &h(&[cookie, ("host", "a.example.com")]),
            post,
            sensitive
        )); // no Origin
    }

    /// A cookie-authed cross-site POST to a sensitive path (e.g. `/.shell`) is
    /// refused by the `require_authorization` layer itself (not just the pure
    /// `cross_origin_refused` function): a same-origin cookie POST and a
    /// cross-site bearer POST both pass through to the inner handler.
    #[tokio::test]
    async fn cross_origin_cookie_post_is_refused() {
        use crate::auth::authenticator::Authenticator;
        use crate::auth::JwtAuthorizer;
        use axum::routing::post;

        async fn probe() -> StatusCode {
            StatusCode::OK
        }

        let auth = std::sync::Arc::new(Authenticator::from_secret_bytes(vec![5u8; 32], "h".into()));
        let token = auth.issue_jwt("alice", 3600).unwrap();
        let authz = JwtAuthorizer::new(auth, "tok".into());
        let st = state_with(Some(Arc::new(authz)));

        // Sensitive path so `required_level` grades it `Write`.
        let probe_router = axum::Router::new()
            .route("/.shell", post(probe))
            .route_layer(axum::middleware::from_fn_with_state(
                st.clone(),
                super::require_authorization,
            ))
            .with_state(st);

        let resp = probe_router
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/.shell")
                    .header("host", "localhost")
                    .header("cookie", format!("auth_localhost={token}"))
                    .header("sec-fetch-site", "cross-site")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);

        let resp = probe_router
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/.shell")
                    .header("host", "localhost")
                    .header("cookie", format!("auth_localhost={token}"))
                    .header("sec-fetch-site", "same-origin")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        let resp = probe_router
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/.shell")
                    .header("authorization", "Bearer tok")
                    .header("sec-fetch-site", "cross-site")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
    }
}

#[cfg(test)]
mod fs_range_tests {
    use std::sync::Arc;

    use crate::test_support::test_state;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use tower::ServiceExt;

    #[tokio::test]
    async fn compression_layer_never_transforms_partial_content() {
        let state = test_state();
        let data = vec![b'a'; 1024];
        state.space.write_file("large.txt", &data, None).unwrap();
        let response = crate::build_router(Arc::new(state))
            .oneshot(
                Request::builder()
                    .uri("/.fs/large.txt")
                    .header("Range", "bytes=0-511")
                    .header("Accept-Encoding", "gzip")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers().get("content-length").unwrap(), "512");
        assert!(response.headers().get("content-encoding").is_none());
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(&body[..], &data[..512]);
    }
}

#[cfg(test)]
mod metrics_tests {
    use crate::metrics::Metrics;
    use crate::state::ServerState;
    use crate::test_support::test_state;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use std::sync::Arc;
    use tower::ServiceExt;

    fn state_with_metrics() -> (Arc<ServerState>, Arc<Metrics>) {
        let metrics = Arc::new(Metrics::new());
        let mut s = test_state();
        s.metrics = Some(metrics.clone());
        (Arc::new(s), metrics)
    }

    #[tokio::test]
    async fn metrics_router_serves_exposition() {
        let (state, metrics) = state_with_metrics();
        metrics.http_requests.inc();
        let resp = crate::metrics_router(state)
            .oneshot(
                Request::builder()
                    .uri("/metrics")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let text = String::from_utf8(bytes.to_vec()).unwrap();
        assert!(text.contains("silverbullet_http_requests"), "{text}");
    }

    #[tokio::test]
    async fn proxy_increments_counter_only_on_successful_forward() {
        // Throwaway upstream so the proxy reaches a real response.
        let upstream = axum::routing::get(|| async { "ok" });
        let app = axum::Router::new().route("/x", upstream);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let (state, metrics) = state_with_metrics();
        state.egress.set_allow_hosts(&[format!("127.0.0.1:{port}")]);
        let before = metrics.proxy_requests.get();
        let resp = crate::build_router(state)
            .oneshot(
                Request::builder()
                    .uri(format!("/.proxy/127.0.0.1:{port}/x"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(metrics.proxy_requests.get(), before + 1);
    }
}
