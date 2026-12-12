//! The OAuth authorization surface for the MCP endpoint (`/.mcp`): resource
//! and issuer URLs, redirect rules, authorization codes and audience-bound
//! tokens. Separate from the legacy per-space `/.auth/*` flow, whose tokens
//! space endpoints accept; MCP tokens are accepted only at `/.mcp`.

pub mod cimd;
pub mod client_auth;
pub mod clients;
pub mod consent;
pub mod grants;
pub mod net;
pub mod redirect;
pub mod resource;
pub mod tokens;

pub use redirect::{is_loopback_redirect, redirect_allowed};
pub use resource::{
    authorization_server_metadata, canonical_mcp_url, canonical_origin, normalize_authority,
    protected_resource_metadata, resource_metadata_url,
};
pub use tokens::{
    McpAccessClaims, McpCodeGrant, McpRefreshClaims, ACCESS_TTL_SECS, REFRESH_TTL_SECS, SCOPE,
};

use std::collections::HashMap;
use std::sync::Arc;

use axum::http::HeaderMap;

use crate::auth::oauth::CodeStore;
use crate::auth::Authenticator;
use cimd::CimdFetcher;
use clients::ClientRegistry;
use consent::ConsentApprover;
use grants::{GrantAccess, GrantSpace, GrantStore};

/// A space the user can grant to an MCP app: one they can open and read now,
/// with `writable` when they can change it too. `shared` means someone else
/// (another account or the public) can write to it, so its pages may carry
/// instructions the user did not write.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GrantableSpace {
    pub id: String,
    pub name: String,
    pub shared: bool,
    pub writable: bool,
}

/// What a user may put in a grant now: each space they can open, and whether
/// they can write to it. Consent and the code exchange both measure the
/// requested spaces against it.
pub struct Grantable(HashMap<String, bool>);

impl Grantable {
    pub fn for_user(accounts: &dyn McpAccountHost, username: &str) -> Self {
        Self::from_writable(
            accounts
                .grantable_spaces(username)
                .into_iter()
                .map(|space| (space.id, space.writable)),
        )
    }

    /// From each grantable space's id and whether the person can write it.
    pub fn from_writable(spaces: impl IntoIterator<Item = (String, bool)>) -> Self {
        Self(spaces.into_iter().collect())
    }

    /// `requested` as the person chose it, refused when it names a space
    /// they can't open or asks write access where they can't write. A space
    /// named twice keeps its first choice.
    pub fn check(&self, requested: Vec<GrantSpace>) -> Result<Vec<GrantSpace>, &'static str> {
        for space in &requested {
            match self.0.get(&space.id) {
                None => return Err("a chosen space is not one you can open"),
                Some(false) if space.access == GrantAccess::Write => {
                    return Err("a chosen space is not one you can change")
                }
                Some(_) => {}
            }
        }
        Ok(dedup(requested))
    }

    /// `requested` cut to what the person may still grant: spaces they can
    /// no longer open dropped, and write lowered to read where they can no
    /// longer write.
    pub fn clamp(&self, requested: Vec<GrantSpace>) -> Vec<GrantSpace> {
        let kept = requested.into_iter().filter_map(|space| {
            let writable = *self.0.get(&space.id)?;
            Some(GrantSpace {
                access: if writable {
                    space.access
                } else {
                    GrantAccess::Read
                },
                id: space.id,
            })
        });
        dedup(kept.collect())
    }
}

fn dedup(spaces: Vec<GrantSpace>) -> Vec<GrantSpace> {
    let mut kept: Vec<GrantSpace> = Vec::new();
    for space in spaces {
        if !kept.iter().any(|k| k.id == space.id) {
            kept.push(space);
        }
    }
    kept
}

/// The accounts behind the authorization server: who is signed in, what they
/// may grant, and whether a grant made earlier still stands.
pub trait McpAccountHost: Send + Sync {
    fn signed_in_user(&self, headers: &HeaderMap) -> Option<String>;
    fn grantable_spaces(&self, username: &str) -> Vec<GrantableSpace>;
    fn credential_version(&self, username: &str) -> Option<String>;
    fn session_is_current(&self, username: &str, version: Option<&str>) -> bool;
    fn login_url(&self, return_to: &str) -> String;
    fn server_name(&self) -> String;
    /// The name `username`'s changes show under: their full name when they
    /// have one, as `EventOrigin::by_actor` picks it.
    fn display_name(&self, username: &str) -> String {
        username.to_string()
    }
    /// The configured public URL; when set it names the resource and issuer
    /// instead of the request's `Host`.
    fn primary_url(&self) -> Option<String> {
        None
    }
}

pub struct McpOAuthState {
    pub authenticator: Arc<Authenticator>,
    pub accounts: Arc<dyn McpAccountHost>,
    pub clients: Arc<ClientRegistry>,
    pub cimd: Arc<CimdFetcher>,
    pub grants: Arc<GrantStore>,
    pub codes: CodeStore<McpCodeGrant>,
    pub consent: Arc<dyn ConsentApprover>,
    pub now: Arc<dyn Fn() -> u64 + Send + Sync>,
}

/// The wall clock in seconds, the default for [`McpOAuthState::now`].
pub fn wall_clock() -> Arc<dyn Fn() -> u64 + Send + Sync> {
    Arc::new(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
    })
}
