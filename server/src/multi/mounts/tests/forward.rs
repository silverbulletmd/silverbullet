//! Writes in a mounted folder are forwarded to the source as the same user, only
//! when that user may write in both spaces; listings and headers show what
//! each user may do. Driven through the manager's dispatch router with
//! session cookies.

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::http::{HeaderMap, Request, StatusCode};
use silverbullet_server_common::starter_kits::PreparedStarter;
use silverbullet_server_common::RevisionsMode;
use tower::ServiceExt;

use super::storage::mount;
use crate::auth::{AccessLevel, Authenticator, McpOrigin};
use crate::multi::config::{Binding, MemberEntry, MemberRole, SpaceAccess, SpaceConfig};
use crate::multi::dispatch::build_main_router;
use crate::multi::instance::InstanceAuth;
use crate::multi::manager::{tests::deps, MultiManager};
use crate::multi::policy::AccessExtension;
use crate::multi::users::UserStore;

/// Read-only folders per (space id, user), filled in once the spaces exist.
#[derive(Default)]
struct FolderRules(Mutex<Vec<(String, String, Vec<String>)>>);

impl AccessExtension for FolderRules {
    fn mounts_enabled(&self) -> bool {
        true
    }
    fn check_mounts(
        &self,
        _: &str,
        _: &[crate::multi::config::MountConfig],
        _: &[crate::multi::config::MountConfig],
    ) -> Vec<crate::multi::validate::FieldError> {
        Vec::new()
    }
    fn read_only_folders(&self, space_id: &str, username: Option<&str>) -> Vec<String> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .filter(|(space, user, _)| space == space_id && Some(user.as_str()) == username)
            .flat_map(|(_, _, folders)| folders.clone())
            .collect()
    }
}

/// How the two spaces are set up: `lib` (bob write, carol read) and "Design"
/// (bob and carol write), which mounts `lib`'s `Shared/`. `root` is an admin
/// with no member entries.
struct Setup {
    public: bool,
    host_frozen: bool,
    lib_frozen: bool,
}

const MEMBERS: Setup = Setup {
    public: false,
    host_frozen: false,
    lib_frozen: false,
};

struct Fixture {
    dir: tempfile::TempDir,
    m: Arc<MultiManager>,
    users: Arc<UserStore>,
    router: axum::Router,
    lib: String,
    host: String,
    rules: Arc<FolderRules>,
}

fn space(name: &str, prefix: &str, setup: &Setup, members: &[(&str, MemberRole)]) -> SpaceConfig {
    let mut cfg = SpaceConfig::test(
        name,
        Binding::Prefix {
            prefix: prefix.into(),
        },
    );
    if !setup.public {
        cfg.access = Some(SpaceAccess::None);
        for (user, role) in members {
            cfg.members
                .insert(user.to_string(), MemberEntry::with_role(*role));
        }
    }
    cfg
}

impl Fixture {
    fn new(setup: Setup) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let mut deps = deps(dir.path());
        let rules = Arc::new(FolderRules::default());
        deps.access_extension = rules.clone();
        let InstanceAuth::Accounts { users, .. } = &deps.auth;
        let users = users.clone();
        for name in ["bob", "carol", "root"] {
            users
                .create_user(name, "fixture-password", name == "root", Default::default())
                .unwrap();
        }
        let m = MultiManager::boot(
            dir.path().to_path_buf(),
            deps,
            ["bob", "carol", "root"]
                .iter()
                .map(|u| u.to_string())
                .collect::<BTreeSet<_>>(),
        )
        .unwrap();

        let mut lib_cfg = space(
            "Team Library",
            "/lib",
            &setup,
            &[("bob", MemberRole::Write), ("carol", MemberRole::Read)],
        );
        lib_cfg.revisions = RevisionsMode::Managed;
        lib_cfg.read_only = setup.lib_frozen;
        let lib = m.create(lib_cfg, PreparedStarter::None).unwrap().0;

        let mut host_cfg = space(
            "Design",
            "/design",
            &setup,
            &[("bob", MemberRole::Write), ("carol", MemberRole::Write)],
        );
        host_cfg.read_only = setup.host_frozen;
        host_cfg.mounts = vec![mount(&lib, "Shared/")];
        super::ensure_source_folders(&m, &host_cfg.mounts);
        let host = m.create(host_cfg, PreparedStarter::None).unwrap().0;

