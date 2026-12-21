//! Per-user read-only folders ([`crate::auth::AccessPolicy::read_only_folders`])
//! enforced on `/.fs`: writes in them are refused, reads say they're
//! read-only. Folders come without a trailing slash (one is tolerated); `""`
//! is the whole space. Matching ignores case, as a case-insensitive disk does.

use std::sync::Arc;

use axum::extract::{Path, Request, State};
use axum::http::{HeaderValue, Method};
use axum::middleware::Next;
use axum::response::Response;
use silverbullet_server_common::types::is_in_folder;
use silverbullet_server_common::{FileMeta, SpaceError};

use crate::auth::{AccessLevel, Actor};
use crate::handlers::space_error_response;
use crate::multi::mounts::{HostMounts, Owner};
use crate::state::ServerState;

/// Whether `path` lies in `folder`, ignoring case and a trailing `/` on
/// `folder`. A case-insensitive disk resolves `library/a.md` into `Library/`
/// (and re-cases the folder to match), so a rule must hold for every casing;
/// on a case-sensitive disk this errs towards locking a case twin.
fn in_folder(path: &str, folder: &str) -> bool {
    is_in_folder(
        &path.to_lowercase(),
        &folder.trim_end_matches('/').to_lowercase(),
    )
}

/// The listed folder `path` lies in, if any. `path` is a file, or a folder
/// with a trailing `/` (so a listed folder covers itself). Case-insensitive.
pub fn covering_folder<'a>(folders: &'a [String], path: &str) -> Option<&'a str> {
    folders
        .iter()
        .find(|folder| folder.trim_end_matches('/').is_empty() || in_folder(path, folder))
        .map(String::as_str)
}

/// Whether deleting `folder` (with or without a trailing `/`, `""` for the
/// root) would remove anything in a listed folder: it is covered, or it
/// holds one. Case-insensitive.
pub fn blocks_folder_delete(folders: &[String], folder: &str) -> bool {
    let folder = folder.trim_end_matches('/');
    if folder.is_empty() {
        return !folders.is_empty();
    }
    covering_folder(folders, &format!("{folder}/")).is_some()
        || folders
            .iter()
            .any(|listed| in_folder(listed.trim_end_matches('/'), folder))
}

/// Whether two folders (with or without slashes at either end, `""` for the
/// root) are the same, or one contains the other. Ignores case, as rules are
/// matched.
pub fn folders_overlap(a: &str, b: &str) -> bool {
    let slashed = |folder: &str| {
        let folder = folder.trim_matches('/').to_lowercase();
        if folder.is_empty() {
            folder
        } else {
            format!("{folder}/")
        }
    };
    let (a, b) = (slashed(a), slashed(b));
    a.starts_with(&b) || b.starts_with(&a)
}

/// The folders one caller can't write in a space: the mounted ones
/// ([`HostMounts::read_only_folders`]) and the space's own. Mounted paths
/// follow their source's permissions, every other path the space's own
/// rules: the one place that decides whether a path is writable.
pub struct ReadOnlyFolders {
    mounted: Vec<String>,
    own: Vec<String>,
    /// The caller can't write the space at all (the rule behind `/.config`'s
    /// `readOnly`). Only listed, as `""`: every write is already refused
    /// before these rules run, and files keep their own permissions.
    space_read_only: bool,
    mounts: Option<Arc<HostMounts>>,
}

impl ReadOnlyFolders {
    pub fn is_empty(&self) -> bool {
        self.mounted.is_empty() && self.own.is_empty()
    }

    /// The space's own read-only folders.
    pub fn own(&self) -> &[String] {
        &self.own
    }

    /// Every listed folder, mounted ones first, and `""` when the caller
    /// can't write the space at all: where a client must not create pages.
    pub fn all(&self) -> impl Iterator<Item = &str> {
        let whole_space = (self.space_read_only
            && !self.own.iter().chain(&self.mounted).any(|f| f.is_empty()))
        .then_some("");
        self.mounted
            .iter()
            .chain(&self.own)
            .map(String::as_str)
            .chain(whole_space)
    }

    /// Whether `path` (a file, or a folder with a trailing `/`) lies in a
    /// folder this caller can't write.
    pub fn covers(&self, path: &str) -> bool {
        let folders = match &self.mounts {
            Some(mounts) if mounts.owner(path) != Owner::Host => &self.mounted,
            _ => &self.own,
        };
        covering_folder(folders, path).is_some()
    }

    /// Marks the files this caller can't write read-only.
    pub fn mark(&self, files: &mut [FileMeta]) {
        if self.is_empty() {
            return;
        }
        for file in files {
            if self.covers(&file.name) {
                file.perm = "ro".to_string();
            }
        }
    }
}

impl ServerState {
    /// The folders `actor` can't write here (see [`ReadOnlyFolders`]).
    pub fn read_only_folders_for(&self, actor: &Actor) -> ReadOnlyFolders {
        let username = actor.username.as_deref();
        ReadOnlyFolders {
            mounted: self
                .mounts
                .as_ref()
                .map(|mounts| mounts.read_only_folders(username, actor.level))
                .unwrap_or_default(),
            own: self.access_policy.read_only_folders(username),
            space_read_only: actor.level < AccessLevel::Write || self.boot_config.read_only,
            mounts: self.mounts.clone(),
        }
    }
}

