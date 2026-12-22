use std::sync::{Arc, RwLock};

use silverbullet_server_common::{BootConfig, SpacePrimitives};

use crate::auth::RequestAuthorizer;
use crate::metrics::Metrics;
use crate::runtime::RuntimeBackend;
use crate::shell::ShellConfig;

/// The version string reported at `/.ping` (`X-Server-Version`). Normally
/// `Static`. The standalone binary uses `Dynamic` in debug builds so the
/// reported version follows a live-rebuilt client bundle (served from disk)
/// without a server restart.
pub enum ServerVersion {
    Static(String),
    Dynamic(Box<dyn Fn() -> String + Send + Sync>),
}

impl ServerVersion {
    /// The current version string.
    pub fn get(&self) -> String {
        match self {
            ServerVersion::Static(v) => v.clone(),
            ServerVersion::Dynamic(f) => f(),
        }
    }
}

impl From<String> for ServerVersion {
    fn from(v: String) -> Self {
        ServerVersion::Static(v)
    }
}

impl From<&str> for ServerVersion {
    fn from(v: &str) -> Self {
        ServerVersion::Static(v.to_string())
    }
}

/// The hostname scope's space roots (`/work`, `/private`), published live
/// to each space's handle and reported at `/.config`.
///
/// A space bound at `/` registers its service worker at scope `/`, so the
/// browser hands it every sibling space's requests too. Without this list the
/// worker cannot tell `/private/` (a sibling's root) from a page of its own,
/// and answers it from its own cached app shell whenever it believes it is
/// offline. Live rather than a snapshot in each space's `BootConfig` because
/// unchanged instances are reused across config changes: a space created
/// after boot must still appear here.
#[derive(Default, Clone)]
pub struct SpacePrefixes(Arc<RwLock<Vec<String>>>);

impl SpacePrefixes {
    pub fn current(&self) -> Vec<String> {
        self.0.read().expect("prefix lock poisoned").clone()
    }

    pub fn set(&self, prefixes: Vec<String>) {
        *self.0.write().expect("prefix lock poisoned") = prefixes;
    }
}