        let router = build_main_router(m.clone(), None, "test".into());
        Fixture {
            dir,
            m,
            users,
            router,
            lib,
            host,
            rules,
        }
    }

    /// Makes `folders` of space `space` read-only for `user`.
    fn lock(&self, space: &str, user: &str, folders: &[&str]) {
        self.rules.0.lock().unwrap().push((
            space.to_string(),
            user.to_string(),
            folders.iter().map(|f| f.to_string()).collect(),
        ));
    }

    /// `user`'s `?folders=1` listing of the host.
    async fn folder_listing(&self, user: &str) -> serde_json::Value {
        let (status, _, body) = self.send(Some(user), "GET", "?folders=1", "").await;
        assert_eq!(status, StatusCode::OK);
        serde_json::from_slice(&body).unwrap()
    }

    fn folder(&self, id: &str) -> PathBuf {
        self.dir.path().join("spaces").join(id)
    }

    fn write(&self, id: &str, path: &str, body: &str) {
        let file = self.folder(id).join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, body).unwrap();
    }

    /// A session cookie for `user`, as the login page would set it.
    fn cookie(&self, user: &str) -> String {
        let jwt = Authenticator::from_secret_bytes(vec![8; 32], "v1".into())
            .issue_jwt_with_version(
                user,
                self.users.credential_version(user).unwrap_or_default(),
                3600,
            )
            .unwrap();
        format!(
            "{}={jwt}",
            crate::auth::scoped_auth_cookie_name("localhost", "")
        )
    }

    /// Sends `method` to `/design/.fs{path}` as `user` (`None`: anonymous)
    /// with any `extra` headers.
    async fn send_with(
        &self,
        user: Option<&str>,
        method: &str,
        path: &str,
        body: &str,
        extra: &[(&str, &str)],
    ) -> (StatusCode, HeaderMap, Vec<u8>) {
        self.send_from(user, method, path, body, extra, None).await
    }

    /// As [`Self::send_with`], arriving in-process from the MCP host with `origin`.
    async fn send_from(
        &self,
        user: Option<&str>,
        method: &str,
        path: &str,
        body: &str,
        extra: &[(&str, &str)],
        origin: Option<McpOrigin>,
    ) -> (StatusCode, HeaderMap, Vec<u8>) {
        let mut req = Request::builder()
            .method(method)
            .uri(format!("/design/.fs{path}"))
            .header("host", "localhost")
            .header("X-Sync-Mode", "true");
        if let Some(user) = user {
            req = req.header("cookie", self.cookie(user));
        }
        for (name, value) in extra {
            req = req.header(*name, *value);
        }
        if let Some(origin) = origin {
            req = req.extension(origin);
        }
        let response = self
            .router
            .clone()
            .oneshot(req.body(Body::from(body.to_string())).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, headers, bytes.to_vec())
    }

    async fn send(
        &self,
        user: Option<&str>,
        method: &str,
        path: &str,
        body: &str,
    ) -> (StatusCode, HeaderMap, Vec<u8>) {
        self.send_with(user, method, path, body, &[]).await
    }

    /// The `perm` `user` sees for `path` in the host's listing.
    async fn listed_perm(&self, user: &str, path: &str) -> Option<String> {
        let (status, _, body) = self.send(Some(user), "GET", "", "").await;
        assert_eq!(status, StatusCode::OK);
        let files: Vec<serde_json::Value> = serde_json::from_slice(&body).unwrap();
        files
            .iter()
            .find(|f| f["name"] == path)
            .map(|f| f["perm"].as_str().unwrap().to_string())
    }

    fn lib_has(&self, path: &str) -> Option<String> {
        std::fs::read_to_string(self.folder(&self.lib).join(path)).ok()
    }

    fn host_has(&self, path: &str) -> bool {
        self.folder(&self.host).join(path).exists()
    }
}

