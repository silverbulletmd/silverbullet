use std::{collections::HashSet, convert::Infallible, sync::Arc};

use axum::body::{Body, Bytes};
use axum::extract::{Extension, State};
use axum::http::StatusCode;
use axum::response::Response;
use serde::Deserialize;
use serde_json::{json, Value};
use silverbullet_server_common::{revision::sha256_hex, SpaceError};
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;

use crate::auth::Actor;
use crate::router::{has_empty_segment_or_backslash, is_hidden_path, run_blocking};
use crate::state::ServerState;

pub(crate) const PATH: &str = "/.sync/pull";
pub(crate) const REQUEST_BYTES: usize = 256 * 1024;
const MAX_PATHS: usize = 512;
const FILE_BYTES: usize = 8 * 1024 * 1024;
const RESPONSE_BYTES: usize = 20 * 1024 * 1024;
const HEADER_BYTES: usize = 64 * 1024;
/// Room kept back for each path still to come, so a response that runs out of
/// budget can still defer the rest and end: a defer frame, or the end frame.
const DEFER_RESERVE: usize = 128;

#[derive(Deserialize)]
struct Pull {
    version: u32,
    paths: Vec<String>,
    include: Vec<String>,
}

pub async fn handle_pull(
    State(state): State<Arc<ServerState>>,
    Extension(actor): Extension<Actor>,
    body: Bytes,
) -> Result<Response, StatusCode> {
    let request: Pull = serde_json::from_slice(&body).map_err(|_| StatusCode::BAD_REQUEST)?;
    if request.version != 1 {
        return Err(StatusCode::NOT_ACCEPTABLE);
    }
    let count = request.paths.len();
    if count > MAX_PATHS {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }
    let mut seen = HashSet::new();
    if count == 0
        || !request.include.iter().any(|f| f == "files")
        || request.paths.iter().any(|path| {
            has_empty_segment_or_backslash(path)
                || is_hidden_path(path)
                || path.contains('\0')
                || !seen.insert(path)
        })
    {
        return Err(StatusCode::BAD_REQUEST);
    }

    let (tx, rx) = mpsc::channel::<Result<Bytes, Infallible>>(1);
    let response = Response::builder()
        .header("Content-Type", "application/vnd.silverbullet.pull")
        .header("Cache-Control", "private, no-store")
        .header("X-Space-Path", &state.client_space_path)
        .header("X-SilverBullet-Owner", state.share_owner_id(&actor))
        .body(Body::from_stream(ReceiverStream::new(rx)))
        .unwrap();
    tokio::spawn(async move {
        let begin = frame(
            json!({"type":"begin","count":count,"version":1,"include":["files"]}),
            &[],
        );
        let mut remaining = RESPONSE_BYTES - begin.len();
        if tx.send(Ok(begin)).await.is_err() {
            return;
        }
        let rules = Arc::new(state.read_only_folders_for(&actor));
        let mut budget = FILE_BYTES;
        for (i, path) in request.paths.into_iter().enumerate() {
            // Reserve capacity before starting a disk read. A stalled client
            // must not hold a blocking thread while the HTTP body drains.
            let Ok(slot) = tx.reserve().await else { return };
            let state = state.clone();
            let rules = rules.clone();
            let result = run_blocking(move || {
                let meta = state.space.get_file_meta(&path)?;
                if meta.size > budget as i64 {
                    return Ok(None);
                }
                let (data, mut meta) = state.space.read_file(&path)?;
                if data.len() > budget {
                    return Ok(None);
                }
                if meta.name != path || meta.size != data.len() as i64 {
                    return Err(SpaceError::NotFound);
                }
                rules.mark(std::slice::from_mut(&mut meta));
                let header = serde_json::to_vec(
                    &json!({"type":"file","i":i,"meta":meta,"revision":sha256_hex(&data)}),
                )
                .unwrap();
                let frame_len = 8 + header.len() + data.len();
                if header.len() > HEADER_BYTES
                    || frame_len + DEFER_RESERVE * (count - i) > remaining
                {
                    return Ok(None);
                }
                Ok(Some((encode_frame(&header, &data), data.len())))
            })
            .await;
            let bytes = match result {
                Ok(Some((bytes, size))) => {
                    budget -= size;
                    bytes
                }
                other => {
                    let reason = match other {
                        Ok(_) => "size",
                        Err(SpaceError::NotFound | SpaceError::InvalidName(_)) => "missing",
                        Err(_) => "read",
                    };
                    frame(json!({"type":"defer","i":i,"reason":reason}), &[])
                }
            };
            remaining -= bytes.len();
            slot.send(Ok(bytes));
        }
        let _ = tx
            .send(Ok(frame(json!({"type":"end","count":count}), &[])))
            .await;
    });
    Ok(response)
}

