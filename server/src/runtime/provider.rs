//! The extension point through which a host binary supplies a space's
//! `RuntimeBackend` in place of the Chrome-backed `ScopedRuntime`, and the
//! in-process forwarder such a backend sends its runtime's requests through.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use async_trait::async_trait;
use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::Router;
use tower::ServiceExt;

use super::fullpage::FullPageShot;
use super::{
    LogEntry, RuntimeBackend, RuntimeDoor, RuntimeError, RuntimeInstance, RuntimeSnapshot,
};
use crate::auth::authorizer::Forwarded;
use crate::auth::{AccessLevel, Actor, Authenticator, McpOrigin, FORWARDED_HEADERS};

const RESPONSE_LIMIT: usize = 32 * 1024 * 1024;

/// The data root's directory for a [`RuntimeProvider`]'s own state (its
/// stores, its code, its settings). Reserved like the server's own
/// directories, so a space rooted at the data root can neither read nor
/// change it.
pub const RUNTIME_PROVIDER_DIR: &str = "nodejs-runtime";

/// A request a runtime sends to its own space, in origin form.
#[derive(Debug, Clone)]
pub struct RuntimeHttpRequest {
    pub method: Method,
    pub path_and_query: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct RuntimeHttpResponse {
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
}

impl RuntimeHttpResponse {
    fn error(status: StatusCode, message: &str) -> Self {
        Self {
            status,
            headers: HeaderMap::new(),
            body: message.as_bytes().to_vec(),
        }
    }
}

/// Sends a runtime's requests through its space's own router, so the space's
/// authentication, permission checks and attribution apply unchanged.
#[async_trait]
pub trait SpaceForwarder: Send + Sync {
    /// As `actor`: their identity and credential version, and an
    /// [`McpOrigin`] carrying their agent label and level as a cap.
    async fn forward(&self, actor: &Actor, req: RuntimeHttpRequest) -> RuntimeHttpResponse;
    /// GET and HEAD only, as an internal identity that may only read.
    async fn forward_internal_read(&self, req: RuntimeHttpRequest) -> RuntimeHttpResponse;
    /// GET and HEAD to `/.proxy/…` only, made by the space itself rather
    /// than a person: no credentials, and only the headers meant for the
    /// target (`X-Proxy-Header-*`). Served by the space's own proxy
    /// handler, so its egress policy and read-only mode apply unchanged.
    async fn proxy_as_space(&self, req: RuntimeHttpRequest) -> RuntimeHttpResponse;
    /// The space's file events, as its `/.events` stream serves them; `None`
    /// while the space has no router or no watcher.
    fn file_events(&self) -> Option<tokio::sync::broadcast::Receiver<crate::watcher::FsEvent>> {
        None
    }
}

/// What a [`RuntimeProvider`] gets to build a space's runtime from.
pub struct RuntimeSpace {
    pub space_id: String,
    /// The server's data folder.
    pub data_root: PathBuf,
    /// The access checks every call must pass.
    pub door: RuntimeDoor,
    pub forwarder: Arc<dyn SpaceForwarder>,
    /// The Chrome-backed runtime the space would otherwise use; `None` when
    /// this server has no Chrome.
    pub chrome: Option<Arc<dyn RuntimeBackend>>,
}

pub trait RuntimeProvider: Send + Sync {
    /// The space's runtime, or `None` for the Chrome-backed default.
    fn runtime_for(&self, space: RuntimeSpace) -> Option<Arc<dyn RuntimeBackend>>;
}

/// The [`SpaceForwarder`] of a space instance. The space's router holds the
/// runtime that holds this, so the router is attached once built and
/// released when the instance retires, which breaks the cycle.
pub(crate) struct RouterForwarder {
    space_id: String,
    authority: String,
    authenticator: Arc<Authenticator>,
    router: RwLock<Option<Attached>>,
}

#[derive(Clone)]
struct Attached {
    /// The space's router, with its authentication.
    space: Router,
    /// The space's `/.proxy` handler alone, for the space's own requests,
    /// which have no person to authenticate as.
    proxy: Router,
    events: Option<tokio::sync::broadcast::Sender<crate::watcher::FsEvent>>,
}

impl RouterForwarder {
    pub(crate) fn new(
        space_id: &str,
        authority: String,
        authenticator: Arc<Authenticator>,
    ) -> Self {
        Self {
            space_id: space_id.to_string(),
            authority,
            authenticator,
            router: RwLock::new(None),
        }
    }

