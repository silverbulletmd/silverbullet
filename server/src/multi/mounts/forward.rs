//! Writes in a mounted folder go to its source space, as the same user,
//! and only when that user may write in both spaces (the source's own folder
//! rules then apply there). Whether reads say a mounted path is writable is
//! `path_rules_layer`'s, through [`HostMounts::read_only_folders`].

use std::sync::Arc;

use axum::extract::{Path, Request, State};
use axum::http::{header, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use tower::ServiceExt;

use super::{HostMounts, Owner};
use crate::auth::authorizer::Forwarded;
use crate::auth::{AccessLevel, AccessPolicy, Actor, McpOrigin};
use crate::path_rules::folders_overlap;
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
    /// client must not create pages. That is each mount folder `username`
    /// can't write at all, and otherwise its source's read-only folders cut
    /// at the mount: one inside the mount folder as it is, one holding it as
    /// the mount folder.
    pub fn read_only_folders(
        &self,
        username: Option<&str>,
        host_level: AccessLevel,
    ) -> Vec<String> {
        let mut folders = Vec::new();
        for mount in 0..self.table.count() {
            let mount_folder = self.table.folder(mount);
            if !self.can_write(mount, username, host_level) {
                folders.push(mount_folder.to_string());
                continue;
            }
            let Some(source) = self.source(mount) else {
                continue;
            };
            for folder in source.access_policy.read_only_folders(username) {
                let folder = folder.trim_end_matches('/');
                if !folders_overlap(folder, mount_folder) {
                    continue;
                }
                if folder.len() <= mount_folder.trim_end_matches('/').len() {
                    // Holds the mount folder (or is it): the whole mount.
                    folders.push(mount_folder.to_string());
                    break;
                }
                folders.push(folder.to_string());
            }
        }
        folders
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
        _ => next.run(req).await,
    }
}

/// `req` for the source's router: same method, path, query, body and
/// headers, minus the caller's credentials (the source must not
/// re-authenticate them) and every extension but two: the caller's
/// [`Forwarded`], which the source's `require_authorization` grades in
/// place of its authorizer, and any [`McpOrigin`], so the source applies
/// the same cap and label as the host.
pub(super) fn forwarded_request(req: Request, username: Option<String>) -> Request {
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
    if let Some(origin) = parts.extensions.get::<McpOrigin>() {
        forwarded.extensions_mut().insert(origin.clone());
    }
    forwarded
}
