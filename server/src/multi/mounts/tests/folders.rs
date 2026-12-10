//! `GET /api/spaces/{id}/folders`: the folders a host can mount from a space.

use axum::http::StatusCode;

use crate::multi::admin_api::tests::{
    admin_router, authed, body_json, create_space, session_cookie,
};
use crate::multi::users::Profile;

fn write(root: &std::path::Path, rel: &str) {
    let path = root.join(rel);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, "x").unwrap();
}

fn strings(v: &serde_json::Value) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|s| s.as_str().unwrap().to_string())
        .collect()
}

#[tokio::test]
async fn lists_mountable_folders_for_admins_only() {
    let dir = tempfile::tempdir().unwrap();
    let (router, _m, users) = admin_router(&dir);
    let admin = session_cookie(&users, "admin");
    let wiki = create_space(
        &router,
        &admin,
        r#"{"name":"Wiki","binding":{"prefix":"/wiki"},"folder":"spaces/wiki"}"#,
    )
    .await;
    let root = dir.path();
    std::fs::create_dir_all(root.join("spaces/wiki/Kb")).unwrap();
    let lib = create_space(
        &router,
        &admin,
        &format!(
            r#"{{"name":"Team Library","binding":{{"prefix":"/lib"}},"folder":"spaces/lib","mounts":[{{"source":"{wiki}","folder":"Kb/"}}]}}"#
        ),
    )
    .await;
    let lib_root = root.join("spaces/lib");
    write(&lib_root, "Shared/Team/Plan.md");
    write(&lib_root, "Specs/Widgets.md");
    write(&lib_root, ".trash/Old.md");
    write(&lib_root, "Kb/Hidden.md");
    write(&lib_root, "Notes.md");
    std::fs::create_dir_all(lib_root.join("Shared/.git")).unwrap();

    let get = |path: &str| format!("/api/spaces/{lib}/folders?path={path}");
    let v = body_json(authed(&router, "GET", &get(""), "", &admin).await).await;
    // Sorted; no dot folders, and not Kb/, which lib mounts from the wiki.
    let top = strings(&v["suggestions"]);
    let mut sorted = top.clone();
    sorted.sort();
    assert_eq!(top, sorted);
    for folder in ["Shared", "Specs"] {
        assert!(top.contains(&folder.to_string()), "{top:?}");
    }
    assert!(
        !top.iter().any(|f| f.starts_with('.') || f == "Kb"),
        "{top:?}"
    );

    let v = body_json(authed(&router, "GET", &get("Sh"), "", &admin).await).await;
    assert_eq!(v["status"], "missing");
    assert_eq!(strings(&v["suggestions"]), vec!["Shared"]);

    let v = body_json(authed(&router, "GET", &get("Shared/"), "", &admin).await).await;
    assert_eq!(v["status"], "exists");
    assert_eq!(strings(&v["suggestions"]), vec!["Shared/Team"]);

    for (path, status) in [
        ("Kb/", "missing"),
        (".trash", "missing"),
        ("Notes.md", "notADirectory"),
    ] {
        let v = body_json(authed(&router, "GET", &get(path), "", &admin).await).await;
        assert_eq!(v["status"], status, "{path}");
    }

    let missing = authed(&router, "GET", "/api/spaces/nope/folders", "", &admin).await;
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);

    users
        .create_user("alice", "alicepw12", false, Profile::default())
        .unwrap();
    let alice = session_cookie(&users, "alice");
    let refused = authed(&router, "GET", &get(""), "", &alice).await;
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);
}