#[tokio::test]
async fn bob_writes_a_mounted_page_into_the_source() {
    let f = Fixture::new(MEMBERS);
    let (status, _, body) = f
        .send(Some("bob"), "PUT", "/Shared/Plan.md", "# Plan")
        .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    assert_eq!(f.lib_has("Shared/Plan.md").as_deref(), Some("# Plan"));
    assert!(!f.host_has("Shared/Plan.md"));

    let (status, _, body) = f.send(Some("bob"), "GET", "/Shared/Plan.md", "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, b"# Plan");

    let engine = f.m.instance(&f.lib).unwrap().revisions.clone().unwrap();
    engine.commit_now();
    let log = crate::revisions::read::space_log(engine.store(), None, 50, None).unwrap();
    let commit = log
        .commits
        .iter()
        .find(|c| c.files.iter().any(|file| file.path == "Shared/Plan.md"))
        .unwrap_or_else(|| panic!("no commit for Shared/Plan.md: {log:?}"));
    assert!(commit.author.contains("bob"), "{}", commit.author);
}

#[tokio::test]
async fn carol_without_source_write_is_refused_and_sees_ro() {
    let f = Fixture::new(MEMBERS);
    f.write(&f.lib, "Shared/Plan.md", "# Plan");

    let (status, _, _) = f
        .send(Some("carol"), "PUT", "/Shared/Plan.md", "changed")
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(f.lib_has("Shared/Plan.md").as_deref(), Some("# Plan"));
    let (status, _, _) = f.send(Some("carol"), "DELETE", "/Shared/Plan.md", "").await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, _) = f.send(Some("carol"), "PUT", "/Shared/Sub/", "").await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(f.lib_has("Shared/Plan.md").is_some());

    let (status, headers, _) = f.send(Some("carol"), "GET", "/Shared/Plan.md", "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers["X-Permission"], "ro");
    let (_, headers, _) = f.send(Some("bob"), "GET", "/Shared/Plan.md", "").await;
    assert_eq!(headers["X-Permission"], "rw");

    assert_eq!(
        f.listed_perm("carol", "Shared/Plan.md").await.as_deref(),
        Some("ro")
    );
    assert_eq!(
        f.listed_perm("bob", "Shared/Plan.md").await.as_deref(),
        Some("rw")
    );
}

/// Outside the mounted folder every path is the host's: a write there
/// lands in the host, never in the source, even where the source has a file.
#[tokio::test]
async fn a_write_outside_the_mounted_folder_stays_in_the_host() {
    let f = Fixture::new(MEMBERS);
    f.write(&f.lib, "Library/Acme/Widgets.md", "# Widgets");

    let (status, _, _) = f
        .send(Some("carol"), "PUT", "/Library/Acme/Widgets.md", "mine")
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        f.lib_has("Library/Acme/Widgets.md").as_deref(),
        Some("# Widgets")
    );
    assert!(f.host_has("Library/Acme/Widgets.md"));
}

#[tokio::test]
async fn anonymous_on_a_public_host_never_writes_mounted_pages() {
    let f = Fixture::new(Setup {
        public: true,
        ..MEMBERS
    });
    // Anonymous visitors may write the host's own pages.
    let (status, _, _) = f.send(None, "PUT", "/Notes/Mine.md", "mine").await;
    assert_eq!(status, StatusCode::OK);

    let (status, _, _) = f.send(None, "PUT", "/Shared/Plan.md", "# Plan").await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(f.lib_has("Shared/Plan.md").is_none());
    assert!(!f.host_has("Shared/Plan.md"));
}

#[tokio::test]
async fn a_forwarded_identity_cant_come_from_the_network() {
    let forgeries: &[(&str, &str)] = &[
        ("X-Forwarded-User", "bob"),
        ("X-Sb-User", "bob"),
        ("X-Remote-User", "bob"),
        ("Remote-User", "bob"),
        ("X-Forwarded-Preferred-Username", "bob"),
        ("Forwarded-User", "bob"),
    ];
    // A public host: anonymous gets in, but must not pass as bob.
    let f = Fixture::new(Setup {
        public: true,
        ..MEMBERS
    });
    let (status, _, _) = f
        .send_with(None, "PUT", "/Shared/Plan.md", "forged", forgeries)
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(f.lib_has("Shared/Plan.md").is_none());

    // Members: carol naming bob is still carol.
    let f = Fixture::new(MEMBERS);
    let (status, _, _) = f
        .send_with(Some("carol"), "PUT", "/Shared/Plan.md", "forged", forgeries)
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, _) = f
        .send_with(None, "PUT", "/Shared/Plan.md", "forged", forgeries)
        .await;
    assert!(status.is_client_error(), "{status}");
    assert!(f.lib_has("Shared/Plan.md").is_none());
    assert!(!f.host_has("Shared/Plan.md"));
}

