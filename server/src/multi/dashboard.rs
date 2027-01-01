//! The single logged-in web surface, served at `/.dashboard`. Any valid account
//! can log in; the space list contains only the spaces that account may
//! actually open. Administrators additionally get the space/user management
//! screens, driven by the admin API nested at `/api/admin` — one shell, one
//! session, one set of assets.

use std::sync::Arc;

use axum::extract::{Path as AxumPath, Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;
use silverbullet_server_common::SpacePrimitives;

use crate::auth::cookie::set_cookie_value;
use crate::auth::mcp::grants::{Grant, GrantAttribution, GrantSpace, GrantStore, GrantUpdate};
use crate::auth::mcp::Grantable;
use crate::auth::{
    cookie_value, is_secure_request, request_host, scoped_auth_cookie_name, Authenticator,
    CookieOptions, LoginManager,
};
use crate::multi::access::{AnyUserAuth, SessionPolicy};
use crate::multi::manager::MultiManager;
use crate::multi::users::{Profile, UserStore};
use crate::router::run_blocking;

pub const DASHBOARD_PREFIX: &str = "/.dashboard";

pub struct DashboardState {
    manager: Arc<MultiManager>,
    login: Arc<LoginManager>,
    authenticator: Arc<Authenticator>,
    users: Arc<UserStore>,
    client_bundle: Box<dyn SpacePrimitives>,
    mcp_grants: Option<Arc<GrantStore>>,
}

impl DashboardState {
    pub fn with_mcp_grants(mut self, grants: Arc<GrantStore>) -> Self {
        self.mcp_grants = Some(grants);
        self
    }

    pub fn new(
        manager: Arc<MultiManager>,
        users: Arc<UserStore>,
        authenticator: Arc<Authenticator>,
        session: SessionPolicy,
        client_bundle: Box<dyn SpacePrimitives>,
    ) -> Self {
        let lockout = manager.login_limits().clone();
        let version_store = users.clone();
        let login = Arc::new(
            LoginManager::new(
                authenticator.clone(),
                Arc::new(AnyUserAuth {
                    store: users.clone(),
                }),
                session.session_idle_secs,
                lockout,
                String::new(),
            )
            .with_credential_version(Arc::new(move |username| {
                version_store
                    .credential_version(username)
                    .unwrap_or_default()
            }))
            .with_server_wide_session(),
        );
        Self {
            manager,
            login,
            authenticator,
            users,
            client_bundle,
            mcp_grants: None,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LoginBody {
    username: String,
    password: String,
    /// "Shared computer": a session that ends with the browser.
    #[serde(default)]
    shared_computer: bool,
}

async fn handle_login(
    crate::auth::lockout::ClientPeer(peer): crate::auth::lockout::ClientPeer,
    State(state): State<Arc<DashboardState>>,
    headers: HeaderMap,
    Json(body): Json<LoginBody>,
) -> Response {
    match state
        .login
        .check_password(peer, &headers, &body.username, body.password)
        .await
    {
        Err(blocked) => return blocked.into_response(),
        Ok(true) => {}
        Ok(false) => {
            return Json(json!({ "status": "error", "error": "Invalid username and/or password" }))
                .into_response();
        }
    }
    let jwt = match state
        .login
        .issue_session(&body.username, body.shared_computer)
    {
        Ok(value) => value,
        Err(error) => {
            tracing::error!("failed to mint dashboard session JWT: {error}");
            return (StatusCode::INTERNAL_SERVER_ERROR, "Internal server error").into_response();
        }
    };
    let options = CookieOptions {
        path: "/".to_string(),
        max_age_secs: state.login.cookie_max_age(&jwt).map(|secs| secs as i64),
        http_only: true,
        secure: is_secure_request(&headers),
        same_site: "Lax",
    };
    let mut response = Json(json!({ "status": "ok" })).into_response();
    let name = scoped_auth_cookie_name(&request_host(&headers), "");
    if let Ok(value) = set_cookie_value(&name, &jwt, &options).parse() {
        response.headers_mut().append(header::SET_COOKIE, value);
    }
    response
}

async fn handle_logout(State(state): State<Arc<DashboardState>>, headers: HeaderMap) -> Response {
    if !crate::auth::browser_sessions::same_origin_request(&headers) {
        return (StatusCode::FORBIDDEN, "Cross-origin logout refused").into_response();
    }
    match state.login.end_browser_session(&headers) {
        Ok(clear) => (
            [(header::SET_COOKIE, clear)],
            Json(json!({ "status": "ok" })),
        )
            .into_response(),
        Err(error) => {
            tracing::error!("could not revoke browser session: {error}");
            (StatusCode::INTERNAL_SERVER_ERROR, "Could not sign out").into_response()
        }
    }
}

fn current_username(state: &DashboardState, headers: &HeaderMap) -> Option<String> {
    let name = scoped_auth_cookie_name(&request_host(headers), "");
    let token = cookie_value(headers, &name)?;
    let claims = state.authenticator.verify_browser_jwt(&token).ok()?;
    state
        .users
        .session_is_current(&claims.username, claims.credential_version.as_deref())
        .then_some(claims.username)
}

/// Any *account* — not public. The client reads `admin` from here to decide
/// whether to render the Users tab and edit affordances; that is a display
/// hint only, since every admin route is gated server-side regardless.
async fn handle_session(State(state): State<Arc<DashboardState>>, headers: HeaderMap) -> Response {
    let Some(username) = current_username(&state, &headers) else {
        return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
    };
    let admin = state.users.is_admin(&username);
    Json(json!({ "username": username, "admin": admin })).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfileBody {
    #[serde(default)]
    full_name: String,
    #[serde(default)]
    email: String,
}

async fn handle_get_profile(
    State(state): State<Arc<DashboardState>>,
    headers: HeaderMap,
) -> Response {
    let Some(username) = current_username(&state, &headers) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let profile = state.users.profile(&username).unwrap_or_default();
    Json(json!({
        "username": username,
        "admin": state.users.is_admin(&username),
        "fullName": profile.full_name,
        "email": profile.email,
    }))
    .into_response()
}

/// The username comes from the session cookie only, never from the request
/// body — this is what stops a caller from naming another account.
async fn handle_put_profile(
    State(state): State<Arc<DashboardState>>,
    headers: HeaderMap,
    Json(body): Json<ProfileBody>,
) -> Response {
    let Some(username) = current_username(&state, &headers) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let profile = match Profile::parse(&body.full_name, &body.email) {
        Ok(profile) => profile,
        Err(e) => return profile_error(e),
    };
    let users = state.users.clone();
    match run_blocking(move || Ok(users.set_profile(&username, profile))).await {
        Ok(Ok(())) => Json(json!({ "status": "ok" })).into_response(),
        Ok(Err(e)) => profile_error(e),
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "task failed").into_response(),
    }
}

fn profile_error(message: String) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "errors": [{ "field": "", "message": message }] })),
    )
        .into_response()
}

async fn handle_list(State(state): State<Arc<DashboardState>>, headers: HeaderMap) -> Response {
    let Some(username) = current_username(&state, &headers) else {
        return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
    };
    let admin = state.users.is_admin(&username);
    Json(state.manager.list_accessible(&username, admin)).into_response()
}

