use std::io::Read;
use std::sync::RwLock;

use crate::reconcile::{ReconcileRequest, ReconcileResponse};
use crate::revision::{etag_for_hash, hash_from_etag, CONTENT_REVISION_HEADER};
use crate::space::conditional::{ConditionalSpacePrimitives, WritePrecondition};
use crate::types::{range_read_error, FileMeta, Listing, SpaceError, SpacePrimitives};

/// How to authenticate HTTP requests to the remote server.
#[derive(Clone)]
pub enum AuthCredential {
    /// Bearer token sent via Authorization header (token auth).
    Bearer(String),
    /// JWT sent as a cookie (password auth). Contains the cookie header value.
    Cookie(String),
}

impl AuthCredential {
    /// The header that carries this credential on a request to the remote.
    pub fn header(&self) -> (reqwest::header::HeaderName, String) {
        match self {
            AuthCredential::Bearer(token) => {
                (reqwest::header::AUTHORIZATION, format!("Bearer {token}"))
            }
            AuthCredential::Cookie(cookie) => (reqwest::header::COOKIE, cookie.clone()),
        }
    }
}

/// Slugify one component of the auth cookie name: every non-word character
/// becomes `_`. Mirrors the server's `\W` regex replacement (word chars are
/// Unicode alphanumerics plus `_`).
fn slug(s: &str) -> String {
    s.replace(|c: char| !(c.is_alphanumeric() || c == '_'), "_")
}

/// Build the cookie header value for password-based JWT auth.
///
/// Servers name the session cookie with `scoped_auth_cookie_name` (see the
/// server crate's `auth::cookie`), but they disagree on what to scope it to,
/// and the URL alone doesn't say which regime is in play:
///
/// * Classic single-space servers pass their deployment prefix, giving
///   `auth_{host}{url_prefix}`, so several prefix-bound spaces sharing a host
///   keep separate sessions.
/// * Account-managed multi-space servers mount each space under a prefix but
///   deliberately keep one host-wide session — `JwtAuthorizer` gets an empty
///   `url_prefix` and the login manager is built `.with_server_wide_session()`
///   — giving plain `auth_{host}`.
///
/// Guessing wrong is silent and unrecoverable: the `/.auth` exchange succeeds
/// (the server always issues a cookie), the JWT then travels under a name the
/// server never reads, and every request 401s, re-authenticates, and 401s
/// again forever.
///
/// So offer both names. They carry the same JWT, the server matches the one it
/// expects by exact name, and an unrecognized extra cookie is ignored. At a
/// root path the two collapse to the same name and only one is emitted.
///
/// A trailing slash is trimmed so `https://h/space/` and `https://h/space`
/// agree.
pub fn auth_cookie_header(base_url: &str, jwt: &str) -> String {
    let (host_name, scoped_name) = reqwest::Url::parse(base_url)
        .ok()
        .map(|u| {
            let host = u.host_str().unwrap_or("");
            let port_suffix = u.port().map(|p| format!(":{p}")).unwrap_or_default();
            let host_slug = slug(&format!("{host}{port_suffix}"));
            let prefix = slug(u.path().trim_end_matches('/'));
            (
                format!("auth_{host_slug}"),
                format!("auth_{host_slug}{prefix}"),
            )
        })
        .unwrap_or_else(|| ("auth_".to_string(), "auth_".to_string()));

    // Prefix-scoped first: it's the more specific name, and the only one a
    // classic multi-tenant proxy deployment can safely act on.
    if scoped_name == host_name {
        format!("{scoped_name}={jwt}")
    } else {
        format!("{scoped_name}={jwt}; {host_name}={jwt}")
    }
}

/// Optional re-auth info for password-based auth (username/password stored for JWT refresh).
struct ReAuthInfo {
    /// The remote base URL (without /.fs suffix), used to call /.auth
    remote_base_url: String,
    username: String,
    password: String,
}

/// SpacePrimitives implementation backed by a remote SilverBullet server over HTTP.
/// Uses `reqwest::blocking` for synchronous operation on the sync thread.
pub struct HttpSpacePrimitives {
    client: reqwest::blocking::Client,
    base_url: String,
    credential: RwLock<Option<AuthCredential>>,
    re_auth: Option<ReAuthInfo>,
    client_id: Option<String>,
    source: Option<String>,
}