#[tokio::test]
async fn frozen_host_or_source_refuses_mounted_writes() {
    let f = Fixture::new(Setup {
        host_frozen: true,
        ..MEMBERS
    });
    let (status, _, _) = f.send(Some("bob"), "PUT", "/Shared/Plan.md", "x").await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(f.lib_has("Shared/Plan.md").is_none());

    let f = Fixture::new(Setup {
        lib_frozen: true,
        ..MEMBERS
    });
    f.write(&f.lib, "Shared/Plan.md", "# Plan");
    let (status, _, _) = f.send(Some("bob"), "PUT", "/Shared/Plan.md", "x").await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(f.lib_has("Shared/Plan.md").as_deref(), Some("# Plan"));
    let (status, headers, _) = f.send(Some("bob"), "GET", "/Shared/Plan.md", "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers["X-Permission"], "ro");
    assert_eq!(
        f.listed_perm("bob", "Shared/Plan.md").await.as_deref(),
        Some("ro")
    );
}

#[tokio::test]
async fn moving_a_page_into_a_mounted_folder_leaves_one_copy_in_the_source() {
    let f = Fixture::new(MEMBERS);
    let (status, _, _) = f
        .send(Some("bob"), "PUT", "/Notes/Idea.md", "an idea")
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(f.host_has("Notes/Idea.md"));

    let (_, _, content) = f.send(Some("bob"), "GET", "/Notes/Idea.md", "").await;
    let content = String::from_utf8(content).unwrap();
    let (status, _, _) = f
        .send(Some("bob"), "PUT", "/Shared/Idea.md", &content)
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = f.send(Some("bob"), "DELETE", "/Notes/Idea.md", "").await;
    assert_eq!(status, StatusCode::OK);

    assert_eq!(f.lib_has("Shared/Idea.md").as_deref(), Some("an idea"));
    assert!(f.lib_has("Notes/Idea.md").is_none());
    assert!(!f.host_has("Shared/Idea.md"));
    assert!(!f.host_has("Notes/Idea.md"));
}

#[tokio::test]
async fn revalidating_a_mounted_page_keeps_ro_for_who_cant_write() {
    let f = Fixture::new(MEMBERS);
    f.write(&f.lib, "Shared/Plan.md", "# Plan");
    for (user, perm) in [("carol", "ro"), ("bob", "rw")] {
        let (status, headers, _) = f.send(Some(user), "GET", "/Shared/Plan.md", "").await;
        assert_eq!(status, StatusCode::OK);
        let etag = headers["etag"].to_str().unwrap().to_string();
        let (status, headers, _) = f
            .send_with(
                Some(user),
                "GET",
                "/Shared/Plan.md",
                "",
                &[("If-None-Match", &etag)],
            )
            .await;
        assert_eq!(status, StatusCode::NOT_MODIFIED, "{user}");
        assert_eq!(headers["X-Permission"], perm, "{user}");
    }
}

fn reconcile_body(base: &str, proposed: &str) -> String {
    use silverbullet_server_common::revision::sha256_hex;
    serde_json::json!({
        "baseHash": sha256_hex(base.as_bytes()),
        "baseText": base,
        "proposedHash": sha256_hex(proposed.as_bytes()),
        "proposedText": proposed,
    })
    .to_string()
}

#[tokio::test]
async fn a_mounted_reconcile_lands_in_the_source() {
    let f = Fixture::new(MEMBERS);
    f.write(&f.lib, "Shared/x.md", "base text\n");

    let body = reconcile_body("base text\n", "carol's text\n");
    let (status, _, _) = f.send(Some("carol"), "POST", "/Shared/x.md", &body).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(f.lib_has("Shared/x.md").as_deref(), Some("base text\n"));

    let body = reconcile_body("base text\n", "bob's text\n");
    let (status, _, response) = f.send(Some("bob"), "POST", "/Shared/x.md", &body).await;
    assert_eq!(
        status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&response)
    );
    assert_eq!(f.lib_has("Shared/x.md").as_deref(), Some("bob's text\n"));
    assert!(!f.host_has("Shared/x.md"));
}

#[tokio::test]
async fn a_folder_delete_in_a_mount_removes_it_from_the_source_only() {
    let f = Fixture::new(MEMBERS);
    f.write(&f.lib, "Shared/Sub/a.md", "a");
    f.write(&f.lib, "Shared/Plan.md", "plan");
    // The host's own file, hidden under the mount, is not the source's.
    f.write(&f.host, "Shared/Sub/old.md", "old");

    let (status, _, _) = f
        .send(Some("carol"), "DELETE", "/Shared/Sub/?recursive=1", "")
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(f.lib_has("Shared/Sub/a.md").is_some());

    let (status, _, _) = f
        .send(Some("bob"), "DELETE", "/Shared/Sub/?recursive=1", "")
        .await;
    assert!(status.is_success(), "{status}");
    assert!(!f.folder(&f.lib).join("Shared/Sub").exists());
    assert_eq!(f.lib_has("Shared/Plan.md").as_deref(), Some("plan"));
    assert!(f.host_has("Shared/Sub/old.md"));
}

