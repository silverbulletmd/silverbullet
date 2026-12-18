//! `/.lua-bundle`: compiled Space Lua served as immutable bundles.
//!
//! Clients upload the entries they compiled (`POST /.lua-bundle/entries`);
//! the manifest (`GET /.lua-bundle`) names the bundle of the entries that are
//! current now, which clients fetch once and cache forever
//! (`GET /.lua-bundle/{codegen}/{id}.js`). A lazy entry listed in a bundle's
//! `lazy` table is served on its own, immutable too
//! (`GET /.lua-bundle/{codegen}/chunk/{module hash}.js`). See
//! [`crate::lua_cache`].

use std::collections::HashMap;
use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::{Path, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Extension;
use serde::{Deserialize, Serialize};
use silverbullet_server_common::page::is_library_page;
use silverbullet_server_common::{SpaceError, SpacePrimitives};

use crate::auth::{AccessLevel, Actor};
use crate::handlers::space_error_response;
use crate::lua_cache::{entry_id, LuaCache, NewEntry, PutOutcome};
use crate::router::{has_empty_segment_or_backslash, run_blocking};
use crate::state::ServerState;

/// The largest upload body accepted.
pub const UPLOAD_BODY_LIMIT: usize = 8 * 1024 * 1024;
/// Where the client bundle names the codegen its compiler emits.
const CODEGEN_FILE: &str = ".client/lua-codegen.json";

/// The codegen in the client bundle's `.client/lua-codegen.json`, if any.
pub fn read_codegen(client_bundle: &dyn SpacePrimitives) -> Option<String> {
    #[derive(Deserialize)]
    struct CodegenFile {
        codegen: String,
    }
    let (data, _) = client_bundle.read_file(CODEGEN_FILE).ok()?;
    match serde_json::from_slice::<CodegenFile>(&data) {
        Ok(file) => Some(file.codegen),
        Err(error) => {
            tracing::warn!("Couldn't read {CODEGEN_FILE}: {error}");
            None
        }
    }
}

/// Whether `username` may write `page` (a page name, without `.md`) now.
fn may_write_page(state: &ServerState, username: Option<&str>, page: &str) -> bool {
    let actor = Actor {
        username: username.map(str::to_owned),
        level: state.access_policy.level_for(username),
        ..Actor::default()
    };
    may_write_as(state, &actor, page)
}

fn may_write_as(state: &ServerState, actor: &Actor, page: &str) -> bool {
    if actor.level < AccessLevel::Write || state.boot_config.read_only {
        return false;
    }
    !state
        .read_only_folders_for(actor)
        .covers(&format!("{page}.md"))
}

fn not_found() -> Response {
    space_error_response(SpaceError::NotFound)
}

fn json_response(status: StatusCode, body: &impl Serialize, cache_control: &str) -> Response {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CACHE_CONTROL, cache_control)
        .body(Body::from(serde_json::to_vec(body).unwrap()))
        .unwrap()
}

fn unix_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Serialize)]
struct Manifest {
    codegen: String,
    space: Option<String>,
}

fn read_page(state: &ServerState, page: &str) -> Result<Option<String>, SpaceError> {
    match state.space.read_file(&format!("{page}.md")) {
        Ok((data, _)) => Ok(Some(String::from_utf8_lossy(&data).into_owned())),
        Err(SpaceError::NotFound | SpaceError::PathOutsideRoot) => Ok(None),
        Err(e) => Err(e),
    }
}