impl HttpSpacePrimitives {
    pub fn new(base_url: &str, credential: Option<AuthCredential>) -> Self {
        let client = crate::http_client::blocking_client_builder()
            .timeout(std::time::Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("failed to build HTTP client");
        Self {
            client,
            base_url: base_url.trim_end_matches('/').to_string(),
            credential: RwLock::new(credential),
            re_auth: None,
            client_id: None,
            source: None,
        }
    }

    /// Attach a client id and/or source, sent as `X-Client-Id`/`X-Source` on
    /// every mutating request (PUT/DELETE/reconcile POST), never on GETs.
    /// Best-effort attribution only (constraint 3) — never validated
    /// client-side, since the server tolerates and ignores malformed values.
    pub fn with_client_headers(
        mut self,
        client_id: Option<String>,
        source: Option<String>,
    ) -> Self {
        self.client_id = client_id;
        self.source = source;
        self
    }

    /// The headers a change carries: which client and kind of writer sent it,
    /// and the agent that made it, when one did.
    fn apply_client_headers(
        &self,
        mut req: reqwest::blocking::RequestBuilder,
        agent: Option<&str>,
    ) -> reqwest::blocking::RequestBuilder {
        if let Some(agent) = agent {
            req = req.header(crate::AGENT_HEADER, agent);
        }
        if let Some(client_id) = &self.client_id {
            req = req.header("X-Client-Id", client_id);
        }
        if let Some(source) = &self.source {
            req = req.header("X-Source", source);
        }
        req
    }

    /// Create with re-authentication support for password-based auth.
    /// `remote_base_url` is the server root (without /.fs), used to call /.auth.
    pub fn new_with_reauth(
        base_url: &str,
        credential: Option<AuthCredential>,
        remote_base_url: &str,
        username: &str,
        password: &str,
    ) -> Self {
        let client = crate::http_client::blocking_client_builder()
            .timeout(std::time::Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("failed to build HTTP client");
        Self {
            client,
            base_url: base_url.trim_end_matches('/').to_string(),
            credential: RwLock::new(credential),
            re_auth: Some(ReAuthInfo {
                remote_base_url: remote_base_url.trim_end_matches('/').to_string(),
                username: username.to_string(),
                password: password.to_string(),
            }),
            client_id: None,
            source: None,
        }
    }

    fn request(&self, method: reqwest::Method, path: &str) -> reqwest::blocking::RequestBuilder {
        let url = if path.is_empty() {
            format!("{}/", self.base_url)
        } else {
            format!("{}/{}", self.base_url, encode_page_uri(path))
        };
        tracing::debug!("[http] {method} {url}");
        let mut req = self.client.request(method, &url);
        req = req.header("X-Sync-Mode", "true");
        if let Some(credential) = self.credential.read().unwrap().as_ref() {
            let (name, value) = credential.header();
            req = req.header(name, value);
        }
        req
    }

    fn parse_file_meta(path: &str, headers: &reqwest::header::HeaderMap) -> FileMeta {
        let last_modified = headers
            .get("X-Last-Modified")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse().ok())
            .unwrap_or(0i64);
        let created = headers
            .get("X-Created")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse().ok())
            .unwrap_or(0i64);
        let size = headers
            .get("X-Content-Length")
            .or_else(|| headers.get("Content-Length"))
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse().ok())
            .unwrap_or(0i64);
        let content_type = headers
            .get("X-Content-Type")
            .or_else(|| headers.get("Content-Type"))
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_string();
        let perm = headers
            .get("X-Permission")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("ro")
            .to_string();

        FileMeta {
            name: path.to_string(),
            created,
            last_modified,
            content_type,
            size,
            perm,
        }
    }

    fn parse_range_file_meta(
        path: &str,
        headers: &reqwest::header::HeaderMap,
    ) -> Result<FileMeta, SpaceError> {
        let size = headers
            .get("X-Content-Length")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok())
            .and_then(|value| i64::try_from(value).ok())
            .ok_or_else(|| {
                SpaceError::WriteError(format!(
                    "read_file_range failed: missing or invalid X-Content-Length for {path}"
                ))
            })?;
        let mut meta = Self::parse_file_meta(path, headers);
        meta.size = size;
        Ok(meta)
    }

    fn hash_from_response(headers: &reqwest::header::HeaderMap) -> Option<String> {
        headers
            .get(CONTENT_REVISION_HEADER)
            .or_else(|| headers.get(reqwest::header::ETAG))
            .and_then(|v| v.to_str().ok())
            .and_then(hash_from_etag)
    }

    fn check_response(
        response: &mut reqwest::blocking::Response,
        operation: &str,
        path: &str,
    ) -> Result<(), SpaceError> {
        let status = response.status();
        if status.is_success() {
            return Ok(());
        }
        let mut body = Vec::new();
        let read = response.take(4097).read_to_end(&mut body);
        let truncated = body.len() > 4096;
        body.truncate(4096);
        let text = String::from_utf8_lossy(&body);
        let detail = text.trim();
        let mut message = format!("{operation} {path:?} failed: {status}");
        if !detail.is_empty() {
            message.push_str(": ");
            message.extend(detail.chars().map(|c| if c.is_control() { ' ' } else { c }));
        }
        if truncated {
            message.push_str(" [response truncated]");
        }
        if read.is_err() {
            message.push_str(" [could not read complete server response]");
        }
        match status {
            // Keep these variants for reauthentication, missing-file and conflict handling.
            reqwest::StatusCode::UNAUTHORIZED => {
                tracing::warn!("{message}");
                Err(SpaceError::Unauthorized)
            }
            reqwest::StatusCode::NOT_FOUND => Err(SpaceError::NotFound),
            reqwest::StatusCode::PRECONDITION_FAILED => Err(SpaceError::PreconditionFailed),
            reqwest::StatusCode::FORBIDDEN => Err(SpaceError::ReadOnly(message)),
            _ => Err(SpaceError::WriteError(message)),
        }
    }

    /// Sends the request `build` makes, once more after reauthenticating if
    /// the first attempt was refused as unauthorized. `conflict` is what a
    /// 409 means for this operation, if anything specific.
    fn send_checked(
        &self,
        operation: &str,
        path: &str,
        conflict: Option<fn() -> SpaceError>,
        build: impl Fn(&Self) -> reqwest::blocking::RequestBuilder,
    ) -> Result<reqwest::blocking::Response, SpaceError> {
        let attempt = |this: &Self| -> Result<reqwest::blocking::Response, SpaceError> {
            let mut resp = build(this).send().map_err(Self::map_error)?;
            if let Some(conflict) = conflict {
                if resp.status() == reqwest::StatusCode::CONFLICT {
                    return Err(conflict());
                }
            }
            Self::check_response(&mut resp, operation, path)?;
            Ok(resp)
        };
        match attempt(self) {
            Err(SpaceError::Unauthorized) if self.try_reauth() => attempt(self),
            result => result,
        }
    }

    fn map_error(e: reqwest::Error) -> SpaceError {
        if e.status() == Some(reqwest::StatusCode::NOT_FOUND) {
            SpaceError::NotFound
        } else if e.status() == Some(reqwest::StatusCode::FORBIDDEN) {
            SpaceError::ReadOnly(e.to_string())
        } else if e.status() == Some(reqwest::StatusCode::UNAUTHORIZED) {
            SpaceError::Unauthorized
        } else {
            SpaceError::WriteError(e.to_string())
        }
    }

    /// Attempt to re-authenticate using stored username/password, update the credential, and return true on success.
    fn try_reauth(&self) -> bool {
        let info = match &self.re_auth {
            Some(info) => info,
            None => return false,
        };
        tracing::info!("[http] Attempting JWT re-authentication");
        match authenticate_blocking(&info.remote_base_url, &info.username, &info.password) {
            Ok(jwt) => {
                let cookie = auth_cookie_header(&info.remote_base_url, &jwt);
                *self.credential.write().unwrap() = Some(AuthCredential::Cookie(cookie));
                tracing::info!("[http] Re-authentication successful");
                true
            }
            Err(e) => {
                tracing::warn!("[http] Re-authentication failed: {e}");
                false
            }
        }
    }
}

