use crate::auth::browser_sessions::IssueError;
use crate::auth::BrowserSessions;
use std::path::Path;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use jsonwebtoken::{decode, encode, Algorithm, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};

/// Claims carried in a session JWT.
#[derive(Debug, Serialize, Deserialize)]
pub struct Claims {
    pub username: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_use: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space: Option<String>,
    /// Present only on audience-bound (MCP) tokens, which no space surface accepts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aud: Option<serde_json::Value>,
    /// Expiry, Unix seconds (validated automatically).
    pub exp: usize,
}

/// A browser JWT reissued by [`Authenticator::renew_browser_jwt`], with the
/// cookie lifetime to send it with (`None` for shared sessions).
pub struct RenewedSession {
    pub jwt: String,
    pub max_age_secs: Option<u64>,
}

/// Why a browser session could not be issued.
#[derive(Debug, thiserror::Error)]
pub enum SessionIssueError {
    /// The session store is full.
    #[error("browser session limit reached")]
    Limit,
    #[error(transparent)]
    Jwt(jsonwebtoken::errors::Error),
}

impl SessionIssueError {
    /// The message to show on a login page when the visitor can act on this
    /// failure, or `None` when the response should stay generic.
    pub fn user_message(&self) -> Option<&'static str> {
        match self {
            SessionIssueError::Limit => Some(crate::auth::login::SESSION_LIMIT_MESSAGE),
            SessionIssueError::Jwt(_) => None,
        }
    }
}

/// Issues and verifies HS256 session tokens with a persisted signing secret.
pub struct Authenticator {
    secret: Vec<u8>,
    browser_sessions: Option<Arc<BrowserSessions>>,
    /// Base64 of 16 random bytes; stable across auth-config changes. Handed to
    /// the login page so the browser can derive a content-encryption key.
    salt: String,
    /// Hex SHA-256 of the auth config that produced this secret; used to detect
    /// config changes.
    #[allow(dead_code)]
    pub(crate) config_hash: String,
}

/// Persisted signing secret, configuration stamp, and encryption salt.
#[derive(serde::Serialize, serde::Deserialize)]
struct AuthFile {
    /// Base64 of the raw HS256 secret bytes.
    secret: String,
    /// Hex SHA-256 of the auth config that generated `secret`.
    config_hash: String,
    /// Base64 of 16 random bytes; stable across config changes.
    #[serde(default)]
    salt: String,
}

/// Signing-secret file that single-space servers kept in their space folder.
/// The migration reads its salt from there; `load_or_init` still uses it.
pub const AUTH_FILE_NAME: &str = ".silverbullet.auth.json";

/// Server-wide signing secret and client-encryption salt for account-managed
/// multi-space mode. It lives in the server data root rather than a space.
pub const MULTI_AUTH_FILE_NAME: &str = ".silverbullet.session.json";

impl Authenticator {
    /// Construct from raw secret bytes with an empty salt (test/legacy helper).
    pub fn from_secret_bytes(secret: Vec<u8>, config_hash: String) -> Self {
        Self::from_parts(secret, String::new(), config_hash)
    }

    /// Construct from secret + base64 salt + config hash.
    pub fn from_parts(secret: Vec<u8>, salt: String, config_hash: String) -> Self {
        Self {
            secret,
            browser_sessions: None,
            salt,
            config_hash,
        }
    }

    /// A fresh random secret and salt, written nowhere, with in-memory browser
    /// sessions: every session ends when the process does.
    pub fn in_memory() -> Self {
        Self::from_parts(
            random_bytes(32),
            base64::engine::general_purpose::STANDARD.encode(random_bytes(16)),
            String::new(),
        )
        .with_browser_sessions(Arc::new(BrowserSessions::in_memory()))
    }

    pub fn with_browser_sessions(mut self, sessions: Arc<BrowserSessions>) -> Self {
        self.browser_sessions = Some(sessions);
        self
    }

    pub fn browser_sessions(&self) -> Option<&Arc<BrowserSessions>> {
        self.browser_sessions.as_ref()
    }