/// `GET /.lua-bundle`: the codegen and the path of the current space bundle,
/// or 204 when the space keeps no compiled-script cache.
pub async fn handle_manifest(State(state): State<Arc<ServerState>>) -> Response {
    // 204, not 404: browsers log every 404 as a console error, and a space
    // without a cache (a read-only one) is normal
    let Some(cache) = state.lua_cache.clone() else {
        return StatusCode::NO_CONTENT.into_response();
    };
    let result = run_blocking(move || -> Result<Manifest, SpaceError> {
        let mut pages = Vec::new();
        for page in cache.cached_pages() {
            if !is_library_page(&page) || !is_canonical_page(&page) {
                continue;
            }

            if let Some(text) = read_page(&state, &page)? {
                pages.push((page, text))
            }
        }
        let may_write = |username: Option<&str>, page: &str| may_write_page(&state, username, page);
        let bundle = cache.build(&pages, &may_write, unix_ms());
        Ok(Manifest {
            codegen: cache.codegen().to_string(),
            space: bundle.map(|b| format!(".lua-bundle/{}/{}.js", cache.codegen(), b.id)),
        })
    })
    .await;
    match result {
        Ok(manifest) => json_response(StatusCode::OK, &manifest, "private, no-cache"),
        Err(e) => space_error_response(e),
    }
}

