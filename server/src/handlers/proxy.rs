use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};

use silverbullet_server_common::egress::{EgressError, EgressPolicy};

use crate::state::ServerState;

/// Derive the proxy target URL: `https://` unless the host is in the
/// `proxy.allowHosts` list, which keeps `http://` (local services rarely have a
/// certificate). The original query string is appended.
pub(crate) fn proxy_target_url(
    policy: &EgressPolicy,
    path: &str,
    query: Option<&str>,
) -> Result<reqwest::Url, EgressError> {
    let q = query.map(|q| format!("?{q}")).unwrap_or_default();
    let mut url = reqwest::Url::parse(&format!("https://{path}{q}"))
        .map_err(|e| EgressError::InvalidUrl(e.to_string()))?;
    let host = url
        .host_str()
        .ok_or_else(|| EgressError::InvalidUrl("no host".into()))?;
    // Match the port as written: the url crate drops `:443` from an https URL
    // (and `:80` from an http one), so read it from both parses. A bare host is
    // matched without a port, so `nas.test:443` does not turn `nas.test/x`
    // into http on port 80.
    let written_port = url.port().or_else(|| {
        reqwest::Url::parse(&format!("http://{path}"))
            .ok()
            .and_then(|u| u.port())
    });
    let authority = match written_port {
        Some(port) => format!("{host}:{port}"),
        None => host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_string(),
    };
    if policy.keeps_http(&authority) {
        let _ = url.set_scheme("http");
        // `set_scheme` keeps only a non-default port; restore `:443`.
        let _ = url.set_port(written_port);
    }
    Ok(url)
}