/// The mounted folder itself is never deleted through the host: that would
/// empty it for every space that mounts it. Folders inside it still are.
#[tokio::test]
async fn the_mounted_folder_itself_is_not_deleted_through_the_host() {
    let f = Fixture::new(MEMBERS);
    f.write(&f.lib, "Shared/Plan.md", "plan");

    for uri in ["/Shared/?recursive=1", "/Shared/"] {
        let (status, _, _) = f.send(Some("bob"), "DELETE", uri, "").await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{uri}");
    }
    let (status, _, _) = f
        .send(Some("bob"), "DELETE", "/Shared//?recursive=1", "")
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(f.lib_has("Shared/Plan.md").as_deref(), Some("plan"));
}

/// What the source's own view hides (its index page, here under the mount,
/// and its config files) is never written through the host, page or folder.
#[tokio::test]
async fn writes_never_reach_what_the_source_view_hides() {
    let f = Fixture::new(MEMBERS);
    let mut lib_cfg = f.m.instance(&f.lib).unwrap().config.clone();
    lib_cfg.index_page = "Shared/Home".into();
    f.m.update(&f.lib, lib_cfg).unwrap();
    f.write(&f.lib, "Shared/Home.md", "home");

    let (status, _, _) = f.send(Some("bob"), "PUT", "/Shared/Home.md", "gone").await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, _) = f.send(Some("bob"), "DELETE", "/Shared/Home.md", "").await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, _) = f
        .send(Some("bob"), "DELETE", "/Shared/?recursive=1", "")
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(f.lib_has("Shared/Home.md").as_deref(), Some("home"));

    // The rest of the mounted folder is still written through.
    let (status, _, _) = f.send(Some("bob"), "PUT", "/Shared/Plan.md", "plan").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(f.lib_has("Shared/Plan.md").as_deref(), Some("plan"));
}

/// Changing a host's mounts replaces its instance; a `/.events` stream opened
/// on the old one must end, so the client reconnects to the new one and
/// catches up instead of listening to a space that no longer serves it. A
/// signed-in member's stream also carries the old revision engine's sync
/// state, which outlives the instance.
#[tokio::test]
async fn changing_mounts_ends_open_event_streams() {
    let f = Fixture::new(MEMBERS);
    let mut cfg = f.m.instance(&f.host).unwrap().config.clone();
    cfg.revisions = RevisionsMode::Managed;
    f.m.update(&f.host, cfg).unwrap();
    let notes = vec![mount(&f.lib, "Notes/")];
    super::ensure_source_folders(&f.m, &notes);
    // Tests run unwatched, so only a host (whose mounts relay events) serves
    // `/.events`: each step starts from a mounted host.
    for mounts in [notes, vec![]] {
        let response = f
            .router
            .clone()
            .oneshot(
                Request::get("/design/.events")
                    .header("host", "localhost")
                    .header("cookie", f.cookie("bob"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let mut cfg = f.m.instance(&f.host).unwrap().config.clone();
        cfg.mounts = mounts;
        f.m.update(&f.host, cfg).unwrap();
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            axum::body::to_bytes(response.into_body(), usize::MAX),
        )
        .await
        .expect("the replaced instance's event stream stayed open")
        .unwrap();
    }
}

/// An admin who lowers their own role on the source to Read can no longer
/// write there through any host, those built before the change included.
#[tokio::test]
async fn an_admin_who_drops_to_read_on_the_source_is_refused_through_hosts() {
    let f = Fixture::new(MEMBERS);
    let mut other = space("Other", "/other", &MEMBERS, &[("root", MemberRole::Write)]);
    other.mounts = vec![mount(&f.lib, "Shared/")];
    f.m.create(other, PreparedStarter::None).unwrap();
    f.write(&f.lib, "Shared/Plan.md", "# Plan");
    let put = |prefix: &'static str| {
        let router = f.router.clone();
        let cookie = f.cookie("root");
        async move {
            router
                .oneshot(
                    Request::put(format!("{prefix}/.fs/Shared/Plan.md"))
                        .header("host", "localhost")
                        .header("X-Sync-Mode", "true")
                        .header("cookie", cookie)
                        .body(Body::from("changed"))
                        .unwrap(),
                )
                .await
                .unwrap()
                .status()
        }
    };
    assert_eq!(put("/other").await, StatusCode::OK);

    let mut lib_cfg = f.m.instance(&f.lib).unwrap().config.clone();
    lib_cfg
        .members
        .insert("root".into(), MemberEntry::with_role(MemberRole::Read));
    f.m.update(&f.lib, lib_cfg).unwrap();

    for prefix in ["/lib", "/other", "/design"] {
        assert_eq!(put(prefix).await, StatusCode::FORBIDDEN, "{prefix}");
    }
    assert_eq!(f.lib_has("Shared/Plan.md").as_deref(), Some("changed"));
}

/// The folder listing names the mounted folders this user can't write, so a
/// client can refuse new pages there before any write is attempted.
#[tokio::test]
async fn the_folder_listing_names_read_only_mounted_folders() {
    let f = Fixture::new(MEMBERS);
    f.write(&f.lib, "Shared/Plan.md", "# Plan");
    let listing = |user: &'static str| {
        let f = &f;
        async move {
            let (status, _, body) = f.send(Some(user), "GET", "?folders=1", "").await;
            assert_eq!(status, StatusCode::OK);
            serde_json::from_slice::<serde_json::Value>(&body).unwrap()
        }
    };
    let carol = listing("carol").await;
    assert_eq!(carol["readOnlyFolders"], serde_json::json!(["Shared"]));
    assert!(carol["folders"].is_array(), "{carol}");
    let bob = listing("bob").await;
    assert!(bob.get("readOnlyFolders").is_none(), "{bob}");
}