    pub fn verify_browser_jwt(&self, token: &str) -> Result<Claims, jsonwebtoken::errors::Error> {
        let claims = self.verify_jwt(token)?;
        if claims.token_use.is_some()
            || claims.space.is_some()
            || (self.browser_sessions.is_some() && claims.session_id.is_none())
        {
            return Err(jsonwebtoken::errors::ErrorKind::InvalidToken.into());
        }
        Ok(claims)
    }

    /// Starts a browser session that slides by `idle_secs` and returns its
    /// first JWT. A `shared` session gets a cookie that ends with the browser
    /// and keeps nothing on the device.
    pub fn issue_browser_jwt(
        &self,
        username: &str,
        credential_version: Option<String>,
        provider: Option<&str>,
        idle_secs: u64,
        shared: bool,
    ) -> Result<String, SessionIssueError> {
        let Some(sessions) = &self.browser_sessions else {
            let exp = now_secs().saturating_add(idle_secs);
            return self
                .issue_jwt_with_version_and_exp(username, credential_version, exp as usize)
                .map_err(SessionIssueError::Jwt);
        };
        let id = sessions
            .issue(username, provider, idle_secs, shared)
            .map_err(|error| {
                tracing::error!("could not persist browser session: {error}");
                match error {
                    IssueError::Limit(_) => SessionIssueError::Limit,
                    IssueError::Io(_) => {
                        SessionIssueError::Jwt(jsonwebtoken::errors::ErrorKind::InvalidToken.into())
                    }
                }
            })?;
        self.issue_browser_jwt_for_session(username, credential_version, &id, u64::MAX)
            .map_err(SessionIssueError::Jwt)
    }

    /// A JWT for an existing browser session, expiring with the session but
    /// no later than `expiry_secs` from now.
    pub fn issue_browser_jwt_for_session(
        &self,
        username: &str,
        credential_version: Option<String>,
        session_id: &str,
        expiry_secs: u64,
    ) -> Result<String, jsonwebtoken::errors::Error> {
        let expires_at = self
            .browser_sessions
            .as_ref()
            .and_then(|sessions| sessions.info(session_id, username))
            .ok_or(jsonwebtoken::errors::ErrorKind::InvalidToken)?
            .expires_at;
        let claims = Claims {
            username: username.into(),
            credential_version,
            session_id: Some(session_id.into()),
            token_use: None,
            space: None,
            aud: None,
            exp: expires_at.min(now_secs().saturating_add(expiry_secs)) as usize,
        };
        encode(
            &Header::new(Algorithm::HS256),
            &claims,
            &EncodingKey::from_secret(&self.secret),
        )
    }

    /// Slides the browser session behind `token` and mints a JWT with the new
    /// expiry, keeping its username, credential version and session id.
    /// `None` when the token isn't a live browser session or no renewal is
    /// due yet.
    pub fn renew_browser_jwt(&self, token: &str, default_idle_secs: u64) -> Option<RenewedSession> {
        let claims = self.verify_browser_jwt(token).ok()?;
        let id = claims.session_id.as_deref()?;
        let sessions = self.browser_sessions.as_ref()?;
        let info = match sessions.renew(id, &claims.username, default_idle_secs) {
            Ok(Some(info)) => info,
            // Not due for the record, but this JWT may trail it: another
            // hostname holding the same session renewed it, or the renewal
            // cookie never arrived. Catch this JWT up without a store write.
            Ok(None) => {
                let info = sessions.info(id, &claims.username)?;
                let idle = if info.idle_secs == 0 {
                    default_idle_secs
                } else {
                    info.idle_secs
                };
                let lag = info.expires_at.saturating_sub(claims.exp as u64);
                if idle == 0 || lag < crate::auth::browser_sessions::renewal_interval(idle) {
                    return None;
                }
                info
            }
            Err(error) => {
                tracing::warn!("could not renew browser session: {error}");
                return None;
            }
        };
        let jwt = self
            .issue_browser_jwt_for_session(
                &claims.username,
                claims.credential_version,
                id,
                u64::MAX,
            )
            .ok()?;
        Some(RenewedSession {
            jwt,
            max_age_secs: (!info.shared).then(|| info.expires_at.saturating_sub(now_secs())),
        })
    }

