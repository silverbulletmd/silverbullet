//! A read-only MCP connection to one local space.

use std::io::{BufRead, Read, Write};
use std::sync::Arc;

use async_trait::async_trait;
use axum::body::Body;
use axum::http::{HeaderMap, Method, Request};
use serde_json::Value;
use silverbullet_server_mcp::{
    AuthFailure, Authenticate, Caller, HostError, McpHost, SpaceInfo, SpaceRequest, SpaceResponse,
    ToolDef, ToolResult, ToolSet, Tools,
};
use tower::ServiceExt;

const SPACE_ID: &str = "site";
const REQUEST_LIMIT: u64 = 16 * 1024 * 1024;
const RESPONSE_LIMIT: usize = 32 * 1024 * 1024;

struct LocalHost {
    router: axum::Router,
    name: String,
}

#[async_trait]
impl McpHost for LocalHost {
    fn spaces(&self, _: &Caller) -> Vec<SpaceInfo> {
        vec![SpaceInfo {
            id: SPACE_ID.into(),
            name: self.name.clone(),
            runtime: false,
            description: None,
            listed: true,
            read_only: true,
        }]
    }

    async fn request(
        &self,
        _: &Caller,
        space: &str,
        req: SpaceRequest,
    ) -> Result<SpaceResponse, HostError> {
        if space != SPACE_ID {
            return Err(HostError::NotAvailable(format!(
                "space \"{space}\" is not available"
            )));
        }
        if req.method != Method::GET
            && !(req.method == Method::POST && req.path_and_query == "/.search/query")
        {
            return Err(HostError::ReadOnly("This space is read-only.".into()));
        }
        let response = if req.method == Method::GET && req.path_and_query == "/.help" {
            silverbullet_server::router::local_help(self.router.clone()).await
        } else {
            let mut builder = Request::builder()
                .method(req.method)
                .uri(req.path_and_query)
                .header("host", "localhost");
            for (name, value) in req.headers {
                builder = builder.header(name, value);
            }
            let request = builder
                .body(Body::from(req.body))
                .map_err(|e| HostError::Unavailable(format!("invalid request: {e}")))?;
            match self.router.clone().oneshot(request).await {
                Ok(response) => response,
                Err(never) => match never {},
            }
        };
        let (parts, body) = response.into_parts();
        let body = axum::body::to_bytes(body, RESPONSE_LIMIT)
            .await
            .map_err(|e| HostError::Unavailable(format!("could not read response: {e}")))?;
        Ok(SpaceResponse {
            status: parts.status,
            headers: parts.headers,
            body: body.to_vec(),
        })
    }
}

struct ReadOnlyTools(Tools);

fn allowed(name: &str) -> bool {
    matches!(name, "help" | "read" | "search")
}

#[async_trait]
impl ToolSet for ReadOnlyTools {
    fn tools(&self) -> Vec<ToolDef> {
        self.0
            .tools()
            .into_iter()
            .filter(|tool| allowed(tool.name))
            .collect()
    }

    fn instructions(&self) -> String {
        "This is a read-only SilverBullet space. Call `help` first, then use `read` and \
         `search` to explore its pages. Rendered reads and the runtime are unavailable."
            .into()
    }

    fn version(&self) -> String {
        self.0.version()
    }

    async fn call(&self, caller: &Caller, name: &str, args: Value) -> ToolResult {
        if !allowed(name) {
            return silverbullet_server_mcp::error_result(format!(
                "tool \"{name}\" is not available"
            ));
        }
        self.0.call(caller, name, args).await
    }
}

struct LocalAuth;

impl Authenticate for LocalAuth {
    fn authenticate(&self, _: &HeaderMap) -> Result<Caller, AuthFailure> {
        Ok(Caller::local("local"))
    }
}

pub(crate) async fn run(folder: Option<String>) -> Result<(), String> {
    let env = |key: &str| match key {
        "SB_NAME" | "SB_SPACE_IGNORE" => std::env::var(key).ok(),
        _ => None,
    };
    let settings =
        crate::publish::publish_settings(Some(folder.unwrap_or_else(|| ".".into())), &env)?;
    let mut config = crate::config::Config::from_env(
        Some("127.0.0.1".into()),
        Some(0),
        Some(settings.folder.to_string_lossy().into_owned()),
    )?;
    config.metrics_port = None;
    let source = crate::multi::StackSource::InMemory(crate::publish::publish_source(&settings));
    let (router, _) =
        crate::multi::build_multi_stack(&config, source, None, Box::new(crate::multi::NoExtension))
            .await?;
    let host = Arc::new(LocalHost {
        router,
        name: settings.name,
    });
    let tools =
        Tools::new(host, crate::VERSION).with_bundled_pages(crate::multi::bundled_std_pages());
    let router =
        silverbullet_server_mcp::mcp_router(Arc::new(ReadOnlyTools(tools)), Arc::new(LocalAuth));

    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut input = stdin.lock();
    let mut output = stdout.lock();
    loop {
        let mut line = Vec::new();
        let count = (&mut input)
            .take(REQUEST_LIMIT + 1)
            .read_until(b'\n', &mut line)
            .map_err(|e| format!("could not read MCP request: {e}"))?;
        if count == 0 {
            return Ok(());
        }
        if count as u64 > REQUEST_LIMIT {
            return Err("MCP request exceeds the size limit".into());
        }
        let request = Request::builder()
            .method(Method::POST)
            .uri("/.mcp")
            .body(Body::from(line))
            .map_err(|e| format!("could not build MCP request: {e}"))?;
        let response = match router.clone().oneshot(request).await {
            Ok(response) => response,
            Err(never) => match never {},
        };
        let body = axum::body::to_bytes(response.into_body(), RESPONSE_LIMIT)
            .await
            .map_err(|e| format!("could not read MCP response: {e}"))?;
        if !body.is_empty() {
            output
                .write_all(&body)
                .and_then(|_| output.write_all(b"\n"))
                .and_then(|_| output.flush())
                .map_err(|e| format!("could not write MCP response: {e}"))?;
        }
    }
}