    /// Serves forwards through `router`, built from `state`, until `retired`
    /// fires or is dropped.
    pub(crate) fn attach(
        self: &Arc<Self>,
        router: Router,
        state: Arc<crate::state::ServerState>,
        retired: &tokio::sync::watch::Sender<()>,
    ) {
        let events = state.fs_events.clone();
        let proxy = Router::new()
            .route(
                "/.proxy/{*path}",
                axum::routing::any(crate::handlers::proxy::handle_proxy),
            )
            .with_state(state);
        *self.router.write().unwrap_or_else(|e| e.into_inner()) = Some(Attached {
            space: router,
            proxy,
            events,
        });
        if tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        let mut retired = retired.subscribe();
        let forwarder = Arc::downgrade(self);
        tokio::spawn(async move {
            let _ = retired.changed().await;
            if let Some(forwarder) = forwarder.upgrade() {
                forwarder.release();
            }
        });
    }

    fn release(&self) {
        self.router
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .take();
    }

    fn attached(&self) -> Option<Attached> {
        self.router
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    async fn send(
        &self,
        req: RuntimeHttpRequest,
        bearer: Option<String>,
        origin: McpOrigin,
        forwarded: Option<Forwarded>,
    ) -> RuntimeHttpResponse {
        let Some(Attached { space: router, .. }) = self.attached() else {
            return RuntimeHttpResponse::error(
                StatusCode::SERVICE_UNAVAILABLE,
                "space is unavailable",
            );
        };
        if !req.path_and_query.starts_with('/') {
            return RuntimeHttpResponse::error(StatusCode::BAD_REQUEST, "invalid request path");
        }
        let mut builder = Request::builder()
            .method(req.method)
            .uri(&req.path_and_query)
            .header(header::HOST, &self.authority);
        if let Some(bearer) = bearer {
            builder = builder.header(header::AUTHORIZATION, format!("Bearer {bearer}"));
        }
        let to_proxy = req.path_and_query.starts_with("/.proxy/");
        for (name, value) in req.headers {
            let name = name.to_ascii_lowercase();
            if !forwarded_header(&name, to_proxy) {
                continue;
            }
            let Ok(value) = HeaderValue::from_str(&value) else {
                return RuntimeHttpResponse::error(StatusCode::BAD_REQUEST, "bad header value");
            };
            builder = builder.header(name, value);
        }
        builder = builder.extension(origin);
        if let Some(forwarded) = forwarded {
            builder = builder.extension(forwarded);
        }
        let request = match builder.body(Body::from(req.body)) {
            Ok(request) => request,
            Err(e) => {
                return RuntimeHttpResponse::error(
                    StatusCode::BAD_REQUEST,
                    &format!("invalid request: {e}"),
                )
            }
        };
        collect(router, request).await
    }
}

async fn collect(router: Router, request: Request<Body>) -> RuntimeHttpResponse {
    let response = match router.oneshot(request).await {
        Ok(response) => response,
        Err(never) => match never {},
    };
    let (parts, body) = response.into_parts();
    match axum::body::to_bytes(body, RESPONSE_LIMIT).await {
        Ok(body) => RuntimeHttpResponse {
            status: parts.status,
            headers: parts.headers,
            body: body.to_vec(),
        },
        Err(_) => {
            RuntimeHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR, "response too large")
        }
    }
}

/// Whether a runtime's request header reaches the space: the listed ones, and
/// on a `/.proxy` request the headers meant for its target
/// (`X-Proxy-Header-*`), which the proxy alone reads.
fn forwarded_header(name: &str, to_proxy: bool) -> bool {
    FORWARDED_HEADERS.contains(&name) || (to_proxy && name.starts_with("x-proxy-header-"))
}

#[async_trait]
impl SpaceForwarder for RouterForwarder {
    async fn forward(&self, actor: &Actor, req: RuntimeHttpRequest) -> RuntimeHttpResponse {
        // Without a person the space grades the request as anonymous, as it
        // would the same request from outside.
        let bearer = match &actor.username {
            Some(username) => match self.authenticator.issue_space_forward_token(
                username,
                actor.credential_version.clone(),
                &self.space_id,
            ) {
                Ok(token) => Some(token),
                Err(_) => {
                    return RuntimeHttpResponse::error(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "space is unavailable",
                    )
                }
            },
            None => None,
        };
        let origin = McpOrigin {
            agent: actor.agent.clone(),
            level_cap: Some(actor.level),
        };
        self.send(req, bearer, origin, None).await
    }

    async fn forward_internal_read(&self, req: RuntimeHttpRequest) -> RuntimeHttpResponse {
        if req.method != Method::GET && req.method != Method::HEAD {
            return RuntimeHttpResponse::error(
                StatusCode::METHOD_NOT_ALLOWED,
                "an internal read cannot change the space",
            );
        }
        let origin = McpOrigin {
            agent: None,
            level_cap: Some(AccessLevel::Read),
        };
        self.send(req, None, origin, Some(Forwarded::internal_read()))
            .await
    }

