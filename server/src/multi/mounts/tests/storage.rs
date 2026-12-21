//! The host's storage overlay: what a host space lists, reads and writes once
//! it mounts folders of other spaces, driven through a booted manager.

use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use silverbullet_server_common::starter_kits::PreparedStarter;
use silverbullet_server_common::{SpaceError, SpacePrimitives};
use tower::ServiceExt;

use crate::multi::config::{Binding, MountConfig, SpaceAccess, SpaceConfig};
use crate::multi::instance::SpaceInstance;
use crate::multi::manager::{tests::boot, MultiManager};
use crate::multi::mounts::storage::MountedSpacePrimitives;

pub(super) fn mount(source: &str, folder: &str) -> MountConfig {
    MountConfig {
        source: source.into(),
        folder: folder.into(),
    }
}

/// A manager with "Team Library" (`lib`) and "Design" (`host`), which mounts
/// `lib`'s `Shared/`.
struct Fixture {
    dir: tempfile::TempDir,
    m: Arc<MultiManager>,
    lib: String,
    host: String,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let m = boot(dir.path());
        let lib = create(&m, "Team Library", "/lib", vec![]);
        let host = create(&m, "Design", "/design", vec![mount(&lib, "Shared/")]);
        Fixture { dir, m, lib, host }
    }

    fn inst(&self, id: &str) -> Arc<SpaceInstance> {
        self.m.instance(id).unwrap()
    }

    fn folder(&self, id: &str) -> PathBuf {
        self.dir.path().join("spaces").join(id)
    }

    /// Writes a file into a space's own files (never through a mount).
    fn put(&self, id: &str, path: &str, body: &str) {
        let inst = self.inst(id);
        let own = inst.source_view.as_ref().unwrap().own_files();
        own.write_file(path, body.as_bytes(), None).unwrap();
    }

    /// The host's storage stack as the server builds it, minus the bundled
    /// fallback and change events.
    fn storage(&self, id: &str) -> MountedSpacePrimitives {
        let inst = self.inst(id);
        MountedSpacePrimitives::new(inst.mounts.clone().unwrap())
    }

    async fn send(&self, id: &str, method: &str, path: &str, body: &str) -> (StatusCode, Vec<u8>) {
        let router = self.inst(id).router.clone().unwrap();
        let response = router
            .oneshot(
                Request::builder()
                    .method(method)
                    .header("X-Sync-Mode", "true")
                    .uri(format!("/.fs{path}"))
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, bytes.to_vec())
    }

    /// `(name, perm)` of every file the space serves at `/.fs`.
    async fn listing(&self, id: &str) -> Vec<(String, String)> {
        let (status, body) = self.send(id, "GET", "", "").await;
        assert_eq!(status, StatusCode::OK);
        let files: Vec<serde_json::Value> = serde_json::from_slice(&body).unwrap();
        files
            .iter()
            .map(|f| {
                (
                    f["name"].as_str().unwrap().to_string(),
                    f["perm"].as_str().unwrap().to_string(),
                )
            })
            .collect()
    }

    async fn perm(&self, id: &str, path: &str) -> Option<String> {
        self.listing(id)
            .await
            .into_iter()
            .find(|(name, _)| name == path)
            .map(|(_, perm)| perm)
    }
}

pub(super) fn create(
    m: &MultiManager,
    name: &str,
    prefix: &str,
    mounts: Vec<MountConfig>,
) -> String {
    let mut cfg = SpaceConfig::test(
        name,
        Binding::Prefix {
            prefix: prefix.into(),
        },
    );
    super::ensure_source_folders(m, &mounts);
    cfg.mounts = mounts;
    m.create(cfg, PreparedStarter::None).unwrap().0
}

