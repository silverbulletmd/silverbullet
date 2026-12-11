use crate::multi::mounts::history::{page_engine, NoPageHistory, SpaceHistory};
use crate::revisions::feed::{self, FeedError};
use crate::revisions::read;
use crate::state::ServerState;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use silverbullet_server_common::space::disk::lookup_content_type;
use std::sync::Arc;

const DEFAULT_LIMIT: usize = 50;
const MAX_LIMIT: usize = 200;

#[derive(Deserialize)]
pub struct HistoryQuery {
    rev: Option<String>,
    /// The previous page's `cursor` (for a file's history, its last rev).
    before: Option<String>,
    limit: Option<usize>,
    format: Option<String>,
    parent: Option<String>,
    q: Option<String>,
    to: Option<String>,
    /// With `rev` and `to`: the path the file was renamed from within that
    /// range, so the diff shows only its content change.
    #[serde(rename = "renamedFrom")]
    renamed_from: Option<String>,
}

fn disabled() -> Response {
    (
        StatusCode::NOT_FOUND,
        axum::Json(serde_json::json!({"error": "revisions disabled"})),
    )
        .into_response()
}

fn limit_of(q: &HistoryQuery) -> usize {
    q.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT)
}

fn is_hex40(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn flag(v: Option<&String>) -> bool {
    matches!(v.map(String::as_str), Some("1") | Some("true"))
}

/// Runs a history call on the blocking thread pool, keeping its plain
/// `String` error intact rather than folding it into an unrelated
/// `SpaceError` variant just to fit a shared signature.
async fn run_blocking<F, T, E>(f: F) -> Result<T, E>
where
    F: FnOnce() -> Result<T, E> + Send + 'static,
    T: Send + 'static,
    E: From<String> + Send + 'static,
{
    match tokio::task::spawn_blocking(f).await {
        Ok(result) => result,
        Err(join_err) => {
            tracing::error!("blocking task failed: {join_err}");
            Err(format!("blocking task join error: {join_err}").into())
        }
    }
}

pub async fn handle_sync_status(State(state): State<Arc<ServerState>>) -> Response {
    let Some(engine) = state.revisions.clone() else {
        return disabled();
    };
    let Ok(mut snapshot) = tokio::task::spawn_blocking(move || engine.sync_snapshot()).await else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    snapshot.sync = snapshot.sync.without_message();
    axum::Json(snapshot).into_response()
}

pub async fn handle_sync_now(State(state): State<Arc<ServerState>>) -> Response {
    if state.boot_config.read_only {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(engine) = state.revisions.clone() else {
        return disabled();
    };
    engine.request_sync();
    let Ok(mut snapshot) = tokio::task::spawn_blocking(move || engine.sync_snapshot()).await else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    snapshot.sync = snapshot.sync.without_message();
    (StatusCode::ACCEPTED, axum::Json(snapshot)).into_response()
}

pub async fn handle_conflicts(State(state): State<Arc<ServerState>>) -> Response {
    let Some(engine) = state.revisions.clone() else {
        return disabled();
    };
    match tokio::task::spawn_blocking(move || engine.conflicts()).await {
        Ok(Ok(conflicts)) => axum::Json(conflicts).into_response(),
        _ => (
            StatusCode::SERVICE_UNAVAILABLE,
            axum::Json(serde_json::json!({"error":"ConflictStatusUnavailable"})),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
pub struct ConflictSideQuery {
    generation: Option<String>,
}

pub async fn handle_conflict_side(
    State(state): State<Arc<ServerState>>,
    Path((id, side)): Path<(String, String)>,
    Query(query): Query<ConflictSideQuery>,
) -> Response {
    use crate::revisions::conflicts::ResolveError;
    let Some(engine) = state.revisions.clone() else {
        return disabled();
    };
    let Some(generation) = query.generation else {
        return StatusCode::CONFLICT.into_response();
    };
    let filename = match side.as_str() {
        "local" => "attachment; filename=conflict-local",
        "remote" => "attachment; filename=conflict-remote",
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    match tokio::task::spawn_blocking(move || engine.conflict_side(&id, &generation, &side)).await {
        Ok(Ok(bytes)) => (
            [
                ("Content-Type", "application/octet-stream"),
                ("Content-Disposition", filename),
                ("Cache-Control", "no-store"),
            ],
            bytes,
        )
            .into_response(),
        Ok(Err(ResolveError::Stale)) => (
            StatusCode::CONFLICT,
            axum::Json(serde_json::json!({"error":"StaleConflict"})),
        )
            .into_response(),
        Ok(Err(ResolveError::Unsupported)) => StatusCode::NOT_FOUND.into_response(),
        _ => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

pub async fn handle_resolve_conflict(
    State(state): State<Arc<ServerState>>,
    Path(id): Path<String>,
    axum::Extension(actor): axum::Extension<crate::auth::Actor>,
    axum::Json(request): axum::Json<crate::revisions::conflicts::ResolveRequest>,
) -> Response {
    use crate::revisions::conflicts::ResolveError;
    if state.boot_config.read_only {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(engine) = state.revisions.clone() else {
        return disabled();
    };
    let result = tokio::task::spawn_blocking(move || {
        let read_only = state.read_only_folders_for(&actor);
        let may_write = |path: &str| !read_only.covers(path);
        engine.resolve_conflict(&id, &request, &actor, &may_write)
    })
    .await;
    let (status, error) = match result {
        Ok(Ok(conflicts)) => return axum::Json(conflicts).into_response(),
        Ok(Err(ResolveError::Stale)) => (StatusCode::CONFLICT, "StaleConflict"),
        Ok(Err(ResolveError::PreconditionRequired)) => {
            (StatusCode::PRECONDITION_REQUIRED, "ContentRevisionRequired")
        }
        Ok(Err(ResolveError::Unsupported)) => {
            (StatusCode::UNPROCESSABLE_ENTITY, "UnsupportedResolution")
        }
        Ok(Err(ResolveError::ReadOnly)) => return StatusCode::FORBIDDEN.into_response(),
        _ => (StatusCode::SERVICE_UNAVAILABLE, "ResolutionFailed"),
    };
    (status, axum::Json(serde_json::json!({"error":error}))).into_response()
}

pub async fn handle_space_log(
    State(state): State<Arc<ServerState>>,
    Query(q): Query<HistoryQuery>,
) -> Response {
    let Some(history) = state.revisions.clone() else {
        return disabled();
    };
    if let (Some(rev), Some(to_raw)) = (q.rev.as_deref(), q.to.as_deref()) {
        if !is_hex40(rev) {
            return StatusCode::BAD_REQUEST.into_response();
        }
        let Some(to) = read::RangeEnd::parse(to_raw) else {
            return StatusCode::BAD_REQUEST.into_response();
        };
        let rev = rev.to_string();
        let result = run_blocking(move || read::range_summary(history.store(), &rev, &to)).await;
        return match result {
            Ok(summary) => axum::Json(summary).into_response(),
            Err(e) => revisions_error(e),
        };
    }
    let limit = limit_of(&q);
    let history_for_sync = history.clone();
    let history = SpaceHistory::new(history, state.mounts.clone());
    let result =
        run_blocking(move || history.space_log(q.before.as_deref(), limit, q.q.as_deref())).await;
    match result {
        Ok(log) => {
            let mut body = serde_json::to_value(log).unwrap_or_default();
            if let Some(obj) = body.as_object_mut() {
                obj.insert(
                    "sync".into(),
                    serde_json::to_value(history_for_sync.sync_state().without_message())
                        .unwrap_or(serde_json::Value::Null),
                );
            }
            axum::Json(body).into_response()
        }
        Err(e) => history_error(e),
    }
}

#[derive(Deserialize)]
pub struct ActivityQuery {
    since: Option<i64>,
    #[serde(rename = "filesSince")]
    files_since: Option<i64>,
    top: Option<usize>,
}

pub async fn handle_activity(
    State(state): State<Arc<ServerState>>,
    Query(q): Query<ActivityQuery>,
) -> Response {
    let Some(history) = state.revisions.clone() else {
        return disabled();
    };
    let now = chrono::Utc::now().timestamp();
    let since = q.since.unwrap_or(now - 140 * 86_400);
    let files_since = q.files_since.unwrap_or(now - 30 * 86_400);
    let top = q.top.unwrap_or(5).clamp(1, 50);
    match run_blocking(move || read::activity(history.store(), since, files_since, top)).await {
        Ok(activity) => axum::Json(activity).into_response(),
        Err(e) => revisions_error(e),
    }
}

#[derive(Deserialize)]
pub struct FeedQuery {
    cursor: Option<String>,
    limit: Option<usize>,
}

pub async fn handle_feed(
    State(state): State<Arc<ServerState>>,
    Query(q): Query<FeedQuery>,
) -> Response {
    let Some(history) = state.revisions.clone() else {
        return disabled();
    };
    let limit = feed::batch_limit(q.limit);
    let history = SpaceHistory::new(history, state.mounts.clone());
    match run_blocking(move || history.feed(q.cursor.as_deref(), limit)).await {
        Ok(feed) => axum::Json(feed).into_response(),
        Err(e) => history_error(e),
    }
}

/// A bad cursor is the caller's to fix (a client restarts its list); the
/// rest is a history read failing.
fn history_error(e: FeedError) -> Response {
    match e {
        FeedError::BadCursor(_) => (
            StatusCode::BAD_REQUEST,
            axum::Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
        FeedError::Git(e) => revisions_error(e),
    }
}

pub async fn handle_snapshot(State(state): State<Arc<ServerState>>) -> Response {
    let Some(history) = state.revisions.clone() else {
        return disabled();
    };
    match run_blocking(move || history.snapshot_now()).await {
        Ok(committed) => axum::Json(serde_json::json!({ "committed": committed })).into_response(),
        Err(e) => revisions_error(e),
    }
}

pub async fn handle_file_revisions(
    State(state): State<Arc<ServerState>>,
    Path(path): Path<String>,
    Query(q): Query<HistoryQuery>,
) -> Response {
    let history = match page_engine(
        state.revisions.as_ref(),
        state.mounts.as_deref(),
        &path,
        q.renamed_from.as_deref(),
    ) {
        Ok(history) => history,
        Err(NoPageHistory::NotShown) => return StatusCode::NOT_FOUND.into_response(),
        Err(NoPageHistory::Disabled) => return disabled(),
    };
    let limit = limit_of(&q);
    let parent = flag(q.parent.as_ref());
    if let Some(rev) = q.rev {
        if !is_hex40(&rev) {
            return StatusCode::NOT_FOUND.into_response();
        }
        if let Some(to_raw) = q.to.as_deref() {
            let Some(to) = read::RangeEnd::parse(to_raw) else {
                return StatusCode::BAD_REQUEST.into_response();
            };
            let path_inner = path.clone();
            let renamed_from = q.renamed_from.clone();
            let result = run_blocking(move || {
                read::range_file_diff(
                    history.store(),
                    &path_inner,
                    renamed_from.as_deref(),
                    &rev,
                    &to,
                    3,
                )
            })
            .await;
            return match result {
                Ok(Some(diff)) => (
                    StatusCode::OK,
                    [("Content-Type", "text/plain; charset=utf-8")],
                    diff,
                )
                    .into_response(),
                Ok(None) => StatusCode::NOT_FOUND.into_response(),
                Err(e) => revisions_error(e),
            };
        }
        if q.format.as_deref() == Some("diff") {
            let path_inner = path.clone();
            let result =
                run_blocking(move || read::file_diff(history.store(), &path_inner, &rev, parent))
                    .await;
            return match result {
                Ok(Some(diff)) => (
                    StatusCode::OK,
                    [("Content-Type", "text/plain; charset=utf-8")],
                    diff,
                )
                    .into_response(),
                Ok(None) => StatusCode::NOT_FOUND.into_response(),
                Err(e) => revisions_error(e),
            };
        }
        let path_inner = path.clone();
        let result =
            run_blocking(move || read::file_at(history.store(), &path_inner, &rev, parent)).await;
        return match result {
            Ok(Some(bytes)) => (
                StatusCode::OK,
                [("Content-Type", lookup_content_type(&path))],
                bytes,
            )
                .into_response(),
            Ok(None) => StatusCode::NOT_FOUND.into_response(),
            Err(e) => revisions_error(e),
        };
    }
    if q.format.as_deref() == Some("diff") {
        let result = run_blocking(move || read::working_diff(history.store(), &path)).await;
        return match result {
            Ok(Some(diff)) => (
                StatusCode::OK,
                [("Content-Type", "text/plain; charset=utf-8")],
                diff,
            )
                .into_response(),
            Ok(None) => StatusCode::NOT_FOUND.into_response(),
            Err(e) => revisions_error(e),
        };
    }
    let result = run_blocking(move || {
        read::file_history(history.store(), &path, q.before.as_deref(), limit)
    })
    .await;
    match result {
        Ok(h) => axum::Json(h).into_response(),
        Err(e) => revisions_error(e),
    }
}

fn revisions_error(msg: String) -> Response {
    if msg.contains("invalid path") {
        (StatusCode::BAD_REQUEST, msg).into_response()
    } else if msg.contains("not managed") || msg.contains("auto-commit") {
        (StatusCode::CONFLICT, msg).into_response()
    } else if msg.contains("no repository")
        || msg.contains("invalid")
        // No binary on this machine: nothing here can work, which is the same
        // answer as "this space has no history" rather than a server fault.
        || msg.contains("git is not installed")
    {
        (StatusCode::NOT_FOUND, msg).into_response()
    } else {
        (StatusCode::INTERNAL_SERVER_ERROR, msg).into_response()
    }
}

#[cfg(test)]
mod tests;