fn rfc3339(secs: u64) -> String {
    chrono::DateTime::from_timestamp(secs as i64, 0)
        .map(|at| at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        .unwrap_or_default()
}

/// The grant list the connected-apps screens read. Space names are resolved
/// live; ids of spaces that no longer exist are omitted. `person` is the name
/// the owner's changes show under, as `EventOrigin::by_actor` picks it.
pub(crate) fn grants_json(
    manager: &MultiManager,
    users: &UserStore,
    grants: Vec<Grant>,
) -> serde_json::Value {
    let names = manager.space_names();
    let list: Vec<_> = grants
        .into_iter()
        .map(|grant| {
            let spaces: Vec<_> = grant
                .spaces
                .iter()
                .filter_map(|space| {
                    names
                        .get(&space.id)
                        .map(|name| json!({ "id": space.id, "name": name, "access": space.access }))
                })
                .collect();
            let person = users
                .profile(&grant.username)
                .and_then(|profile| profile.full_name)
                .unwrap_or_else(|| grant.username.clone());
            json!({
                "id": grant.id,
                "username": grant.username,
                "person": person,
                "clientName": grant.client_name,
                "clientKind": grant.client_kind,
                "verifiedHost": grant.verified_host,
                "redirectHost": grant.redirect_host,
                "spaces": spaces,
                "scope": grant.scope,
                "attribution": grant.attribution,
                "createdAt": rfc3339(grant.created_at),
                "lastUsedAt": (grant.last_used_at > 0).then(|| rfc3339(grant.last_used_at)),
            })
        })
        .collect();
    serde_json::Value::Array(list)
}

async fn handle_list_grants(
    State(state): State<Arc<DashboardState>>,
    headers: HeaderMap,
) -> Response {
    let Some(username) = current_username(&state, &headers) else {
        return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
    };
    let Some(grants) = state.mcp_grants.clone() else {
        return Json(json!([])).into_response();
    };
    let manager = state.manager.clone();
    let users = state.users.clone();
    match run_blocking(move || {
        Ok(grants_json(
            &manager,
            &users,
            grants.list_for_user(&username),
        ))
    })
    .await
    {
        Ok(list) => Json(list).into_response(),
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "task failed").into_response(),
    }
}

/// A grant that belongs to someone else answers 404, the same as one that
/// does not exist, so ids cannot be probed.
async fn handle_revoke_grant(
    State(state): State<Arc<DashboardState>>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    if !crate::auth::browser_sessions::same_origin_request(&headers) {
        return (StatusCode::FORBIDDEN, "Cross-origin request refused").into_response();
    }
    let Some(username) = current_username(&state, &headers) else {
        return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
    };
    let Some(grants) = state.mcp_grants.clone() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let result = run_blocking(move || {
        if !grants.list_for_user(&username).iter().any(|g| g.id == id) {
            return Ok(Ok(false));
        }
        Ok(grants.revoke(&id))
    })
    .await;
    match result {
        Ok(Ok(true)) => Json(json!({ "status": "ok" })).into_response(),
        Ok(Ok(false)) => StatusCode::NOT_FOUND.into_response(),
        Ok(Err(e)) => {
            tracing::error!("could not revoke MCP grant: {e}");
            (StatusCode::INTERNAL_SERVER_ERROR, "Could not revoke grant").into_response()
        }
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "task failed").into_response(),
    }
}

/// The spaces the signed-in person may put in a grant, for the grant editor:
/// the same ones consent offers.
async fn handle_grantable_spaces(
    State(state): State<Arc<DashboardState>>,
    headers: HeaderMap,
) -> Response {
    let Some(username) = current_username(&state, &headers) else {
        return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
    };
    let admin = state.users.is_admin(&username);
    let list: Vec<_> = state
        .manager
        .grantable(&username, admin)
        .into_iter()
        .map(|(space, _, level)| {
            json!({
                "id": space.id,
                "name": space.name,
                "writable": level == crate::auth::AccessLevel::Write,
            })
        })
        .collect();
    Json(list).into_response()
}

#[derive(Deserialize)]
struct GrantChange {
    spaces: Option<Vec<GrantSpace>>,
    attribution: Option<AttributionChange>,
}

#[derive(Deserialize)]
struct AttributionChange {
    show: bool,
    #[serde(default)]
    label: String,
}

enum GrantEdit {
    Updated(Box<Grant>),
    NotFound,
    Refused(&'static str),
}

/// The owner changes a grant's spaces or label. Spaces are checked exactly
/// as on the consent screen; a grant of someone else answers 404, like
/// revoke.
async fn handle_update_grant(
    State(state): State<Arc<DashboardState>>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(change): Json<GrantChange>,
) -> Response {
    if !crate::auth::browser_sessions::same_origin_request(&headers) {
        return (StatusCode::FORBIDDEN, "Cross-origin request refused").into_response();
    }
    let Some(username) = current_username(&state, &headers) else {
        return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
    };
    let Some(grants) = state.mcp_grants.clone() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let manager = state.manager.clone();
    let admin = state.users.is_admin(&username);
    let result = run_blocking(move || {
        let Some(current) = grants
            .list_for_user(&username)
            .into_iter()
            .find(|grant| grant.id == id)
        else {
            return Ok(GrantEdit::NotFound);
        };
        let spaces = match change.spaces {
            Some(spaces) => {
                let grantable =
                    Grantable::from_writable(manager.grantable(&username, admin).into_iter().map(
                        |(space, _, level)| (space.id, level == crate::auth::AccessLevel::Write),
                    ));
                match grantable.check(spaces) {
                    Ok(spaces) => Some(spaces),
                    Err(message) => return Ok(GrantEdit::Refused(message)),
                }
            }
            None => None,
        };
        let attribution = match change.attribution {
            Some(a) => {
                match GrantAttribution::choose(a.show, &a.label, current.attribution.label) {
                    Ok(attribution) => Some(attribution),
                    Err(message) => return Ok(GrantEdit::Refused(message)),
                }
            }
            None => None,
        };
        Ok(
            match grants.update(
                &id,
                &username,
                GrantUpdate {
                    spaces,
                    attribution,
                },
            )? {
                Some(grant) => GrantEdit::Updated(Box::new(grant)),
                None => GrantEdit::NotFound,
            },
        )
    })
    .await;
    match result {
        Ok(GrantEdit::Updated(grant)) => {
            let mut list = grants_json(&state.manager, &state.users, vec![*grant]);
            Json(list[0].take()).into_response()
        }
        Ok(GrantEdit::NotFound) => StatusCode::NOT_FOUND.into_response(),
        Ok(GrantEdit::Refused(message)) => profile_error(message.to_string()),
        Err(e) => {
            tracing::error!("could not update MCP grant: {e}");
            (StatusCode::INTERNAL_SERVER_ERROR, "Could not update grant").into_response()
        }
    }
}

async fn handle_shell(State(state): State<Arc<DashboardState>>) -> Response {
    let bundle = state.clone();
    match run_blocking(move || bundle.client_bundle.read_file(".client/dashboard.html")).await {
        Ok((data, _)) => ([(header::CONTENT_TYPE, "text/html")], data).into_response(),
        Err(_) => (
            StatusCode::NOT_FOUND,
            "Dashboard UI not found in client bundle",
        )
            .into_response(),
    }
}

async fn handle_asset(
    State(state): State<Arc<DashboardState>>,
    AxumPath(file): AxumPath<String>,
) -> Response {
    if file.contains("..") || file.contains('/') {
        return (StatusCode::BAD_REQUEST, "Invalid asset path").into_response();
    }
    let bundle = state.clone();
    let path = format!(".client/{file}");
    match run_blocking(move || bundle.client_bundle.read_file(&path)).await {
        Ok((data, _)) => {
            let content_type = match file.rsplit('.').next() {
                Some("js") => "text/javascript",
                Some("css") => "text/css",
                Some("map") | Some("json") => "application/json",
                Some("svg") => "image/svg+xml",
                Some("png") => "image/png",
                _ => "application/octet-stream",
            };
            ([(header::CONTENT_TYPE, content_type)], data).into_response()
        }
        Err(_) => (StatusCode::NOT_FOUND, "Not found").into_response(),
    }
}

/// The Dashboard of a server with no accounts: nobody can log in, so every
/// path explains that, in the Dashboard's look (its stylesheet comes from the
/// same asset route).
pub fn build_accountless_dashboard_router(state: Arc<DashboardState>) -> Router {
    use crate::handlers::notice_page::{NoticeMessage, NoticePage};
    Router::new()
        .route("/assets/{file}", get(handle_asset))
        .fallback(|State(state): State<Arc<DashboardState>>| async move {
            NoticePage {
                assets: &format!("{DASHBOARD_PREFIX}/assets/"),
                title: "No accounts",
                message: NoticeMessage::Text(state.users.no_accounts_notice()),
                action: None,
            }
            .into_response(StatusCode::OK)
        })
        .with_state(state)
}

/// The authenticated dashboard user attached to extension user API requests
/// by `require_user`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DashboardUser {
    pub username: String,
    pub admin: bool,
}