/// Runs on the `/.fs/{path}` routes, inside `require_authorization` (so it
/// sees the caller's [`Actor`]) and inside `mount_layer`, which forwards
/// mounted paths' writes to their source (whose own layer judges them).
/// Reads, mounted or not, say whether this caller may write them.
pub async fn path_rules_layer(
    State(state): State<Arc<ServerState>>,
    Path(path): Path<String>,
    req: Request,
    next: Next,
) -> Response {
    let method = req.method().clone();
    let reading = matches!(method, Method::GET | Method::HEAD);
    if !reading
        && state
            .mounts
            .as_ref()
            .is_some_and(|mounts| mounts.owner(&path) != Owner::Host)
    {
        return next.run(req).await;
    }
    let folders = match req.extensions().get::<Actor>() {
        Some(actor) => state.read_only_folders_for(actor),
        // `require_authorization` always runs first; without its verdict
        // `mount_layer` serves no mounted path.
        None => ReadOnlyFolders {
            mounted: Vec::new(),
            own: state.access_policy.read_only_folders(None),
            space_read_only: false,
            mounts: None,
        },
    };
    if folders.is_empty() {
        return next.run(req).await;
    }
    let covered = folders.covers(&path);
    let refused = match method {
        Method::PUT | Method::POST => covered,
        Method::DELETE if path.ends_with('/') => blocks_folder_delete(folders.own(), &path),
        Method::DELETE => covered,
        _ => false,
    };
    if refused {
        return space_error_response(SpaceError::ReadOnly(path));
    }
    let mut response = next.run(req).await;
    // Whatever carries a permission (a 200, or a 304 whose headers the
    // browser copies into its cached copy) must carry this caller's.
    if covered && reading && response.headers().contains_key("X-Permission") {
        response
            .headers_mut()
            .insert("X-Permission", HeaderValue::from_static("ro"));
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(folders: &[&str]) -> Vec<String> {
        folders.iter().map(|f| f.to_string()).collect()
    }

    #[test]
    fn covering_folder_matches_inside_only() {
        let library = list(&["Library"]);
        assert_eq!(
            covering_folder(&library, "Library/Std/a.md"),
            Some("Library")
        );
        assert_eq!(covering_folder(&library, "Library.md"), None);
        assert_eq!(covering_folder(&library, "Lib/x.md"), None);
        assert_eq!(covering_folder(&list(&["Lib"]), "Library/x.md"), None);
        assert_eq!(covering_folder(&library, "Library/Sub/"), Some("Library"));
        assert_eq!(covering_folder(&list(&[""]), "a.md"), Some(""));
    }

    #[test]
    fn blocks_folder_delete_for_parents_and_insides() {
        let std = list(&["Library/Std"]);
        assert!(blocks_folder_delete(&std, "Library"));
        assert!(blocks_folder_delete(&std, "Library/Std/Old"));
        assert!(blocks_folder_delete(&std, ""));
        assert!(!blocks_folder_delete(&std, "Journal"));
    }

    /// A case-insensitive disk resolves `library/` to `Library/` (and
    /// re-cases it), so the rule must cover every casing.
    #[test]
    fn rules_ignore_case() {
        let library = list(&["Library"]);
        assert_eq!(covering_folder(&library, "library/a.md"), Some("Library"));
        assert_eq!(covering_folder(&library, "LIBRARY/Sub/"), Some("Library"));
        assert_eq!(covering_folder(&library, "library.md"), None);
        assert!(blocks_folder_delete(&list(&["Library/Std"]), "library"));
        assert!(blocks_folder_delete(&library, "library/old/"));
    }

    /// The wire form has no trailing slash, but a stored form slipping
    /// through must still lock, not silently unlock.
    #[test]
    fn trailing_slash_in_a_listed_folder_still_covers() {
        let library = list(&["Library/"]);
        assert_eq!(covering_folder(&library, "Library/a.md"), Some("Library/"));
        assert_eq!(covering_folder(&library, "Library/"), Some("Library/"));
        assert!(blocks_folder_delete(&library, "Library"));
        assert!(blocks_folder_delete(&list(&["Library/Std/"]), "Library"));
        assert!(!blocks_folder_delete(&library, "Journal"));
    }

    #[test]
    fn read_only_folders_mark_covered_files() {
        let file = |name: &str| FileMeta {
            name: name.to_string(),
            created: 0,
            last_modified: 0,
            content_type: "text/markdown".to_string(),
            size: 0,
            perm: "rw".to_string(),
        };
        let mut files = vec![file("Library/a.md"), file("Journal/c.md")];
        let folders = ReadOnlyFolders {
            mounted: Vec::new(),
            own: list(&["Library"]),
            space_read_only: false,
            mounts: None,
        };
        folders.mark(&mut files);
        let perms: Vec<&str> = files.iter().map(|f| f.perm.as_str()).collect();
        assert_eq!(perms, vec!["ro", "rw"]);
    }

    #[test]
    fn a_read_only_space_is_listed_once_as_the_root() {
        let folders = |own: &[&str], space_read_only| ReadOnlyFolders {
            mounted: list(&["Shared"]),
            own: list(own),
            space_read_only,
            mounts: None,
        };
        let all = |f: &ReadOnlyFolders| f.all().map(str::to_string).collect::<Vec<_>>();
        assert_eq!(all(&folders(&["Library"], false)), ["Shared", "Library"]);
        assert_eq!(all(&folders(&["Library"], true)), ["Shared", "Library", ""]);
        assert_eq!(all(&folders(&[""], true)), ["Shared", ""]);
        // Listed only: it marks no file read-only by itself.
        assert!(!folders(&[], true).covers("Journal/a.md"));
    }

    #[test]
    fn folders_overlap_when_one_holds_the_other() {
        assert!(folders_overlap("Library/", "Library"));
        assert!(folders_overlap("library/", "Library/Std/"));
        assert!(folders_overlap("Library/Std", "/Library/"));
        assert!(folders_overlap("", "Journal/"));
        assert!(!folders_overlap("Lib/", "Library/"));
        assert!(!folders_overlap("Journal", "Library"));
    }
}
