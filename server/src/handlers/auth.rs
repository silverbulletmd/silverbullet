use std::sync::Arc;

use axum::extract::State;
use axum::http::{header::SET_COOKIE, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Form, Json};
use serde::Deserialize;
use serde_json::json;

use crate::auth::{is_secure_request, request_host, CookieOptions};
use crate::router::run_blocking;
use crate::state::ServerState;

/// `GET /.auth` — render the login page from `.client/auth.html`. Returns 403
/// when authentication is not enabled (no `LoginManager`).
pub async fn handle_auth_get(State(state): State<Arc<ServerState>>) -> Response {
    let Some(login) = state.login.clone() else {
        return (StatusCode::FORBIDDEN, "Authentication not enabled").into_response();
    };

    // A login form that can never succeed would only mislead.
    if let Some(notice) = state.identity.no_accounts_notice() {
        use crate::handlers::notice_page::{NoticeMessage, NoticePage};
        return NoticePage {
            assets: &format!("{}/.client/", login.host_url_prefix()),
            title: "No accounts",
            message: NoticeMessage::Text(notice),
            action: None,
        }
        .into_response(StatusCode::OK);
    }

    let s = state.clone();
    let shell = run_blocking(move || s.client_bundle.read_file(".client/auth.html")).await;
    let shell = match shell {
        Ok((data, _)) => data,
        Err(_) => {
            return (StatusCode::NOT_FOUND, "Auth page not found").into_response();
        }
    };

    let body = render_auth_page(
        &shell,
        login.host_url_prefix(),
        &state.boot_config.space_name,
        login.salt(),
        state.boot_config.account_managed,
    );
    ([(axum::http::header::CONTENT_TYPE, "text/html")], body).into_response()
}