    /// How long the cookie carrying this browser JWT should live: `None` (a
    /// cookie that ends with the browser) for shared sessions, else until the
    /// JWT expires.
    pub fn browser_cookie_max_age(&self, claims: &Claims) -> Option<u64> {
        (!self.is_shared_session(claims)).then(|| (claims.exp as u64).saturating_sub(now_secs()))
    }

    /// Whether these claims belong to a session started with "Shared
    /// computer". Tokens without a browser session never are.
    pub fn is_shared_session(&self, claims: &Claims) -> bool {
        let (Some(id), Some(sessions)) = (&claims.session_id, &self.browser_sessions) else {
            return false;
        };
        sessions
            .info(id, &claims.username)
            .is_some_and(|info| info.shared)
    }

    pub fn revoke_browser_jwt(&self, token: &str) -> std::io::Result<()> {
        let Some(sessions) = &self.browser_sessions else {
            return Ok(());
        };
        let Ok(claims) = decode::<Claims>(
            token,
            &DecodingKey::from_secret(&self.secret),
            &Validation::new(Algorithm::HS256),
        ) else {
            return Ok(());
        };
        if claims.claims.token_use.is_none() && claims.claims.space.is_none() {
            if let Some(id) = claims.claims.session_id {
                sessions.revoke(&id)?;
            }
        }
        Ok(())
    }

    /// The server-wide HS256 keys, for token kinds that decode their own
    /// claims (MCP OAuth) instead of going through `verify_jwt`.
    pub(crate) fn hs256_keys(&self) -> (EncodingKey, DecodingKey) {
        (
            EncodingKey::from_secret(&self.secret),
            DecodingKey::from_secret(&self.secret),
        )
    }

    /// The base64 encryption salt handed to the login page.
    pub fn salt(&self) -> &str {
        &self.salt
    }

    /// Issue a token for `username` expiring `expiry_secs` from now.
    pub fn issue_jwt(
        &self,
        username: &str,
        expiry_secs: u64,
    ) -> Result<String, jsonwebtoken::errors::Error> {
        let exp = now_secs().saturating_add(expiry_secs) as usize;
        self.issue_jwt_with_exp(username, exp)
    }

    /// Issue a token with an explicit absolute `exp` (Unix seconds). Exposed for
    /// deterministic tests.
    pub fn issue_jwt_with_exp(
        &self,
        username: &str,
        exp: usize,
    ) -> Result<String, jsonwebtoken::errors::Error> {
        self.issue_jwt_with_version_and_exp(username, None, exp)
    }

    /// Issue an account-managed token whose credential version can be checked
    /// against the live user store on every request.
    pub fn issue_jwt_with_version(
        &self,
        username: &str,
        credential_version: String,
        expiry_secs: u64,
    ) -> Result<String, jsonwebtoken::errors::Error> {
        let exp = now_secs().saturating_add(expiry_secs) as usize;
        self.issue_jwt_with_version_and_exp(username, Some(credential_version), exp)
    }

    fn issue_jwt_with_version_and_exp(
        &self,
        username: &str,
        credential_version: Option<String>,
        exp: usize,
    ) -> Result<String, jsonwebtoken::errors::Error> {
        let claims = Claims {
            username: username.to_string(),
            session_id: None,
            credential_version,
            token_use: None,
            space: None,
            aud: None,
            exp,
        };
        encode(
            &Header::new(Algorithm::HS256),
            &claims,
            &EncodingKey::from_secret(&self.secret),
        )
    }

    pub fn issue_token(
        &self,
        username: &str,
        credential_version: Option<String>,
        token_use: Option<&str>,
        space: Option<&str>,
        expiry_secs: u64,
    ) -> Result<String, jsonwebtoken::errors::Error> {
        let claims = Claims {
            username: username.to_string(),
            session_id: None,
            credential_version,
            token_use: token_use.map(str::to_string),
            space: space.map(str::to_string),
            aud: None,
            exp: now_secs().saturating_add(expiry_secs) as usize,
        };
        encode(
            &Header::new(Algorithm::HS256),
            &claims,
            &EncodingKey::from_secret(&self.secret),
        )
    }

    /// The secret goes last: `SHA256(secret || message)` is the secret-prefix
    /// MAC construction and admits length extension.
    pub fn csrf_token(&self, binding: &str) -> String {
        use sha2::{Digest, Sha256};
        let mut h = Sha256::new();
        h.update(binding.as_bytes());
        h.update([0]);
        h.update(&self.secret);
        h.finalize().iter().map(|b| format!("{b:02x}")).collect()
    }