#[tokio::test]
async fn mounted_pages_are_listed_and_readable() {
    let f = Fixture::new();
    f.put(&f.lib, "Shared/Acme/Widgets.md", "# Widgets");

    assert!(f.perm(&f.host, "Shared/Acme/Widgets.md").await.is_some());
    let (status, body) = f.send(&f.host, "GET", "/Shared/Acme/Widgets.md", "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, b"# Widgets");
    let (data, _) = f
        .storage(&f.host)
        .read_file("Shared/Acme/Widgets.md")
        .unwrap();
    assert_eq!(data, b"# Widgets");
    // Search and the page catalog read the same overlay.
    let pages = f.inst(&f.host).pages.clone().unwrap();
    let listed = pages.view.list_meta().unwrap();
    assert!(listed.contains_key("Shared/Acme/Widgets.md"), "{listed:?}");
    assert_eq!(
        pages.view.read("Shared/Acme/Widgets.md").as_deref(),
        Some(&b"# Widgets"[..])
    );
}

/// Only the mounted folder comes from the source: nothing else of it is
/// listed or read, and the host's own file at the same path is the host's.
#[tokio::test]
async fn a_source_file_outside_the_mounted_folder_is_not_visible() {
    let f = Fixture::new();
    f.put(&f.lib, "Library/Acme/Widgets.md", "# Widgets");
    f.put(&f.lib, "Notes/Plan.md", "source");
    f.put(&f.host, "Notes/Plan.md", "host");

    let listing = f.listing(&f.host).await;
    let names: Vec<&str> = listing.iter().map(|(n, _)| n.as_str()).collect();
    assert!(!names.contains(&"Library/Acme/Widgets.md"), "{names:?}");
    assert_eq!(
        listing
            .iter()
            .filter(|(n, _)| n == "Notes/Plan.md")
            .collect::<Vec<_>>(),
        vec![&("Notes/Plan.md".to_string(), "rw".to_string())]
    );
    let (status, _) = f.send(&f.host, "GET", "/Library/Acme/Widgets.md", "").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, body) = f.send(&f.host, "GET", "/Notes/Plan.md", "").await;
    assert_eq!(body, b"host");
    let storage = f.storage(&f.host);
    assert!(matches!(
        storage.get_file_meta("Library/Acme/Widgets.md"),
        Err(SpaceError::NotFound)
    ));
    let pages = f.inst(&f.host).pages.clone().unwrap();
    assert!(!pages
        .view
        .list_meta()
        .unwrap()
        .contains_key("Library/Acme/Widgets.md"));
}

/// One source mounted twice, with two folders: each shows its own folder,
/// and what lies between them stays the source's alone.
#[tokio::test]
async fn the_same_source_mounted_twice_shows_both_folders() {
    let f = Fixture::new();
    let host = create(
        &f.m,
        "Support",
        "/support",
        vec![mount(&f.lib, "Shared/"), mount(&f.lib, "Specs/")],
    );
    f.put(&f.lib, "Shared/Plan.md", "plan");
    f.put(&f.lib, "Specs/Widgets.md", "widgets");
    f.put(&f.lib, "Other/Note.md", "other");

    let names: Vec<String> = f.listing(&host).await.into_iter().map(|(n, _)| n).collect();
    for path in ["Shared/Plan.md", "Specs/Widgets.md"] {
        assert_eq!(
            names.iter().filter(|n| *n == path).count(),
            1,
            "{path} in {names:?}"
        );
    }
    assert!(!names.contains(&"Other/Note.md".to_string()), "{names:?}");
    let (_, body) = f.send(&host, "GET", "/Specs/Widgets.md", "").await;
    assert_eq!(body, b"widgets");
    let (_, body) = f.send(&host, "GET", "/Shared/Plan.md", "").await;
    assert_eq!(body, b"plan");
}

/// The source's config files, index page and dot paths are never mounted,
/// even inside a mounted folder.
#[tokio::test]
async fn source_config_index_and_dot_paths_are_not_mounted() {
    let f = Fixture::new();
    let host = create(&f.m, "Support", "/support", vec![mount(&f.lib, "Library/")]);
    let mut lib_cfg = f.m.instance(&f.lib).unwrap().config.clone();
    lib_cfg.index_page = "Library/Home".into();
    f.m.update(&f.lib, lib_cfg).unwrap();
    f.put(&f.lib, "Library/Config.md", "library config");
    f.put(&f.lib, "Library/Home.md", "lib index");
    f.put(&f.lib, "Library/.hidden/Note.md", "dot");
    f.put(&f.lib, "Library/Widgets.md", "widgets");

    let names: Vec<String> = f.listing(&host).await.into_iter().map(|(n, _)| n).collect();
    assert!(
        names.contains(&"Library/Widgets.md".to_string()),
        "{names:?}"
    );
    for path in [
        "Library/Config.md",
        "Library/Home.md",
        "Library/.hidden/Note.md",
    ] {
        assert!(!names.contains(&path.to_string()), "{path} in {names:?}");
        let (status, _) = f.send(&host, "GET", &format!("/{path}"), "").await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
    }
    // A case-insensitive disk would open the source's files under these
    // spellings; the source's view must hide them all the same.
    let lib = f.inst(&f.lib);
    let view = lib.source_view.as_ref().expect("source view");
    for path in ["Library/config.md", "Library/CONFIG.md", "Library/home.md"] {
        assert!(view.hides(path), "{path}");
        let (status, _) = f.send(&host, "GET", &format!("/{path}"), "").await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
    }
}