/// `GET /.lua-bundle/{codegen}/{file}`: `find(cache, file without .js)` as
/// immutable JS, or 404 when there is no cache, `codegen` isn't its own,
/// `file` doesn't end in `.js` or `find` has nothing.
fn serve_immutable_js(
    state: &ServerState,
    codegen: &str,
    file: &str,
    find: impl FnOnce(&LuaCache, &str) -> Option<String>,
) -> Response {
    let body = state
        .lua_cache
        .as_deref()
        .filter(|cache| cache.codegen() == codegen)
        .and_then(|cache| find(cache, file.strip_suffix(".js")?));
    let Some(body) = body else {
        return not_found();
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/javascript; charset=utf-8")
        .header(
            header::CACHE_CONTROL,
            "private, max-age=31536000, immutable",
        )
        .body(Body::from(body))
        .unwrap()
}

/// `GET /.lua-bundle/{codegen}/{id}.js`: a recently built bundle, immutable.
pub async fn handle_bundle(
    State(state): State<Arc<ServerState>>,
    Path((codegen, file)): Path<(String, String)>,
) -> Response {
    serve_immutable_js(&state, &codegen, &file, |cache, id| {
        cache.bundle(id).map(|b| b.body.clone())
    })
}

/// `GET /.lua-bundle/{codegen}/chunk/{stem}.js`: a lazy entry's chunk module,
/// immutable, while a recently built bundle holds it. `stem` is
/// the first 16 hex characters of the module SHA-256.
pub async fn handle_chunk(
    State(state): State<Arc<ServerState>>,
    Path((codegen, file)): Path<(String, String)>,
) -> Response {
    serve_immutable_js(&state, &codegen, &file, LuaCache::chunk)
}

#[derive(Deserialize)]
struct Upload {
    codegen: String,
    entries: Vec<NewEntry>,
}

#[derive(Serialize)]
struct Refusal {
    id: String,
    reason: &'static str,
}

#[derive(Serialize, Default)]
struct UploadResult {
    accepted: Vec<String>,
    refused: Vec<Refusal>,
}

/// `POST /.lua-bundle/entries`: stores the entries this caller may write.
/// The router has already required Write; each entry's page is checked here.
pub async fn handle_upload(
    State(state): State<Arc<ServerState>>,
    Extension(actor): Extension<Actor>,
    body: Bytes,
) -> Response {
    let Some(cache) = state.lua_cache.clone() else {
        return not_found();
    };
    let upload: Upload = match serde_json::from_slice(&body) {
        Ok(upload) => upload,
        Err(e) => return (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };
    if upload.codegen != cache.codegen() {
        return (StatusCode::CONFLICT, "codegen differs from the server's").into_response();
    }
    let result = run_blocking(move || store_entries(&state, &cache, &actor, upload.entries)).await;
    match result {
        Ok(result) => json_response(StatusCode::OK, &result, "no-store"),
        Err(e) => space_error_response(e),
    }
}

fn store_entries(
    state: &ServerState,
    cache: &LuaCache,
    actor: &Actor,
    entries: Vec<NewEntry>,
) -> Result<UploadResult, SpaceError> {
    let mut result = UploadResult::default();
    // Page text by page name; `None` when the page doesn't exist.
    let mut texts: HashMap<String, Option<String>> = HashMap::new();
    for entry in entries {
        let id = entry_id(&entry.page, &entry.code);
        let reason = if !is_canonical_page(&entry.page) {
            Some("bad-page")
        } else if !is_library_page(&entry.page) {
            Some("not-on-page")
        } else if !may_write_as(state, actor, &entry.page) {
            Some("forbidden")
        } else {
            if !texts.contains_key(&entry.page) {
                let text = read_page(state, &entry.page)?;
                texts.insert(entry.page.clone(), text);
            }
            match &texts[&entry.page] {
                None => Some("not-on-page"),
                Some(text) => match cache.put(entry, actor.username.clone(), text) {
                    PutOutcome::Stored | PutOutcome::Exists => None,
                    PutOutcome::Conflict => Some("conflict"),
                    PutOutcome::TooLarge => Some("too-large"),
                    PutOutcome::NotOnPage => Some("not-on-page"),
                },
            }
        };
        match reason {
            None => result.accepted.push(id),
            Some(reason) => result.refused.push(Refusal { id, reason }),
        }
    }
    Ok(result)
}

/// Whether `page` names a page the way the space's paths do: no empty, `.`
/// or `..` segment and no backslash (see the router's
/// `refuse_non_canonical_fs_paths`), so rule checks see the page it is.
fn is_canonical_page(page: &str) -> bool {
    !has_empty_segment_or_backslash(page) && !page.split('/').any(|s| s == "." || s == "..")
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use serde_json::{json, Value};
    use silverbullet_server_common::SpacePrimitives;
    use tower::ServiceExt;

    use crate::auth::{AccessLevel, AuthContext, AuthOutcome, RequestAuthorizer};
    use crate::lua_cache::{entry_id, file_stem, LuaCache};
    use crate::state::ServerState;
    use crate::test_support::test_state;

    const PAGE_TEXT: &str = "# A\n```space-lua\nprint(1)\n```\n";
    const LAZY_CODE: &str = "-- lazy: true\nfunction w.f() end";
    const LAZY_PAGE: &str = "Library/My Page";

    /// The user named in `x-test-user`.
    struct HeaderUser;
    impl RequestAuthorizer for HeaderUser {
        fn authorize(&self, ctx: &AuthContext) -> Option<AuthOutcome> {
            let user = ctx.headers.get("x-test-user")?.to_str().ok()?;
            Some(AuthOutcome::user(user.to_string()))
        }
    }

    /// Everyone writes; bob can't write `Library/Team`; alice drops to Read
    /// once `refuse_alice` is set.
    #[derive(Default)]
    struct TeamPolicy {
        refuse_alice: AtomicBool,
    }
    impl crate::auth::AccessPolicy for TeamPolicy {
        fn level_for(&self, username: Option<&str>) -> AccessLevel {
            if username == Some("alice") && self.refuse_alice.load(Ordering::SeqCst) {
                AccessLevel::Read
            } else {
                AccessLevel::Write
            }
        }
        fn read_only_folders(&self, username: Option<&str>) -> Vec<String> {
            match username {
                Some("bob") => vec!["Library/Team".to_string()],
                _ => Vec::new(),
            }
        }
    }

    struct Fixture {
        state: Arc<ServerState>,
        policy: Arc<TeamPolicy>,
        _dir: tempfile::TempDir,
    }

    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let policy = Arc::new(TeamPolicy::default());
        let mut state = test_state();
        state.authorizer = Some(Arc::new(HeaderUser));
        state.access_policy = policy.clone();
        state.lua_cache = Some(LuaCache::open(dir.path().join("main"), "cg1".to_string()).unwrap());
        for page in ["Library/A", "Library/Team/X"] {
            state
                .space
                .write_file(&format!("{page}.md"), PAGE_TEXT.as_bytes(), None)
                .unwrap();
        }
        let lazy_text = format!("{PAGE_TEXT}```space-lua\n{LAZY_CODE}\n```\n");
        state
            .space
            .write_file(&format!("{LAZY_PAGE}.md"), lazy_text.as_bytes(), None)
            .unwrap();
        Fixture {
            state: Arc::new(state),
            policy,
            _dir: dir,
        }
    }

    async fn send(
        state: &Arc<ServerState>,
        method: Method,
        uri: &str,
        user: &str,
        body: Option<Value>,
    ) -> axum::response::Response {
        let mut req = Request::builder()
            .method(method)
            .uri(uri)
            .header("x-test-user", user);
        if body.is_some() {
            req = req.header(header::CONTENT_TYPE, "application/json");
        }
        let body = body.map_or(Body::empty(), |b| Body::from(b.to_string()));
        crate::build_router(state.clone())
            .oneshot(req.body(body).unwrap())
            .await
            .unwrap()
    }

    async fn upload(
        state: &Arc<ServerState>,
        user: &str,
        codegen: &str,
        page: &str,
    ) -> axum::response::Response {
        let body = json!({
            "codegen": codegen,
            "entries": [{"page": page, "code": "print(1)", "source": "function () {}"}],
        });
        send(
            state,
            Method::POST,
            "/.lua-bundle/entries",
            user,
            Some(body),
        )
        .await
    }

    async fn body_bytes(resp: axum::response::Response) -> Vec<u8> {
        axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap()
            .to_vec()
    }

    async fn body_json(resp: axum::response::Response) -> Value {
        serde_json::from_slice(&body_bytes(resp).await).unwrap()
    }

    async fn manifest(state: &Arc<ServerState>, user: &str) -> Value {
        let resp = send(state, Method::GET, "/.lua-bundle", user, None).await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers()[header::CACHE_CONTROL], "private, no-cache");
        body_json(resp).await
    }

    #[tokio::test]
    async fn upload_then_manifest_then_bundle() {
        let f = fixture();
        let resp = upload(&f.state, "alice", "cg1", "Library/A").await;
        assert_eq!(resp.status(), StatusCode::OK);
        let id = entry_id("Library/A", "print(1)");
        assert_eq!(
            body_json(resp).await,
            json!({"accepted": [id.clone()], "refused": []})
        );

        let m = manifest(&f.state, "alice").await;
        assert_eq!(m["codegen"], "cg1");
        let path = m["space"].as_str().unwrap();
        assert!(path.starts_with(".lua-bundle/cg1/") && path.ends_with(".js"));

        let resp = send(&f.state, Method::GET, &format!("/{path}"), "alice", None).await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()[header::CACHE_CONTROL],
            "private, max-age=31536000, immutable"
        );
        assert!(resp.headers()[header::CONTENT_TYPE]
            .to_str()
            .unwrap()
            .starts_with("text/javascript"));
        let body = String::from_utf8(body_bytes(resp).await).unwrap();
        assert!(body.contains(&id));
    }

    #[tokio::test]
    async fn manifest_without_entries_has_no_space_bundle() {
        let f = fixture();
        assert_eq!(
            manifest(&f.state, "alice").await,
            json!({"codegen": "cg1", "space": null})
        );
    }

    #[tokio::test]
    async fn upload_refused_in_read_only_folder() {
        let f = fixture();
        let resp = upload(&f.state, "bob", "cg1", "Library/Team/X").await;
        assert_eq!(resp.status(), StatusCode::OK);
        let id = entry_id("Library/Team/X", "print(1)");
        assert_eq!(
            body_json(resp).await,
            json!({"accepted": [], "refused": [{"id": id, "reason": "forbidden"}]})
        );
    }

    #[tokio::test]
    async fn upload_refused_for_missing_or_non_library_page() {
        let f = fixture();
        f.state
            .space
            .write_file("Notes.md", PAGE_TEXT.as_bytes(), None)
            .unwrap();
        for page in ["Library/Missing", "Notes"] {
            let resp = upload(&f.state, "alice", "cg1", page).await;
            assert_eq!(
                body_json(resp).await["refused"][0]["reason"],
                "not-on-page",
                "{page}"
            );
        }
    }

    #[tokio::test]
    async fn entry_dropped_after_folder_rule_added() {
        let f = fixture();
        upload(&f.state, "alice", "cg1", "Library/A").await;
        assert!(manifest(&f.state, "alice").await["space"].is_string());
        f.policy.refuse_alice.store(true, Ordering::SeqCst);
        assert_eq!(manifest(&f.state, "alice").await["space"], Value::Null);
    }

    #[tokio::test]
    async fn upload_with_foreign_codegen_is_409() {
        let f = fixture();
        let resp = upload(&f.state, "alice", "other", "Library/A").await;
        assert_eq!(resp.status(), StatusCode::CONFLICT);
    }

    #[tokio::test]
    async fn upload_above_limit_is_413() {
        let f = fixture();
        let big = "x".repeat(super::UPLOAD_BODY_LIMIT + 1);
        let body = json!({"codegen": "cg1", "entries": [], "pad": big});
        let resp = send(
            &f.state,
            Method::POST,
            "/.lua-bundle/entries",
            "alice",
            Some(body),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn stale_bundle_id_is_404() {
        let f = fixture();
        upload(&f.state, "alice", "cg1", "Library/A").await;
        let path = manifest(&f.state, "alice").await["space"]
            .as_str()
            .unwrap()
            .to_string();
        for uri in [
            "/.lua-bundle/cg1/0000000000000000.js".to_string(),
            format!("/{}", path.replace("/cg1/", "/cg0/")),
            format!("/{}", path.trim_end_matches(".js")),
        ] {
            let resp = send(&f.state, Method::GET, &uri, "alice", None).await;
            assert_eq!(resp.status(), StatusCode::NOT_FOUND, "{uri}");
        }
    }

    async fn upload_lazy(state: &Arc<ServerState>, source: &str, defines: &str) -> Value {
        let body = json!({
            "codegen": "cg1",
            "entries": [{"page": LAZY_PAGE, "code": LAZY_CODE, "source": source, "defines": defines}],
        });
        let resp = send(
            state,
            Method::POST,
            "/.lua-bundle/entries",
            "alice",
            Some(body),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        body_json(resp).await
    }

    async fn get(state: &Arc<ServerState>, uri: &str) -> axum::response::Response {
        send(state, Method::GET, uri, "alice", None).await
    }

    fn chunk_hash(id: &str, source: &str) -> String {
        let body=format!("export const codegen = \"cg1\";\nexport const id = {};\nexport const entry = {source};\n",serde_json::to_string(id).unwrap());
        silverbullet_server_common::revision::sha256_hex(body.as_bytes())[..16].to_string()
    }

    #[tokio::test]
    async fn lazy_entry_is_listed_and_served_as_a_chunk() {
        let f = fixture();
        let id = entry_id(LAZY_PAGE, LAZY_CODE);
        assert_eq!(
            upload_lazy(&f.state, "function () { return 1; }", "D1").await,
            json!({"accepted": [id.clone()], "refused": []})
        );
        // Different defines for the same id: the first write wins
        assert_eq!(
            upload_lazy(&f.state, "function () { return 1; }", "D2").await,
            json!({"accepted": [], "refused": [{"id": id.clone(), "reason": "conflict"}]})
        );
        let path = manifest(&f.state, "alice").await["space"]
            .as_str()
            .unwrap()
            .to_string();
        let bundle =
            String::from_utf8(body_bytes(get(&f.state, &format!("/{path}")).await).await).unwrap();
        let url = format!(
            ".lua-bundle/cg1/chunk/{}.js",
            chunk_hash(&id, "function () { return 1; }")
        );
        assert!(
            bundle.contains(&format!("{{defines: \"D1\", url: \"{url}\"}}")),
            "{bundle}"
        );

        let resp = get(&f.state, &format!("/{url}")).await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()[header::CACHE_CONTROL],
            "private, max-age=31536000, immutable"
        );
        assert!(resp.headers()[header::CONTENT_TYPE]
            .to_str()
            .unwrap()
            .starts_with("text/javascript"));
        assert_eq!(
            String::from_utf8(body_bytes(resp).await).unwrap(),
            format!(
                "export const codegen = \"cg1\";\nexport const id = {};\nexport const entry = function () {{ return 1; }};\n",
                serde_json::to_string(&id).unwrap()
            )
        );
    }

    #[tokio::test]
    async fn chunks_not_in_a_recent_bundle_are_404() {
        let f = fixture();
        let id = entry_id(LAZY_PAGE, LAZY_CODE);
        upload_lazy(&f.state, "function () {}", "D").await;
        upload(&f.state, "alice", "cg1", "Library/A").await;
        manifest(&f.state, "alice").await;
        let url = format!(
            "/.lua-bundle/cg1/chunk/{}.js",
            chunk_hash(&id, "function () {}")
        );
        assert_eq!(get(&f.state, &url).await.status(), StatusCode::OK);
        for uri in [
            // Another codegen
            url.replace("/cg1/", "/cg0/"),
            // Without .js
            url.trim_end_matches(".js").to_string(),
            // An eager entry, and no entry
            format!(
                "/.lua-bundle/cg1/chunk/{}.js",
                file_stem(&entry_id("Library/A", "print(1)"))
            ),
            "/.lua-bundle/cg1/chunk/0123456789abcdef0123456789abcdef.js".to_string(),
        ] {
            assert_eq!(
                get(&f.state, &uri).await.status(),
                StatusCode::NOT_FOUND,
                "{uri}"
            );
        }
        // Edited away: still served while a kept bundle lists it, then not
        let write = |text: &str| {
            f.state
                .space
                .write_file(&format!("{LAZY_PAGE}.md"), text.as_bytes(), None)
                .unwrap();
        };
        write("nothing");
        manifest(&f.state, "alice").await;
        assert_eq!(get(&f.state, &url).await.status(), StatusCode::OK);
        // A second newer bundle (another entry set)
        let text = format!("{PAGE_TEXT}```space-lua\nprint(2)\n```\n");
        f.state
            .space
            .write_file("Library/A.md", text.as_bytes(), None)
            .unwrap();
        let body = json!({
            "codegen": "cg1",
            "entries": [{"page": "Library/A", "code": "print(2)", "source": "function () {}"}],
        });
        send(
            &f.state,
            Method::POST,
            "/.lua-bundle/entries",
            "alice",
            Some(body),
        )
        .await;
        manifest(&f.state, "alice").await;
        assert_eq!(get(&f.state, &url).await.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn upload_refuses_defines_above_the_limit() {
        let f = fixture();
        let big = "d".repeat(crate::lua_cache::MAX_DEFINES_BYTES + 1);
        let r = upload_lazy(&f.state, "function () {}", &big).await;
        assert_eq!(r["refused"][0]["reason"], "too-large");
    }

    #[tokio::test]
    async fn there_is_no_clear_endpoint() {
        let f = fixture();
        upload(&f.state, "alice", "cg1", "Library/A").await;
        let resp = send(&f.state, Method::DELETE, "/.lua-bundle", "alice", None).await;
        assert_eq!(resp.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert!(manifest(&f.state, "alice").await["space"].is_string());
    }

    #[tokio::test]
    async fn upload_refuses_non_canonical_page_names() {
        let f = fixture();
        for page in [
            "Library//A",
            "Library/A/",
            "/Library/A",
            "Library/./A",
            "Library/Team/../A",
            "Library\\A",
        ] {
            let resp = upload(&f.state, "alice", "cg1", page).await;
            assert_eq!(resp.status(), StatusCode::OK, "{page}");
            assert_eq!(
                body_json(resp).await["refused"][0]["reason"],
                "bad-page",
                "{page}"
            );
        }
    }

    #[tokio::test]
    async fn manifest_returns_204_without_a_cache() {
        let state = Arc::new(test_state());
        let resp = send(&state, Method::GET, "/.lua-bundle", "alice", None).await;
        assert_eq!(resp.status(), StatusCode::NO_CONTENT);
    }

    #[test]
    fn reads_codegen_from_the_client_bundle() {
        let bundle = silverbullet_server_common::space::MemorySpacePrimitives::new();
        assert_eq!(super::read_codegen(&bundle), None);
        bundle
            .write_file(
                ".client/lua-codegen.json",
                br#"{"codegen": "abc", "std": ".client/lua-std-1.js"}"#,
                None,
            )
            .unwrap();
        assert_eq!(super::read_codegen(&bundle), Some("abc".to_string()));
    }
}