async fn require_user(
    State(state): State<Arc<DashboardState>>,
    mut req: Request,
    next: Next,
) -> Response {
    let Some(username) = current_username(&state, req.headers()) else {
        return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
    };
    let admin = state.users.is_admin(&username);
    req.extensions_mut()
        .insert(DashboardUser { username, admin });
    next.run(req).await
}

/// The single logged-in surface. Shell routes are open (the shell is a static
/// bundle); every screen it renders is driven by data behind `/api/*`, which
/// authorizes per request. `admin_api` arrives already gated — see
/// `build_admin_api_router`. `user_api` is mounted under `/api/` behind
/// `require_user` with a [`DashboardUser`] extension.
pub fn build_dashboard_router(
    state: Arc<DashboardState>,
    admin_api: Router,
    user_api: Option<Router>,
) -> Router {
    let mut api = Router::new()
        .route("/session", get(handle_session))
        .route("/profile", get(handle_get_profile).put(handle_put_profile))
        .route("/spaces", get(handle_list))
        .route("/login", post(handle_login))
        .route("/logout", get(handle_logout))
        .route("/mcp/grants", get(handle_list_grants))
        .route(
            "/mcp/grants/{id}",
            axum::routing::delete(handle_revoke_grant).patch(handle_update_grant),
        )
        .route("/mcp/grantable-spaces", get(handle_grantable_spaces))
        .with_state(state.clone())
        .nest("/admin", admin_api);
    if let Some(extra) = user_api {
        api = api
            .merge(extra.route_layer(middleware::from_fn_with_state(state.clone(), require_user)));
    }
    Router::new()
        .route("/", get(handle_shell))
        .route("/index.html", get(handle_shell))
        .route("/assets/{file}", get(handle_asset))
        // Every other GET is a client-side route (core screens, space ids and
        // whatever a dashboard extension adds); the client renders its own
        // not-found. `/api` paths stay real 404s.
        .fallback(handle_shell_fallback)
        .with_state(state)
        .nest("/api", api)
        .layer(axum::extract::DefaultBodyLimit::max(1024 * 1024))
}