    async fn proxy_as_space(&self, req: RuntimeHttpRequest) -> RuntimeHttpResponse {
        if req.method != Method::GET && req.method != Method::HEAD {
            return RuntimeHttpResponse::error(
                StatusCode::METHOD_NOT_ALLOWED,
                "the space's own requests can only read (GET or HEAD)",
            );
        }
        if !req.path_and_query.starts_with("/.proxy/") {
            return RuntimeHttpResponse::error(
                StatusCode::FORBIDDEN,
                "the space's own requests go through /.proxy only",
            );
        }
        let Some(Attached { proxy, .. }) = self.attached() else {
            return RuntimeHttpResponse::error(
                StatusCode::SERVICE_UNAVAILABLE,
                "space is unavailable",
            );
        };
        let mut builder = Request::builder()
            .method(req.method)
            .uri(&req.path_and_query)
            .header(header::HOST, &self.authority);
        for (name, value) in req.headers {
            let name = name.to_ascii_lowercase();
            if !name.starts_with("x-proxy-header-") {
                continue;
            }
            let Ok(value) = HeaderValue::from_str(&value) else {
                return RuntimeHttpResponse::error(StatusCode::BAD_REQUEST, "bad header value");
            };
            builder = builder.header(name, value);
        }
        match builder.body(Body::empty()) {
            Ok(request) => collect(proxy, request).await,
            Err(e) => RuntimeHttpResponse::error(
                StatusCode::BAD_REQUEST,
                &format!("invalid request: {e}"),
            ),
        }
    }