fn frame(header: Value, payload: &[u8]) -> Bytes {
    encode_frame(&serde_json::to_vec(&header).unwrap(), payload)
}

/// A frame: header length and payload length (u32 big-endian), the JSON
/// header, then the payload.
fn encode_frame(header: &[u8], payload: &[u8]) -> Bytes {
    let mut frame = Vec::with_capacity(8 + header.len() + payload.len());
    frame.extend_from_slice(&(header.len() as u32).to_be_bytes());
    frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    frame.extend_from_slice(header);
    frame.extend_from_slice(payload);
    frame.into()
}

#[cfg(test)]
mod tests {
    use crate::test_support::test_state;
    use axum::body::{to_bytes, Body};
    use axum::http::{Request, StatusCode};
    use axum::response::Response;
    use serde_json::json;
    use std::sync::Arc;
    use tower::ServiceExt;

    #[tokio::test]
    async fn pull_is_available_to_readers_and_preserves_file_permissions() {
        let state = Arc::new(test_state());
        state.space.write_file("a.md", b"hello", None).unwrap();
        let response = crate::build_router(state)
            .oneshot(
                Request::builder()
                    .uri("/.sync/pull")
                    .extension(crate::auth::McpOrigin {
                        agent: None,
                        level_cap: Some(crate::auth::AccessLevel::Read),
                    })
                    .method("POST")
                    .header("Content-Type", "application/json")
                    .body(Body::from(
                        r#"{"version":1,"paths":["a.md"],"include":["files"]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap();
        assert!(String::from_utf8_lossy(&body).contains(r#""perm":"rw""#));
    }

    async fn pull(paths: Vec<&str>, version: u32, site: &str, encoding: &str) -> Response {
        let state = test_state();
        let mut meta = state.space.write_file("a.bin", b"", None).unwrap();
        meta.created = 1;
        meta.last_modified = 2;
        state
            .space
            .write_file("a.bin", &[0, 255], Some(&meta))
            .unwrap();
        crate::build_router(Arc::new(state))
            .oneshot(
                Request::builder()
                    .uri("/.sync/pull")
                    .method("POST")
                    .header("Content-Type", "application/json")
                    .header("Cookie", "auth_localhost_4137=jwt")
                    .header("Sec-Fetch-Site", site)
                    .header("Accept-Encoding", encoding)
                    .body(Body::from(
                        json!({"paths":paths,"include":["files","objects"],"version":version})
                            .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn pull_matches_wire_fixture_and_negotiates_files_only() {
        let state = Arc::new(test_state());
        let res = crate::build_router(state)
            .oneshot(
                Request::builder()
                    .uri("/.fs?folders=1")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.headers()["x-silverbullet-pull"], "1");
        let owner = res.headers()["x-silverbullet-owner"].clone();
        let res = pull(vec!["a.bin", "gone.md"], 1, "same-origin", "identity").await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers()["x-space-path"], "/tmp");
        assert_eq!(res.headers()["x-silverbullet-owner"], owner);
        assert_eq!(res.headers()["cache-control"], "private, no-store");
        assert_eq!(
            res.headers()["content-type"],
            "application/vnd.silverbullet.pull"
        );
        assert_eq!(
            &to_bytes(res.into_body(), 1024).await.unwrap()[..],
            include_bytes!("../../../testdata/pull-v1.bin")
        );
        let res = pull(vec!["a.bin"], 1, "same-origin", "gzip").await;
        assert_eq!(res.headers()["content-encoding"], "gzip");
    }

    #[tokio::test]
    async fn pull_refuses_invalid_or_cross_origin_batches_before_streaming() {
        for path in ["", "/a", "a/", "a//b", "a\\b", "a/.x", "a/../b", "a\0"] {
            assert_eq!(
                pull(vec![path], 1, "same-origin", "identity")
                    .await
                    .status(),
                StatusCode::BAD_REQUEST,
                "{path}"
            );
        }
        for (paths, version, site, expected) in [
            (vec!["a", "a"], 1, "same-origin", 400),
            (vec!["a"; 513], 1, "same-origin", 413),
            (vec!["a"], 2, "same-origin", 406),
            (vec!["a"], 1, "cross-site", 403),
        ] {
            assert_eq!(
                pull(paths, version, site, "identity")
                    .await
                    .status()
                    .as_u16(),
                expected
            );
        }
    }
}
