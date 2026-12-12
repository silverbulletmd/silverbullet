use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};
use silverbullet_server::auth::mcp::normalize_authority;

use crate::tool::{Caller, ToolSet};

const LATEST_INITIALIZE_VERSION: &str = "2025-11-25";
const SUPPORTED_INITIALIZE_VERSIONS: [&str; 2] = ["2025-06-18", "2025-11-25"];
const DISCOVER_VERSION: &str = "2026-07-28";
/// Freshness hint for the cacheable results (`tools/list`, `server/discover`);
/// both are static per authorization context, but `listChanged` is false so
/// clients have no push signal and must be told when to re-fetch.
const CACHE_TTL_MS: u64 = 300_000;

const MCP_SESSION_ID: HeaderName = HeaderName::from_static("mcp-session-id");

const PARSE_ERROR: i64 = -32700;
const INVALID_REQUEST: i64 = -32600;
const METHOD_NOT_FOUND: i64 = -32601;
const INVALID_PARAMS: i64 = -32602;
const HEADER_MISMATCH: i64 = -32020;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthFailure {
    /// No bearer was presented.
    Missing,
    InvalidToken,
    InsufficientScope,
}

pub trait Authenticate: Send + Sync {
    fn authenticate(&self, headers: &HeaderMap) -> Result<Caller, AuthFailure>;
    /// The RFC 9728 metadata URL to advertise in challenges, for hosts that
    /// serve it; without one the challenge names only a realm.
    fn resource_metadata(&self, _headers: &HeaderMap) -> Option<String> {
        None
    }
    /// A session id to return from `initialize`, given the client's declared
    /// name. None: stateless.
    fn begin_session(&self, _client_name: Option<&str>) -> Option<String> {
        None
    }
    /// Called for every request but `initialize`, before it runs, so a host
    /// can say which app sent it. `client_name` is the request's own
    /// `_meta` client name, which 2026-07-28-era clients send instead of a
    /// session.
    fn identify(&self, _caller: &mut Caller, _headers: &HeaderMap, _client_name: Option<&str>) {}
}

#[derive(Clone)]
pub(crate) struct McpState {
    pub tools: Arc<dyn ToolSet>,
    pub auth: Arc<dyn Authenticate>,
}

pub(crate) async fn handle(
    State(state): State<McpState>,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if method != Method::POST {
        return (StatusCode::METHOD_NOT_ALLOWED, [(header::ALLOW, "POST")]).into_response();
    }
    if !origin_allowed(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut caller = match state.auth.authenticate(&headers) {
        Ok(caller) => caller,
        Err(failure) => return challenge(&*state.auth, &headers, failure),
    };

    let request: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            return rpc_error(
                StatusCode::BAD_REQUEST,
                Value::Null,
                PARSE_ERROR,
                "parse error",
            )
        }
    };
    if request.is_array() {
        return rpc_error(
            StatusCode::BAD_REQUEST,
            Value::Null,
            INVALID_REQUEST,
            "batch requests are not supported",
        );
    }
    let Some(object) = request.as_object() else {
        return rpc_error(
            StatusCode::BAD_REQUEST,
            Value::Null,
            INVALID_REQUEST,
            "request must be a JSON object",
        );
    };
    let Some(id) = object.get("id").cloned() else {
        // Notifications, and responses to server requests we never send.
        return StatusCode::ACCEPTED.into_response();
    };
    let Some(rpc_method) = object.get("method").and_then(Value::as_str) else {
        return rpc_error(
            StatusCode::BAD_REQUEST,
            id,
            INVALID_REQUEST,
            "missing method",
        );
    };
    let params = object.get("params").cloned().unwrap_or(Value::Null);

    if let Some(message) = header_mismatch(&headers, rpc_method) {
        return rpc_error(StatusCode::BAD_REQUEST, id, HEADER_MISMATCH, &message);
    }

    let era = discover_era(&headers, rpc_method);
    let session = (rpc_method == "initialize")
        .then(|| {
            let client_name = params.pointer("/clientInfo/name").and_then(Value::as_str);
            state.auth.begin_session(client_name)
        })
        .flatten();
    if rpc_method != "initialize" {
        let client_name = params
            .pointer("/_meta/io.modelcontextprotocol~1clientInfo/name")
            .and_then(Value::as_str);
        state.auth.identify(&mut caller, &headers, client_name);
    }
    let outcome = match rpc_method {
        "initialize" => Ok(initialize(&*state.tools, &params)),
        "server/discover" => Ok(discover(&*state.tools)),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(list_tools(&*state.tools)),
        "tools/call" => call_tool(&*state.tools, &caller, params).await,
        other => Err((METHOD_NOT_FOUND, format!("method not found: {other}"))),
    };
    match outcome {
        Ok(mut result) => {
            if era {
                complete_result(rpc_method, &mut result);
            }
            let body = axum::Json(json!({ "jsonrpc": "2.0", "id": id, "result": result }));
            match session.and_then(|s| HeaderValue::from_str(&s).ok()) {
                Some(value) => ([(MCP_SESSION_ID, value)], body).into_response(),
                None => body.into_response(),
            }
        }
        Err((code, message)) => rpc_error(StatusCode::OK, id, code, &message),
    }
}