/// Shared state for the HTTP server. Holds what the file/config/bundle
/// endpoints need; further capabilities (auth, runtime evaluation) attach
/// additional state as they are introduced.
pub struct ServerState {
    /// The space's file storage (user files, with the bundle/base_fs layers
    /// composed in by the caller).
    pub space: Arc<dyn SpacePrimitives>,
    /// Read-only client bundle (HTML/CSS/JS) served at the SPA fallback. The
    /// server cannot serve a usable UI without it, so it is required — callers
    /// must fail at startup rather than construct an `ServerState` without one.
    pub client_bundle: Box<dyn SpacePrimitives>,
    /// Boot configuration returned from `/.config`.
    pub boot_config: BootConfig,
    /// The origin's other space roots, served alongside `boot_config`. Empty
    /// for a server that hosts a single space.
    pub space_prefixes: SpacePrefixes,
    /// Repository pages (names without `.md`) the bundled layer ships,
    /// reported at `/.config` so the client can mark them built in. The
    /// bundled layer is static, so this is computed once at startup.
    pub bundled_repositories: Vec<String>,
    /// Absolute path of the space folder, surfaced in `X-Space-Path` headers.
    pub space_folder_path: String,
    /// The folder path reported to clients (`X-Space-Path`, boot config) so they
    /// name their local database after it. Equals `space_folder_path` unless the
    /// space migrated and keeps its old path; never used for filesystem access.
    pub client_space_path: String,
    /// Server version, surfaced in `/.ping`'s `X-Server-Version`. The client
    /// compares this against its compiled-in `publicVersion`; a mismatch shows a
    /// "new version available" banner, so it must track the served bundle.
    pub version: ServerVersion,
    /// URL prefix the server is mounted under (e.g. `/wiki`), injected into the
    /// `index.html` `<base href>`. Empty for a root-mounted server.
    pub host_url_prefix: String,
    /// Extra HTML injected into the `<head>` of the served `index.html`
    /// (`SB_HEAD_HTML`). Empty by default.
    pub additional_head_html: String,
    /// PWA theme color (`SB_THEME_COLOR`), surfaced in the generated
    /// `manifest.json`. Defaults to `#fcfcfd`.
    pub theme_color: String,
    /// Space description (`SB_DESCRIPTION`), surfaced in the generated
    /// `manifest.json`.
    pub space_description: String,
    /// Authentication strategy for protected routes. `None` means the server is
    /// open (no authentication).
    pub authorizer: Option<Arc<dyn RequestAuthorizer>>,
    /// True when an unauthenticated visitor may read this space; used to gate SSR.
    pub anonymous_readable: bool,
    /// True when a visitor with no session may *write* to this space. Paired
    /// with `anonymous_readable` to gate server-side rendering: content a
    /// stranger could have authored must never be rendered into the shell,
    /// because `render_markdown` passes raw HTML through verbatim.
    pub anonymous_writable: bool,
    /// Grades a verified identity into an access level for this space. Always
    /// present: an open server's policy simply grants `Write`.
    pub access_policy: Arc<dyn crate::auth::AccessPolicy>,
    /// The login flow's issuing side (standalone server). `None` mirrors
    /// `authorizer == None` (an open server). Shares the `Authenticator` with
    /// the `authorizer` via `Arc`.
    pub login: Option<Arc<crate::auth::LoginManager>>,
    /// What `/.proxy` may reach: refuses internal addresses unless the host is
    /// in `proxy.allowHosts`. Shared by every space of a multi-space server so a
    /// change to the allow list applies at once.
    pub egress: Arc<silverbullet_server_common::egress::EgressPolicy>,
    /// Shell-execution policy for `/.shell`.
    pub shell: ShellConfig,
    /// Request metrics. `None` disables counting and `/metrics`.
    pub metrics: Option<Arc<Metrics>>,
    /// Lua runtime backend for `/.runtime/*`. May be disabled, when None: those endpoints 503.
    pub runtime: Option<Arc<dyn RuntimeBackend>>,
    /// Broadcast channel of file-system change events, backing `GET /.events`.
    /// `None` (non-disk backend or watcher unavailable) -> the endpoint 404s
    /// and clients fall back to polling.
    pub fs_events: Option<tokio::sync::broadcast::Sender<crate::watcher::FsEvent>>,
    /// Fires once when the process begins shutting down (for a multi-space
    /// instance, also when the instance is replaced). `/.events` races its
    /// SSE stream against this so the response body ends and graceful
    /// shutdown can drain the connection instead of waiting on it forever.
    /// `None` (the default for tests and embedders that manage their own
    /// process lifetime, e.g. the App) means "never fires" -- a stream then
    /// simply runs until the client disconnects, today's behavior.
    pub shutdown: Option<tokio::sync::watch::Receiver<()>>,
    /// Per-space content-hash cache, per-path mutation locks, and the
    /// expected-write attribution map for conditional `/.fs` writes. Shared
    /// (`Arc`) with the space's fs watcher, which consults the same map to
    /// enrich the events it emits.
    pub fs_guard: Arc<crate::fs_guard::FsGuard>,
    /// Git-backed revision history for this space. `None` when revisions are
    /// disabled, or when `Managed` mode could not initialize a repo.
    pub revisions: Option<Arc<crate::revisions::RevisionEngine>>,
    /// Turns a request's verified username into a full identity (see
    /// `auth::IdentityResolver`). `username_only()` for a server with no
    /// profile store behind it.
    pub identity: Arc<dyn crate::auth::IdentityResolver>,
    /// The engine behind `/.search/*`, built by `crate::search::SpaceSearch::open`.
    pub search: Arc<dyn silverbullet_server_search::SearchBackend>,
    /// Admits search requests; shared by every space a server hosts.
    pub search_gate: Arc<silverbullet_server_search::Gate>,
    /// The space's own pages followed for `GET /.help`.
    pub page_watch: Arc<crate::page_watch::PageWatch>,
    /// The spaces this space mounts, when it mounts any (multi-space servers
    /// only); `space` then already serves their files.
    pub mounts: Option<Arc<crate::multi::mounts::HostMounts>>,
    /// Compiled Space Lua uploaded by clients, served as bundles on
    /// `/.lua-bundle`. `None` without a data root or when the client bundle
    /// names no codegen; the endpoints then answer 404.
    pub lua_cache: Option<Arc<crate::lua_cache::LuaCache>>,
}

impl ServerState {
    /// Identifies whose copy of this space a client holds: the served space
    /// path and the account. Sent as `shareOwnerId` in `/.config` and as
    /// `X-SilverBullet-Owner` on sync responses, so a replica never mixes
    /// accounts.
    pub(crate) fn share_owner_id(&self, actor: &crate::auth::Actor) -> String {
        silverbullet_server_common::revision::sha256_hex(
            format!(
                "{}\0{}",
                self.client_space_path,
                actor.username.as_deref().unwrap_or("single-user")
            )
            .as_bytes(),
        )
    }
}
