//! A mounted page's history comes from its source; the host's space log and
//! Recent Changes merge the host's history with its sources'.

use std::collections::{BTreeSet, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use base64::Engine;
use silverbullet_server_common::starter_kits::PreparedStarter;
use silverbullet_server_common::RevisionsMode;
use tower::ServiceExt;

use super::storage::mount;
use crate::auth::Authenticator;
use crate::multi::config::{Binding, MountConfig, SpaceConfig};
use crate::multi::dispatch::build_main_router;
use crate::multi::instance::InstanceAuth;
use crate::multi::manager::{tests::deps, MultiManager};
use crate::multi::mounts::history::{page_engine, SpaceHistory};
use crate::multi::mounts::HostMounts;
use crate::multi::users::UserStore;
use crate::revisions::{git, RevisionEngine};

fn merged(host: &Arc<RevisionEngine>, mounts: &Arc<HostMounts>) -> SpaceHistory {
    SpaceHistory::Merged(host.clone(), mounts.clone())
}

const T: i64 = 1_700_000_000;

/// "Team Library" (`lib`) and "Design" (`host`), both with managed
/// revisions; "Design" mounts `lib`'s `Shared/`.
struct Fixture {
    dir: tempfile::TempDir,
    m: Arc<MultiManager>,
    users: Arc<UserStore>,
    router: axum::Router,
    lib: String,
    host: String,
}

fn create(m: &MultiManager, name: &str, prefix: &str, mounts: Vec<MountConfig>) -> String {
    let mut cfg = SpaceConfig::test(
        name,
        Binding::Prefix {
            prefix: prefix.into(),
        },
    );
    cfg.revisions = RevisionsMode::Managed;
    super::ensure_source_folders(m, &mounts);
    cfg.mounts = mounts;
    m.create(cfg, PreparedStarter::None).unwrap().0
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let deps = deps(dir.path());
        let InstanceAuth::Accounts { users, .. } = &deps.auth;
        let users = users.clone();
        users
            .create_user("bob", "fixture-password", false, Default::default())
            .unwrap();
        let m = MultiManager::boot(
            dir.path().to_path_buf(),
            deps,
            BTreeSet::from(["bob".to_string()]),
        )
        .unwrap();
        let lib = create(&m, "Team Library", "/lib", vec![]);
        let host = create(&m, "Design", "/design", vec![mount(&lib, "Shared/")]);
        let router = build_main_router(m.clone(), None, "test".into());
        Fixture {
            dir,
            m,
            users,
            router,
            lib,
            host,
        }
    }

    fn folder(&self, id: &str) -> PathBuf {
        self.dir.path().join("spaces").join(id)
    }

    fn engine(&self, id: &str) -> Arc<RevisionEngine> {
        self.m.instance(id).unwrap().revisions.clone().unwrap()
    }

    fn mounts(&self) -> Arc<HostMounts> {
        self.m.instance(&self.host).unwrap().mounts.clone().unwrap()
    }

    /// Writes `paths` into `id`'s own folder and commits them as one commit
    /// dated `time` (unix seconds); returns its rev.
    fn commit(&self, id: &str, paths: &[&str], time: i64) -> String {
        for path in paths {
            let file = self.folder(id).join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, format!("{path} at {time}\n")).unwrap();
        }
        let engine = self.engine(id);
        let store = engine.store();
        let paths: Vec<String> = paths.iter().map(|p| p.to_string()).collect();
        store
            .commit_batch("Alice", "alice@example.com", "edit", &paths)
            .unwrap()
            .expect("a commit");
        let repo = store.repo_root().unwrap();
        let date = format!("{time} +0000");
        git::run(
            &repo,
            &[
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-q",
                "--amend",
                "--no-edit",
                "--no-verify",
                "--date",
                &date,
            ],
            // CI runners have no git identity of their own
            &[
                ("GIT_COMMITTER_DATE", date.as_str()),
                ("GIT_COMMITTER_NAME", "Alice"),
                ("GIT_COMMITTER_EMAIL", "alice@example.com"),
            ],
        )
        .unwrap();
        git::run(&repo, &["rev-parse", "HEAD"], &[])
            .unwrap()
            .trim()
            .to_string()
    }

    /// GETs `/design{uri}` as bob, signed in.
    async fn get(&self, uri: &str) -> (StatusCode, Vec<u8>) {
        let jwt = Authenticator::from_secret_bytes(vec![8; 32], "v1".into())
            .issue_jwt_with_version(
                "bob",
                self.users.credential_version("bob").unwrap_or_default(),
                3600,
            )
            .unwrap();
        let cookie = format!(
            "{}={jwt}",
            crate::auth::scoped_auth_cookie_name("localhost", "")
        );
        let response = self
            .router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/design{uri}"))
                    .header("host", "localhost")
                    .header("cookie", cookie)
                    .body(Body::empty())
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
}