    /// Verify a token's signature and expiry, returning its claims.
    ///
    /// Validation uses the library defaults: signature is verified, `exp` is
    /// required and enforced (with the default ±60s clock-skew leeway), and the
    /// algorithm is pinned to HS256 (so `alg=none` / algorithm-confusion tokens
    /// are rejected).
    pub fn verify_jwt(&self, token: &str) -> Result<Claims, jsonwebtoken::errors::Error> {
        let data = decode::<Claims>(
            token,
            &DecodingKey::from_secret(&self.secret),
            &Validation::new(Algorithm::HS256),
        )?;
        if data.claims.aud.is_some()
            || data
                .claims
                .token_use
                .as_deref()
                .is_some_and(|u| u.starts_with("mcp_"))
        {
            return Err(jsonwebtoken::errors::ErrorKind::InvalidToken.into());
        }
        if let Some(id) = &data.claims.session_id {
            if !self
                .browser_sessions
                .as_ref()
                .is_some_and(|sessions| sessions.is_active(id, &data.claims.username))
            {
                return Err(jsonwebtoken::errors::ErrorKind::InvalidToken.into());
            }
        }
        Ok(data.claims)
    }

    /// Load the signing secret from `<space_dir>/.silverbullet.auth.json`,
    /// deriving the security stamp from `config.security_hash()`.
    /// See [`Self::load_or_init_with_stamp`] for details.
    pub fn load_or_init(
        space_dir: &Path,
        config: &crate::auth::config::AuthConfig,
    ) -> std::io::Result<Self> {
        Self::load_or_init_with_stamp(space_dir, &config.security_hash())
    }

    /// Load the signing secret from `<space_dir>/.silverbullet.auth.json`,
    /// generating (and persisting) a fresh one when the file is absent or when
    /// the stored security stamp no longer matches `stamp` (which invalidates all
    /// previously-issued tokens). The salt is always read from the existing file
    /// and only regenerated when it is absent — ensuring it survives security
    /// stamp changes. If the file cannot be written (e.g. a read-only space) a fresh
    /// ephemeral secret is used and a warning is logged — sessions then do not
    /// survive a restart.
    ///
    /// Parameterized directly over the security stamp instead of deriving it from
    /// an `AuthConfig`. Lets multi-user (`users.json`-backed) deployments invalidate
    /// sessions on their own stamp (e.g. a hash of the user store) without needing an
    /// `AuthConfig` to exist.
    pub fn load_or_init_with_stamp(space_dir: &Path, stamp: &str) -> std::io::Result<Self> {
        Self::load_or_init_with_stamp_named(space_dir, stamp, AUTH_FILE_NAME)
    }

    /// Like [`Self::load_or_init_with_stamp`] but with an explicit secret file
    /// name under `space_dir`. Account-managed mode uses this to keep its
    /// server-wide session material distinct from a single-space authenticator.
    pub fn load_or_init_with_stamp_named(
        space_dir: &Path,
        stamp: &str,
        file_name: &str,
    ) -> std::io::Result<Self> {
        let path = space_dir.join(file_name);
        let want_hash = stamp.to_string();

        let existing: Option<AuthFile> = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<AuthFile>(&bytes).ok());

        let secret = existing
            .as_ref()
            .filter(|f| f.config_hash == want_hash)
            .and_then(|f| {
                base64::engine::general_purpose::STANDARD
                    .decode(&f.secret)
                    .ok()
            });
        let (secret, secret_fresh) = match secret {
            Some(s) => (s, false),
            None => {
                if existing.is_some() {
                    tracing::info!(
                        "auth config changed or file unreadable; regenerating signing secret"
                    );
                }
                (random_bytes(32), true)
            }
        };

        let stored_salt = existing
            .as_ref()
            .map(|f| f.salt.clone())
            .filter(|s| !s.is_empty());
        let (salt, salt_fresh) = match stored_salt {
            Some(s) => (s, false),
            None => (
                base64::engine::general_purpose::STANDARD.encode(random_bytes(16)),
                true,
            ),
        };

