//! A shared space's folder mounted into two teams' spaces: each
//! team edits the shared pages from its own space.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{Request, StatusCode};
use silverbullet_server_common::starter_kits::PreparedStarter;
use tower::ServiceExt;

use super::storage::mount;
use crate::auth::Authenticator;
use crate::multi::config::{Binding, MemberEntry, MemberRole, SpaceAccess, SpaceConfig};
use crate::multi::dispatch::build_main_router;
use crate::multi::instance::InstanceAuth;
use crate::multi::manager::{tests::deps, MultiManager};
use crate::multi::users::UserStore;

fn cookie(users: &Arc<UserStore>, user: &str) -> String {
    let jwt = Authenticator::from_secret_bytes(vec![8; 32], "v1".into())
        .issue_jwt_with_version(
            user,
            users.credential_version(user).unwrap_or_default(),
            3600,
        )
        .unwrap();
    format!(
        "{}={jwt}",
        crate::auth::scoped_auth_cookie_name("localhost", "")
    )
}

/// A private space where each `(user, listed)` can write.
fn space(name: &str, prefix: &str, entries: &[(&str, bool)]) -> SpaceConfig {
    let mut cfg = SpaceConfig::test(
        name,
        Binding::Prefix {
            prefix: prefix.into(),
        },
    );
    cfg.access = Some(SpaceAccess::None);
    for (user, listed) in entries {
        let mut entry = MemberEntry::with_role(MemberRole::Write);
        entry.listed = *listed;
        cfg.members.insert(user.to_string(), entry);
    }
    cfg
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_shared_folder_is_edited_from_two_hosts() {
    crate::watcher::native_watcher_for_this_test();
    let dir = tempfile::tempdir().unwrap();
    let deps = deps(dir.path());
    let InstanceAuth::Accounts { users, .. } = &deps.auth;
    let users = users.clone();
    for name in ["alice", "bob"] {
        users
            .create_user(name, "fixture-password", false, Default::default())
            .unwrap();
    }
    let m = MultiManager::boot(
        dir.path().to_path_buf(),
        deps,
        ["alice", "bob"]
            .iter()
            .map(|u| u.to_string())
            .collect::<BTreeSet<_>>(),
    )
    .unwrap();

    let shared = m
        .create(
            space("Shared", "/shared", &[("alice", false), ("bob", false)]),
            PreparedStarter::None,
        )
        .unwrap()
        .0;
    let mut design = space("Design", "/design", &[("alice", true)]);
    design.mounts = vec![mount(&shared, "Shared/")];
    super::ensure_source_folders(&m, &design.mounts);
    let design = m.create(design, PreparedStarter::None).unwrap().0;
    let mut support = space("Support", "/support", &[("bob", true)]);
    support.mounts = vec![mount(&shared, "Shared/")];
    let support = m.create(support, PreparedStarter::None).unwrap().0;

    let router = build_main_router(m.clone(), None, "test".into());
    let send = |user: &str, method: &'static str, prefix: &'static str, body: &'static str| {
        let router = router.clone();
        let cookie = cookie(&users, user);
        async move {
            let response = router
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri(format!("/{prefix}/.fs/Shared/Plan.md"))
                        .header("host", "localhost")
                        .header("X-Sync-Mode", "true")
                        .header("cookie", cookie)
                        .body(Body::from(body))
                        .unwrap(),
                )
                .await
                .unwrap();
            let status = response.status();
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            (status, String::from_utf8_lossy(&bytes).into_owned())
        }
    };

    let (status, body) = send("alice", "PUT", "design", "# Plan\nalice draft").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = send("bob", "GET", "support", "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, "# Plan\nalice draft");

    let (status, body) = send("bob", "PUT", "support", "# Plan\nbob moodboard").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = send("alice", "GET", "design", "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, "# Plan\nbob moodboard");

    // Design's search, as alice, finds bob's word within 5 s.
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let response = router
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/design/.search/query")
                    .header("host", "localhost")
                    .header("cookie", cookie(&users, "alice"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "query": "moodboard" }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        let found = status == StatusCode::OK
            && serde_json::from_slice::<serde_json::Value>(&bytes).unwrap_or_default()["items"]
                .as_array()
                .is_some_and(|items| items.iter().any(|i| i["page"] == "Shared/Plan"));
        if found {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "moodboard never found Shared/Plan: {status} {}",
            String::from_utf8_lossy(&bytes)
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let spaces = dir.path().join("spaces");
    assert!(spaces.join(&shared).join("Shared/Plan.md").exists());
    assert!(!spaces.join(&design).join("Shared").exists());
    assert!(!spaces.join(&support).join("Shared").exists());
}