pub async fn handle_proxy(
    State(state): State<Arc<ServerState>>,
    Path(path): Path<String>,
    method: Method,
    headers: HeaderMap,
    axum::extract::RawQuery(raw_query): axum::extract::RawQuery,
    body: Body,
) -> impl IntoResponse {
    if state.boot_config.read_only {
        return (
            StatusCode::METHOD_NOT_ALLOWED,
            "Read only mode, no proxy allowed",
        )
            .into_response();
    }
    if path.is_empty() {
        return (StatusCode::BAD_REQUEST, "No URI provided").into_response();
    }

    let target = match proxy_target_url(&state.egress, &path, raw_query.as_deref()) {
        Ok(url) => url,
        Err(e) => return (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };

    let mut fwd_headers: Vec<(String, String)> = Vec::new();
    let mut has_ua = false;
    for (k, v) in &headers {
        if let Some(name) = k.as_str().to_lowercase().strip_prefix("x-proxy-header-") {
            if name == "user-agent" {
                has_ua = true;
            }
            if let Ok(val) = v.to_str() {
                fwd_headers.push((name.to_string(), val.to_string()));
            }
        }
    }
    if !has_ua {
        fwd_headers.push(("user-agent".into(), "SilverBullet".into()));
    }

    tracing::info!("Proxying to {target}");

    let rmethod =
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::GET);
    // Forward the request body as a stream (so large uploads aren't buffered in
    // memory). GET/HEAD carry no body, so none is attached there — avoiding a
    // spurious chunked body on a bodyless request.
    let body = (!matches!(method, Method::GET | Method::HEAD))
        .then(|| reqwest::Body::wrap_stream(body.into_data_stream()));

    // The egress policy resolves, checks and connects to the target, and
    // follows redirects itself so every hop is checked.
    match state.egress.send(rmethod, target, &fwd_headers, body).await {
        Ok(resp) => {
            // Count only requests that reached upstream and returned a response
            // (increment after a successful proxy).
            if let Some(metrics) = state.metrics.as_ref() {
                metrics.proxy_requests.inc();
            }
            let status = resp.status().as_u16();
            let content_type = resp
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/octet-stream")
                .to_string();
            let resp_headers: Vec<(String, String)> = resp
                .headers()
                .iter()
                .filter_map(|(k, v)| {
                    v.to_str()
                        .ok()
                        .map(|v| (k.as_str().to_string(), v.to_string()))
                })
                .collect();

            let mut builder = Response::builder()
                .status(StatusCode::OK)
                .header("x-proxy-status-code", status.to_string())
                .header("content-type", &content_type);
            for (k, v) in resp_headers {
                builder = builder.header(format!("x-proxy-header-{k}"), v);
            }
            builder
                .body(Body::from_stream(resp.bytes_stream()))
                .unwrap()
        }
        Err(EgressError::Refused(refused)) => {
            tracing::warn!("Proxy refused: {refused}");
            (StatusCode::FORBIDDEN, refused.to_string()).into_response()
        }
        Err(e) => {
            tracing::error!("Proxy error: {e}");
            (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::proxy_target_url;
    use crate::state::ServerState;
    use crate::test_support::test_state;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use silverbullet_server_common::egress::{EgressPolicy, Resolver};
    use std::sync::Arc;
    use tower::ServiceExt;

    #[test]
    fn allowed_hosts_keep_http_others_https() {
        let policy = EgressPolicy::new(vec!["nas.test".into(), "10.0.0.5:11434".into()]);
        for host in ["nas.test:8080/api", "nas.test/x", "10.0.0.5:11434/api"] {
            let url = proxy_target_url(&policy, host, None).unwrap();
            assert_eq!(url.scheme(), "http", "{host}");
        }
        // Localhost-ish names get no special treatment any more.
        for host in [
            "api.example.test/v1",
            "example.test:8443/api",
            "127.0.0.1:8080/api",
            "10.0.0.5:9999/api",
        ] {
            let url = proxy_target_url(&policy, host, None).unwrap();
            assert_eq!(url.scheme(), "https", "{host}");
        }
        assert_eq!(
            proxy_target_url(&policy, "nas.test/y", Some("a=1"))
                .unwrap()
                .as_str(),
            "http://nas.test/y?a=1"
        );
    }

    #[test]
    fn entries_on_a_default_port_keep_http_on_that_port() {
        let policy = EgressPolicy::new(vec!["nas.test:80".into(), "10.0.0.5:443".into()]);
        for (target, expected) in [
            ("nas.test:80/x", "http://nas.test/x"),
            ("10.0.0.5:443/x", "http://10.0.0.5:443/x"),
            // A bare host is not the listed port: it stays https.
            ("nas.test/x", "https://nas.test/x"),
            ("10.0.0.5/x", "https://10.0.0.5/x"),
        ] {
            let url = proxy_target_url(&policy, target, None).unwrap();
            assert_eq!(url.as_str(), expected, "{target}");
        }
    }

    #[tokio::test]
    async fn a_listed_host_on_port_80_is_not_refused() {
        let mut s = test_state();
        s.egress = Arc::new(EgressPolicy::with_resolver(
            vec!["nas.test:80".into()],
            resolving_to("10.255.255.1"),
        ));
        let policy = s.egress.clone();
        let url = proxy_target_url(&policy, "nas.test:80/status", None).unwrap();
        // Nothing listens there; only the policy decision matters.
        let result = tokio::time::timeout(
            std::time::Duration::from_millis(300),
            policy.send(reqwest::Method::GET, url, &[], None),
        )
        .await;
        assert!(
            !matches!(
                result,
                Ok(Err(
                    silverbullet_server_common::egress::EgressError::Refused(_)
                ))
            ),
            "refused a listed host"
        );
        let (status, _) = proxy_get(Arc::new(s), "nas.test:81/status").await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    #[test]
    fn userinfo_cannot_smuggle_an_allowed_host() {
        let policy = EgressPolicy::new(vec!["nas.test".into()]);
        let url = proxy_target_url(&policy, "nas.test@127.0.0.1/x", None).unwrap();
        assert_eq!(url.scheme(), "https");
        assert_eq!(url.host_str(), Some("127.0.0.1"));
    }

    fn state_read_only(read_only: bool) -> Arc<ServerState> {
        let mut s = test_state();
        s.boot_config.read_only = read_only;
        Arc::new(s)
    }

    fn state_allowing(hosts: &[&str]) -> Arc<ServerState> {
        let mut s = test_state();
        s.egress = Arc::new(EgressPolicy::new(
            hosts.iter().map(|h| h.to_string()).collect(),
        ));
        Arc::new(s)
    }

    /// Resolves every name to `addr`, so tests need no DNS.
    fn resolving_to(addr: &'static str) -> Resolver {
        Arc::new(move |_| Box::pin(async move { Ok(vec![addr.parse().unwrap()]) }))
    }

    async fn serve(app: axum::Router) -> u16 {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        port
    }

    async fn proxy_get(state: Arc<ServerState>, target: &str) -> (StatusCode, String) {
        let resp = crate::build_router(state)
            .oneshot(
                Request::builder()
                    .uri(format!("/.proxy/{target}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = resp.status();
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, String::from_utf8_lossy(&body).into_owned())
    }

    #[tokio::test]
    async fn proxy_refuses_loopback() {
        let port =
            serve(axum::Router::new().route("/x", axum::routing::get(|| async { "secret" }))).await;
        for target in [format!("127.0.0.1:{port}/x"), format!("localhost:{port}/x")] {
            let (status, body) = proxy_get(state_allowing(&[]), &target).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{target}");
            assert!(!body.contains("secret"), "{target}");
        }
    }

    #[tokio::test]
    async fn proxy_refuses_private_ranges() {
        for target in [
            "10.0.0.1/x",
            "192.168.1.1/x",
            "169.254.169.254/latest/meta-data",
            "[::ffff:127.0.0.1]/x",
        ] {
            let (status, _) = proxy_get(state_allowing(&[]), target).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{target}");
        }
    }

    #[tokio::test]
    async fn a_name_resolving_to_loopback_is_refused() {
        let port =
            serve(axum::Router::new().route("/x", axum::routing::get(|| async { "secret" }))).await;
        let mut s = test_state();
        s.egress = Arc::new(EgressPolicy::with_resolver(
            vec![],
            resolving_to("127.0.0.1"),
        ));
        let (status, body) = proxy_get(Arc::new(s), &format!("rebind.example.test:{port}/x")).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(!body.contains("secret"));
    }

    #[tokio::test]
    async fn proxy_refuses_a_redirect_to_loopback() {
        let hit = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let seen = hit.clone();
        let secret = serve(axum::Router::new().route(
            "/secret",
            axum::routing::get(move || {
                let seen = seen.clone();
                async move {
                    seen.store(true, std::sync::atomic::Ordering::SeqCst);
                    "secret"
                }
            }),
        ))
        .await;
        let target = format!("http://127.0.0.1:{secret}/secret");
        let front = serve(axum::Router::new().route(
            "/go",
            axum::routing::get(move || {
                let target = target.clone();
                async move { axum::response::Redirect::temporary(&target) }
            }),
        ))
        .await;
        // The first hop is allowed by its port; the redirect target is not.
        let state = state_allowing(&[&format!("127.0.0.1:{front}")]);
        let (status, body) = proxy_get(state, &format!("127.0.0.1:{front}/go")).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(body.contains("internal address refused"), "{body}");
        assert!(!hit.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[tokio::test]
    async fn refusal_names_the_setting() {
        let (status, body) = proxy_get(state_allowing(&[]), "10.0.0.1/x").await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(body.contains("internal address refused"), "{body}");
        assert!(body.contains("proxy.allowHosts"), "{body}");
    }

    #[tokio::test]
    async fn allow_hosts_admits_a_listed_internal_host() {
        let port =
            serve(axum::Router::new().route("/x", axum::routing::get(|| async { "hello" }))).await;
        // By IP literal and port.
        let (status, body) = proxy_get(
            state_allowing(&[&format!("127.0.0.1:{port}")]),
            &format!("127.0.0.1:{port}/x"),
        )
        .await;
        assert_eq!((status, body.as_str()), (StatusCode::OK, "hello"));
        // By name: the resolved (loopback) address is the one connected to.
        let mut s = test_state();
        s.egress = Arc::new(EgressPolicy::with_resolver(
            vec!["nas.test".into()],
            resolving_to("127.0.0.1"),
        ));
        let (status, body) = proxy_get(Arc::new(s), &format!("nas.test:{port}/x")).await;
        assert_eq!((status, body.as_str()), (StatusCode::OK, "hello"));
        // A different port of the same IP stays refused.
        let (status, _) = proxy_get(
            state_allowing(&[&format!("127.0.0.1:{port}")]),
            &format!("127.0.0.1:{}/x", port.wrapping_add(1)),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn allow_hosts_change_applies_without_restart() {
        let port =
            serve(axum::Router::new().route("/x", axum::routing::get(|| async { "hello" }))).await;
        let state = state_allowing(&[]);
        let router = crate::build_router(state.clone());
        let get = |router: axum::Router| async move {
            router
                .oneshot(
                    Request::builder()
                        .uri(format!("/.proxy/127.0.0.1:{port}/x"))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap()
                .status()
        };
        assert_eq!(get(router.clone()).await, StatusCode::FORBIDDEN);
        state.egress.set_allow_hosts(&[format!("127.0.0.1:{port}")]);
        assert_eq!(get(router.clone()).await, StatusCode::OK);
        state.egress.set_allow_hosts(&[]);
        assert_eq!(get(router).await, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn read_only_rejects_proxy() {
        let resp = crate::build_router(state_read_only(true))
            .oneshot(
                Request::builder()
                    .uri("/.proxy/api.example.com/x")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::METHOD_NOT_ALLOWED);
    }

    #[tokio::test]
    async fn empty_path_is_400() {
        let resp = crate::build_router(state_read_only(false))
            .oneshot(
                Request::builder()
                    .uri("/.proxy/")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        // Either the wildcard captures empty → 400, or the route doesn't match → 404.
        assert!(
            resp.status() == StatusCode::BAD_REQUEST || resp.status() == StatusCode::NOT_FOUND,
            "got {}",
            resp.status()
        );
    }

    #[tokio::test]
    async fn forwards_to_upstream_with_header_rewriting() {
        // Throwaway upstream: echoes a forwarded request header into the body and
        // sets a custom response header.
        let upstream = axum::Router::new().route(
            "/echo",
            axum::routing::get(|headers: axum::http::HeaderMap| async move {
                let seen = headers
                    .get("x-test")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("none")
                    .to_string();
                (
                    [("x-upstream-marker", "yes")],
                    format!("upstream-saw:{seen}"),
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            axum::serve(listener, upstream).await.unwrap();
        });

        let resp = crate::build_router(state_allowing(&[&format!("127.0.0.1:{port}")]))
            .oneshot(
                Request::builder()
                    .uri(format!("/.proxy/127.0.0.1:{port}/echo"))
                    .header("x-proxy-header-x-test", "abc")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers().get("x-proxy-status-code").unwrap(), "200");
        assert!(
            resp.headers()
                .iter()
                .any(|(k, v)| k.as_str() == "x-proxy-header-x-upstream-marker" && v == "yes"),
            "missing rewritten upstream header in {:?}",
            resp.headers()
        );
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(&body[..], b"upstream-saw:abc");
    }

    #[tokio::test]
    async fn streams_request_body_and_response_body() {
        // Upstream echoes the request body back, so a successful round-trip
        // proves the request body is forwarded and the response is read back
        // (both via streaming, not buffered).
        let upstream = axum::Router::new().route(
            "/echo-body",
            axum::routing::post(|body: String| async move { format!("got:{body}") }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            axum::serve(listener, upstream).await.unwrap();
        });

        let resp = crate::build_router(state_allowing(&[&format!("127.0.0.1:{port}")]))
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/.proxy/127.0.0.1:{port}/echo-body"))
                    .header("content-type", "text/plain")
                    .body(Body::from("streamed-payload"))
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(&body[..], b"got:streamed-payload");
    }
}