/// Results in the 2026-07-28 era carry a required `resultType`; the
/// discovery and list results additionally implement `CacheableResult` and
/// must carry `ttlMs` and `cacheScope`. The tool set varies with the
/// caller's granted scopes, so cached responses are never shareable: private.
fn complete_result(rpc_method: &str, result: &mut Value) {
    let Some(map) = result.as_object_mut() else {
        return;
    };
    map.insert("resultType".into(), json!("complete"));
    if matches!(rpc_method, "tools/list" | "server/discover") {
        map.insert("ttlMs".into(), json!(CACHE_TTL_MS));
        map.insert("cacheScope".into(), json!("private"));
    }
}

fn rpc_error(status: StatusCode, id: Value, code: i64, message: &str) -> Response {
    (
        status,
        axum::Json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": code, "message": message },
        })),
    )
        .into_response()
}

fn challenge(auth: &dyn Authenticate, headers: &HeaderMap, failure: AuthFailure) -> Response {
    let (status, error) = match failure {
        AuthFailure::Missing => (StatusCode::UNAUTHORIZED, None),
        AuthFailure::InvalidToken => (StatusCode::UNAUTHORIZED, Some("invalid_token")),
        AuthFailure::InsufficientScope => (StatusCode::FORBIDDEN, Some("insufficient_scope")),
    };
    let mut value = match auth.resource_metadata(headers) {
        Some(url) => format!("Bearer resource_metadata=\"{url}\", scope=\"mcp\""),
        None => "Bearer realm=\"SilverBullet MCP\"".to_owned(),
    };
    if let Some(error) = error {
        value.push_str(&format!(", error=\"{error}\""));
    }
    (status, [(header::WWW_AUTHENTICATE, value)]).into_response()
}

/// A present `Origin` must name this server's own authority. A reverse proxy
/// that rewrites `Host` announces the public one in `X-Forwarded-Host`; a
/// chain of proxies lists several, the client-facing one first.
fn origin_allowed(headers: &HeaderMap) -> bool {
    let Some(origin) = headers.get(header::ORIGIN) else {
        return true;
    };
    let Ok(origin) = origin.to_str() else {
        return false;
    };
    let (scheme, rest) = origin.split_once("://").unwrap_or(("", origin));
    let origin_authority = rest.split('/').next().unwrap_or("");
    let own = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(header::HOST))
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .unwrap_or("")
        .trim();
    let scheme = scheme.to_ascii_lowercase();
    !own.is_empty()
        && normalize_authority(origin_authority, &scheme) == normalize_authority(own, &scheme)
}

/// The 2026-07-28 era is announced by its routing header, or by the
/// `server/discover` probe that a client sends before negotiating one.
fn discover_era(headers: &HeaderMap, rpc_method: &str) -> bool {
    rpc_method == "server/discover"
        || headers
            .get("mcp-protocol-version")
            .and_then(|v| v.to_str().ok())
            == Some(DISCOVER_VERSION)
}