/// Authenticate against a SilverBullet server using username/password, returning a JWT.
/// Posts to `{base_url}/.auth` and extracts the `auth_*` cookie value from the response
/// (servers name the cookie `auth_{host}{url_prefix}`, see `auth_cookie_header`).
///
/// This is the single implementation of the credential exchange; async callers
/// should wrap it in `spawn_blocking`. Pair the returned JWT with
/// `auth_cookie_header` to build a `Cookie` credential.
pub fn authenticate_blocking(
    base_url: &str,
    username: &str,
    password: &str,
) -> Result<String, String> {
    let client = crate::http_client::blocking_client_builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    let auth_url = format!("{base_url}/.auth");
    let form_body = format!(
        "username={}&password={}",
        percent_encoding::utf8_percent_encode(username, percent_encoding::NON_ALPHANUMERIC),
        percent_encoding::utf8_percent_encode(password, percent_encoding::NON_ALPHANUMERIC),
    );
    let resp = client
        .post(&auth_url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(form_body)
        .send()
        .map_err(|e| format!("Auth request failed: {e}"))?;

    let jwt = resp.headers().get_all("set-cookie").iter().find_map(|v| {
        let s = v.to_str().ok()?;
        if s.starts_with("auth_") {
            let cookie_value = s.split(';').next()?;
            let (_, jwt) = cookie_value.split_once('=')?;
            Some(jwt.to_string())
        } else {
            None
        }
    });

    if !resp.status().is_success() {
        return Err(format!("Auth failed: {}", resp.status()));
    }

    let body_text = resp.text().unwrap_or_default();
    let parsed: serde_json::Value = serde_json::from_str(&body_text).unwrap_or_default();
    if parsed.get("status").and_then(|s| s.as_str()) == Some("error") {
        let err = parsed
            .get("error")
            .and_then(|e| e.as_str())
            .unwrap_or("Authentication failed");
        return Err(err.to_string());
    }

    jwt.ok_or_else(|| "No auth cookie in response".to_string())
}

/// Percent-encode a file path for use in URLs, matching TS `encodePageURI`.
pub fn encode_page_uri(path: &str) -> String {
    path.split('/')
        .map(|segment| {
            percent_encoding::utf8_percent_encode(segment, percent_encoding::NON_ALPHANUMERIC)
                .to_string()
        })
        .collect::<Vec<_>>()
        .join("/")
}

impl SpacePrimitives for HttpSpacePrimitives {
    fn fetch_file_list(&self) -> Result<Vec<FileMeta>, SpaceError> {
        let mut resp = self
            .request(reqwest::Method::GET, "")
            .send()
            .map_err(Self::map_error)?;
        if let Err(e) = Self::check_response(&mut resp, "fetch_file_list", "/") {
            if matches!(e, SpaceError::Unauthorized) && self.try_reauth() {
                let mut resp = self
                    .request(reqwest::Method::GET, "")
                    .send()
                    .map_err(Self::map_error)?;
                Self::check_response(&mut resp, "fetch_file_list", "/")?;
                let files: Vec<FileMeta> = resp
                    .json()
                    .map_err(|e| SpaceError::WriteError(e.to_string()))?;
                return Ok(files);
            }
            return Err(e);
        }
        let files: Vec<FileMeta> = resp
            .json()
            .map_err(|e| SpaceError::WriteError(e.to_string()))?;
        Ok(files)
    }

    fn get_file_meta(&self, path: &str) -> Result<FileMeta, SpaceError> {
        let mut resp = self
            .request(reqwest::Method::GET, path)
            .header("X-Get-Meta", "true")
            .send()
            .map_err(Self::map_error)?;
        if let Err(e) = Self::check_response(&mut resp, "get_file_meta", path) {
            if matches!(e, SpaceError::Unauthorized) && self.try_reauth() {
                let mut resp = self
                    .request(reqwest::Method::GET, path)
                    .header("X-Get-Meta", "true")
                    .send()
                    .map_err(Self::map_error)?;
                Self::check_response(&mut resp, "get_file_meta", path)?;
                return Ok(Self::parse_file_meta(path, resp.headers()));
            }
            return Err(e);
        }
        Ok(Self::parse_file_meta(path, resp.headers()))
    }

    fn read_file(&self, path: &str) -> Result<(Vec<u8>, FileMeta), SpaceError> {
        let (data, meta, _hash) = self.read_file_with_hash(path)?;
        Ok((data, meta))
    }

    fn read_file_range(
        &self,
        path: &str,
        start: u64,
        length: usize,
    ) -> Result<(Vec<u8>, FileMeta), SpaceError> {
        let length_u64 = u64::try_from(length).map_err(|_| range_read_error(path))?;
        let end = start
            .checked_add(length_u64)
            .and_then(|end| end.checked_sub(1))
            .ok_or_else(|| range_read_error(path))?;
        let send = |this: &Self| {
            this.request(reqwest::Method::GET, path)
                .header("Range", format!("bytes={start}-{end}"))
                .header("Accept", "application/octet-stream")
                .send()
                .map_err(Self::map_error)
        };
        let mut resp = send(self)?;
        if resp.status() == reqwest::StatusCode::UNAUTHORIZED && self.try_reauth() {
            resp = send(self)?;
        }
        if resp.status() != reqwest::StatusCode::PARTIAL_CONTENT {
            Self::check_response(&mut resp, "read_file_range", path)?;
            return Err(SpaceError::WriteError(format!(
                "read_file_range failed: expected 206, got {}",
                resp.status()
            )));
        }
        let meta = Self::parse_range_file_meta(path, resp.headers())?;
        let data = resp
            .bytes()
            .map_err(|e| SpaceError::WriteError(e.to_string()))?
            .to_vec();
        if data.len() != length {
            return Err(range_read_error(path));
        }
        Ok((data, meta))
    }

    fn write_file(
        &self,
        path: &str,
        data: &[u8],
        meta: Option<&FileMeta>,
    ) -> Result<FileMeta, SpaceError> {
        self.write_file_conditional(path, data, meta, None, None)
            .map(|(meta, _hash)| meta)
    }

    fn delete_file(&self, path: &str) -> Result<(), SpaceError> {
        self.delete_file_conditional(path, None, None)
    }

    /// One request for files and folders. A server without folder support
    /// ignores the parameter and answers with the plain file array, which is
    /// how this tells the two apart.
    fn fetch_listing(&self) -> Result<Listing, SpaceError> {
        let resp = self.send_checked("fetch_listing", "/", None, |this| {
            this.request(reqwest::Method::GET, "")
                .query(&[("folders", "1")])
        })?;
        let body: serde_json::Value = resp
            .json()
            .map_err(|e| SpaceError::WriteError(e.to_string()))?;
        let parse_error = |e: serde_json::Error| SpaceError::WriteError(e.to_string());
        if body.is_array() {
            return Ok(Listing {
                files: serde_json::from_value(body).map_err(parse_error)?,
                folders: None,
                ..Default::default()
            });
        }
        let listing: Listing = serde_json::from_value(body).map_err(parse_error)?;
        Ok(Listing {
            folders: Some(listing.folders.unwrap_or_default()),
            ..listing
        })
    }

    fn create_folder(&self, path: &str) -> Result<(), SpaceError> {
        let folder = format!("{path}/");
        self.send_checked("create_folder", &folder, None, |this| {
            this.apply_client_headers(this.request(reqwest::Method::PUT, &folder), None)
        })?;
        Ok(())
    }

    /// `DELETE /.fs/{folder}/`, with `?recursive=1` for the folder and
    /// everything in it.
    fn delete_folder(&self, path: &str, recursive: bool) -> Result<(), SpaceError> {
        let folder = format!("{path}/");
        self.send_checked(
            "delete_folder",
            &folder,
            Some(|| SpaceError::FolderNotEmpty),
            |this| {
                let request = this.request(reqwest::Method::DELETE, &folder);
                let request = if recursive {
                    request.query(&[("recursive", "1")])
                } else {
                    request
                };
                this.apply_client_headers(request, None)
            },
        )?;
        Ok(())
    }
}

impl ConditionalSpacePrimitives for HttpSpacePrimitives {
    fn write_file_conditional(
        &self,
        path: &str,
        data: &[u8],
        meta: Option<&FileMeta>,
        precondition: Option<WritePrecondition>,
        agent: Option<&str>,
    ) -> Result<(FileMeta, Option<String>), SpaceError> {
        let build_req = |this: &Self| {
            let mut req = this
                .request(reqwest::Method::PUT, path)
                .header("Content-Type", "application/octet-stream");
            if let Some(m) = meta {
                req = req
                    .header("X-Created", m.created.to_string())
                    .header("X-Last-Modified", m.last_modified.to_string())
                    .header("X-Perm", &m.perm);
            }
            req = this.apply_client_headers(req, agent);
            match &precondition {
                Some(WritePrecondition::MatchesHash(hash)) => {
                    req.header("If-Match", etag_for_hash(hash))
                }
                Some(WritePrecondition::NotExists) => req.header("If-None-Match", "*"),
                None => req,
            }
        };
        let mut resp = build_req(self)
            .body(data.to_vec())
            .send()
            .map_err(Self::map_error)?;
        if let Err(e) = Self::check_response(&mut resp, "write_file_conditional", path) {
            if matches!(e, SpaceError::Unauthorized) && self.try_reauth() {
                let mut resp = build_req(self)
                    .body(data.to_vec())
                    .send()
                    .map_err(Self::map_error)?;
                Self::check_response(&mut resp, "write_file_conditional", path)?;
                let hash = Self::hash_from_response(resp.headers());
                return Ok((Self::parse_file_meta(path, resp.headers()), hash));
            }
            return Err(e);
        }
        let hash = Self::hash_from_response(resp.headers());
        Ok((Self::parse_file_meta(path, resp.headers()), hash))
    }

    fn write_file_conditional_stream(
        &self,
        path: &str,
        open_reader: &mut dyn FnMut() -> Result<Box<dyn std::io::Read + Send>, SpaceError>,
        len: u64,
        meta: Option<&FileMeta>,
        precondition: Option<WritePrecondition>,
        agent: Option<&str>,
    ) -> Result<(FileMeta, Option<String>), SpaceError> {
        let build_req = |this: &Self| {
            let mut req = this
                .request(reqwest::Method::PUT, path)
                .header("Content-Type", "application/octet-stream");
            if let Some(m) = meta {
                req = req
                    .header("X-Created", m.created.to_string())
                    .header("X-Last-Modified", m.last_modified.to_string())
                    .header("X-Perm", &m.perm);
            }
            req = this.apply_client_headers(req, agent);
            match &precondition {
                Some(WritePrecondition::MatchesHash(hash)) => {
                    req.header("If-Match", etag_for_hash(hash))
                }
                Some(WritePrecondition::NotExists) => req.header("If-None-Match", "*"),
                None => req,
            }
        };
        let reader = open_reader()?;
        let mut resp = build_req(self)
            .body(reqwest::blocking::Body::sized(reader, len))
            .send()
            .map_err(Self::map_error)?;
        if let Err(e) = Self::check_response(&mut resp, "write_file_conditional_stream", path) {
            if matches!(e, SpaceError::Unauthorized) && self.try_reauth() {
                let reader = open_reader()?;
                let mut resp = build_req(self)
                    .body(reqwest::blocking::Body::sized(reader, len))
                    .send()
                    .map_err(Self::map_error)?;
                Self::check_response(&mut resp, "write_file_conditional_stream", path)?;
                let hash = Self::hash_from_response(resp.headers());
                return Ok((Self::parse_file_meta(path, resp.headers()), hash));
            }
            return Err(e);
        }
        let hash = Self::hash_from_response(resp.headers());
        Ok((Self::parse_file_meta(path, resp.headers()), hash))
    }

    fn delete_file_conditional(
        &self,
        path: &str,
        expected_hash: Option<&str>,
        agent: Option<&str>,
    ) -> Result<(), SpaceError> {
        let build_req = |this: &Self| {
            let req = this.apply_client_headers(this.request(reqwest::Method::DELETE, path), agent);
            match expected_hash {
                Some(hash) => req.header("If-Match", etag_for_hash(hash)),
                None => req,
            }
        };
        let mut resp = build_req(self).send().map_err(Self::map_error)?;
        if let Err(e) = Self::check_response(&mut resp, "delete_file_conditional", path) {
            if matches!(e, SpaceError::Unauthorized) && self.try_reauth() {
                let mut resp = build_req(self).send().map_err(Self::map_error)?;
                Self::check_response(&mut resp, "delete_file_conditional", path)?;
                return Ok(());
            }
            return Err(e);
        }
        Ok(())
    }

    fn read_file_with_hash(
        &self,
        path: &str,
    ) -> Result<(Vec<u8>, FileMeta, Option<String>), SpaceError> {
        let mut resp = self
            .request(reqwest::Method::GET, path)
            .header("Accept", "application/octet-stream")
            .send()
            .map_err(Self::map_error)?;
        if let Err(e) = Self::check_response(&mut resp, "read_file_with_hash", path) {
            if matches!(e, SpaceError::Unauthorized) && self.try_reauth() {
                let mut resp = self
                    .request(reqwest::Method::GET, path)
                    .header("Accept", "application/octet-stream")
                    .send()
                    .map_err(Self::map_error)?;
                Self::check_response(&mut resp, "read_file_with_hash", path)?;
                let meta = Self::parse_file_meta(path, resp.headers());
                let hash = Self::hash_from_response(resp.headers());
                let data = resp
                    .bytes()
                    .map_err(|e| SpaceError::WriteError(e.to_string()))?
                    .to_vec();
                return Ok((data, meta, hash));
            }
            return Err(e);
        }
        let meta = Self::parse_file_meta(path, resp.headers());
        let hash = Self::hash_from_response(resp.headers());
        let data = resp
            .bytes()
            .map_err(|e| SpaceError::WriteError(e.to_string()))?
            .to_vec();
        Ok((data, meta, hash))
    }

    fn read_file_stream_with_hash(
        &self,
        path: &str,
    ) -> Result<(Box<dyn std::io::Read + Send>, FileMeta, Option<String>), SpaceError> {
        let mut resp = self
            .request(reqwest::Method::GET, path)
            .header("Accept", "application/octet-stream")
            .send()
            .map_err(Self::map_error)?;
        if let Err(e) = Self::check_response(&mut resp, "read_file_stream_with_hash", path) {
            if matches!(e, SpaceError::Unauthorized) && self.try_reauth() {
                let mut resp = self
                    .request(reqwest::Method::GET, path)
                    .header("Accept", "application/octet-stream")
                    .send()
                    .map_err(Self::map_error)?;
                Self::check_response(&mut resp, "read_file_stream_with_hash", path)?;
                let meta = Self::parse_file_meta(path, resp.headers());
                let hash = Self::hash_from_response(resp.headers());
                return Ok((Box::new(resp), meta, hash));
            }
            return Err(e);
        }
        let meta = Self::parse_file_meta(path, resp.headers());
        let hash = Self::hash_from_response(resp.headers());
        Ok((Box::new(resp), meta, hash))
    }

    fn reconcile(
        &self,
        path: &str,
        request: &ReconcileRequest,
        agent: Option<&str>,
    ) -> Result<Option<ReconcileResponse>, SpaceError> {
        let body =
            serde_json::to_vec(request).map_err(|e| SpaceError::WriteError(e.to_string()))?;
        let build_req = |this: &Self| {
            let req = this
                .request(reqwest::Method::POST, path)
                .header("Content-Type", "application/json");
            this.apply_client_headers(req, agent)
        };
        let resp = build_req(self)
            .body(body.clone())
            .send()
            .map_err(Self::map_error)?;
        let status = resp.status();
        if status == reqwest::StatusCode::UNAUTHORIZED && self.try_reauth() {
            let resp = build_req(self).body(body).send().map_err(Self::map_error)?;
            return Self::parse_reconcile_response(resp, path);
        }
        Self::parse_reconcile_response(resp, path)
    }
}

impl HttpSpacePrimitives {
    fn parse_reconcile_response(
        mut resp: reqwest::blocking::Response,
        path: &str,
    ) -> Result<Option<ReconcileResponse>, SpaceError> {
        match resp.status() {
            reqwest::StatusCode::OK => {
                let parsed: ReconcileResponse = resp
                    .json()
                    .map_err(|e| SpaceError::WriteError(e.to_string()))?;
                Ok(Some(parsed))
            }
            reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::METHOD_NOT_ALLOWED => Ok(None),
            reqwest::StatusCode::CONFLICT | reqwest::StatusCode::PAYLOAD_TOO_LARGE => {
                Err(SpaceError::ReconcileIneligible)
            }
            reqwest::StatusCode::UNAUTHORIZED => Err(SpaceError::Unauthorized),
            // Only 404/405 mean "no reconciliation endpoint here"; an
            // unexpected 2xx is an error so the caller falls back this once
            // instead of latching reconciliation off for the session.
            status => match Self::check_response(&mut resp, "reconcile", path) {
                Err(e) => Err(e),
                Ok(()) => Err(SpaceError::WriteError(format!(
                    "reconcile returned unexpected status: {status}"
                ))),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn dedicated_revision_takes_precedence_over_proxy_etag() {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert("ETag", "W/\"sha256:proxy\"".parse().unwrap());
        headers.insert(
            "X-SilverBullet-Revision",
            "\"sha256:original\"".parse().unwrap(),
        );
        assert_eq!(
            super::HttpSpacePrimitives::hash_from_response(&headers).as_deref(),
            Some("original")
        );
        headers.insert(
            "X-SilverBullet-Revision",
            "W/\"sha256:invalid\"".parse().unwrap(),
        );
        headers.insert("ETag", "\"sha256:valid\"".parse().unwrap());
        assert_eq!(
            super::HttpSpacePrimitives::hash_from_response(&headers),
            None
        );
    }

    use super::*;
    use std::io::{Read, Write};

    fn serve_once(response: &'static [u8]) -> (String, std::thread::JoinHandle<String>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 4096];
            let read = stream.read(&mut request).unwrap();
            stream.write_all(response).unwrap();
            String::from_utf8(request[..read].to_vec()).unwrap()
        });
        (format!("http://{address}"), handle)
    }

    /// A response with `body`, leaked so `serve_once` can hold it.
    fn response(status: &str, body: &str) -> &'static [u8] {
        Box::leak(
            format!(
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .into_boxed_str(),
        )
        .as_bytes()
    }

    const FILE_JSON: &str = r#"{"name":"Notes/a.md","created":1,"lastModified":1,"contentType":"text/markdown","size":1,"perm":"rw"}"#;

    #[test]
    fn listing_reads_folders_from_a_server_that_keeps_them() {
        let body = format!(r#"{{"files":[{FILE_JSON}],"folders":["Empty","Notes"]}}"#);
        let (base_url, request) = serve_once(response("200 OK", &body));
        let listing = HttpSpacePrimitives::new(&base_url, None)
            .fetch_listing()
            .unwrap();
        assert_eq!(listing.folders.unwrap(), ["Empty", "Notes"]);
        assert_eq!(listing.files[0].name, "Notes/a.md");
        assert!(request.join().unwrap().starts_with("GET /?folders=1 "));
    }

    #[test]
    fn listing_reads_read_only_folders() {
        let body = r#"{"files":[],"folders":["Shared"],"readOnlyFolders":["Shared"]}"#;
        let (base_url, request) = serve_once(response("200 OK", body));
        let listing = HttpSpacePrimitives::new(&base_url, None)
            .fetch_listing()
            .unwrap();
        assert_eq!(listing.read_only_folders, vec!["Shared".to_string()]);
        request.join().unwrap();
    }

    #[test]
    fn listing_from_an_older_server_has_no_folders() {
        let (base_url, request) = serve_once(response("200 OK", &format!("[{FILE_JSON}]")));
        let listing = HttpSpacePrimitives::new(&base_url, None)
            .fetch_listing()
            .unwrap();
        assert!(listing.folders.is_none());
        assert_eq!(listing.files[0].name, "Notes/a.md");
        request.join().unwrap();
    }

    #[test]
    fn folder_calls_use_the_trailing_slash_path() {
        let (base_url, request) = serve_once(response("204 No Content", ""));
        HttpSpacePrimitives::new(&base_url, None)
            .create_folder("My Notes/Ideas")
            .unwrap();
        assert!(request
            .join()
            .unwrap()
            .starts_with("PUT /My%20Notes/Ideas/ "));

        let (base_url, request) = serve_once(response("204 No Content", ""));
        HttpSpacePrimitives::new(&base_url, None)
            .delete_folder("Notes", false)
            .unwrap();
        assert!(request.join().unwrap().starts_with("DELETE /Notes/ "));

        let (base_url, request) = serve_once(response("204 No Content", ""));
        HttpSpacePrimitives::new(&base_url, None)
            .delete_folder("My Notes", true)
            .unwrap();
        assert!(request
            .join()
            .unwrap()
            .starts_with("DELETE /My%20Notes/?recursive=1 "));
    }

    #[test]
    fn deleting_a_folder_that_isnt_empty_says_so() {
        let (base_url, request) = serve_once(response("409 Conflict", "Folder not empty"));
        let result = HttpSpacePrimitives::new(&base_url, None).delete_folder("Notes", false);
        assert!(
            matches!(result, Err(SpaceError::FolderNotEmpty)),
            "{result:?}"
        );
        request.join().unwrap();

        let (base_url, request) = serve_once(response("404 Not Found", ""));
        let result = HttpSpacePrimitives::new(&base_url, None).delete_folder("Gone", true);
        assert!(matches!(result, Err(SpaceError::NotFound)), "{result:?}");
        request.join().unwrap();
    }

    #[test]
    fn range_read_sends_headers_and_uses_full_file_metadata() {
        let (base_url, request) = serve_once(
            b"HTTP/1.1 206 Partial Content\r\nContent-Length: 5\r\nX-Content-Length: 10\r\nContent-Type: application/octet-stream\r\nX-Content-Type: image/png\r\nX-Created: 11\r\nX-Last-Modified: 12\r\nX-Permission: ro\r\nConnection: close\r\n\r\n23456",
        );
        let sp = HttpSpacePrimitives::new(&base_url, None);

        let (data, meta) = sp.read_file_range("range.bin", 2, 5).unwrap();
        assert_eq!(data, b"23456");
        assert_eq!(meta.size, 10);
        assert_eq!(meta.content_type, "image/png");
        let request = request.join().unwrap().to_ascii_lowercase();
        assert!(request.contains("range: bytes=2-6\r\n"), "{request}");
        assert!(
            request.contains("accept: application/octet-stream\r\n"),
            "{request}"
        );
    }

    #[test]
    fn range_read_rejects_short_response_body() {
        let (base_url, request) = serve_once(
            b"HTTP/1.1 206 Partial Content\r\nContent-Length: 4\r\nX-Content-Length: 10\r\nConnection: close\r\n\r\n2345",
        );
        let sp = HttpSpacePrimitives::new(&base_url, None);

        assert!(sp.read_file_range("range.bin", 2, 5).is_err());
        request.join().unwrap();
    }

    #[test]
    fn range_read_rejects_missing_full_file_length() {
        let (base_url, request) = serve_once(
            b"HTTP/1.1 206 Partial Content\r\nContent-Length: 5\r\nConnection: close\r\n\r\n23456",
        );
        let sp = HttpSpacePrimitives::new(&base_url, None);

        assert!(sp.read_file_range("range.bin", 2, 5).is_err());
        request.join().unwrap();
    }

    #[test]
    fn range_read_rejects_malformed_full_file_length() {
        let (base_url, request) = serve_once(
            b"HTTP/1.1 206 Partial Content\r\nContent-Length: 5\r\nX-Content-Length: invalid\r\nConnection: close\r\n\r\n23456",
        );
        let sp = HttpSpacePrimitives::new(&base_url, None);

        assert!(sp.read_file_range("range.bin", 2, 5).is_err());
        request.join().unwrap();
    }

    fn cookie_name(base_url: &str) -> String {
        let header = auth_cookie_header(base_url, "jwt");
        header.split_once('=').unwrap().0.to_string()
    }

    /// Every `name=value` pair carried by a `Cookie` header value.
    fn cookie_pairs(header: &str) -> Vec<(String, String)> {
        header
            .split(';')
            .filter_map(|p| p.trim().split_once('=').map(|(n, v)| (n.into(), v.into())))
            .collect()
    }

    #[test]
    fn prefixed_url_also_sends_the_host_wide_cookie() {
        // Account-managed servers use host-wide session cookies; classic prefixed
        // deployments use prefix-scoped names. The URL cannot distinguish them,
        // so send both names and let the server select the one it expects.
        let pairs = cookie_pairs(&auth_cookie_header("https://sb.zef.pub/test", "the.jwt"));
        assert!(
            pairs.contains(&("auth_sb_zef_pub_test".into(), "the.jwt".into())),
            "prefix-scoped name missing (classic single-space servers): {pairs:?}"
        );
        assert!(
            pairs.contains(&("auth_sb_zef_pub".into(), "the.jwt".into())),
            "host-wide name missing (multi-space servers): {pairs:?}"
        );
    }

    #[test]
    fn root_url_sends_exactly_one_cookie() {
        // At a root path both candidate names collapse to the same string;
        // emitting it twice would be pure noise in the header.
        let header = auth_cookie_header("https://sb.zef.pub/", "j");
        assert_eq!(cookie_pairs(&header).len(), 1, "{header}");
        assert_eq!(header, "auth_sb_zef_pub=j");
    }

    #[test]
    fn cookie_name_includes_url_prefix() {
        // A prefix-based space must scope the cookie to its prefix, matching the
        // server's `auth_{host}{prefix}`. Deriving from the host alone 401s.
        assert_eq!(
            cookie_name("https://sb.zef.pub/silverspace-manual"),
            "auth_sb_zef_pub_silverspace_manual"
        );
        assert_eq!(
            cookie_name("https://h.example.com/a/b"),
            "auth_h_example_com_a_b"
        );
    }

    #[test]
    fn cookie_name_ignores_trailing_slash() {
        assert_eq!(
            cookie_name("https://sb.zef.pub/silverspace-manual/"),
            cookie_name("https://sb.zef.pub/silverspace-manual")
        );
    }

    #[test]
    fn cookie_name_without_prefix_is_legacy_host_only() {
        assert_eq!(cookie_name("https://sb.zef.pub/"), "auth_sb_zef_pub");
        assert_eq!(cookie_name("https://sb.zef.pub"), "auth_sb_zef_pub");
    }

    #[test]
    fn cookie_name_includes_non_default_port() {
        assert_eq!(cookie_name("http://localhost:3000/"), "auth_localhost_3000");
        assert_eq!(
            cookie_name("http://localhost:3000/work"),
            "auth_localhost_3000_work"
        );
    }

    #[test]
    fn cookie_header_carries_jwt_value() {
        // Both candidate names carry the same JWT; see
        // `prefixed_url_also_sends_the_host_wide_cookie` for why both are sent.
        assert_eq!(
            auth_cookie_header("https://sb.zef.pub/space", "the.jwt.value"),
            "auth_sb_zef_pub_space=the.jwt.value; auth_sb_zef_pub=the.jwt.value"
        );
    }
}

#[cfg(test)]
mod auth_credential_tests {
    use super::*;

    #[test]
    fn auth_credential_header_bearer_and_cookie() {
        let (name, value) = AuthCredential::Bearer("t0k".into()).header();
        assert_eq!(name, reqwest::header::AUTHORIZATION);
        assert_eq!(value, "Bearer t0k");
        let (name, value) = AuthCredential::Cookie("sb_auth=jwt".into()).header();
        assert_eq!(name, reqwest::header::COOKIE);
        assert_eq!(value, "sb_auth=jwt");
    }
}
