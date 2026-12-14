//! The Lua runtime seam: a `RuntimeBackend` (consumed by the router), built
//! from a per-backend `ClientTransport` via the shared `ClientRuntime`. This
//! crate ships the seam and a fake transport for tests; real transports
//! (headless Chrome, the App's webview) live elsewhere.

pub mod access;
pub mod availability;
pub mod backend;
pub mod client;
pub mod fullpage;
pub mod logs;
pub mod management;
pub mod provider;
pub mod transport;

pub use access::RuntimeDoor;
pub use availability::{ChromeSandbox, ChromeSandboxStatus, RuntimeAvailability};
pub use backend::{RuntimeBackend, RuntimeError};
pub use client::{build_global_call_js, ClientRuntime};
pub use logs::{LogBuffer, LogEntry};
pub use management::{RuntimeInstance, RuntimeSnapshot};
pub use provider::{
    RuntimeHttpRequest, RuntimeHttpResponse, RuntimeProvider, RuntimeSpace, SpaceForwarder,
    RUNTIME_PROVIDER_DIR,
};
pub use transport::{CaptureRect, ClientTransport};

pub mod scoped;
