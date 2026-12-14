//! Whether this server can serve the Lua Runtime API at all, and if not, why.

use serde::Serialize;

/// Resolved once at server startup and never re-checked. That is deliberate,
/// not a shortcut: the runtime factory captures the same decision for the
/// process lifetime, so a browser installed after boot changes nothing until
/// the server restarts — reporting a fresher answer than the factory can
/// honor would be a lie.
///
/// Serialized internally tagged, so the wire form is `{"status": "no_chrome"}`
/// and `{"status": "failed", "message": "..."}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum RuntimeAvailability {
    /// A browser was found (or configured) and the pool was built.
    Available,
    /// No Chrome or Chromium found, and none configured.
    NoChrome,
    /// A browser was found, but the pool could not be created.
    Failed { message: String },
}

/// Whether the Chrome runtime's browsers run inside Chrome's own sandbox.
/// Decided by the first browser launch, or up front by
/// `runtime.chromeNoSandbox` in `server.json`.
///
/// Serialized like `RuntimeAvailability`: `{"status": "sandboxed"}` and
/// `{"status": "unsandboxed", "reason": "..."}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ChromeSandbox {
    Sandboxed,
    Unsandboxed { reason: String },
}

/// Reads the Chrome sandbox as it stands: `None` until it is known.
pub type ChromeSandboxStatus = std::sync::Arc<dyn Fn() -> Option<ChromeSandbox> + Send + Sync>;