/// Render `auth.html` with minijinja. `host_prefix` is emitted raw (`| safe`),
/// `space_name` is autoescaped (it lands in the title/heading), and
/// `encryption_salt` is a base64 string injected inside a quoted JS literal.
fn render_auth_page(
    shell: &[u8],
    host_prefix: &str,
    space_name: &str,
    encryption_salt: &str,
    account_managed: bool,
) -> Vec<u8> {
    let shell = String::from_utf8_lossy(shell);
    let mut env = minijinja::Environment::new();
    env.set_auto_escape_callback(|_| minijinja::AutoEscape::Html);
    let ctx = minijinja::context! {
        host_prefix => host_prefix,
        space_name => space_name,
        encryption_salt => encryption_salt,
        account_managed => account_managed.to_string(),
    };
    match env.render_str(&shell, ctx) {
        Ok(rendered) => rendered.into_bytes(),
        Err(err) => {
            tracing::error!("auth.html template render failed: {err}");
            shell.into_owned().into_bytes()
        }
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct LoginForm {
    username: String,
    password: String,
    /// "Shared computer": any non-empty value ends the session with the
    /// browser.
    #[serde(rename = "sharedComputer")]
    shared_computer: String,
    from: String,
}

/// `POST /.auth` — verify credentials and, on success, set the session cookie.
/// Always answers with JSON (the page submits via `fetch`): `{"status":"ok",
/// "redirect": …}` or `{"status":"error","error": …}`. Lockout and empty-field
/// cases are JSON errors.
pub async fn handle_auth_post(
    crate::auth::lockout::ClientPeer(peer): crate::auth::lockout::ClientPeer,
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Form(form): Form<LoginForm>,
) -> Response {
    let Some(login) = state.login.clone() else {
        return (StatusCode::FORBIDDEN, "Authentication not enabled").into_response();
    };
    // SameSite=Lax doesn't stop a cross-site form POST from *setting* the
    // session cookie, which would sign the victim in as the attacker.
    if !crate::auth::browser_sessions::same_origin_request(&headers) {
        return (StatusCode::FORBIDDEN, "Cross-origin login refused").into_response();
    }

    if form.username.is_empty() || form.password.is_empty() {
        return json_error("Please enter a username and password");
    }
    match login
        .check_password(peer, &headers, &form.username, form.password)
        .await
    {
        Err(blocked) => return blocked.into_response(),
        Ok(true) => {}
        Ok(false) => {
            return json_error("Invalid username and/or password");
        }
    }

    let shared = !form.shared_computer.is_empty();
    let jwt = match login.issue_session(&form.username, shared) {
        Ok(v) => v,
        Err(e) => {
            tracing::error!("failed to mint session JWT: {e}");
            return (StatusCode::INTERNAL_SERVER_ERROR, "Internal server error").into_response();
        }
    };

    let host = request_host(&headers);
    let secure = is_secure_request(&headers);
    let path = format!("{}/", login.session_url_prefix());
    let opts = CookieOptions {
        path,
        max_age_secs: login.cookie_max_age(&jwt).map(|secs| secs as i64),
        http_only: true,
        secure,
        same_site: "Lax",
    };

    let redirect = if is_same_origin_path(&form.from) {
        form.from.clone()
    } else {
        format!("{}/", login.host_url_prefix())
    };

    let mut resp = Json(json!({ "status": "ok", "redirect": redirect })).into_response();
    let cookie_name = crate::auth::scoped_auth_cookie_name(&host, login.session_url_prefix());
    append_cookie(&mut resp, &cookie_name, &jwt, &opts);
    resp
}

/// Whether `path` is a path on this origin, and so safe to hand back as the
/// post-login redirect. The login page assigns it to `location.href`, which
/// happily follows an absolute URL to another site and *executes* a
/// `javascript:` one, so only a single-slash-rooted path qualifies: `//host`
/// and `/\host` are protocol-relative URLs in a browser, not paths.
fn is_same_origin_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix('/') else {
        return false;
    };
    !rest.starts_with('/') && !rest.starts_with('\\')
}

fn json_error(message: &str) -> Response {
    Json(json!({ "status": "error", "error": message })).into_response()
}

fn append_cookie(resp: &mut Response, name: &str, value: &str, opts: &CookieOptions) {
    let header = crate::auth::cookie::set_cookie_value(name, value, opts);
    if let Ok(v) = header.parse() {
        resp.headers_mut().append(SET_COOKIE, v);
    }
}

pub async fn handle_logout(State(state): State<Arc<ServerState>>, headers: HeaderMap) -> Response {
    if !crate::auth::browser_sessions::same_origin_request(&headers) {
        return (StatusCode::FORBIDDEN, "Cross-origin logout refused").into_response();
    }
    let page_prefix = state
        .login
        .as_ref()
        .map(|l| l.host_url_prefix().to_string())
        .unwrap_or_else(|| state.host_url_prefix.clone());
    let (session_prefix, clear) = match &state.login {
        Some(login) => match login.end_browser_session(&headers) {
            Ok(clear) => (login.session_url_prefix().to_string(), clear),
            Err(error) => {
                tracing::error!("could not revoke browser session: {error}");
                return (StatusCode::INTERNAL_SERVER_ERROR, "Could not sign out").into_response();
            }
        },
        None => (
            state.host_url_prefix.clone(),
            crate::auth::cookie::session_cookie_removal(&headers, &state.host_url_prefix),
        ),
    };
    let mut resp = Response::builder()
        .status(StatusCode::FOUND)
        .header(axum::http::header::LOCATION, format!("{page_prefix}/.auth"))
        .header(axum::http::header::SET_COOKIE, clear)
        .body(axum::body::Body::empty())
        .unwrap();
    // Older servers set it alongside "remember me"; clear it on the way out.
    let del = CookieOptions {
        path: format!("{session_prefix}/"),
        max_age_secs: Some(0),
        http_only: true,
        secure: is_secure_request(&headers),
        same_site: "Lax",
    };
    append_cookie(&mut resp, "refreshLogin", "", &del);
    resp
}

#[cfg(test)]
mod tests {
    use crate::auth::lockout::LockoutTimer;
    use crate::auth::{AuthConfig, Authenticator, JwtAuthorizer, LoginManager};
    use crate::state::ServerState;
    use crate::test_support::test_state;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use std::sync::Arc;
    use tower::ServiceExt;

    #[tokio::test]
    async fn renders_the_real_shipped_auth_html_without_leftover_placeholders() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../client_bundle/client/.client/auth.html"
        );
        let shell = std::fs::read(path).expect("shipped auth.html must exist");
        let out = super::render_auth_page(&shell, "/prefix", "My Space", "c2FsdA==", false);
        let html = String::from_utf8(out).unwrap();
        assert!(!html.contains("{{"), "leftover placeholder: {html}");
        assert!(html.contains(r#"<base href="/prefix/""#), "{html}");
        assert!(html.contains("My Space"), "space name rendered: {html}");

        assert!(
            html.contains(r#"data-space-name="My Space""#),
            "space name attribute: {html}"
        );
        assert!(
            html.contains(r#"data-encryption-salt="c2FsdA==""#),
            "salt attribute: {html}"
        );
        assert!(
            html.contains(r#"data-account-managed="false""#),
            "account-managed attribute: {html}"
        );
    }

    #[test]
    fn a_space_name_with_html_and_quotes_cannot_break_out_of_its_attribute() {
        // A space name is user-controlled and reaches the page twice: the
        // <title> and #root's data attribute. Neither may let it become markup.
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../client_bundle/client/.client/auth.html"
        );
        let shell = std::fs::read(path).expect("shipped auth.html must exist");
        let nasty = r#"</div><img src=x onerror=alert(1)>"quoted""#;
        let out = super::render_auth_page(&shell, "", nasty, "c2FsdA==", true);
        let html = String::from_utf8(out).unwrap();

        assert!(
            !html.contains("<img src=x"),
            "raw markup must never reach the page: {html}"
        );
        // The quote is what would end the attribute early; it must be escaped.
        assert!(
            !html.contains(r#""quoted""#),
            "an unescaped quote would close the attribute: {html}"
        );
        assert!(
            html.contains(r#"data-account-managed="true""#),
            "account-managed attribute: {html}"
        );
    }

    fn auth_state(user_pass: &str) -> Arc<ServerState> {
        let authenticator = Arc::new(
            Authenticator::from_parts(vec![4u8; 32], "c2FsdA==".into(), "h".into())
                .with_browser_sessions(Arc::new(crate::auth::BrowserSessions::in_memory())),
        );
        let config = AuthConfig::try_parse(Some(user_pass), None, None, None, None)
            .unwrap()
            .unwrap();
        let lockout = LockoutTimer::from_config(config.lockout_time_secs, config.lockout_limit);
        let login = Arc::new(LoginManager::new(
            authenticator.clone(),
            Arc::new(config),
            crate::auth::config::DEFAULT_SESSION_IDLE_SECS,
            lockout,
            String::new(),
        ));
        let mut s = test_state();
        s.authorizer = Some(Arc::new(JwtAuthorizer::new(authenticator, String::new())));
        s.login = Some(login);
        s.client_bundle
            .write_file(
                ".client/auth.html",
                b"<base href=\"{{ host_prefix | safe }}/\">",
                None,
            )
            .unwrap();
        Arc::new(s)
    }

    async fn post_login(state: Arc<ServerState>, body: &'static str) -> axum::response::Response {
        crate::build_router(state)
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/.auth")
                    .header("host", "localhost:3000")
                    .header("content-type", "application/x-www-form-urlencoded")
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn good_credentials_set_a_host_cookie_and_return_ok() {
        let resp = post_login(auth_state("alice:s3cret"), "username=alice&password=s3cret").await;
        assert_eq!(resp.status(), StatusCode::OK);
        let cookie = resp
            .headers()
            .get(axum::http::header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap();
        assert!(cookie.starts_with("auth_localhost_3000="), "{cookie}");
        assert!(cookie.contains("HttpOnly"));
        assert!(cookie.contains("SameSite=Lax"));
    }

    #[tokio::test]
    async fn bad_credentials_return_json_error_and_no_cookie() {
        let resp = post_login(auth_state("alice:s3cret"), "username=alice&password=nope").await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert!(resp.headers().get(axum::http::header::SET_COOKIE).is_none());
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["status"], "error");
    }

    /// Login CSRF: a cross-site form auto-submitted with the attacker's
    /// credentials would otherwise replace the victim's (server-wide) session.
    #[tokio::test]
    async fn login_rejects_cross_origin_requests() {
        for (name, value) in [
            ("origin", "https://elsewhere.example"),
            ("sec-fetch-site", "cross-site"),
            ("sec-fetch-site", "same-site"),
        ] {
            let resp = crate::build_router(auth_state("alice:s3cret"))
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/.auth")
                        .header("host", "localhost:3000")
                        .header("content-type", "application/x-www-form-urlencoded")
                        .header(name, value)
                        .body(Body::from("username=alice&password=s3cret"))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::FORBIDDEN, "{name}: {value}");
            assert!(resp.headers().get(axum::http::header::SET_COOKIE).is_none());
        }
    }

    async fn redirect_after_login(from: &'static str) -> String {
        let body: &'static str =
            Box::leak(format!("username=alice&password=s3cret&from={from}").into_boxed_str());
        let resp = post_login(auth_state("alice:s3cret"), body).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["status"], "ok", "login itself must still succeed");
        v["redirect"].as_str().unwrap().to_string()
    }

    /// The login page assigns this value to `location.href`, so anything the
    /// browser will follow off-origin -- or execute -- must never survive.
    #[tokio::test]
    async fn a_hostile_from_never_reaches_the_redirect() {
        for from in [
            "javascript:alert(1)",
            "JaVaScRiPt:alert(1)",
            " javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "https://evil.example/phish",
            "//evil.example/phish",
            "/\\evil.example/phish",
            "\\/evil.example/phish",
            "https:/evil.example",
        ] {
            assert_eq!(
                redirect_after_login(from).await,
                "/",
                "`from={from}` must fall back to the space root"
            );
        }
    }

    #[tokio::test]
    async fn an_ordinary_relative_from_is_preserved() {
        assert_eq!(redirect_after_login("/notes/today").await, "/notes/today");
        assert_eq!(
            redirect_after_login("/notes/today?edit=1").await,
            "/notes/today?edit=1"
        );
    }

    fn set_cookies(resp: &axum::response::Response) -> Vec<String> {
        resp.headers()
            .get_all(axum::http::header::SET_COOKIE)
            .iter()
            .map(|v| v.to_str().unwrap().to_string())
            .collect()
    }

    fn max_age(cookie: &str) -> Option<u64> {
        cookie
            .split(';')
            .find_map(|part| part.trim().strip_prefix("Max-Age="))
            .map(|v| v.parse().unwrap())
    }

    #[tokio::test]
    async fn login_sets_a_thirty_day_cookie_and_no_refresh_login() {
        let resp = post_login(auth_state("alice:s3cret"), "username=alice&password=s3cret").await;
        let cookies = set_cookies(&resp);
        assert_eq!(cookies.len(), 1, "{cookies:?}");
        assert!(cookies[0].starts_with("auth_localhost_3000="));
        let age = max_age(&cookies[0]).unwrap();
        assert!(age.abs_diff(2_592_000) <= 2, "{age}");
    }

    #[tokio::test]
    async fn shared_computer_login_sets_a_session_cookie() {
        let resp = post_login(
            auth_state("alice:s3cret"),
            "username=alice&password=s3cret&sharedComputer=true",
        )
        .await;
        let cookies = set_cookies(&resp);
        assert_eq!(cookies.len(), 1, "{cookies:?}");
        assert!(cookies[0].starts_with("auth_localhost_3000="));
        assert_eq!(max_age(&cookies[0]), None, "{}", cookies[0]);
    }

    #[tokio::test]
    async fn cookie_round_trips_into_authorization() {
        let state = auth_state("alice:s3cret");
        let resp = post_login(state.clone(), "username=alice&password=s3cret").await;
        let cookie = resp
            .headers()
            .get(axum::http::header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();
        let r = crate::build_router(state)
            .oneshot(
                Request::builder()
                    .uri("/.config")
                    .header("host", "localhost:3000")
                    .header("cookie", cookie)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK);
    }

    fn first_cookie(resp: &axum::response::Response) -> String {
        resp.headers()
            .get(axum::http::header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string()
    }

    /// `test_state` disables the worker and client encryption; these tests
    /// need a space that offers both.
    fn worker_state() -> Arc<ServerState> {
        let mut state = Arc::try_unwrap(auth_state("alice:s3cret")).ok().unwrap();
        state.boot_config.disable_service_worker = false;
        state.boot_config.enable_client_encryption = true;
        Arc::new(state)
    }

    async fn config_with(state: Arc<ServerState>, header: (&str, String)) -> serde_json::Value {
        let r = crate::build_router(state)
            .oneshot(
                Request::builder()
                    .uri("/.config")
                    .header("host", "localhost:3000")
                    .header(header.0, header.1)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(r.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn config_for_a_shared_session_disables_the_worker_and_local_storage() {
        let state = worker_state();
        let resp = post_login(
            state.clone(),
            "username=alice&password=s3cret&sharedComputer=true",
        )
        .await;
        let config = config_with(state, ("cookie", first_cookie(&resp))).await;
        assert_eq!(config["disableServiceWorker"], true, "{config}");
        assert_eq!(config["ephemeralStorage"], true, "{config}");
        // No local data, so nothing to encrypt; an earlier user's
        // encryption setting must not send this boot looking for a key.
        assert_eq!(config["enableClientEncryption"], false, "{config}");
    }

    #[tokio::test]
    async fn config_for_an_ordinary_session_is_unchanged() {
        let state = worker_state();
        let resp = post_login(state.clone(), "username=alice&password=s3cret").await;
        let config = config_with(state, ("cookie", first_cookie(&resp))).await;
        assert_eq!(config["disableServiceWorker"], false, "{config}");
        assert_eq!(config["ephemeralStorage"], false, "{config}");
        assert_eq!(config["enableClientEncryption"], true, "{config}");
    }

    /// Only the browser that signed in with "Shared computer" holds a
    /// browser-session cookie; the same JWT presented as a bearer token comes
    /// from a client that keeps its own storage.
    #[tokio::test]
    async fn bearer_tokens_are_never_shared_sessions() {
        let state = worker_state();
        let resp = post_login(
            state.clone(),
            "username=alice&password=s3cret&sharedComputer=true",
        )
        .await;
        let jwt = first_cookie(&resp).split_once('=').unwrap().1.to_string();
        let config = config_with(state, ("authorization", format!("Bearer {jwt}"))).await;
        assert_eq!(config["ephemeralStorage"], false, "{config}");
        assert_eq!(config["disableServiceWorker"], false, "{config}");
    }

    #[tokio::test]
    async fn logout_clears_cookie_and_redirects() {
        let resp = crate::build_router(auth_state("alice:s3cret"))
            .oneshot(
                Request::builder()
                    .uri("/.logout")
                    .header("host", "localhost:3000")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FOUND);
        assert_eq!(
            resp.headers().get(axum::http::header::LOCATION).unwrap(),
            "/.auth"
        );
        let cookie = resp
            .headers()
            .get(axum::http::header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap();
        assert!(
            cookie.starts_with("auth_localhost_3000=;"),
            "cleared: {cookie}"
        );
        assert!(cookie.contains("Max-Age=0"));
    }
    #[tokio::test]
    async fn logout_rejects_cross_origin_requests() {
        for (name, value) in [
            ("origin", "https://elsewhere.example"),
            ("referer", "https://elsewhere.example/link"),
            ("sec-fetch-site", "cross-site"),
            ("sec-fetch-site", "same-site"),
        ] {
            let response = crate::build_router(auth_state("river:secret"))
                .oneshot(
                    Request::builder()
                        .uri("/.logout")
                        .header("host", "localhost:3000")
                        .header(name, value)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
            assert!(response
                .headers()
                .get(axum::http::header::SET_COOKIE)
                .is_none());
        }
    }
}
