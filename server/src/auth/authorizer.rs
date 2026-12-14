use axum::http::{HeaderMap, Method};

use crate::auth::access::AccessLevel;

/// The information an authorizer may inspect about an incoming request.
pub struct AuthContext<'a> {
    pub method: &'a Method,
    pub path: &'a str,
    pub query: Option<&'a str>,
    pub headers: &'a HeaderMap,
}

/// The verified result of an authorization attempt. `grant` is set only by
/// authorizers that carry their own authority, such as a headless or API token,
/// where there is no username for a policy to grade. `None` means "ask the
/// policy".
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AuthOutcome {
    pub username: Option<String>,
    pub credential_version: Option<String>,
    pub grant: Option<AccessLevel>,
    /// Signed in with "Shared computer" through a browser cookie: the client
    /// must keep nothing on the device.
    pub shared_session: bool,
}

impl AuthOutcome {
    pub fn user(username: String) -> Self {
        Self {
            username: Some(username),
            credential_version: None,
            grant: None,
            shared_session: false,
        }
    }

    pub fn with_version(mut self, version: Option<String>) -> Self {
        self.credential_version = version;
        self
    }

    pub fn with_shared_session(mut self, shared: bool) -> Self {
        self.shared_session = shared;
        self
    }

    pub fn anonymous() -> Self {
        Self::default()
    }

    pub fn trusted() -> Self {
        Self {
            username: None,
            credential_version: None,
            grant: Some(AccessLevel::Write),
            shared_session: false,
        }
    }
}

/// A host forwarding a request in-process vouches for `username`: the
/// receiving space grades it with its own policy, like a signed-in user. Only
/// this crate can build one, so no other extension on a request can stand in
/// for the authorizer.
#[derive(Debug, Clone)]
pub(crate) struct Forwarded(AuthOutcome);

impl Forwarded {
    pub(crate) fn new(username: Option<String>) -> Self {
        Self(AuthOutcome {
            username,
            ..AuthOutcome::default()
        })
    }

    /// The server reading its own space for a runtime's index: no person,
    /// and never more than Read whatever the space's policy says.
    pub(crate) fn internal_read() -> Self {
        Self(AuthOutcome {
            grant: Some(AccessLevel::Read),
            ..AuthOutcome::default()
        })
    }

    pub(crate) fn outcome(&self) -> AuthOutcome {
        self.0.clone()
    }
}

/// Only headers the `/.fs`, `/.runtime` and `/.search` handlers read, the
/// only ones an in-process forward (MCP, a runtime's fetch) passes on.
/// Anything else (Cookie, Authorization, X-Forwarded-*) could replace the
/// forwarder's identity or origin.
pub const FORWARDED_HEADERS: &[&str] = &[
    "content-type",
    "accept",
    "if-match",
    "if-none-match",
    "if-modified-since",
    "if-range",
    "range",
    "x-timeout",
    "x-client-id",
    "x-source",
    "x-get-meta",
    "x-await-index",
];

pub trait RequestAuthorizer: Send + Sync {
    fn authorize(&self, ctx: &AuthContext) -> Option<AuthOutcome>;

    /// Convenience for call sites that only need pass/fail, not the verified
    /// identity.
    fn is_authorized(&self, ctx: &AuthContext) -> bool {
        self.authorize(ctx).is_some()
    }
}

/// Set in-process by an MCP host forwarding a tool call to a space. Request
/// extensions never come off the network, and this one can only lower
/// access and add a label, so any code that can build a request may set it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct McpOrigin {
    /// Shown with the person's name on changes the call makes.
    pub agent: Option<String>,
    /// The most the call may do, whatever the person's own level.
    pub level_cap: Option<AccessLevel>,
}

#[derive(Debug, Clone, Default)]
pub struct Actor {
    pub username: Option<String>,
    pub credential_version: Option<String>,
    pub full_name: Option<String>,
    pub email: Option<String>,
    pub level: AccessLevel,
    /// The MCP app acting for the person, when it asked to be shown.
    pub agent: Option<String>,
}