    fn file_events(&self) -> Option<tokio::sync::broadcast::Receiver<crate::watcher::FsEvent>> {
        Some(self.attached()?.events?.subscribe())
    }
}

/// A provider's runtime, switched off with the rest by the Runtime API admin
/// toggle whatever the provider does.
pub(crate) struct Switchable {
    inner: Arc<dyn RuntimeBackend>,
    enabled: Arc<AtomicBool>,
}

impl Switchable {
    pub(crate) fn new(inner: Arc<dyn RuntimeBackend>, enabled: Arc<AtomicBool>) -> Self {
        Self { inner, enabled }
    }
}

impl RuntimeBackend for Switchable {
    fn for_actor(&self, actor: &Actor) -> Result<Option<Arc<dyn RuntimeBackend>>, RuntimeError> {
        self.inner.for_actor(actor)
    }
    fn snapshot(&self) -> Option<RuntimeSnapshot> {
        self.inner.snapshot()
    }
    fn stop(&self, retain_profile: bool) -> Result<(), RuntimeError> {
        self.inner.stop(retain_profile)
    }
    fn restart(
        &self,
        headless_token: &str,
    ) -> Result<Option<Arc<dyn RuntimeBackend>>, RuntimeError> {
        self.inner.restart(headless_token)
    }
    fn runtime_instances(&self) -> Vec<RuntimeInstance> {
        self.inner.runtime_instances()
    }
    fn manage_runtime(&self, id: &str, reset: bool) -> Result<bool, RuntimeError> {
        self.inner.manage_runtime(id, reset)
    }
    fn reset(&self) {
        self.inner.reset()
    }
    fn revoke_user(&self, username: &str) {
        self.inner.revoke_user(username)
    }
    fn eval_global(
        &self,
        fn_name: &str,
        arg: &str,
        timeout: Duration,
    ) -> Result<serde_json::Value, RuntimeError> {
        self.inner.eval_global(fn_name, arg, timeout)
    }
    fn screenshot(
        &self,
        selector: Option<&str>,
        timeout: Duration,
    ) -> Result<Vec<u8>, RuntimeError> {
        self.inner.screenshot(selector, timeout)
    }
    fn screenshot_full_page(&self, timeout: Duration) -> Result<FullPageShot, RuntimeError> {
        self.inner.screenshot_full_page(timeout)
    }
    fn logs(&self, limit: usize, since: Option<i64>) -> Vec<LogEntry> {
        self.inner.logs(limit, since)
    }
    fn ready(&self) -> bool {
        self.inner.ready()
    }
    fn enabled(&self) -> bool {
        self.enabled.load(Ordering::Relaxed) && self.inner.enabled()
    }
    fn shutdown(&self) {
        self.inner.shutdown()
    }
    fn shutdown_keep_profile(&self) {
        self.inner.shutdown_keep_profile()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;
    use crate::multi::config::{Binding, MemberEntry, SpaceAccess, SpaceConfig};
    use crate::multi::instance::tests::test_deps;
    use crate::multi::instance::{build_instance, InstanceAuth, InstanceDeps, SpaceInstance};
    use crate::multi::users::Profile;

    struct Stub;
    impl RuntimeBackend for Stub {
        fn eval_global(
            &self,
            _fn_name: &str,
            _arg: &str,
            _timeout: Duration,
        ) -> Result<serde_json::Value, RuntimeError> {
            Ok(serde_json::json!({ "result": "from the provider" }))
        }
        fn logs(&self, _limit: usize, _since: Option<i64>) -> Vec<LogEntry> {
            Vec::new()
        }
        fn ready(&self) -> bool {
            true
        }
    }

    /// Keeps the space it is given, so a test can use its forwarder.
    #[derive(Default)]
    struct Capture(Mutex<Option<RuntimeSpace>>);
    impl RuntimeProvider for Capture {
        fn runtime_for(&self, space: RuntimeSpace) -> Option<Arc<dyn RuntimeBackend>> {
            *self.0.lock().unwrap() = Some(space);
            Some(Arc::new(Stub))
        }
    }

    struct Built {
        _dir: tempfile::TempDir,
        instance: SpaceInstance,
        space: RuntimeSpace,
        river: Actor,
        river_token: String,
    }

    fn build() -> Built {
        let dir = tempfile::tempdir().unwrap();
        let capture = Arc::new(Capture::default());
        let deps = InstanceDeps {
            runtime_provider: Some(capture.clone()),
            ..test_deps(dir.path())
        };
        let InstanceAuth::Accounts { users, .. } = &deps.auth;
        users
            .create_user("river", "riverpw1", false, Profile::default())
            .unwrap();
        let river_token = users.create_token("river", "test").unwrap();
        let river = Actor {
            username: Some("river".into()),
            credential_version: users.credential_version("river"),
            level: AccessLevel::Write,
            agent: Some("Helper".into()),
            ..Default::default()
        };
        let folder = dir.path().join("spaces/x");
        std::fs::create_dir_all(&folder).unwrap();
        let mut members = std::collections::BTreeMap::new();
        members.insert("river".to_string(), MemberEntry::default());
        let config = SpaceConfig {
            folder: folder.to_string_lossy().into_owned(),
            access: Some(SpaceAccess::None),
            members,
            ..SpaceConfig::test(
                "S",
                Binding::Prefix {
                    prefix: "/x".into(),
                },
            )
        };
        let instance = build_instance("x", &config, &deps);
        let space = capture.0.lock().unwrap().take().expect("the provider ran");
        Built {
            _dir: dir,
            instance,
            space,
            river,
            river_token,
        }
    }

    fn put(path: &str, body: &str) -> RuntimeHttpRequest {
        RuntimeHttpRequest {
            method: Method::PUT,
            path_and_query: path.into(),
            headers: vec![("Content-Type".into(), "text/markdown".into())],
            body: body.as_bytes().to_vec(),
        }
    }

    #[tokio::test]
    async fn forward_attributes_writes_to_actor_and_label() {
        crate::watcher::native_watcher_for_this_test();
        let built = build();
        let mut events = built.instance.own_events.as_ref().unwrap().subscribe();
        let response = built
            .space
            .forwarder
            .forward(&built.river, put("/.fs/a.md", "# A"))
            .await;
        assert_eq!(
            response.status,
            StatusCode::OK,
            "{}",
            String::from_utf8_lossy(&response.body)
        );
        let origin = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let event = events.recv().await.unwrap();
                if event.name == "a.md" {
                    if let Some(origin) = event.origin {
                        return origin;
                    }
                }
            }
        })
        .await
        .expect("a change event for a.md");
        assert_eq!(origin.display_name.as_deref(), Some("river (Helper)"));
        assert_eq!(origin.source.as_deref(), Some("mcp"));
    }

    #[tokio::test]
    async fn file_events_follow_the_space_watcher() {
        crate::watcher::native_watcher_for_this_test();
        let built = build();
        let mut events = built
            .space
            .forwarder
            .file_events()
            .expect("an attached, watched space has file events");
        let response = built
            .space
            .forwarder
            .forward(&built.river, put("/.fs/c.md", "# C"))
            .await;
        assert_eq!(response.status, StatusCode::OK);
        tokio::time::timeout(Duration::from_secs(10), async {
            while events.recv().await.unwrap().name != "c.md" {}
        })
        .await
        .expect("a change event for c.md");
    }

    #[tokio::test]
    async fn forward_with_read_cap_is_refused() {
        let built = build();
        let reader = Actor {
            level: AccessLevel::Read,
            ..built.river.clone()
        };
        let response = built
            .space
            .forwarder
            .forward(&reader, put("/.fs/a.md", "# A"))
            .await;
        assert_eq!(response.status, StatusCode::FORBIDDEN);
        assert!(!built._dir.path().join("spaces/x/a.md").exists());
    }

    #[tokio::test]
    async fn forward_internal_read_refuses_writes() {
        let built = build();
        std::fs::write(built._dir.path().join("spaces/x/b.md"), "# B").unwrap();
        let forwarder = &built.space.forwarder;
        let read = forwarder
            .forward_internal_read(RuntimeHttpRequest {
                method: Method::GET,
                path_and_query: "/.fs/b.md".into(),
                headers: Vec::new(),
                body: Vec::new(),
            })
            .await;
        assert_eq!(read.status, StatusCode::OK);
        assert_eq!(read.body, b"# B");
        for method in [Method::PUT, Method::POST, Method::DELETE] {
            let response = forwarder
                .forward_internal_read(RuntimeHttpRequest {
                    method: method.clone(),
                    ..put("/.fs/a.md", "# A")
                })
                .await;
            assert!(
                matches!(
                    response.status,
                    StatusCode::METHOD_NOT_ALLOWED | StatusCode::FORBIDDEN
                ),
                "{method}: {}",
                response.status
            );
        }
        assert!(!built._dir.path().join("spaces/x/a.md").exists());
    }

    #[tokio::test]
    async fn forward_drops_unlisted_headers() {
        let built = build();
        let mut request = put("/.fs/a.md", "# A");
        request.headers.push((
            "Authorization".into(),
            format!("Bearer {}", built.river_token),
        ));
        let anonymous = Actor {
            level: AccessLevel::Write,
            ..Default::default()
        };
        let response = built.space.forwarder.forward(&anonymous, request).await;
        assert_eq!(response.status, StatusCode::UNAUTHORIZED);
        assert!(!built._dir.path().join("spaces/x/a.md").exists());
    }

    #[tokio::test]
    async fn proxy_as_space_only_reads_through_the_egress_policy() {
        let built = build();
        let forwarder = &built.space.forwarder;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let path = format!("/.proxy/127.0.0.1:{port}/data");
        for method in [Method::POST, Method::PUT, Method::DELETE] {
            let response = forwarder
                .proxy_as_space(RuntimeHttpRequest {
                    method: method.clone(),
                    path_and_query: path.clone(),
                    headers: Vec::new(),
                    body: b"x".to_vec(),
                })
                .await;
            assert_eq!(response.status, StatusCode::METHOD_NOT_ALLOWED, "{method}");
        }
        let elsewhere = forwarder
            .proxy_as_space(RuntimeHttpRequest {
                method: Method::GET,
                path_and_query: "/.fs/b.md".into(),
                headers: Vec::new(),
                body: Vec::new(),
            })
            .await;
        assert_eq!(elsewhere.status, StatusCode::FORBIDDEN);
        // The space's proxy handler answers, refusing the server's machine.
        let read = forwarder
            .proxy_as_space(RuntimeHttpRequest {
                method: Method::GET,
                path_and_query: path,
                headers: vec![("Cookie".into(), "auth_x=from-someone".into())],
                body: Vec::new(),
            })
            .await;
        assert_eq!(read.status, StatusCode::FORBIDDEN);
        assert!(
            String::from_utf8_lossy(&read.body).contains("proxy.allowHosts"),
            "{}",
            String::from_utf8_lossy(&read.body)
        );
        assert_eq!(
            listener.accept().map(|_| ()).map_err(|e| e.kind()),
            Err(std::io::ErrorKind::WouldBlock)
        );
    }

    #[test]
    fn proxy_target_headers_pass_only_to_the_proxy() {
        assert!(forwarded_header("x-proxy-header-accept", true));
        assert!(!forwarded_header("x-proxy-header-accept", false));
        assert!(!forwarded_header("authorization", true));
        assert!(!forwarded_header("cookie", true));
        assert!(forwarded_header("content-type", false));
    }

    #[tokio::test]
    async fn a_dropped_instance_stops_forwarding() {
        let Built {
            _dir,
            instance,
            space,
            river,
            ..
        } = build();
        drop(instance);
        let mut status = StatusCode::OK;
        for _ in 0..100 {
            status = space
                .forwarder
                .forward(&river, put("/.fs/a.md", "# A"))
                .await
                .status;
            if status == StatusCode::SERVICE_UNAVAILABLE {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    }
}
