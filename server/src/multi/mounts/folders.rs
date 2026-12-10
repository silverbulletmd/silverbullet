//! `GET /spaces/{id}/folders?path=…`: completion for the folder a host
//! mounts from space `id`, in the protocol of `fs/dirs` so one input drives
//! both: `{status, suggestions}`, relative to the space's root.

use std::path::Path;
use std::sync::Arc;

use axum::extract::{Path as AxumPath, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;

use super::validate::source_has_folder;
use crate::multi::admin_api::{api_error, AdminState};
use crate::multi::config::SpaceConfig;
use crate::multi::instance::resolve_folder;
use crate::multi::manager::ApiError;
use crate::router::run_blocking;

/// The most folders one answer suggests. One folder's subfolders are listed
/// per request, so this only cuts off a folder with more than this many
/// subfolders; past it, typing more of the name narrows the list.
const MAX_SUGGESTIONS: usize = 1000;

pub(crate) fn routes() -> Router<Arc<AdminState>> {
    Router::new().route("/spaces/{id}/folders", get(handle_folders))
}

#[derive(Deserialize)]
struct FoldersQuery {
    #[serde(default)]
    path: String,
}

async fn handle_folders(
    State(state): State<Arc<AdminState>>,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<FoldersQuery>,
) -> Response {
    let root = match state.manager.data_root() {
        Ok(root) => root.to_path_buf(),
        Err(e) => return api_error(e),
    };
    let Some(instance) = state.manager.instance(&id) else {
        return api_error(ApiError::NotFound);
    };
    let config = instance.config.clone();
    match run_blocking(move || Ok(folder_completion(&root, &id, &config, &q.path))).await {
        Ok(v) => Json(v).into_response(),
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "task failed").into_response(),
    }
}

/// Whether `input` (a folder of space `id`) exists as a folder a host can
/// mount (see [`source_has_folder`]), and the mountable subfolders of its
/// parent whose names start with its last segment (or of `input` itself when
/// it ends in `/`). Dot folders and folders the space mounts from elsewhere
/// are never suggested: mounts don't chain.
pub(crate) fn folder_completion(
    root: &Path,
    id: &str,
    space: &SpaceConfig,
    input: &str,
) -> serde_json::Value {
    let input = input.trim_start_matches('/');
    let space_root = resolve_folder(root, id, &space.folder);
    let trimmed = input.trim_end_matches('/');
    let status = if trimmed.is_empty() {
        "missing"
    } else if source_has_folder(root, id, space, &format!("{trimmed}/")) {
        "exists"
    } else if space_root.join(trimmed).is_file() {
        "notADirectory"
    } else {
        "missing"
    };
    let (parent, partial) = match input.rfind('/') {
        Some(slash) => input.split_at(slash + 1),
        None => ("", input),
    };
    let mut suggestions: Vec<String> = Vec::new();
    if !parent.split('/').any(|segment| segment.starts_with('.')) {
        if let Ok(entries) = std::fs::read_dir(space_root.join(parent)) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                let folder = format!("{parent}{name}");
                // Exactly the folders a new mount may name.
                if name.starts_with(partial)
                    && source_has_folder(root, id, space, &format!("{folder}/"))
                {
                    suggestions.push(folder);
                }
            }
        }
    }
    suggestions.sort();
    suggestions.truncate(MAX_SUGGESTIONS);
    json!({ "status": status, "suggestions": suggestions })
}
