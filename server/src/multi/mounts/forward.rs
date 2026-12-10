//! Writes in a mounted folder go to its source space, as the same user,
//! and only when that user may write in both spaces. Reads of mounted paths
//! say whether this user may write them.

use std::sync::Arc;

use axum::extract::{Path, Request, State};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use silverbullet_server_common::types::FileMeta;
use tower::ServiceExt;

use super::{HostMounts, Owner};
use crate::auth::authorizer::Forwarded;
use crate::auth::{AccessLevel, AccessPolicy, Actor};
use crate::state::ServerState;

impl HostMounts {
    /// Whether `username`, with `host_level` on the host, may write mount `mount`'s paths.
    pub fn can_write(&self, mount: usize, username: Option<&str>, host_level: AccessLevel) -> bool {
        username.is_some()
            && host_level == AccessLevel::Write
            && self.source(mount).is_some_and(|source| {
                source.access_policy.level_for(username) == AccessLevel::Write
            })
    }

    /// Whether a write to `path` (a folder when it ends in `/`) would reach
    /// what mount `mount`'s source view hides ([`super::SourceView::refuses`]).
    /// Unknown or errored sources hide nothing here (the write finds no
    /// source to go to).
    pub fn source_refuses(&self, mount: usize, path: &str) -> bool {
        self.source_view(mount)
            .is_some_and(|view| view.refuses(path))
    }

    /// The mounted folders `username` can't write, in mount order: where a
    /// client must not create pages.
    pub fn read_only_folders(
        &self,
        username: Option<&str>,
        host_level: AccessLevel,
    ) -> Vec<String> {
        (0..self.table.count())
            .filter(|&mount| !self.can_write(mount, username, host_level))
            .map(|mount| self.table.folder(mount).to_string())
            .collect()
    }

    /// Downgrades mounted files' perm to "ro" where `can_write` is false.
    pub fn restrict(
        &self,
        files: &mut [FileMeta],
        username: Option<&str>,
        host_level: AccessLevel,
    ) {
        let mut writable: Vec<Option<bool>> = vec![None; self.table.count()];
        for file in files {
            let Owner::Source(mount) = self.owner(&file.name) else {
                continue;
            };
            let can =
                *writable[mount].get_or_insert_with(|| self.can_write(mount, username, host_level));
            if !can {
                file.perm = "ro".to_string();
            }
        }
    }
}

/// Runs on the `/.fs/{path}` routes, inside `require_authorization` (so it
/// sees the caller's [`Actor`]). A passthrough on spaces without mounts and
/// on requests a host already forwarded.
pub async fn mount_layer(
    State(state): State<Arc<ServerState>>,
    Path(path): Path<String>,
    req: Request,
    next: Next,
) -> Response {
    let Some(mounts) = state.mounts.clone() else {
        return next.run(req).await;
    };
    if req.extensions().get::<Forwarded>().is_some() {
        return next.run(req).await;
    }
    // Only mounted paths concern this layer, and the table alone tells them
    // (no stat on the request path); the rest is the host's.
    let Owner::Source(mount) = mounts.owner(&path) else {
        return next.run(req).await;
    };
    let Some(actor) = req.extensions().get::<Actor>().cloned() else {
        // `require_authorization` always runs first; without its verdict
        // nothing in a mounted folder is served.
        return StatusCode::FORBIDDEN.into_response();
    };
    let username = actor.username.as_deref();

    match *req.method() {
        // Deleting the mounted folder itself would empty it for every space
        // that mounts it; folders inside it are fine.
        Method::DELETE if mounts.table.is_mount_folder(&path) => (
            StatusCode::FORBIDDEN,
            "A mounted folder can't be deleted from the space it's mounted in",
        )
            .into_response(),
        Method::PUT | Method::DELETE | Method::POST => {
            let Some(router) = mounts.source(mount).and_then(|s| s.router.clone()) else {
                return (StatusCode::SERVICE_UNAVAILABLE, "Mounted space unavailable")
                    .into_response();
            };
            if !mounts.can_write(mount, username, actor.level) {
                return (
                    StatusCode::FORBIDDEN,
                    "Insufficient access to the mounted space",
                )
                    .into_response();
            }
            if mounts.source_refuses(mount, &path) {
                return (StatusCode::FORBIDDEN, "Not part of the mounted space").into_response();
            }
            let forwarded = forwarded_request(req, actor.username.clone());
            match router.oneshot(forwarded).await {
                Ok(response) => response,
                Err(never) => match never {},
            }
        }
        Method::GET | Method::HEAD => {
            let mut response = next.run(req).await;
            // Whatever carries a permission (a 200, or a 304 whose headers
            // the browser copies into its cached copy) must carry this
            // caller's.
            if response.headers().contains_key("X-Permission")
                && !mounts.can_write(mount, username, actor.level)
            {
                response
                    .headers_mut()
                    .insert("X-Permission", HeaderValue::from_static("ro"));
            }
            response
        }
        _ => next.run(req).await,
    }
}

/// `req` for the source's router: same method, path, query, body and
/// headers, minus the caller's credentials (the source must not
/// re-authenticate them) and every extension: the only one it carries is
/// the caller's [`Forwarded`], which the source's
/// `require_authorization` grades in place of its authorizer.
fn forwarded_request(req: Request, username: Option<String>) -> Request {
    let (parts, body) = req.into_parts();
    let mut forwarded = Request::new(body);
    *forwarded.method_mut() = parts.method;
    *forwarded.uri_mut() = parts.uri;
    *forwarded.version_mut() = parts.version;
    let mut headers = parts.headers;
    headers.remove(header::COOKIE);
    headers.remove(header::AUTHORIZATION);
    *forwarded.headers_mut() = headers;
    forwarded.extensions_mut().insert(Forwarded::new(username));
    forwarded
}
