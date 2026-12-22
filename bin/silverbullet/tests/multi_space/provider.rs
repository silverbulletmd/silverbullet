//! A `MultiStackExtension::runtime_provider` supplies a space's runtime.

use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::http::{Request, StatusCode};
use silverbullet::multi::{build_multi_stack, MultiStackExtension, StackSource};
use silverbullet_server::runtime::{
    LogEntry, RuntimeBackend, RuntimeError, RuntimeProvider, RuntimeSpace,
};
use tower::ServiceExt;

use super::*;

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

/// The spaces it was asked for, by id.
#[derive(Default)]
struct Provider(Mutex<Vec<String>>);
impl RuntimeProvider for Provider {
    fn runtime_for(&self, space: RuntimeSpace) -> Option<Arc<dyn RuntimeBackend>> {
        self.0.lock().unwrap().push(space.space_id);
        Some(Arc::new(Stub))
    }
}

struct WithProvider(Arc<Provider>);
impl MultiStackExtension for WithProvider {
    fn runtime_provider(&self) -> Option<Arc<dyn RuntimeProvider>> {
        Some(self.0.clone())
    }
}

/// `root` with one writable space at `/work` and the runtime API switched as
/// `runtime_api`, and an admin API token.
fn provision_runtime(root: &std::path::Path, runtime_api: bool) -> String {
    let space: FirstSpace = serde_json::from_value(serde_json::json!({
        "name": "Work",
        "prefix": "/work",
        "revisions": "disabled",
    }))
    .unwrap();
    provision(root, Some(space));
    let path = root.join("server.json");
    let mut config: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    config["runtimeApi"] = serde_json::Value::Bool(runtime_api);
    std::fs::write(&path, config.to_string()).unwrap();
    let users = silverbullet_server::multi::users::UserStore::open(root)
        .unwrap()
        .unwrap();
    users.create_token(ADMIN_USER, "test").unwrap()
}

async fn lua(runtime_api: bool) -> (StatusCode, String, Vec<String>) {
    let root = tempfile::tempdir().unwrap();
    let token = provision_runtime(root.path(), runtime_api);
    let provider = Arc::new(Provider::default());
    let config = silverbullet::config::Config::from_env(
        Some("127.0.0.1".into()),
        Some(free_port()),
        Some(root.path().to_string_lossy().into_owned()),
    )
    .unwrap();
    let (router, _) = build_multi_stack(
        &config,
        StackSource::DataRoot(root.path().to_path_buf()),
        None,
        Box::new(WithProvider(provider.clone())),
    )
    .await
    .unwrap();
    let response = router
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/work/.runtime/lua")
                .header("host", "localhost")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::from("1 + 1"))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let asked = provider.0.lock().unwrap().clone();
    (status, String::from_utf8_lossy(&body).into_owned(), asked)
}

#[tokio::test]
async fn provider_runtime_serves_lua() {
    let (status, body, asked) = lua(true).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body.contains("from the provider"), "{body}");
    assert_eq!(asked.len(), 1, "{asked:?}");
}

#[tokio::test]
async fn provider_runtime_follows_the_runtime_api_switch() {
    let (status, body, _) = lua(false).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body}");
    assert!(body.contains("Runtime API is not enabled"), "{body}");
}