#[tokio::test]
async fn page_history_of_a_mounted_page_comes_from_the_source() {
    let f = Fixture::new();
    let first = f.commit(&f.lib, &["Shared/Widgets.md"], T);
    let second = f.commit(&f.lib, &["Shared/Widgets.md"], T + 60);
    f.commit(&f.host, &["Notes/Plan.md"], T + 120);

    let (status, body) = f.get("/.revisions/Shared/Widgets.md").await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let history: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let revs: Vec<&str> = history["revisions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["rev"].as_str().unwrap())
        .collect();
    assert_eq!(revs, vec![second.as_str(), first.as_str()]);

    // An old revision reads from the source's history too.
    let (status, body) = f
        .get(&format!("/.revisions/Shared/Widgets.md?rev={first}"))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, format!("Shared/Widgets.md at {T}\n").as_bytes());

    // The host's own pages keep the host's history.
    let (status, body) = f.get("/.revisions/Notes/Plan.md").await;
    assert_eq!(status, StatusCode::OK);
    let history: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(history["revisions"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn merged_space_log_labels_and_filters() {
    let f = Fixture::new();
    let lib_rev = f.commit(
        &f.lib,
        &["CONFIG.md", "Notes/Other.md", "Shared/Widgets.md"],
        T,
    );
    let lib_config_only = f.commit(&f.lib, &["CONFIG.md", "Notes/Other.md"], T + 30);
    let host_rev = f.commit(&f.host, &["Notes/Plan.md"], T + 60);

    let log = merged(&f.engine(&f.host), &f.mounts())
        .space_log(None, 50, None)
        .unwrap();
    let lib_commit = log.commits.iter().find(|c| c.rev == lib_rev).unwrap();
    let files: Vec<&str> = lib_commit.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(files, vec!["Shared/Widgets.md"]);
    assert_eq!(lib_commit.space.as_deref(), Some("Team Library"));
    assert!(
        !log.commits.iter().any(|c| c.rev == lib_config_only),
        "a commit with nothing mounted is left out"
    );
    let host_commit = log.commits.iter().find(|c| c.rev == host_rev).unwrap();
    assert_eq!(host_commit.space.as_deref(), Some("Design"));
    assert!(log.commits.iter().all(|c| c.space.is_some()));
    // Newest first across both logs.
    let host_at = log.commits.iter().position(|c| c.rev == host_rev).unwrap();
    let lib_at = log.commits.iter().position(|c| c.rev == lib_rev).unwrap();
    assert!(host_at < lib_at);

    // The served space log is the merged one.
    let (status, body) = f.get("/.revisions/").await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let served: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let served_lib = served["commits"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["rev"] == lib_rev.as_str())
        .unwrap();
    assert_eq!(served_lib["space"], "Team Library");
}

#[tokio::test]
async fn merged_paging_returns_every_commit_once() {
    let f = Fixture::new();
    let mut made = HashSet::new();
    // Interleaved, with a tie across the two logs at every third step.
    for i in 0..6 {
        made.insert(f.commit(&f.host, &[&format!("Notes/H{i}.md")], T + i * 100));
        let lib_time = if i % 3 == 0 {
            T + i * 100
        } else {
            T + i * 100 + 50
        };
        made.insert(f.commit(&f.lib, &[&format!("Shared/L{i}.md")], lib_time));
    }
    assert_eq!(made.len(), 12);

    let host = f.engine(&f.host);
    let mounts = f.mounts();
    let mut seen: Vec<String> = Vec::new();
    let mut cursor: Option<String> = None;
    let mut pages = 0;
    let mut last_time = i64::MAX;
    loop {
        let log = merged(&host, &mounts)
            .space_log(cursor.as_deref(), 5, None)
            .unwrap();
        pages += 1;
        assert!(log.commits.len() <= 5);
        for c in &log.commits {
            assert!(c.timestamp <= last_time, "newest first across pages");
            last_time = c.timestamp;
        }
        seen.extend(log.commits.into_iter().map(|c| c.rev));
        if !log.more {
            assert!(log.cursor.is_none());
            break;
        }
        cursor = Some(log.cursor.expect("a cursor while there is more"));
        assert!(pages < 10, "paging does not end");
    }
    let distinct: HashSet<String> = seen.iter().cloned().collect();
    assert_eq!(distinct.len(), seen.len(), "a commit was shown twice");
    assert_eq!(distinct, made);
    assert_eq!(pages, 3);

    // Same answer every time for the same cursor.
    let a = merged(&host, &mounts).space_log(None, 5, None).unwrap();
    let b = merged(&host, &mounts).space_log(None, 5, None).unwrap();
    let revs = |l: &crate::revisions::read::SpaceLog| -> Vec<String> {
        l.commits.iter().map(|c| c.rev.clone()).collect()
    };
    assert_eq!(revs(&a), revs(&b));
    assert_eq!(a.cursor, b.cursor);
}

#[tokio::test]
async fn merged_feed_pages_with_one_position_per_log() {
    let f = Fixture::new();
    // Two hours apart, so each edit is its own burst.
    for i in 0..4 {
        f.commit(&f.host, &[&format!("Notes/H{i}.md")], T + i * 7200);
        f.commit(&f.lib, &[&format!("Shared/L{i}.md")], T + i * 7200 + 3600);
    }
    f.commit(&f.lib, &["CONFIG.md"], T + 40_000);

    let host = f.engine(&f.host);
    let mounts = f.mounts();
    let mut seen: Vec<(String, String)> = Vec::new();
    let mut cursor: Option<String> = None;
    let mut pages = 0;
    loop {
        let feed = merged(&host, &mounts).feed(cursor.as_deref(), 3).unwrap();
        pages += 1;
        for e in &feed.entries {
            let space = e.space.clone().expect("labeled");
            let expected = if e.path.starts_with("Shared/") {
                "Team Library"
            } else {
                "Design"
            };
            assert_eq!(space, expected, "{}", e.path);
            seen.push((space, e.path.clone()));
        }
        if !feed.more {
            break;
        }
        let next = feed.cursor.expect("a cursor while there is more");
        let json = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(&next)
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&json).unwrap();
        assert_eq!(parsed["logs"].as_object().unwrap().len(), 2, "{parsed}");
        cursor = Some(next);
        assert!(pages < 10, "paging does not end");
    }
    let paths: Vec<&str> = seen.iter().map(|(_, p)| p.as_str()).collect();
    assert!(!paths.contains(&"CONFIG.md"), "{paths:?}");
    let ours: Vec<&str> = paths
        .iter()
        .copied()
        .filter(|p| p.starts_with("Notes/H") || p.starts_with("Shared/L"))
        .collect();
    assert_eq!(
        ours,
        vec![
            "Shared/L3.md",
            "Notes/H3.md",
            "Shared/L2.md",
            "Notes/H2.md",
            "Shared/L1.md",
            "Notes/H1.md",
            "Shared/L0.md",
            "Notes/H0.md",
        ]
    );
    assert!(pages >= 3);
}

/// A source whose history can't be read (unmanaged revisions on a folder
/// that is in no repository) is left out; the host's log still works.
#[tokio::test]
async fn a_source_without_a_repository_leaves_the_merged_views_working() {
    let f = Fixture::new();
    let mut archive_cfg = SpaceConfig::test(
        "Team Archive",
        Binding::Prefix {
            prefix: "/archive".into(),
        },
    );
    archive_cfg.revisions = RevisionsMode::Unmanaged;
    let archive = f.m.create(archive_cfg, PreparedStarter::None).unwrap().0;
    assert!(
        f.m.instance(&archive).unwrap().revisions.is_some(),
        "the source must have an engine for this to exercise its failure"
    );
    let host = create(
        &f.m,
        "Support",
        "/support",
        vec![mount(&archive, "Archive/"), mount(&f.lib, "Docs/")],
    );
    let host_rev = f.commit(&host, &["Notes/Plan.md"], T);
    let lib_rev = f.commit(&f.lib, &["Docs/Guide.md"], T + 60);
    let mounts = f.m.instance(&host).unwrap().mounts.clone().unwrap();
    let engine = f.engine(&host);

    let log = merged(&engine, &mounts).space_log(None, 50, None).unwrap();
    let revs: Vec<&str> = log.commits.iter().map(|c| c.rev.as_str()).collect();
    assert_eq!(revs, vec![lib_rev.as_str(), host_rev.as_str()]);
    assert!(!log.more);

    let feed = merged(&engine, &mounts).feed(None, 50).unwrap();
    let paths: Vec<&str> = feed.entries.iter().map(|e| e.path.as_str()).collect();
    assert_eq!(paths, vec!["Docs/Guide.md", "Notes/Plan.md"]);
}

#[tokio::test]
async fn a_source_mounted_twice_shows_both_folders() {
    let f = Fixture::new();
    let host = create(
        &f.m,
        "Support",
        "/support",
        vec![mount(&f.lib, "Shared/"), mount(&f.lib, "Specs/")],
    );
    let shared = f.commit(&f.lib, &["Shared/Plan.md"], T);
    let specs = f.commit(&f.lib, &["Specs/Widgets.md"], T + 60);
    f.commit(&f.lib, &["Notes/Other.md"], T + 120);
    let mounts = f.m.instance(&host).unwrap().mounts.clone().unwrap();
    let engine = f.engine(&host);

    let log = merged(&engine, &mounts).space_log(None, 50, None).unwrap();
    let revs: Vec<&str> = log.commits.iter().map(|c| c.rev.as_str()).collect();
    assert_eq!(revs, vec![specs.as_str(), shared.as_str()]);
    assert!(mounts.contributes(0, "Specs/Widgets.md"));
    assert!(mounts.contributes(1, "Shared/Plan.md"));
    assert!(!mounts.contributes(0, "Notes/Other.md"));
    let source = page_engine(Some(&engine), Some(&mounts), "Specs/Widgets.md", None).unwrap();
    assert!(Arc::ptr_eq(&source, &f.engine(&f.lib)));

    let feed = merged(&engine, &mounts).feed(None, 50).unwrap();
    let paths: Vec<&str> = feed.entries.iter().map(|e| e.path.as_str()).collect();
    assert_eq!(paths, vec!["Specs/Widgets.md", "Shared/Plan.md"]);
}

/// A merged log pages by its own cursor, passed as `before`: a rev there
/// can't say where the other logs stand, so it is refused rather than
/// handing back the first page forever.
#[tokio::test]
async fn a_rev_as_before_on_a_merged_host_is_rejected() {
    let f = Fixture::new();
    let rev = f.commit(&f.host, &["Notes/Plan.md"], T);
    let (status, _) = f.get(&format!("/.revisions/?before={rev}")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = f.get("/.revisions/").await;
    assert_eq!(status, StatusCode::OK);
}

/// A merged log's cursor goes back in as `before` over HTTP, and pages on.
#[tokio::test]
async fn the_merged_cursor_pages_as_before() {
    let f = Fixture::new();
    for i in 0..3 {
        f.commit(&f.host, &[&format!("Notes/H{i}.md")], T + i * 100);
        f.commit(&f.lib, &[&format!("Shared/L{i}.md")], T + i * 100 + 50);
    }
    let (status, body) = f.get("/.revisions/?limit=4").await;
    assert_eq!(status, StatusCode::OK);
    let first: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(first["commits"].as_array().unwrap().len(), 4);
    let cursor = first["cursor"]
        .as_str()
        .expect("a cursor while there is more");
    let (status, body) = f
        .get(&format!("/.revisions/?limit=4&before={cursor}"))
        .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let second: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(second["commits"].as_array().unwrap().len(), 2);
    assert_eq!(second["more"], false);
}

#[tokio::test]
async fn a_garbled_cursor_is_rejected() {
    let f = Fixture::new();
    f.commit(&f.host, &["Notes/Plan.md"], T);
    let cursor = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(r#"{"logs":7}"#);
    let host = f.engine(&f.host);
    let mounts = f.mounts();

    for bad in [cursor.as_str(), "not*base64"] {
        let err = merged(&host, &mounts)
            .space_log(Some(bad), 50, None)
            .unwrap_err();
        assert!(err.to_string().starts_with("invalid cursor"), "{err}");
        assert!(matches!(
            merged(&host, &mounts).feed(Some(bad), 50),
            Err(crate::revisions::feed::FeedError::BadCursor(_))
        ));
    }
    let (status, _) = f.get(&format!("/.revisions/?before={cursor}")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = f.get(&format!("/.revisions/_feed?cursor={cursor}")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

/// A range diff's `renamedFrom` must name a path of the same history the
/// page's own comes from, and one the mount contributes: never the source's
/// config, or anything else its mount doesn't show.
#[tokio::test]
async fn a_range_diff_never_reads_what_the_mount_does_not_show() {
    let f = Fixture::new();
    let first = f.commit(
        &f.lib,
        &[
            "CONFIG.md",
            "Library/Config.md",
            "Shared/Old.md",
            "Shared/Plan.md",
        ],
        T,
    );
    f.commit(
        &f.lib,
        &[
            "CONFIG.md",
            "Library/Config.md",
            "Shared/Old.md",
            "Shared/Plan.md",
        ],
        T + 60,
    );

    for hidden in ["CONFIG.md", "Library/Config.md"] {
        let (status, body) = f
            .get(&format!(
                "/.revisions/Shared/Plan.md?rev={first}&to=HEAD&renamedFrom={hidden}"
            ))
            .await;
        let body = String::from_utf8_lossy(&body);
        assert_eq!(status, StatusCode::NOT_FOUND, "{hidden}: {body}");
        assert!(!body.contains(hidden), "{hidden} leaked: {body}");
    }

    // A rename within what the mount shows still diffs.
    let (status, body) = f
        .get(&format!(
            "/.revisions/Shared/Plan.md?rev={first}&to=HEAD&renamedFrom=Shared/Old.md"
        ))
        .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    assert!(String::from_utf8_lossy(&body).contains("Shared/Plan.md at"));
}