/// A source's folder rules reach its mounted files in the host: listing,
/// read-only folders and the permission header.
#[tokio::test]
async fn source_rules_mark_mounted_files_read_only() {
    let f = Fixture::new(MEMBERS);
    f.lock(&f.lib, "bob", &["Shared/Locked"]);
    f.write(&f.lib, "Shared/Locked/a.md", "a");
    f.write(&f.lib, "Shared/b.md", "b");

    assert_eq!(
        f.listed_perm("bob", "Shared/Locked/a.md").await.as_deref(),
        Some("ro")
    );
    assert_eq!(
        f.listed_perm("bob", "Shared/b.md").await.as_deref(),
        Some("rw")
    );
    let listing = f.folder_listing("bob").await;
    assert_eq!(
        listing["readOnlyFolders"],
        serde_json::json!(["Shared/Locked"]),
        "{listing}"
    );
    let (status, headers, _) = f.send(Some("bob"), "GET", "/Shared/Locked/a.md", "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers["X-Permission"], "ro");
    let (_, headers, _) = f.send(Some("bob"), "HEAD", "/Shared/Locked/a.md", "").await;
    assert_eq!(headers["X-Permission"], "ro");
    let (_, headers, _) = f.send(Some("bob"), "GET", "/Shared/b.md", "").await;
    assert_eq!(headers["X-Permission"], "rw");
}

/// A source rule wider than the mount is cut at the mount's folder.
#[tokio::test]
async fn source_rule_above_mount_is_clipped() {
    let f = Fixture::new(MEMBERS);
    // carol may write the library here, so only the rule makes it read-only.
    let mut lib_cfg = f.m.instance(&f.lib).unwrap().config.clone();
    lib_cfg
        .members
        .insert("carol".into(), MemberEntry::with_role(MemberRole::Write));
    f.m.update(&f.lib, lib_cfg).unwrap();
    f.lock(&f.lib, "carol", &[""]);
    f.write(&f.lib, "Shared/b.md", "b");

    let listing = f.folder_listing("carol").await;
    assert_eq!(
        listing["readOnlyFolders"],
        serde_json::json!(["Shared"]),
        "{listing}"
    );
    assert_eq!(
        f.listed_perm("carol", "Shared/b.md").await.as_deref(),
        Some("ro")
    );
    let (status, _, _) = f.send(Some("carol"), "PUT", "/Shared/b.md", "x").await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(f.lib_has("Shared/b.md").as_deref(), Some("b"));
}

/// A host's rules cover only the host's own files, never mounted ones.
#[tokio::test]
async fn host_rules_skip_mounted_paths() {
    let f = Fixture::new(MEMBERS);
    f.lock(&f.host, "bob", &["Shared"]);

    let (status, _, body) = f.send(Some("bob"), "PUT", "/Shared/b.md", "b").await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    assert_eq!(f.lib_has("Shared/b.md").as_deref(), Some("b"));
    assert_eq!(
        f.listed_perm("bob", "Shared/b.md").await.as_deref(),
        Some("rw")
    );
    let (_, headers, _) = f.send(Some("bob"), "GET", "/Shared/b.md", "").await;
    assert_eq!(headers["X-Permission"], "rw");
}

/// A write forwarded into the source meets the source's own rules.
#[tokio::test]
async fn forwarded_write_to_source_locked_path_is_refused() {
    let f = Fixture::new(MEMBERS);
    f.lock(&f.lib, "bob", &["Shared/Locked"]);
    f.write(&f.lib, "Shared/Locked/a.md", "a");

    let (status, _, _) = f
        .send(Some("bob"), "PUT", "/Shared/Locked/a.md", "changed")
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, _) = f
        .send(Some("bob"), "PUT", "/Shared/Locked/new.md", "new")
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, _) = f
        .send(Some("bob"), "DELETE", "/Shared/Locked/a.md", "")
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(f.lib_has("Shared/Locked/a.md").as_deref(), Some("a"));
    assert!(f.lib_has("Shared/Locked/new.md").is_none());
}