#[tokio::test]
async fn mounted_files_come_from_the_source_and_hide_host_files() {
    let f = Fixture::new();
    f.put(&f.host, "Shared/Old.md", "hidden");
    f.put(&f.lib, "Shared/Plan.md", "plan");

    // Listed, read-only to this anonymous caller: who may write it is per
    // user (see `forward`).
    assert_eq!(
        f.perm(&f.host, "Shared/Plan.md").await.as_deref(),
        Some("ro")
    );
    assert_eq!(f.perm(&f.host, "Shared/Old.md").await, None);
    let (status, _) = f.send(&f.host, "GET", "/Shared/Old.md", "").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, body) = f.send(&f.host, "GET", "/Shared/Plan.md", "").await;
    assert_eq!(body, b"plan");
}

#[tokio::test]
async fn writes_to_mounted_paths_are_refused_by_storage() {
    let f = Fixture::new();
    f.put(&f.lib, "Shared/Plan.md", "plan");
    let storage = f.storage(&f.host);

    for path in ["Shared/Plan.md", "Shared/New.md"] {
        assert!(
            matches!(
                storage.write_file(path, b"changed", None),
                Err(SpaceError::ReadOnly(_))
            ),
            "{path}"
        );
        assert!(
            matches!(storage.delete_file(path), Err(SpaceError::ReadOnly(_))),
            "{path}"
        );
    }
    storage.write_file("Notes/Mine.md", b"mine", None).unwrap();
    assert_eq!(
        std::fs::read_to_string(f.folder(&f.host).join("Notes/Mine.md")).unwrap(),
        "mine"
    );
    assert_eq!(
        std::fs::read_to_string(f.folder(&f.lib).join("Shared/Plan.md")).unwrap(),
        "plan"
    );
}

#[tokio::test]
async fn nothing_is_written_to_the_host_folder() {
    let f = Fixture::new();
    f.put(&f.lib, "Shared/Plan.md", "plan");
    f.listing(&f.host).await;
    f.send(&f.host, "GET", "/Shared/Plan.md", "").await;
    f.send(&f.host, "PUT", "/Shared/Plan.md", "changed").await;

    let host = f.folder(&f.host);
    assert!(!host.join("Shared").exists());
}