/// For the 2026-07-28 era the routing headers must agree with the body.
fn header_mismatch(headers: &HeaderMap, rpc_method: &str) -> Option<String> {
    if !discover_era(headers, rpc_method) {
        return None;
    }
    let version = headers
        .get("mcp-protocol-version")
        .and_then(|v| v.to_str().ok());
    let declared_method = headers.get("mcp-method").and_then(|v| v.to_str().ok());
    if version.is_some_and(|v| v != DISCOVER_VERSION) {
        return Some("MCP-Protocol-Version header does not match the request".into());
    }
    if declared_method.is_some_and(|m| m != rpc_method) {
        return Some("Mcp-Method header does not match the request method".into());
    }
    None
}

fn capabilities() -> Value {
    json!({ "tools": { "listChanged": false } })
}

fn server_info(tools: &dyn ToolSet) -> Value {
    json!({ "name": "silverbullet", "title": "SilverBullet", "version": tools.version() })
}

fn initialize(tools: &dyn ToolSet, params: &Value) -> Value {
    let requested = params.get("protocolVersion").and_then(Value::as_str);
    let version = requested
        .filter(|v| SUPPORTED_INITIALIZE_VERSIONS.contains(v))
        .unwrap_or(LATEST_INITIALIZE_VERSION);
    json!({
        "protocolVersion": version,
        "capabilities": capabilities(),
        "serverInfo": server_info(tools),
        "instructions": tools.instructions(),
    })
}

fn discover(tools: &dyn ToolSet) -> Value {
    json!({
        "supportedVersions": [DISCOVER_VERSION],
        "capabilities": capabilities(),
        "serverInfo": server_info(tools),
        "instructions": tools.instructions(),
    })
}

fn list_tools(tools: &dyn ToolSet) -> Value {
    let defs: Vec<Value> = tools
        .tools()
        .into_iter()
        .map(|t| {
            json!({
                "name": t.name,
                "title": t.title,
                "description": t.description,
                "inputSchema": t.input_schema,
                "annotations": t.annotations,
            })
        })
        .collect();
    json!({ "tools": defs })
}