async fn handle_shell_fallback(
    State(state): State<Arc<DashboardState>>,
    method: axum::http::Method,
    uri: axum::http::Uri,
) -> Response {
    let api = uri.path() == "/api" || uri.path().starts_with("/api/");
    if method != axum::http::Method::GET || api {
        return StatusCode::NOT_FOUND.into_response();
    }
    handle_shell(State(state)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::multi::config::{Binding, SpaceAccess, SpaceConfig};
    use crate::multi::instance::{AssetFactories, InstanceAuth, InstanceDeps};
    use crate::multi::users::Profile;
    use axum::body::Body;
    use axum::http::Request;
    use silverbullet_server_common::space::MemorySpacePrimitives;
    use silverbullet_server_common::starter_kits::PreparedStarter;
    use tower::ServiceExt;

    fn config(name: &str, prefix: &str, access: SpaceAccess, members: &[&str]) -> SpaceConfig {
        SpaceConfig {
            access: Some(access),
            members: members
                .iter()
                .map(|name| (name.to_string(), Default::default()))
                .collect(),
            theme_color: String::new(),
            ..SpaceConfig::test(
                name,
                Binding::Prefix {
                    prefix: prefix.into(),
                },
            )
        }
    }

    fn setup() -> (tempfile::TempDir, Router) {
        setup_with(SessionPolicy::default())
    }

    fn setup_with(session: SessionPolicy) -> (tempfile::TempDir, Router) {
        let (dir, router, _grants) = setup_with_grants(session);
        (dir, router)
    }

    fn setup_with_grants(session: SessionPolicy) -> (tempfile::TempDir, Router, Arc<GrantStore>) {
        let (dir, router, grants, _manager) = setup_parts(session);
        (dir, router, grants)
    }

    fn setup_parts(
        session: SessionPolicy,
    ) -> (
        tempfile::TempDir,
        Router,
        Arc<GrantStore>,
        Arc<MultiManager>,
    ) {
        let dir = tempfile::tempdir().unwrap();
        let users = UserStore::create_empty(dir.path()).unwrap();
        users
            .create_user("admin", "adminpw", true, Profile::default())
            .unwrap();
        users
            .create_user("alice", "alicepw", false, Profile::default())
            .unwrap();
        users
            .create_user("bob", "bobpw", false, Profile::default())
            .unwrap();
        let authenticator = Arc::new(
            Authenticator::from_secret_bytes(vec![7; 32], "v1".into()).with_browser_sessions(
                Arc::new(crate::auth::BrowserSessions::load(dir.path()).unwrap()),
            ),
        );
        let deps = InstanceDeps {
            root: Some(dir.path().to_path_buf()),
            assets: AssetFactories {
                client_bundle: Box::new(|| Box::new(MemorySpacePrimitives::new())),
                base_fs: Box::new(|| Box::new(MemorySpacePrimitives::new())),
            },
            runtime_enabled: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            runtime_availability: crate::runtime::RuntimeAvailability::Available,
            runtime_idle_timeout: Default::default(),
            runtime: Arc::new(|_| None),
            metrics: None,
            auth: InstanceAuth::accounts(users.clone(), authenticator.clone(), session),
            version: "test".into(),
            main_port: 3000,
            disable_service_worker: true,
            shell_disabled: false,
            shutdown: None,
            search: crate::search::SpaceSearch::in_memory(),
            access_extension: std::sync::Arc::new(crate::multi::policy::MountsOn),
            mount_directory: Default::default(),
            runtime_provider: None,
        };
        let manager =
            MultiManager::boot(dir.path().to_path_buf(), deps, users.usernames()).unwrap();
        manager
            .create(
                config("Public", "/public", SpaceAccess::Write, &[]),
                PreparedStarter::None,
            )
            .unwrap();
        manager
            .create(
                config("Alice", "/alice", SpaceAccess::None, &["alice"]),
                PreparedStarter::None,
            )
            .unwrap();
        manager
            .create(
                config("Bob", "/bob", SpaceAccess::None, &["bob"]),
                PreparedStarter::None,
            )
            .unwrap();
        let bundle = MemorySpacePrimitives::new();
        bundle
            .write_file(".client/dashboard.html", b"DASHBOARD-SHELL", None)
            .unwrap();
        bundle
            .write_file(".client/admin.css", b"/* styles */", None)
            .unwrap();
        let grants = Arc::new(GrantStore::load(dir.path()).unwrap());
        let admin_state = Arc::new(
            crate::multi::admin_api::AdminState::new(
                manager.clone(),
                users.clone(),
                authenticator.clone(),
                crate::runtime::RuntimeAvailability::Available,
            )
            .with_mcp(
                grants.clone(),
                crate::multi::admin_api::McpAvailability::Available,
            ),
        );
        let state = Arc::new(
            DashboardState::new(
                manager.clone(),
                users,
                authenticator,
                session,
                Box::new(bundle),
            )
            .with_mcp_grants(grants.clone()),
        );
        (
            dir,
            build_dashboard_router(
                state,
                crate::multi::admin_api::build_admin_api_router(admin_state, axum::Router::new()),
                None,
            ),
            grants,
            manager,
        )
    }

    async fn send(router: &Router, request: Request<Body>) -> Response {
        router.clone().oneshot(request).await.unwrap()
    }

    async fn login(router: &Router, username: &str, password: &str) -> String {
        let response = send(
            router,
            Request::builder()
                .method("POST")
                .uri("/api/login")
                .header("host", "localhost")
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({ "username": username, "password": password }).to_string(),
                ))
                .unwrap(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let set_cookie = response.headers()[header::SET_COOKIE].to_str().unwrap();
        assert!(set_cookie.contains("Path=/"));
        set_cookie.split(';').next().unwrap().to_string()
    }

    async fn list(router: &Router, cookie: Option<&str>) -> Response {
        let mut request = Request::builder()
            .uri("/api/spaces")
            .header("host", "localhost");
        if let Some(cookie) = cookie {
            request = request.header("cookie", cookie);
        }
        send(router, request.body(Body::empty()).unwrap()).await
    }

    async fn json_body(response: Response) -> serde_json::Value {
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    /// GET /api/spaces returns a bare VisibleSpace array; session details
    /// are available separately from GET /api/session.
    fn space_names(body: &serde_json::Value) -> Vec<String> {
        body.as_array()
            .expect("the space list should be an array")
            .iter()
            .map(|s| s["name"].as_str().unwrap().to_string())
            .collect()
    }

    #[tokio::test]
    async fn shell_is_public_but_space_list_requires_a_session() {
        let (_dir, router) = setup();
        assert_eq!(
            send(
                &router,
                Request::builder().uri("/").body(Body::empty()).unwrap()
            )
            .await
            .status(),
            StatusCode::OK
        );
        assert_eq!(list(&router, None).await.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn ordinary_user_sees_public_and_member_spaces_only() {
        let (_dir, router) = setup();
        let cookie = login(&router, "alice", "alicepw").await;
        let body = json_body(list(&router, Some(&cookie)).await).await;
        let mut names = space_names(&body);
        names.sort();
        assert_eq!(names, ["Alice", "Public"]);
    }

    #[tokio::test]
    async fn administrator_sees_every_space() {
        let (_dir, router) = setup();
        let cookie = login(&router, "admin", "adminpw").await;
        let body = json_body(list(&router, Some(&cookie)).await).await;
        assert_eq!(body.as_array().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn non_admin_list_omits_sensitive_fields() {
        let (_dir, router) = setup();
        let cookie = login(&router, "alice", "alicepw").await;
        let body = json_body(list(&router, Some(&cookie)).await).await;
        let spaces = body.as_array().unwrap();
        // Guard against a vacuously-true loop below if the fixture ever
        // stopped returning any space to alice.
        assert!(
            !spaces.is_empty(),
            "expected alice to see at least one space"
        );
        for space in spaces {
            let obj = space.as_object().unwrap();
            // An allowlist catches newly exposed fields that a denylist would miss.
            let mut keys: Vec<&str> = obj.keys().map(|k| k.as_str()).collect();
            keys.sort();
            assert_eq!(
                keys,
                vec![
                    "access",
                    "binding",
                    "canOpen",
                    "description",
                    "id",
                    "listed",
                    "name"
                ]
            );
        }
    }

    #[tokio::test]
    async fn session_reports_admin_flag() {
        let (_dir, router) = setup();
        let cookie = login(&router, "admin", "adminpw").await;
        let response = send(
            &router,
            Request::builder()
                .uri("/api/session")
                .header("host", "localhost")
                .header("Cookie", &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        let body = json_body(response).await;
        assert_eq!(body["username"], "admin");
        assert_eq!(body["admin"], true);
    }

    #[tokio::test]
    async fn session_for_non_admin_reports_false() {
        let (_dir, router) = setup();
        let cookie = login(&router, "alice", "alicepw").await;
        let body = json_body(
            send(
                &router,
                Request::builder()
                    .uri("/api/session")
                    .header("host", "localhost")
                    .header("Cookie", &cookie)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await,
        )
        .await;
        assert_eq!(body["username"], "alice");
        assert_eq!(body["admin"], false);
    }

    #[tokio::test]
    async fn session_without_cookie_is_401() {
        let (_dir, router) = setup();
        let response = send(
            &router,
            Request::builder()
                .uri("/api/session")
                .header("host", "localhost")
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn profile_get_and_put_operate_on_the_caller() {
        let (dir, router) = setup();
        let cookie = login(&router, "alice", "alicepw").await;

        let resp = send(
            &router,
            Request::builder()
                .method("PUT")
                .uri("/api/profile")
                .header("host", "localhost")
                .header("Cookie", &cookie)
                .header("content-type", "application/json")
                .body(Body::from(
                    r#"{"fullName":"Alice Smith","email":"alice@example.org"}"#,
                ))
                .unwrap(),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);

        let resp = send(
            &router,
            Request::builder()
                .uri("/api/profile")
                .header("host", "localhost")
                .header("Cookie", &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        let body = json_body(resp).await;
        assert_eq!(body["username"], "alice");
        assert_eq!(body["fullName"], "Alice Smith");
        assert_eq!(body["email"], "alice@example.org");

        let users = UserStore::open(dir.path()).unwrap().unwrap();
        assert_eq!(users.profile("bob").unwrap(), Profile::default());
    }

    #[tokio::test]
    async fn profile_requires_a_session() {
        let (_dir, router) = setup();
        let resp = send(
            &router,
            Request::builder()
                .uri("/api/profile")
                .header("host", "localhost")
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn logout_clears_the_session_cookie() {
        let (_dir, router) = setup();
        let cookie = login(&router, "alice", "alicepw").await;
        let response = send(
            &router,
            Request::builder()
                .uri("/api/logout")
                .header("host", "localhost")
                .header("Cookie", &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let set_cookie = response.headers()[header::SET_COOKIE].to_str().unwrap();
        assert!(set_cookie.starts_with("auth_localhost=;"), "{set_cookie}");
        assert!(set_cookie.contains("Max-Age=0"), "{set_cookie}");
    }

    #[tokio::test]
    async fn login_cookie_is_server_wide_and_http_only() {
        let (_dir, router) = setup();
        let response = send(
            &router,
            Request::builder()
                .method("POST")
                .uri("/api/login")
                .header("host", "localhost")
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({ "username": "admin", "password": "adminpw" }).to_string(),
                ))
                .unwrap(),
        )
        .await;
        let raw = response.headers()[header::SET_COOKIE].to_str().unwrap();
        assert!(raw.contains("Path=/;"), "{raw}");
        assert!(raw.contains("HttpOnly"), "{raw}");
    }

    /// An ordinary session's cookie lasts the policy's idle window; a
    /// "Shared computer" one ends with the browser.
    #[tokio::test]
    async fn the_session_cookie_follows_the_policy_and_shared_computer() {
        let (_dir, router) = setup_with(SessionPolicy {
            session_idle_secs: 7200,
            ..SessionPolicy::default()
        });
        let max_age = |shared: bool| {
            let router = router.clone();
            async move {
                let response = send(
                    &router,
                    Request::builder()
                        .method("POST")
                        .uri("/api/login")
                        .header("host", "localhost")
                        .header("content-type", "application/json")
                        .body(Body::from(
                            json!({
                                "username": "admin",
                                "password": "adminpw",
                                "sharedComputer": shared
                            })
                            .to_string(),
                        ))
                        .unwrap(),
                )
                .await;
                let cookies: Vec<_> = response
                    .headers()
                    .get_all(header::SET_COOKIE)
                    .iter()
                    .map(|v| v.to_str().unwrap().to_string())
                    .collect();
                assert_eq!(cookies.len(), 1, "{cookies:?}");
                cookies[0]
                    .split(';')
                    .map(str::trim)
                    .find_map(|part| part.strip_prefix("Max-Age="))
                    .map(|v| v.parse::<u64>().unwrap())
            }
        };
        let ordinary = max_age(false).await.unwrap();
        assert!(ordinary.abs_diff(7200) <= 2, "{ordinary}");
        assert_eq!(max_age(true).await, None);
    }

    #[tokio::test]
    async fn lockout_thresholds_follow_the_session_policy() {
        let (_dir, router) = setup_with(SessionPolicy {
            lockout_limit: 1,
            lockout_time_secs: 3600,
            ..SessionPolicy::default()
        });
        let attempt = |password: &'static str| {
            let router = router.clone();
            async move {
                send(
                    &router,
                    Request::builder()
                        .method("POST")
                        .uri("/api/login")
                        .header("host", "localhost")
                        .header("content-type", "application/json")
                        .body(Body::from(
                            json!({"username":"admin","password":password}).to_string(),
                        ))
                        .unwrap(),
                )
                .await
            }
        };
        let cookie = login(&router, "admin", "adminpw").await;
        assert!(json_body(attempt("wrong").await).await["error"]
            .as_str()
            .unwrap()
            .contains("Invalid username"));
        let blocked = attempt("adminpw").await;
        login(&router, "alice", "alicepw").await;
        assert_eq!(blocked.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(
            blocked.headers()["retry-after"]
                .to_str()
                .unwrap()
                .parse::<u64>()
                .unwrap()
                > 0
        );
        let session = send(
            &router,
            Request::builder()
                .uri("/api/session")
                .header("host", "localhost")
                .header("cookie", cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(session.status(), StatusCode::OK);
        assert_eq!(json_body(session).await["username"], "admin");
    }

    #[tokio::test]
    async fn bad_credentials_rejected_json_without_a_cookie() {
        let (_dir, router) = setup();
        let response = send(
            &router,
            Request::builder()
                .method("POST")
                .uri("/api/login")
                .header("host", "localhost")
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({ "username": "admin", "password": "nope" }).to_string(),
                ))
                .unwrap(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert!(response.headers().get(header::SET_COOKIE).is_none());
        assert_eq!(json_body(response).await["status"], "error");
    }

    /// A signed-in non-admin is *forbidden*, not *unauthenticated*. The
    /// distinction is load-bearing for the client: `/.dashboard` is the landing
    /// screen for every account, and it only redirects to the login page on
    /// 401. A 401 here would send alice to a login screen that sees her
    /// perfectly valid session and bounces her straight back — a loop.
    #[tokio::test]
    async fn non_admin_session_is_403_from_admin_api_not_401() {
        let (_dir, router) = setup();
        let cookie = login(&router, "alice", "alicepw").await;
        let response = send(
            &router,
            Request::builder()
                .uri("/api/admin/users")
                .header("host", "localhost")
                .header("Cookie", &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }

    /// The other half of the split: alice can still see her own landing data,
    /// so the 403 above costs her nothing on the screen she actually lands on.
    #[tokio::test]
    async fn non_admin_still_gets_session_and_spaces_on_the_landing_screen() {
        let (_dir, router) = setup();
        let cookie = login(&router, "alice", "alicepw").await;
        let session = send(
            &router,
            Request::builder()
                .uri("/api/session")
                .header("host", "localhost")
                .header("Cookie", &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(session.status(), StatusCode::OK);
        let v = json_body(session).await;
        assert_eq!(v["username"], "alice");
        assert_eq!(v["admin"], false);

        let spaces = list(&router, Some(&cookie)).await;
        assert_eq!(spaces.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn admin_can_reach_admin_api() {
        let (_dir, router) = setup();
        let cookie = login(&router, "admin", "adminpw").await;
        let response = send(
            &router,
            Request::builder()
                .uri("/api/admin/users")
                .header("host", "localhost")
                .header("Cookie", &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
    }

    /// No session at all is 401 — the one case where the client *should*
    /// navigate to the login screen.
    #[tokio::test]
    async fn anonymous_is_401_from_admin_api() {
        let (_dir, router) = setup();
        let response = send(
            &router,
            Request::builder()
                .uri("/api/admin/spaces")
                .header("host", "localhost")
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    /// The admin API and the login endpoint are two halves of one surface now,
    /// so the round trip is testable end to end: an admin resets an account's
    /// password through `/api/admin`, and `/api/login` immediately reflects it.
    #[tokio::test]
    async fn password_reset_through_the_admin_api_changes_the_login_result() {
        let (_dir, router) = setup();
        let cookie = login(&router, "admin", "adminpw").await;

        let response = send(
            &router,
            Request::builder()
                .method("POST")
                .uri("/api/admin/users/alice/password")
                .header("host", "localhost")
                .header("cookie", &cookie)
                .header("content-type", "application/json")
                .body(Body::from(json!({ "password": "newalicepw" }).to_string()))
                .unwrap(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);

        let attempt = |password: &'static str| {
            let router = router.clone();
            async move {
                json_body(
                    send(
                        &router,
                        Request::builder()
                            .method("POST")
                            .uri("/api/login")
                            .header("host", "localhost")
                            .header("content-type", "application/json")
                            .body(Body::from(
                                json!({ "username": "alice", "password": password }).to_string(),
                            ))
                            .unwrap(),
                    )
                    .await,
                )
                .await
            }
        };
        assert_eq!(attempt("alicepw").await["status"], "error");
        assert_eq!(attempt("newalicepw").await["status"], "ok");
    }

    #[tokio::test]
    async fn spa_routes_serve_the_shell() {
        let (_dir, router) = setup();
        // Every deep-linkable view is a static bundle load; the SPA decides
        // what to render. `/{id}` is a single-segment catch-all for a space
        // id, so the static names below must not be swallowed by it — hence
        // the body assertion, not just the status.
        for uri in [
            "/",
            "/index.html",
            "/new",
            "/users",
            "/users/new",
            "/users/alice",
            "/login",
            "/some-space-id",
            "/some-space-id/git",
        ] {
            let response = send(
                &router,
                Request::builder().uri(uri).body(Body::empty()).unwrap(),
            )
            .await;
            assert_eq!(response.status(), StatusCode::OK, "{uri}");
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            assert_eq!(
                &body[..],
                b"DASHBOARD-SHELL",
                "{uri} did not return the shell"
            );
        }
    }

    /// The route table pairs static single-segment routes (`/new`, `/users`,
    /// `/login`) with a `/{id}` catch-all. Both currently resolve to the same
    /// handler, so a same-router test cannot tell them apart — this mirrors the
    /// exact route strings with distinguishable handlers to pin the matchit
    /// priority that `build_dashboard_router` relies on. If axum ever stopped
    /// preferring static segments, this fails loudly instead of silently
    /// routing `/users` at a space named "users".
    #[tokio::test]
    async fn static_spa_routes_win_over_the_space_id_catch_all() {
        let probe: Router = Router::new()
            .route("/new", get(|| async { "static" }))
            .route("/users", get(|| async { "static" }))
            .route("/login", get(|| async { "static" }))
            .route("/index.html", get(|| async { "static" }))
            .route("/{id}", get(|| async { "catch-all" }));
        for (uri, expected) in [
            ("/new", "static"),
            ("/users", "static"),
            ("/login", "static"),
            ("/index.html", "static"),
            ("/anything-else", "catch-all"),
        ] {
            let response = send(
                &probe,
                Request::builder().uri(uri).body(Body::empty()).unwrap(),
            )
            .await;
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            assert_eq!(
                std::str::from_utf8(&body).unwrap(),
                expected,
                "{uri} routed to the wrong handler"
            );
        }
    }

    #[tokio::test]
    async fn assets_are_served_with_a_content_type() {
        let (_dir, router) = setup();
        let response = send(
            &router,
            Request::builder()
                .uri("/assets/admin.css")
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "text/css");
        assert_eq!(
            send(
                &router,
                Request::builder()
                    .uri("/assets/..%2Fsecret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .status(),
            StatusCode::BAD_REQUEST
        );
    }
    #[tokio::test]
    async fn browser_sessions_logout_revokes_spaces_and_admin_surfaces() {
        let (_dir, router) = setup();
        let first = login(&router, "admin", "adminpw").await;
        let other = login(&router, "admin", "adminpw").await;
        let response = send(
            &router,
            Request::builder()
                .uri("/api/logout")
                .header("host", "localhost")
                .header("cookie", &first)
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            list(&router, Some(&first)).await.status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(list(&router, Some(&other)).await.status(), StatusCode::OK);
        let response = send(
            &router,
            Request::builder()
                .uri("/api/admin/users")
                .header("host", "localhost")
                .header("cookie", &first)
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn browser_sessions_cross_origin_logout_does_not_revoke() {
        let (_dir, router) = setup();
        let cookie = login(&router, "admin", "adminpw").await;
        let response = send(
            &router,
            Request::builder()
                .uri("/api/logout")
                .header("host", "localhost")
                .header("cookie", &cookie)
                .header("sec-fetch-site", "cross-site")
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(list(&router, Some(&cookie)).await.status(), StatusCode::OK);
    }

    async fn space_id(router: &Router, cookie: &str, name: &str) -> String {
        let body = json_body(list(router, Some(cookie)).await).await;
        body.as_array()
            .unwrap()
            .iter()
            .find(|space| space["name"] == name)
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string()
    }

    fn now() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
    }

    fn grant_for(grants: &GrantStore, username: &str, spaces: Vec<String>) -> String {
        use crate::auth::mcp::grants::{
            ClientKind, GrantAccess, GrantAttribution, GrantSpace, NewGrant,
        };
        grants
            .create(
                NewGrant {
                    username: username.into(),
                    client_id: "https://client.example.test/meta.json".into(),
                    client_name: "Example client".into(),
                    client_kind: ClientKind::Cimd,
                    verified_host: Some("client.example.test".into()),
                    redirect_host: "client.example.test".into(),
                    resource: "http://localhost/.mcp".into(),
                    spaces: spaces
                        .into_iter()
                        .map(|id| GrantSpace {
                            id,
                            access: GrantAccess::Write,
                        })
                        .collect(),
                    scope: "mcp".into(),
                    attribution: GrantAttribution::default(),
                    credential_version: None,
                },
                now(),
            )
            .unwrap()
            .id
    }

    async fn grants_request(
        router: &Router,
        method: &str,
        uri: &str,
        cookie: &str,
        extra: Option<(&str, &str)>,
    ) -> Response {
        let mut request = Request::builder()
            .method(method)
            .uri(uri)
            .header("host", "localhost")
            .header("cookie", cookie);
        if let Some((name, value)) = extra {
            request = request.header(name, value);
        }
        send(router, request.body(Body::empty()).unwrap()).await
    }

    #[tokio::test]
    async fn user_lists_only_own_grants() {
        let (_dir, router, grants) = setup_with_grants(SessionPolicy::default());
        let alice = login(&router, "alice", "alicepw").await;
        let space = space_id(&router, &alice, "Alice").await;
        grant_for(&grants, "alice", vec![space.clone(), "gone".into()]);
        grant_for(&grants, "bob", vec![space]);
        let response = grants_request(&router, "GET", "/api/mcp/grants", &alice, None).await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        let list = body.as_array().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["username"], "alice");
        assert_eq!(list[0]["person"], "alice");
        assert_eq!(list[0]["clientName"], "Example client");
        assert_eq!(list[0]["clientKind"], "cimd");
        assert_eq!(list[0]["verifiedHost"], "client.example.test");
        assert_eq!(list[0]["spaces"].as_array().unwrap().len(), 1);
        assert_eq!(list[0]["spaces"][0]["name"], "Alice");
        assert_eq!(list[0]["scope"], "mcp");
        assert!(list[0]["createdAt"].as_str().unwrap().starts_with("20"));
        assert!(list[0]["lastUsedAt"].is_null());
        let anonymous = send(
            &router,
            Request::builder()
                .uri("/api/mcp/grants")
                .header("host", "localhost")
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(anonymous.status(), StatusCode::UNAUTHORIZED);

        // A full name is what the app's changes show under, so the editor's
        // preview starts from it.
        let resp = send(
            &router,
            Request::builder()
                .method("PUT")
                .uri("/api/profile")
                .header("host", "localhost")
                .header("Cookie", &alice)
                .header("content-type", "application/json")
                .body(Body::from(r#"{"fullName":"Alice Smith","email":""}"#))
                .unwrap(),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        let body =
            json_body(grants_request(&router, "GET", "/api/mcp/grants", &alice, None).await).await;
        assert_eq!(body[0]["person"], "Alice Smith");
    }

    #[tokio::test]
    async fn user_cannot_revoke_others_grant() {
        let (_dir, router, grants) = setup_with_grants(SessionPolicy::default());
        let alice = login(&router, "alice", "alicepw").await;
        let id = grant_for(&grants, "bob", vec![]);
        let uri = format!("/api/mcp/grants/{id}");
        let response = grants_request(&router, "DELETE", &uri, &alice, None).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(grants.list_for_user("bob").len(), 1);
        let missing = grants_request(&router, "DELETE", "/api/mcp/grants/nope", &alice, None).await;
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn user_revoke_own_grant() {
        let (_dir, router, grants) = setup_with_grants(SessionPolicy::default());
        let alice = login(&router, "alice", "alicepw").await;
        let id = grant_for(&grants, "alice", vec![]);
        let uri = format!("/api/mcp/grants/{id}");
        let response = grants_request(&router, "DELETE", &uri, &alice, None).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert!(grants.list_for_user("alice").is_empty());
    }

    #[tokio::test]
    async fn cross_origin_revoke_is_refused() {
        let (_dir, router, grants) = setup_with_grants(SessionPolicy::default());
        let alice = login(&router, "alice", "alicepw").await;
        let admin = login(&router, "admin", "adminpw").await;
        let id = grant_for(&grants, "alice", vec![]);
        let user_uri = format!("/api/mcp/grants/{id}");
        let admin_uri = format!("/api/admin/mcp/grants/{id}");
        for (uri, cookie) in [(&user_uri, &alice), (&admin_uri, &admin)] {
            let response = grants_request(
                &router,
                "DELETE",
                uri,
                cookie,
                Some(("sec-fetch-site", "cross-site")),
            )
            .await;
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
            let response = grants_request(
                &router,
                "DELETE",
                uri,
                cookie,
                Some(("origin", "https://evil.example.test")),
            )
            .await;
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
        }
        assert_eq!(grants.list_for_user("alice").len(), 1);
    }

    async fn patch_grant(
        router: &Router,
        uri: &str,
        cookie: &str,
        body: serde_json::Value,
        extra: Option<(&str, &str)>,
    ) -> Response {
        let mut request = Request::builder()
            .method("PATCH")
            .uri(uri)
            .header("host", "localhost")
            .header("cookie", cookie)
            .header("content-type", "application/json");
        if let Some((name, value)) = extra {
            request = request.header(name, value);
        }
        send(router, request.body(Body::from(body.to_string())).unwrap()).await
    }

    /// A space everyone may read and nobody but admins may write.
    fn reading_space(manager: &MultiManager) -> String {
        manager
            .create(
                config("Reading", "/reading", SpaceAccess::Read, &[]),
                PreparedStarter::None,
            )
            .unwrap()
            .0
    }

    fn stored(grants: &GrantStore, username: &str) -> Grant {
        grants.list_for_user(username).remove(0)
    }

    #[tokio::test]
    async fn patch_grant_updates_spaces_and_label() {
        use crate::auth::mcp::grants::{GrantAccess, GrantAttribution, GrantSpace};
        let (_dir, router, grants, manager) = setup_parts(SessionPolicy::default());
        let reading = reading_space(&manager);
        let alice = login(&router, "alice", "alicepw").await;
        let own = space_id(&router, &alice, "Alice").await;
        let public = space_id(&router, &alice, "Public").await;
        let id = grant_for(&grants, "alice", vec![own.clone()]);
        let uri = format!("/api/mcp/grants/{id}");

        let response = patch_grant(
            &router,
            &uri,
            &alice,
            json!({
                "spaces": [
                    { "id": own, "access": "read" },
                    { "id": public, "access": "write" },
                    { "id": reading, "access": "read" },
                ],
                "attribution": { "show": true, "label": "  Notes Helper " },
            }),
            None,
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        assert_eq!(body["id"], id.as_str());
        assert_eq!(body["spaces"][0]["access"], "read");
        assert_eq!(
            body["attribution"],
            json!({ "show": true, "label": "Notes Helper" })
        );
        let grant = stored(&grants, "alice");
        assert_eq!(
            grant.spaces,
            vec![
                GrantSpace {
                    id: own.clone(),
                    access: GrantAccess::Read
                },
                GrantSpace {
                    id: public.clone(),
                    access: GrantAccess::Write
                },
                GrantSpace {
                    id: reading.clone(),
                    access: GrantAccess::Read
                },
            ]
        );
        assert_eq!(
            grant.attribution,
            GrantAttribution {
                show: true,
                label: "Notes Helper".into()
            }
        );

        let listed =
            json_body(grants_request(&router, "GET", "/api/mcp/grants", &alice, None).await).await;
        let spaces = listed[0]["spaces"].as_array().unwrap();
        assert!(spaces
            .iter()
            .any(|s| s["name"] == "Public" && s["access"] == "write"));
        assert_eq!(listed[0]["attribution"]["label"], "Notes Helper");

        // Hiding the label keeps it, and leaves the spaces alone.
        let response = patch_grant(
            &router,
            &uri,
            &alice,
            json!({ "attribution": { "show": false, "label": "" } }),
            None,
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let grant = stored(&grants, "alice");
        assert_eq!(
            grant.attribution,
            GrantAttribution {
                show: false,
                label: "Notes Helper".into()
            }
        );
        assert_eq!(grant.spaces.len(), 3);

        for body in [
            json!({ "attribution": { "show": true, "label": "   " } }),
            json!({ "attribution": { "show": true, "label": "x".repeat(41) } }),
            json!({ "spaces": [{ "id": reading, "access": "write" }] }),
        ] {
            let response = patch_grant(&router, &uri, &alice, body, None).await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
            let errors = json_body(response).await;
            assert!(errors["errors"][0]["message"].as_str().is_some());
        }
        assert_eq!(stored(&grants, "alice"), grant);
    }

    #[tokio::test]
    async fn patch_foreign_grant_is_404() {
        let (_dir, router, grants) = setup_with_grants(SessionPolicy::default());
        let alice = login(&router, "alice", "alicepw").await;
        let id = grant_for(&grants, "bob", vec![]);
        let before = stored(&grants, "bob");
        let change = json!({ "attribution": { "show": true, "label": "Notes Helper" } });
        let uri = format!("/api/mcp/grants/{id}");
        let response = patch_grant(&router, &uri, &alice, change.clone(), None).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(stored(&grants, "bob"), before);
        let missing = patch_grant(&router, "/api/mcp/grants/nope", &alice, change, None).await;
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn patch_refuses_cross_origin() {
        let (_dir, router, grants) = setup_with_grants(SessionPolicy::default());
        let alice = login(&router, "alice", "alicepw").await;
        let id = grant_for(&grants, "alice", vec![]);
        let before = stored(&grants, "alice");
        let uri = format!("/api/mcp/grants/{id}");
        for extra in [
            ("sec-fetch-site", "cross-site"),
            ("origin", "https://evil.example.test"),
        ] {
            let response = patch_grant(
                &router,
                &uri,
                &alice,
                json!({ "attribution": { "show": true, "label": "Notes Helper" } }),
                Some(extra),
            )
            .await;
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
        }
        assert_eq!(stored(&grants, "alice"), before);
    }

    #[tokio::test]
    async fn patch_rejects_unopenable_space() {
        let (_dir, router, grants) = setup_with_grants(SessionPolicy::default());
        let alice = login(&router, "alice", "alicepw").await;
        let bob = login(&router, "bob", "bobpw").await;
        let bobs = space_id(&router, &bob, "Bob").await;
        let id = grant_for(&grants, "alice", vec![]);
        let before = stored(&grants, "alice");
        let uri = format!("/api/mcp/grants/{id}");
        let response = patch_grant(
            &router,
            &uri,
            &alice,
            json!({ "spaces": [{ "id": bobs, "access": "read" }] }),
            None,
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(stored(&grants, "alice"), before);
    }

    #[tokio::test]
    async fn grantable_spaces_mark_what_can_be_written() {
        let (_dir, router, _grants, manager) = setup_parts(SessionPolicy::default());
        reading_space(&manager);
        let alice = login(&router, "alice", "alicepw").await;
        let response =
            grants_request(&router, "GET", "/api/mcp/grantable-spaces", &alice, None).await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        let offered: Vec<(String, bool)> = body
            .as_array()
            .unwrap()
            .iter()
            .map(|s| {
                (
                    s["name"].as_str().unwrap().to_string(),
                    s["writable"].as_bool().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            offered,
            vec![
                ("Alice".to_string(), true),
                ("Public".to_string(), true),
                ("Reading".to_string(), false),
            ]
        );
    }

    #[tokio::test]
    async fn extension_deep_link_serves_shell() {
        let dir = tempfile::tempdir().unwrap();
        let users = UserStore::create_empty(dir.path()).unwrap();
        users
            .create_user("admin", "adminpw", true, Profile::default())
            .unwrap();
        let authenticator = Arc::new(
            Authenticator::from_secret_bytes(vec![7; 32], "v1".into()).with_browser_sessions(
                Arc::new(crate::auth::BrowserSessions::load(dir.path()).unwrap()),
            ),
        );
        let session = SessionPolicy::default();
        let deps = InstanceDeps {
            root: Some(dir.path().to_path_buf()),
            assets: AssetFactories {
                client_bundle: Box::new(|| Box::new(MemorySpacePrimitives::new())),
                base_fs: Box::new(|| Box::new(MemorySpacePrimitives::new())),
            },
            runtime_enabled: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            runtime_availability: crate::runtime::RuntimeAvailability::Available,
            runtime_idle_timeout: Default::default(),
            runtime: Arc::new(|_| None),
            metrics: None,
            auth: InstanceAuth::accounts(users.clone(), authenticator.clone(), session),
            version: "test".into(),
            main_port: 3000,
            disable_service_worker: true,
            shell_disabled: false,
            shutdown: None,
            search: crate::search::SpaceSearch::in_memory(),
            access_extension: std::sync::Arc::new(crate::multi::policy::MountsOn),
            mount_directory: Default::default(),
            runtime_provider: None,
        };
        let manager =
            MultiManager::boot(dir.path().to_path_buf(), deps, users.usernames()).unwrap();
        let bundle = MemorySpacePrimitives::new();
        bundle
            .write_file(".client/dashboard.html", b"DASHBOARD-SHELL", None)
            .unwrap();
        let admin_state = Arc::new(crate::multi::admin_api::AdminState::new(
            manager.clone(),
            users.clone(),
            authenticator.clone(),
            crate::runtime::RuntimeAvailability::Available,
        ));
        let state = Arc::new(DashboardState::new(
            manager,
            users,
            authenticator,
            session,
            Box::new(bundle),
        ));
        let router = build_dashboard_router(
            state,
            crate::multi::admin_api::build_admin_api_router(admin_state, axum::Router::new()),
            None,
        );

        let resp = send(
            &router,
            Request::builder()
                .uri("/api/nope")
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::NOT_FOUND, "unknown api path");

        for uri in ["/groups", "/groups/abc", "/groups/abc/members"] {
            let resp = send(
                &router,
                Request::builder().uri(uri).body(Body::empty()).unwrap(),
            )
            .await;
            assert_eq!(resp.status(), StatusCode::OK, "{uri}");
            assert_eq!(resp.headers()[header::CONTENT_TYPE], "text/html", "{uri}");
            let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            assert_eq!(&bytes[..], b"DASHBOARD-SHELL", "{uri}");
        }
    }

    #[tokio::test]
    async fn user_api_requires_authenticated_session_and_attaches_dashboard_user() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("users.json"), "{}").unwrap();
        let users = UserStore::open(dir.path()).unwrap().unwrap();
        users
            .create_user("alice", "pw123456", false, Profile::default())
            .unwrap();
        let authenticator = Arc::new(Authenticator::from_secret_bytes(vec![7; 32], "v1".into()));
        let session = SessionPolicy::default();
        let deps = crate::multi::instance::InstanceDeps {
            root: Some(dir.path().to_path_buf()),
            assets: crate::multi::instance::AssetFactories {
                client_bundle: Box::new(|| Box::new(MemorySpacePrimitives::new())),
                base_fs: Box::new(|| Box::new(MemorySpacePrimitives::new())),
            },
            runtime_enabled: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            runtime_availability: crate::runtime::RuntimeAvailability::NoChrome,
            runtime_idle_timeout: Default::default(),
            runtime: Arc::new(|_| None),
            metrics: None,
            auth: crate::multi::instance::InstanceAuth::accounts(
                users.clone(),
                authenticator.clone(),
                session,
            ),
            version: "test".into(),
            main_port: 3000,
            disable_service_worker: false,
            shell_disabled: false,
            shutdown: None,
            search: crate::search::SpaceSearch::in_memory(),
            access_extension: Arc::new(crate::multi::policy::NoAccessExtension),
            mount_directory: Default::default(),
            runtime_provider: None,
        };
        let manager =
            MultiManager::boot(dir.path().to_path_buf(), deps, users.usernames()).unwrap();
        let admin_state = Arc::new(crate::multi::admin_api::AdminState::new(
            manager.clone(),
            users.clone(),
            authenticator.clone(),
            crate::runtime::RuntimeAvailability::NoChrome,
        ));
        let state = Arc::new(DashboardState::new(
            manager,
            users,
            authenticator,
            session,
            Box::new(MemorySpacePrimitives::new()),
        ));
        let user_api = Router::new().route(
            "/pro/whoami",
            get(
                |axum::Extension(user): axum::Extension<DashboardUser>| async move {
                    Json(json!({ "username": user.username, "admin": user.admin }))
                },
            ),
        );
        let router = build_dashboard_router(
            state,
            crate::multi::admin_api::build_admin_api_router(admin_state, axum::Router::new()),
            Some(user_api),
        );

        let unauth = send(
            &router,
            Request::builder()
                .uri("/api/pro/whoami")
                .header("host", "localhost")
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        let cookie = login(&router, "alice", "pw123456").await;
        let auth = send(
            &router,
            Request::builder()
                .uri("/api/pro/whoami")
                .header("host", "localhost")
                .header("cookie", cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(auth.status(), StatusCode::OK);
        let body = axum::body::to_bytes(auth.into_body(), usize::MAX)
            .await
            .unwrap();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value, json!({ "username": "alice", "admin": false }));
    }
}