        let auth = Self::from_parts(secret.clone(), salt.clone(), want_hash.clone());

        if existing.is_none() || secret_fresh || salt_fresh {
            let file = AuthFile {
                secret: base64::engine::general_purpose::STANDARD.encode(&secret),
                config_hash: want_hash,
                salt,
            };
            match serde_json::to_vec_pretty(&file)
                .map_err(std::io::Error::other)
                .and_then(|b| write_private(&path, &b))
            {
                Ok(()) => {}
                Err(e) => {
                    tracing::warn!("could not persist {file_name}: {e}; using an ephemeral secret")
                }
            }
        }
        Ok(auth)
    }
}

/// The client-encryption salt stored in `<dir>/<file_name>`: `None` when the
/// file is absent or holds no salt, an error when it can't be read or parsed.
pub fn read_salt(dir: &Path, file_name: &str) -> std::io::Result<Option<String>> {
    let bytes = match std::fs::read(dir.join(file_name)) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let file: AuthFile = serde_json::from_slice(&bytes).map_err(std::io::Error::other)?;
    Ok(Some(file.salt).filter(|salt| !salt.is_empty()))
}

/// Writes `<dir>/<file_name>` holding only `salt`, atomically and durably. The empty
/// secret and stamp make the next `load_or_init_with_stamp_named` generate a
/// signing secret while keeping the salt.
pub fn seed_salt(dir: &Path, file_name: &str, salt: &str) -> std::io::Result<()> {
    let file = AuthFile {
        secret: String::new(),
        config_hash: String::new(),
        salt: salt.to_string(),
    };
    let bytes = serde_json::to_vec_pretty(&file).map_err(std::io::Error::other)?;
    let path = dir.join(file_name);
    let tmp = dir.join(format!("{file_name}.tmp"));
    write_private(&tmp, &bytes)?;
    std::fs::rename(&tmp, &path)?;
    #[cfg(unix)]
    std::fs::File::open(dir)?.sync_all()?;
    Ok(())
}