#[tokio::test]
async fn a_rebuilt_source_is_seen_without_rebuilding_the_host() {
    let f = Fixture::new();
    f.put(&f.lib, "Shared/Widgets.md", "# Widgets");
    let host_before = f.inst(&f.host);
    let lib_before = f.inst(&f.lib);

    let mut patch = serde_json::Map::new();
    patch.insert("description".into(), "Shared widgets".into());
    f.m.patch(&f.lib, patch).unwrap();

    assert!(
        !Arc::ptr_eq(&lib_before, &f.inst(&f.lib)),
        "lib not rebuilt"
    );
    assert!(Arc::ptr_eq(&host_before, &f.inst(&f.host)), "host rebuilt");
    drop(lib_before);
    let (status, body) = f.send(&f.host, "GET", "/Shared/Widgets.md", "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, b"# Widgets");
}

#[tokio::test]
async fn sources_own_mounts_are_not_seen_through_it() {
    let f = Fixture::new();
    let archive = create(&f.m, "Team Archive", "/archive", vec![]);
    let mut lib_cfg = f.m.instance(&f.lib).unwrap().config.clone();
    lib_cfg.mounts = vec![mount(&archive, "Shared/Old/")];
    super::ensure_source_folders(&f.m, &lib_cfg.mounts);
    f.m.update(&f.lib, lib_cfg).unwrap();
    f.put(&archive, "Shared/Old/Thing.md", "archived");
    // lib's own file under its own mount: hidden in lib, so hidden here too.
    f.put(&f.lib, "Shared/Old/Hidden.md", "hidden");
    f.put(&f.lib, "Shared/Visible.md", "visible");

    let names: Vec<String> = f
        .listing(&f.host)
        .await
        .into_iter()
        .map(|(n, _)| n)
        .collect();
    assert!(
        names.contains(&"Shared/Visible.md".to_string()),
        "{names:?}"
    );
    for path in ["Shared/Old/Thing.md", "Shared/Old/Hidden.md"] {
        assert!(!names.contains(&path.to_string()), "{path} in {names:?}");
        let (status, _) = f.send(&f.host, "GET", &format!("/{path}"), "").await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
    }
}

#[tokio::test]
async fn hidden_host_files_are_reported_in_the_space_json() {
    let f = Fixture::new();
    let json = f.m.get(&f.host).unwrap();
    assert!(json.get("mountClashes").is_none(), "{json}");

    f.put(&f.host, "Shared/Old.md", "hidden");
    let json = f.m.get(&f.host).unwrap();
    assert_eq!(json["mountClashes"], serde_json::json!(["Shared/Old.md"]));

    // A round-trip of the derived key is ignored, not stored.
    let mut patch = serde_json::Map::new();
    patch.insert("mountClashes".into(), json["mountClashes"].clone());
    f.m.patch(&f.host, patch).unwrap();
    let saved = std::fs::read_to_string(f.dir.path().join("spaces.json")).unwrap();
    assert!(!saved.contains("mountClashes"));
}

/// A public-read host is only as trusted as what it mounts: once one of its
/// sources is anonymously writable, strangers author what it serves, so it
/// is handled as an anonymously writable space (no crawler invitation, no
/// server-rendered pages), decided as sources change.
#[tokio::test]
async fn a_public_host_mounting_a_publicly_writable_source_is_not_public() {
    let dir = tempfile::tempdir().unwrap();
    let m = boot(dir.path());
    let lib = create(&m, "Team Library", "/lib", vec![]);
    let host = create(&m, "Design", "/design", vec![mount(&lib, "Shared/")]);
    let set_access = |id: &str, access: SpaceAccess| {
        let mut cfg = m.instance(id).unwrap().config.clone();
        cfg.access = Some(access);
        m.update(id, cfg).unwrap();
    };
    set_access(&host, SpaceAccess::Read);
    set_access(&lib, SpaceAccess::Read);
    let robots = || async {
        let router = m.instance(&host).unwrap().router.clone().unwrap();
        let response = router
            .oneshot(Request::get("/robots.txt").body(Body::empty()).unwrap())
            .await
            .unwrap();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        String::from_utf8(bytes.to_vec()).unwrap()
    };
    assert!(robots().await.contains("Allow:"), "{}", robots().await);

    set_access(&lib, SpaceAccess::Write);
    let body = robots().await;
    assert!(body.contains("Disallow:"), "{body}");
}

/// A host folder holding a mounted folder can't be deleted from the host:
/// that would reach the host files the mount hides and the source's.
#[tokio::test]
async fn a_host_folder_holding_a_mounted_folder_is_not_deleted() {
    let f = Fixture::new();
    let host = create(
        &f.m,
        "Support",
        "/support",
        vec![mount(&f.lib, "Team/Shared/")],
    );
    f.put(&f.lib, "Team/Shared/Plan.md", "plan");
    f.put(&host, "Team/Mine.md", "mine");

    let (status, _) = f.send(&host, "DELETE", "/Team/?recursive=1", "").await;
    assert!(status.is_client_error(), "{status}");
    assert!(f.folder(&host).join("Team/Mine.md").exists());
    assert!(f.folder(&f.lib).join("Team/Shared/Plan.md").exists());

    // A folder beside it is the host's alone.
    f.put(&host, "Notes/Mine.md", "mine");
    let (status, _) = f.send(&host, "DELETE", "/Notes/?recursive=1", "").await;
    assert!(status.is_success(), "{status}");
    assert!(!f.folder(&host).join("Notes").exists());
}

/// A mounted folder shows up in the host's folder list even with no pages in
/// it yet, as do the empty folders inside it; the source's other folders
/// don't.
#[tokio::test]
async fn empty_mounted_folders_are_listed() {
    let f = Fixture::new();
    let lib = f.inst(&f.lib);
    let own = lib.source_view.as_ref().unwrap().own_files();
    own.create_folder("Shared/Empty").unwrap();
    own.create_folder("Elsewhere").unwrap();

    let folders = f.storage(&f.host).fetch_listing().unwrap().folders.unwrap();
    assert!(folders.contains(&"Shared".to_string()), "{folders:?}");
    assert!(folders.contains(&"Shared/Empty".to_string()), "{folders:?}");
    assert!(!folders.contains(&"Elsewhere".to_string()), "{folders:?}");
}