async fn call_tool(
    tools: &dyn ToolSet,
    caller: &Caller,
    params: Value,
) -> Result<Value, (i64, String)> {
    let Some(name) = params.get("name").and_then(Value::as_str) else {
        return Err((INVALID_PARAMS, "tools/call requires a tool name".into()));
    };
    let args = match params.get("arguments") {
        None | Some(Value::Null) => json!({}),
        Some(v) if v.is_object() => v.clone(),
        Some(_) => return Err((INVALID_PARAMS, "arguments must be an object".into())),
    };
    Ok(tools.call(caller, name, args).await)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use async_trait::async_trait;
    use axum::body::{to_bytes, Body};
    use axum::http::{Request, Response};
    use axum::Router;
    use serde_json::{json, Value};
    use tower::ServiceExt;

    use super::*;
    use crate::tool::{text_result, ToolDef, ToolResult};

    struct FakeTools;

    #[async_trait]
    impl ToolSet for FakeTools {
        fn tools(&self) -> Vec<ToolDef> {
            vec![ToolDef {
                name: "echo",
                title: "Echo",
                description: "Echo text".into(),
                input_schema: json!({"type": "object"}),
                annotations: json!({"readOnlyHint": true}),
            }]
        }
        fn instructions(&self) -> String {
            "Use help first.".into()
        }
        fn version(&self) -> String {
            "9.8.7".into()
        }
        async fn call(&self, _caller: &Caller, _name: &str, args: Value) -> ToolResult {
            text_result(args["text"].as_str().unwrap_or(""))
        }
    }

    struct FakeAuth;

    impl Authenticate for FakeAuth {
        fn authenticate(&self, headers: &HeaderMap) -> Result<Caller, AuthFailure> {
            match headers.get("authorization").and_then(|v| v.to_str().ok()) {
                None => Err(AuthFailure::Missing),
                Some("Bearer ok") => Ok(Caller::local("tester")),
                Some("Bearer narrow") => Err(AuthFailure::InsufficientScope),
                Some(_) => Err(AuthFailure::InvalidToken),
            }
        }
    }

    fn app() -> Router {
        crate::mcp_router(Arc::new(FakeTools), Arc::new(FakeAuth))
    }

    async fn send(
        method: &str,
        headers: &[(&str, &str)],
        body: Option<Value>,
    ) -> (Response<Body>, Vec<u8>) {
        let mut req = Request::builder().method(method).uri("/.mcp");
        for (k, v) in headers {
            req = req.header(*k, *v);
        }
        let body = body.map_or(Body::empty(), |b| Body::from(b.to_string()));
        let res = app().oneshot(req.body(body).unwrap()).await.unwrap();
        let (parts, body) = res.into_parts();
        let bytes = to_bytes(body, usize::MAX).await.unwrap().to_vec();
        (Response::from_parts(parts, Body::empty()), bytes)
    }

    async fn rpc(body: Value) -> Value {
        let (res, bytes) = send("POST", &[("authorization", "Bearer ok")], Some(body)).await;
        assert_eq!(res.status(), 200);
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn rpc_versioned(body: Value) -> Value {
        let (res, bytes) = send(
            "POST",
            &[
                ("authorization", "Bearer ok"),
                ("mcp-protocol-version", DISCOVER_VERSION),
            ],
            Some(body),
        )
        .await;
        assert_eq!(res.status(), 200);
        serde_json::from_slice(&bytes).unwrap()
    }

    fn req(method: &str, params: Value) -> Value {
        json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
    }

    #[tokio::test]
    async fn post_without_bearer_is_401_with_www_authenticate() {
        let (res, _) = send("POST", &[], Some(req("ping", json!({})))).await;
        assert_eq!(res.status(), 401);
        let challenge = res.headers()[header::WWW_AUTHENTICATE].to_str().unwrap();
        assert!(challenge.starts_with("Bearer"));
    }

    #[tokio::test]
    async fn challenge_without_resource_metadata_keeps_realm() {
        let challenge = |res: &Response<Body>| {
            res.headers()[header::WWW_AUTHENTICATE]
                .to_str()
                .unwrap()
                .to_owned()
        };
        let (res, _) = send("POST", &[], Some(req("ping", json!({})))).await;
        assert_eq!(challenge(&res), "Bearer realm=\"SilverBullet MCP\"");
        let (res, _) = send(
            "POST",
            &[("authorization", "Bearer wrong")],
            Some(req("ping", json!({}))),
        )
        .await;
        assert_eq!(res.status(), 401);
        assert_eq!(
            challenge(&res),
            "Bearer realm=\"SilverBullet MCP\", error=\"invalid_token\""
        );
        let (res, _) = send(
            "POST",
            &[("authorization", "Bearer narrow")],
            Some(req("ping", json!({}))),
        )
        .await;
        assert_eq!(res.status(), 403);
        assert_eq!(
            challenge(&res),
            "Bearer realm=\"SilverBullet MCP\", error=\"insufficient_scope\""
        );
    }

    #[tokio::test]
    async fn initialize_echoes_supported_version() {
        let (res, bytes) = send(
            "POST",
            &[("authorization", "Bearer ok")],
            Some(req("initialize", json!({"protocolVersion": "2025-06-18"}))),
        )
        .await;
        assert!(res.headers().get("mcp-session-id").is_none());
        let v: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["result"]["protocolVersion"], "2025-06-18");
        assert!(v["result"]["capabilities"]["tools"].is_object());
        assert_eq!(v["result"]["instructions"], FakeTools.instructions());
    }

    #[derive(Default)]
    struct SessionAuth {
        named: std::sync::Mutex<Vec<Option<String>>>,
        identified: std::sync::Mutex<Vec<(Option<String>, Option<String>)>>,
    }

    impl Authenticate for SessionAuth {
        fn authenticate(&self, _headers: &HeaderMap) -> Result<Caller, AuthFailure> {
            Ok(Caller::local("tester"))
        }
        fn begin_session(&self, client_name: Option<&str>) -> Option<String> {
            self.named
                .lock()
                .unwrap()
                .push(client_name.map(str::to_owned));
            Some("s-1".into())
        }
        fn identify(&self, _caller: &mut Caller, headers: &HeaderMap, client_name: Option<&str>) {
            let session = headers
                .get("mcp-session-id")
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned);
            self.identified
                .lock()
                .unwrap()
                .push((session, client_name.map(str::to_owned)));
        }
    }

    #[tokio::test]
    async fn each_request_names_its_app_to_the_host() {
        let auth = Arc::new(SessionAuth::default());
        let router = crate::mcp_router(Arc::new(FakeTools), auth.clone());
        let post = |body: Value, headers: &[(&str, &str)]| {
            let mut req = Request::builder().method("POST").uri("/.mcp");
            for (k, v) in headers {
                req = req.header(*k, *v);
            }
            req.body(Body::from(body.to_string())).unwrap()
        };
        let initialize = req(
            "initialize",
            json!({"clientInfo": {"name": "Notes Helper", "version": "1.0"}}),
        );
        router.clone().oneshot(post(initialize, &[])).await.unwrap();
        let ping = req("ping", json!({}));
        router
            .clone()
            .oneshot(post(ping, &[("mcp-session-id", "s-1")]))
            .await
            .unwrap();
        let modern_call = req(
            "tools/call",
            json!({"name": "echo", "arguments": {"text": "hi"}, "_meta": {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientInfo": {"name": "Garden Planner", "version": "2.0"},
                "io.modelcontextprotocol/clientCapabilities": {},
            }}),
        );
        let res = router
            .oneshot(post(
                modern_call,
                &[
                    ("mcp-protocol-version", "2026-07-28"),
                    ("mcp-method", "tools/call"),
                ],
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), 200);
        assert_eq!(
            *auth.identified.lock().unwrap(),
            vec![
                (Some("s-1".to_owned()), None),
                (None, Some("Garden Planner".to_owned())),
            ]
        );
    }

    #[tokio::test]
    async fn initialize_returns_session_id_when_host_starts_one() {
        let auth = Arc::new(SessionAuth::default());
        let router = crate::mcp_router(Arc::new(FakeTools), auth.clone());
        let post = |body: Value| {
            Request::builder()
                .method("POST")
                .uri("/.mcp")
                .body(Body::from(body.to_string()))
                .unwrap()
        };
        let res = router
            .clone()
            .oneshot(post(req(
                "initialize",
                json!({
                    "protocolVersion": "2025-11-25",
                    "clientInfo": {"name": "Notes Helper", "version": "1.0"},
                }),
            )))
            .await
            .unwrap();
        assert_eq!(res.status(), 200);
        assert_eq!(res.headers()["mcp-session-id"], "s-1");
        assert_eq!(
            *auth.named.lock().unwrap(),
            vec![Some("Notes Helper".to_owned())]
        );

        let res = router.oneshot(post(req("ping", json!({})))).await.unwrap();
        assert!(res.headers().get("mcp-session-id").is_none());
        assert_eq!(auth.named.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn initialize_unknown_version_answers_latest_initialize_era() {
        let v = rpc(req("initialize", json!({"protocolVersion": "2024-01-01"}))).await;
        assert_eq!(v["result"]["protocolVersion"], "2025-11-25");
    }

    #[tokio::test]
    async fn server_discover_returns_instructions_and_capabilities() {
        let (res, bytes) = send(
            "POST",
            &[
                ("authorization", "Bearer ok"),
                ("mcp-protocol-version", "2026-07-28"),
            ],
            Some(req("server/discover", json!({}))),
        )
        .await;
        assert_eq!(res.status(), 200);
        let v: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["result"]["instructions"], "Use help first.");
        assert!(v["result"]["capabilities"]["tools"].is_object());
        assert_eq!(v["result"]["resultType"], "complete");
        assert_eq!(v["result"]["cacheScope"], "private");
        assert_eq!(v["result"]["ttlMs"], CACHE_TTL_MS);
    }

    #[tokio::test]
    async fn discover_with_mismatched_headers_is_400_32020() {
        for headers in [
            vec![("mcp-protocol-version", "2025-06-18")],
            vec![
                ("mcp-protocol-version", "2026-07-28"),
                ("mcp-method", "tools/list"),
            ],
        ] {
            let mut all = vec![("authorization", "Bearer ok")];
            all.extend(headers);
            let (res, bytes) = send("POST", &all, Some(req("server/discover", json!({})))).await;
            assert_eq!(res.status(), 400);
            let v: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(v["error"]["code"], -32020);
        }
    }

    #[tokio::test]
    async fn tools_list_returns_defs() {
        let v = rpc(req("tools/list", json!({}))).await;
        let tool = &v["result"]["tools"][0];
        assert_eq!(tool["name"], "echo");
        assert!(tool["inputSchema"].is_object());
        assert!(tool["annotations"].is_object());
        assert!(
            v["result"].get("resultType").is_none(),
            "pre-2026-07-28 results keep their shape"
        );
    }

    #[tokio::test]
    async fn discover_era_tools_list_is_a_cacheable_complete_result() {
        let v = rpc_versioned(req("tools/list", json!({}))).await;
        assert_eq!(v["result"]["resultType"], "complete");
        assert_eq!(v["result"]["cacheScope"], "private");
        assert_eq!(v["result"]["ttlMs"], CACHE_TTL_MS);
        assert_eq!(v["result"]["tools"][0]["name"], "echo");
    }

    #[tokio::test]
    async fn discover_era_tools_call_carries_result_type() {
        let v = rpc_versioned(req(
            "tools/call",
            json!({"name": "echo", "arguments": {"text": "hi"}}),
        ))
        .await;
        assert_eq!(v["result"]["resultType"], "complete");
        assert_eq!(v["result"]["content"][0]["text"], "hi");
        assert!(v["result"].get("ttlMs").is_none());
    }

    #[tokio::test]
    async fn discover_era_ping_is_a_complete_result() {
        let v = rpc_versioned(req("ping", json!({}))).await;
        assert_eq!(v["result"], json!({"resultType": "complete"}));
    }

    #[tokio::test]
    async fn tools_call_dispatches() {
        let v = rpc(req(
            "tools/call",
            json!({"name": "echo", "arguments": {"text": "hi"}}),
        ))
        .await;
        assert_eq!(v["result"]["content"][0]["text"], "hi");
    }

    #[tokio::test]
    async fn tools_call_without_name_is_invalid_params() {
        let v = rpc(req("tools/call", json!({}))).await;
        assert_eq!(v["error"]["code"], -32602);
    }

    #[tokio::test]
    async fn notification_gets_202() {
        let (res, bytes) = send(
            "POST",
            &[("authorization", "Bearer ok")],
            Some(json!({"jsonrpc": "2.0", "method": "notifications/initialized"})),
        )
        .await;
        assert_eq!(res.status(), 202);
        assert!(bytes.is_empty());
    }

    #[tokio::test]
    async fn get_and_delete_are_405() {
        for m in ["GET", "DELETE"] {
            let (res, _) = send(m, &[("authorization", "Bearer ok")], None).await;
            assert_eq!(res.status(), 405, "{m}");
        }
    }

    #[tokio::test]
    async fn foreign_origin_is_403() {
        let (res, _) = send(
            "POST",
            &[
                ("authorization", "Bearer ok"),
                ("origin", "https://evil.example"),
                ("host", "notes.example.test"),
            ],
            Some(req("ping", json!({}))),
        )
        .await;
        assert_eq!(res.status(), 403);
    }

    #[tokio::test]
    async fn same_origin_and_missing_origin_are_allowed() {
        let (res, _) = send(
            "POST",
            &[
                ("authorization", "Bearer ok"),
                ("origin", "https://notes.example.test"),
                ("host", "notes.example.test"),
                ("x-forwarded-proto", "https"),
            ],
            Some(req("ping", json!({}))),
        )
        .await;
        assert_eq!(res.status(), 200);
        let (res, _) = send(
            "POST",
            &[
                ("authorization", "Bearer ok"),
                ("host", "notes.example.test"),
            ],
            Some(req("ping", json!({}))),
        )
        .await;
        assert_eq!(res.status(), 200);
    }

    #[tokio::test]
    async fn forwarded_host_takes_precedence_for_origin() {
        let (res, _) = send(
            "POST",
            &[
                ("authorization", "Bearer ok"),
                ("origin", "https://public.example.test"),
                ("host", "internal:3000"),
                ("x-forwarded-host", "public.example.test"),
            ],
            Some(req("ping", json!({}))),
        )
        .await;
        assert_eq!(res.status(), 200);
    }

    async fn origin_status(origin: &str, host_headers: &[(&str, &str)]) -> u16 {
        let mut headers = vec![("authorization", "Bearer ok"), ("origin", origin)];
        headers.extend_from_slice(host_headers);
        let (res, _) = send("POST", &headers, Some(req("ping", json!({})))).await;
        res.status().as_u16()
    }

    #[tokio::test]
    async fn forwarded_host_list_uses_the_first_entry() {
        let chain = [
            ("host", "internal:3000"),
            ("x-forwarded-host", "public.example.test, proxy.internal"),
        ];
        assert_eq!(
            origin_status("https://public.example.test", &chain).await,
            200
        );
        assert_eq!(origin_status("https://proxy.internal", &chain).await, 403);
    }

    #[tokio::test]
    async fn default_ports_are_normalized() {
        let host = [("host", "notes.example.test")];
        assert_eq!(
            origin_status("https://notes.example.test:443", &host).await,
            200
        );
        assert_eq!(
            origin_status("http://notes.example.test:80", &host).await,
            200
        );
        assert_eq!(
            origin_status(
                "https://notes.example.test",
                &[("host", "notes.example.test:443")]
            )
            .await,
            200
        );
        assert_eq!(
            origin_status("http://notes.example.test:443", &host).await,
            403
        );
        assert_eq!(
            origin_status("https://notes.example.test:8443", &host).await,
            403
        );
    }

    #[tokio::test]
    async fn server_info_reports_the_build_version() {
        let v = rpc(req("initialize", json!({"protocolVersion": "2025-11-25"}))).await;
        assert_eq!(v["result"]["serverInfo"]["version"], "9.8.7");
        let v = rpc(req("server/discover", json!({}))).await;
        assert_eq!(v["result"]["serverInfo"]["version"], "9.8.7");
    }

    #[tokio::test]
    async fn unknown_method_is_jsonrpc_error_32601() {
        let v = rpc(req("nope/nothing", json!({}))).await;
        assert_eq!(v["error"]["code"], -32601);
        assert_eq!(v["id"], 1);
    }

    #[tokio::test]
    async fn batch_array_is_rejected_32600() {
        let (res, bytes) = send(
            "POST",
            &[("authorization", "Bearer ok")],
            Some(json!([req("ping", json!({}))])),
        )
        .await;
        assert_eq!(res.status(), 400);
        let v: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["error"]["code"], -32600);
    }

    #[tokio::test]
    async fn ping_returns_empty_result() {
        let v = rpc(req("ping", json!({}))).await;
        assert_eq!(v["result"], json!({}));
    }

    #[tokio::test]
    async fn oversized_body_is_413() {
        let big = "x".repeat(16 * 1024 * 1024 + 1);
        let (res, _) = send(
            "POST",
            &[("authorization", "Bearer ok")],
            Some(req("ping", json!({"pad": big}))),
        )
        .await;
        assert_eq!(res.status(), 413);
    }
}