/// Paths with empty segments (`Notes//Locked`) or backslashes are refused
/// before any rule or mount check, so they can't slip past a nested rule.
#[tokio::test]
async fn non_canonical_paths_cannot_bypass_a_nested_rule() {
    let f = Fixture::new(MEMBERS);
    f.lock(&f.host, "carol", &["Notes/Locked"]);
    f.write(&f.host, "Notes/Locked/a.md", "orig");
    f.lock(&f.lib, "bob", &["Shared/Locked"]);
    f.write(&f.lib, "Shared/Locked/a.md", "orig");

    for (user, folder) in [("carol", "Notes"), ("bob", "Shared")] {
        for sep in ["//", "%2F%2F", "/%2F", "%5C", "/%5C"] {
            let file = format!("/{folder}{sep}Locked/a.md");
            let dir = format!("/{folder}{sep}Locked/?recursive=1");
            for (method, uri) in [("PUT", &file), ("DELETE", &file), ("DELETE", &dir)] {
                let (status, _, _) = f.send(Some(user), method, uri, "HACKED").await;
                assert!(!status.is_success(), "{user} {method} {uri}: {status}");
            }
        }
    }
    let host_file = f.folder(&f.host).join("Notes/Locked/a.md");
    assert_eq!(std::fs::read_to_string(host_file).unwrap(), "orig");
    assert_eq!(f.lib_has("Shared/Locked/a.md").as_deref(), Some("orig"));
}

#[tokio::test]
async fn mount_forward_keeps_mcp_origin() {
    let f = Fixture::new(MEMBERS);
    let read_only = McpOrigin {
        agent: Some("Notes Helper".into()),
        level_cap: Some(AccessLevel::Read),
    };
    let (status, _, _) = f
        .send_from(
            Some("bob"),
            "PUT",
            "/Shared/Plan.md",
            "# Plan",
            &[],
            Some(read_only),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(f.lib_has("Shared/Plan.md").is_none());

    let labelled = McpOrigin {
        agent: Some("Notes Helper".into()),
        level_cap: None,
    };
    let (status, _, _) = f
        .send_from(
            Some("bob"),
            "PUT",
            "/Shared/Plan.md",
            "# Plan",
            &[],
            Some(labelled.clone()),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(f.lib_has("Shared/Plan.md").as_deref(), Some("# Plan"));

    // The host refuses a capped write before forwarding it, so whether the
    // source sees the origin is checked on the forwarded request itself.
    for origin in [
        labelled,
        McpOrigin {
            agent: None,
            level_cap: Some(AccessLevel::Read),
        },
    ] {
        let req = Request::builder()
            .method("PUT")
            .uri("/Shared/Plan.md")
            .extension(origin.clone())
            .body(axum::body::Body::empty())
            .unwrap();
        let forwarded = crate::multi::mounts::forward::forwarded_request(req, Some("bob".into()));
        assert_eq!(forwarded.extensions().get::<McpOrigin>(), Some(&origin));
    }
}