/// Write `bytes` to `path` with owner-only permissions (`0600` on Unix), so the
/// persisted signing secret is not readable by other local users. New files are
/// created `0600` directly; a pre-existing file has its mode tightened before
/// the secret is written, leaving no window where it is world-readable.
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)?;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
        f.write_all(bytes)?;
        f.sync_all()
    }
    #[cfg(not(unix))]
    {
        use std::io::Write;
        let mut f = std::fs::File::create(path)?;
        f.write_all(bytes)?;
        f.sync_all()
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn random_bytes(n: usize) -> Vec<u8> {
    let mut buf = vec![0u8; n];
    getrandom::fill(&mut buf).expect("OS RNG must be available");
    buf
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::config::AuthConfig;
    use tempfile::tempdir;

    fn fresh() -> Authenticator {
        Authenticator::from_secret_bytes(vec![7u8; 32], "hash-abc".into())
    }

    fn cfg(token: &str) -> AuthConfig {
        AuthConfig::try_parse(Some("u:p"), Some(token), None, None, None)
            .unwrap()
            .unwrap()
    }

    #[test]
    fn issued_token_verifies_and_round_trips_username() {
        let a = fresh();
        let token = a.issue_jwt("alice", 3600).unwrap();
        let claims = a.verify_jwt(&token).unwrap();
        assert_eq!(claims.username, "alice");
        assert!(claims.credential_version.is_none());
    }

    #[test]
    fn account_token_round_trips_credential_version() {
        let a = fresh();
        let token = a
            .issue_jwt_with_version("alice", "version-1".into(), 3600)
            .unwrap();
        let claims = a.verify_jwt(&token).unwrap();
        assert_eq!(claims.username, "alice");
        assert_eq!(claims.credential_version.as_deref(), Some("version-1"));
    }

    #[test]
    fn expired_token_is_rejected() {
        let a = fresh();
        let token = a.issue_jwt_with_exp("bob", 1_000).unwrap();
        assert!(a.verify_jwt(&token).is_err());
    }

    #[test]
    fn token_signed_with_other_secret_is_rejected() {
        let a = fresh();
        let other = Authenticator::from_secret_bytes(vec![9u8; 32], "hash-xyz".into());
        let token = other.issue_jwt("eve", 3600).unwrap();
        assert!(a.verify_jwt(&token).is_err());
    }

    #[test]
    fn tampered_token_is_rejected() {
        let a = fresh();
        let mut token = a.issue_jwt("alice", 3600).unwrap();
        token.push('x');
        assert!(a.verify_jwt(&token).is_err());
    }

    #[test]
    fn secret_persists_across_reloads() {
        let dir = tempdir().unwrap();
        let c = cfg("t1");
        let a1 = Authenticator::load_or_init(dir.path(), &c).unwrap();
        let token = a1.issue_jwt("alice", 3600).unwrap();
        let a2 = Authenticator::load_or_init(dir.path(), &c).unwrap();
        assert_eq!(a2.verify_jwt(&token).unwrap().username, "alice");
    }

    #[test]
    fn changing_config_invalidates_tokens() {
        let dir = tempdir().unwrap();
        let a1 = Authenticator::load_or_init(dir.path(), &cfg("t1")).unwrap();
        let token = a1.issue_jwt("alice", 3600).unwrap();
        let a2 = Authenticator::load_or_init(dir.path(), &cfg("t2")).unwrap();
        assert!(a2.verify_jwt(&token).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn auth_file_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir().unwrap();
        Authenticator::load_or_init(dir.path(), &cfg("t1")).unwrap();
        let meta = std::fs::metadata(dir.path().join(AUTH_FILE_NAME)).unwrap();
        assert_eq!(
            meta.permissions().mode() & 0o777,
            0o600,
            "the persisted signing secret must not be world-readable"
        );
    }

    #[test]
    fn salt_is_present_and_stable_across_reloads() {
        let dir = tempdir().unwrap();
        let c = cfg("t1");
        let a1 = Authenticator::load_or_init(dir.path(), &c).unwrap();
        let salt1 = a1.salt().to_string();
        assert!(!salt1.is_empty(), "a fresh authenticator must have a salt");
        let raw = base64::engine::general_purpose::STANDARD
            .decode(&salt1)
            .unwrap();
        assert_eq!(raw.len(), 16);
        let a2 = Authenticator::load_or_init(dir.path(), &c).unwrap();
        assert_eq!(a2.salt(), salt1);
    }

    #[test]
    fn salt_survives_a_config_change_even_though_secret_rotates() {
        let dir = tempdir().unwrap();
        let a1 = Authenticator::load_or_init(dir.path(), &cfg("t1")).unwrap();
        let token = a1.issue_jwt("alice", 3600).unwrap();
        let salt1 = a1.salt().to_string();
        let a2 = Authenticator::load_or_init(dir.path(), &cfg("t2")).unwrap();
        assert!(a2.verify_jwt(&token).is_err(), "secret must rotate");
        assert_eq!(a2.salt(), salt1, "salt must be stable");
    }

    #[test]
    fn stamp_based_init_regenerates_on_stamp_change() {
        let dir = tempdir().unwrap();
        let a1 = Authenticator::load_or_init_with_stamp(dir.path(), "stamp1").unwrap();
        let jwt = a1.issue_jwt("u", 3600).unwrap();
        let a2 = Authenticator::load_or_init_with_stamp(dir.path(), "stamp1").unwrap();
        assert!(a2.verify_jwt(&jwt).is_ok());
        let a3 = Authenticator::load_or_init_with_stamp(dir.path(), "stamp2").unwrap();
        assert!(a3.verify_jwt(&jwt).is_err());
        assert_eq!(a2.salt(), a3.salt());
    }

    fn raw_token(a: &Authenticator, claims: serde_json::Value) -> String {
        let (encoding, _) = a.hs256_keys();
        encode(&Header::new(Algorithm::HS256), &claims, &encoding).unwrap()
    }

    #[test]
    fn verify_jwt_rejects_audience_bound_token_even_with_username() {
        let a = fresh();
        let exp = now_secs() + 600;
        let with_aud = raw_token(
            &a,
            serde_json::json!({
                "username": "alice",
                "exp": exp,
                "aud": "https://notes.example.test/.mcp",
            }),
        );
        assert!(a.verify_jwt(&with_aud).is_err());
        assert!(a.verify_browser_jwt(&with_aud).is_err());
        for token_use in ["mcp_access", "mcp_refresh"] {
            let token = raw_token(
                &a,
                serde_json::json!({"username": "alice", "exp": exp, "token_use": token_use}),
            );
            assert!(a.verify_jwt(&token).is_err(), "{token_use}");
            assert!(a.verify_browser_jwt(&token).is_err(), "{token_use}");
        }
    }

    #[test]
    fn a_token_use_claim_round_trips_and_defaults_to_none() {
        let a = Authenticator::from_secret_bytes(vec![7u8; 32], "h".into());
        let access = a.issue_token("alice", None, None, None, 60).unwrap();
        assert_eq!(a.verify_jwt(&access).unwrap().token_use, None);

        let refresh = a
            .issue_token("alice", None, Some("refresh"), None, 60)
            .unwrap();
        assert_eq!(
            a.verify_jwt(&refresh).unwrap().token_use.as_deref(),
            Some("refresh")
        );
    }

    #[test]
    fn csrf_token_is_stable_per_binding_and_varies_by_secret() {
        let a = Authenticator::from_secret_bytes(vec![7u8; 32], "h".into());
        let b = Authenticator::from_secret_bytes(vec![8u8; 32], "h".into());
        assert_eq!(a.csrf_token("session-value"), a.csrf_token("session-value"));
        assert_ne!(a.csrf_token("session-value"), a.csrf_token("other"));
        assert_ne!(a.csrf_token("session-value"), b.csrf_token("session-value"));
    }
    #[test]
    fn browser_sessions_revoke_shared_ids_without_invalidating_device_tokens() {
        let dir = tempdir().unwrap();
        let sessions = Arc::new(BrowserSessions::load(dir.path()).unwrap());
        let a = fresh().with_browser_sessions(sessions);
        let first = a
            .issue_browser_jwt("river", Some("epoch-1".into()), None, 3600, false)
            .unwrap();
        let other = a
            .issue_browser_jwt("river", Some("epoch-1".into()), None, 3600, false)
            .unwrap();
        let device = a
            .issue_token("river", Some("epoch-1".into()), None, Some("space-a"), 3600)
            .unwrap();
        assert!(a.verify_browser_jwt(&first).unwrap().session_id.is_some());
        a.revoke_browser_jwt(&first).unwrap();
        assert!(a.verify_jwt(&first).is_err());
        assert!(a.verify_browser_jwt(&other).is_ok());
        assert!(a.verify_jwt(&device).is_ok());
    }

    const DAY: u64 = 86_400;

    fn session_id(a: &Authenticator, token: &str) -> String {
        a.verify_browser_jwt(token).unwrap().session_id.unwrap()
    }

    #[test]
    fn renewal_reissues_a_jwt_whose_exp_moves_forward() {
        let a = Authenticator::in_memory();
        let first = a
            .issue_browser_jwt("river", Some("v1".into()), None, 30 * DAY, false)
            .unwrap();
        let id = session_id(&a, &first);
        // As if the session started two days ago: its JWT expires with it.
        a.browser_sessions()
            .unwrap()
            .backdate_for_test(&id, 2 * DAY);
        let old = a
            .issue_browser_jwt_for_session("river", Some("v1".into()), &id, u64::MAX)
            .unwrap();
        let old_claims = a.verify_browser_jwt(&old).unwrap();
        let renewed = a.renew_browser_jwt(&old, 30 * DAY).unwrap();
        let claims = a.verify_browser_jwt(&renewed.jwt).unwrap();
        assert!(claims.exp > old_claims.exp);
        assert_eq!(claims.session_id.as_deref(), Some(id.as_str()));
        assert_eq!(claims.credential_version.as_deref(), Some("v1"));
        assert_eq!(claims.username, "river");
        let max_age = renewed.max_age_secs.unwrap();
        assert!(max_age.abs_diff(30 * DAY) <= 2, "{max_age}");
    }

    /// Central handoff gives each hostname its own JWT for one session. A
    /// host whose JWT trails the record (another host renewed it, or the
    /// renewal cookie was lost) must catch up, not wait for the next
    /// store renewal.
    #[test]
    fn a_jwt_that_trails_its_session_is_refreshed_without_a_store_renewal() {
        let a = Authenticator::in_memory();
        let first = a
            .issue_browser_jwt("river", Some("v1".into()), None, 30 * DAY, false)
            .unwrap();
        let id = session_id(&a, &first);
        a.browser_sessions()
            .unwrap()
            .backdate_for_test(&id, 2 * DAY);
        let host_a = a
            .issue_browser_jwt_for_session("river", Some("v1".into()), &id, u64::MAX)
            .unwrap();
        let host_b = host_a.clone();
        let renewed = a.renew_browser_jwt(&host_a, 30 * DAY).unwrap();
        let caught_up = a.renew_browser_jwt(&host_b, 30 * DAY).unwrap();
        let fresh = a.verify_browser_jwt(&renewed.jwt).unwrap().exp;
        assert_eq!(a.verify_browser_jwt(&caught_up.jwt).unwrap().exp, fresh);
        assert!(caught_up.max_age_secs.is_some());
        // Now current: nothing more to do for either host.
        assert!(a.renew_browser_jwt(&renewed.jwt, 30 * DAY).is_none());
    }

    #[test]
    fn renewal_is_none_within_the_throttle_interval() {
        let a = Authenticator::in_memory();
        let token = a
            .issue_browser_jwt("river", None, None, 30 * DAY, false)
            .unwrap();
        assert!(a.renew_browser_jwt(&token, 30 * DAY).is_none());
    }

    #[test]
    fn shared_sessions_renew_without_max_age() {
        let a = Authenticator::in_memory();
        let token = a
            .issue_browser_jwt("river", None, None, 12 * 3600, true)
            .unwrap();
        let claims = a.verify_browser_jwt(&token).unwrap();
        assert!(a.is_shared_session(&claims));
        assert_eq!(a.browser_cookie_max_age(&claims), None);
        a.browser_sessions()
            .unwrap()
            .backdate_for_test(&session_id(&a, &token), 2 * 3600);
        let renewed = a.renew_browser_jwt(&token, 30 * DAY).unwrap();
        assert_eq!(renewed.max_age_secs, None);
    }

    #[test]
    fn ordinary_sessions_get_a_cookie_lifetime_and_are_not_shared() {
        let a = Authenticator::in_memory();
        let token = a
            .issue_browser_jwt("river", None, None, 30 * DAY, false)
            .unwrap();
        let claims = a.verify_browser_jwt(&token).unwrap();
        assert!(!a.is_shared_session(&claims));
        let max_age = a.browser_cookie_max_age(&claims).unwrap();
        assert!(max_age.abs_diff(30 * DAY) <= 2, "{max_age}");
    }

    #[test]
    fn renewal_rejects_device_and_mcp_tokens() {
        let a = Authenticator::in_memory();
        let device = a
            .issue_token("river", None, None, Some("space-a"), 3600)
            .unwrap();
        let mcp = a
            .issue_token("river", None, Some("mcp_access"), None, 3600)
            .unwrap();
        assert!(a.renew_browser_jwt(&device, 30 * DAY).is_none());
        assert!(a.renew_browser_jwt(&mcp, 30 * DAY).is_none());
        let device_claims = a.verify_jwt(&device).unwrap();
        assert!(!a.is_shared_session(&device_claims));
    }

    #[test]
    fn in_memory_authenticators_each_get_their_own_random_secret_and_salt() {
        let a = Authenticator::in_memory();
        let b = Authenticator::in_memory();
        let token = a
            .issue_browser_jwt("river", None, None, 3600, false)
            .unwrap();
        assert!(a.verify_browser_jwt(&token).is_ok());
        assert!(b.verify_jwt(&token).is_err());
        assert!(!a.salt().is_empty());
        assert_ne!(a.salt(), b.salt());
    }

    #[test]
    fn browser_sessions_require_ids_only_for_account_managed_cookies() {
        let dir = tempdir().unwrap();
        let legacy = fresh();
        let token = legacy.issue_jwt("river", 3600).unwrap();
        assert!(legacy.verify_browser_jwt(&token).is_ok());
        let managed =
            fresh().with_browser_sessions(Arc::new(BrowserSessions::load(dir.path()).unwrap()));
        assert!(managed.verify_browser_jwt(&token).is_err());
        assert!(managed.verify_jwt(&token).is_ok());
    }
}
