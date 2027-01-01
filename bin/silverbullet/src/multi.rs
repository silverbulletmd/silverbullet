//! Multi-space mode wiring: env validation, embedded-asset and Chrome-runtime
//! factories, unified /.dashboard surface construction, and the serve loop.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::Router;
use silverbullet_server::auth::mcp::cimd::CimdFetcher;
use silverbullet_server::auth::mcp::clients::ClientRegistry;
use silverbullet_server::auth::mcp::grants::GrantStore;
use silverbullet_server::auth::mcp::{wall_clock, McpOAuthState};
use silverbullet_server::auth::oauth::CodeStore;
use silverbullet_server::auth::{
    Authenticator, BrowserSessions, LoginManager, MULTI_AUTH_FILE_NAME,
};
use silverbullet_server::handlers::mcp_oauth::{self, SessionConsent};
use silverbullet_server::metrics::Metrics;
use silverbullet_server::multi::access::SessionPolicy;
use silverbullet_server::multi::admin_api::{build_admin_api_router, AdminState, McpAvailability};
use silverbullet_server::multi::config::MultiConfig;
use silverbullet_server::multi::dashboard::{
    build_accountless_dashboard_router, build_dashboard_router, DashboardState,
};
use silverbullet_server::multi::dispatch::build_main_router;
use silverbullet_server::multi::instance::{
    AssetFactories, InstanceAuth, InstanceDeps, RuntimeFactory, RuntimeRequest,
};
use silverbullet_server::multi::manager::MultiManager;
use silverbullet_server::multi::policy::{AccessExtension, NoAccessExtension};
use silverbullet_server::multi::server_config::ServerConfig;
use silverbullet_server::multi::session_renewal::{with_session_renewal, SessionRenewal};
use silverbullet_server::multi::users::UserStore;
use silverbullet_server::runtime::{ChromeSandboxStatus, RuntimeAvailability, RuntimeProvider};
use silverbullet_server::update_check::UpdateCheck;
use silverbullet_server_common::space::{FallthroughSpacePrimitives, BUNDLED_COPY_ON_WRITE};
use silverbullet_server_common::SpacePrimitives;
use silverbullet_server_mcp::{MultiHost, Tools};

use crate::config::Config;
use crate::embed::{BaseFsAssets, ClientAssets, EmbeddedSpace};

/// Single-space env vars a multi-space server ignores, with a warning: their
/// settings live in spaces.json, users.json and server.json. A migration
/// carries them over and lists the set ones as no longer needed.
pub(crate) const IGNORED_IN_MULTI: &[&str] = &[
    "SB_READ_ONLY",
    "SB_NAME",
    "SB_INDEX_PAGE",
    "SB_DESCRIPTION",
    "SB_THEME_COLOR",
    "SB_HEAD_HTML",
    "SB_SPACE_IGNORE",
    "SB_LOG_PUSH",
    "SB_URL_PREFIX",
    "SB_SHELL_WHITELIST",
    "SB_USER",
    "SB_AUTH_TOKEN",
    "SB_REVISIONS",
    "SB_SEARCH_DIR",
    "SB_SEARCH_MODEL",
    "SB_RUNTIME_IDLE_TIMEOUT",
    "SB_RUNTIME_API",
];

/// Where the multi-space stack's configuration and state come from.
// Built once per server start, so the in-memory variant's size does not matter.
#[allow(clippy::large_enum_variant)]
pub enum StackSource {
    /// A provisioned data folder: `spaces.json`, `users.json`, `server.json`
    /// and the server's own state (sessions, search indexes, MCP grants).
    DataRoot(PathBuf),
    /// Configuration held in memory. The server has no accounts, no MCP and no
    /// update check, refuses every configuration change, and writes no files.
    InMemory(InMemoryStack),
}

/// The configuration of an in-memory stack. Space folders must be absolute.
pub struct InMemoryStack {
    pub spaces: MultiConfig,
    pub server: ServerConfig,
}

/// What an extension's routes may reach once the stack has booted.
pub struct MultiStackContext {
    pub users: Arc<UserStore>,
    pub manager: Arc<MultiManager>,
    pub authenticator: Arc<Authenticator>,
}

/// The extension points a host binary (such as a commercial build) uses to
/// add to the standalone multi-space server. Every method has a default that
/// adds nothing, so the standalone Server is `NoExtension`.
pub trait MultiStackExtension: Send + Sync {
    /// Additions to the access rules of every space.
    fn access(&self) -> Arc<dyn AccessExtension> {
        Arc::new(NoAccessExtension)
    }
    /// Admin API routes, mounted under `/.dashboard/api/admin/` behind the
    /// same admin check as the built-in ones.
    fn admin_routes(&self, _ctx: &MultiStackContext) -> Router {
        Router::new()
    }
    /// Authenticated user API routes, mounted under `/.dashboard/api/` behind
    /// the dashboard session check with a `DashboardUser` extension.
    fn user_routes(&self, _ctx: &MultiStackContext) -> Option<Router> {
        None
    }
    /// Top-level routes merged onto the main router ahead of space dispatch
    /// (alongside `/.dashboard` and `/.mcp`).
    fn extra_routes(&self, _ctx: &MultiStackContext) -> Router {
        Router::new()
    }
    /// Files served in front of the bundled dashboard assets, e.g. a
    /// replacement dashboard bundle.
    fn dashboard_overlay(&self) -> Option<Box<dyn SpacePrimitives>> {
        None
    }
    /// Supplies the runtime of each writable space on a data root, in place
    /// of the Chrome-backed one, even when the server has no Chrome.
    fn runtime_provider(&self) -> Option<Arc<dyn RuntimeProvider>> {
        None
    }
}

/// The standalone Server: no additions.
pub struct NoExtension;

impl MultiStackExtension for NoExtension {}

/// Builds the extension for a data root. Called once each time the
/// multi-space stack is built from disk: at boot, or after setup or
/// migration completes.
pub type ExtensionsFactory =
    Arc<dyn Fn(&Path) -> Result<Box<dyn MultiStackExtension>, String> + Send + Sync>;

/// The factory for the standalone Server.
pub fn no_extensions() -> ExtensionsFactory {
    Arc::new(|_| Ok(Box::new(NoExtension)))
}

/// Build the full multi-space serving stack from `source`.
/// `shutdown_rx` is cloned into every space's `ServerState::shutdown`; `None`
/// (e.g. from a test) means those spaces' `/.events` streams never see a
/// shutdown signal, matching pre-signal behavior.
pub async fn build_multi_stack(
    config: &Config,
    source: StackSource,
    shutdown_rx: Option<tokio::sync::watch::Receiver<()>>,
    extension: Box<dyn MultiStackExtension>,
) -> Result<(axum::Router, String), String> {
    let root = match &source {
        StackSource::DataRoot(root) => {
            warn_ignored_env();
            Some(root.clone())
        }
        StackSource::InMemory(_) => None,
    };
    let (store, authenticator) = match &root {
        Some(root) => open_accounts(root)?,
        None => (
            UserStore::empty_in_memory(),
            Arc::new(Authenticator::in_memory()),
        ),
    };
    let accountless = store.is_empty();

    let mcp_env_enabled = root.is_some() && !env_off("SB_MCP");
    if root.is_some() && !mcp_env_enabled {
        tracing::info!("MCP disabled by SB_MCP=0");
    }
    let mcp_stores = match &root {
        Some(root) => load_mcp_stores(root),
        None => Err("an in-memory server has no MCP".to_string()),
    };
    let mcp_availability = if root.is_some() && !mcp_env_enabled {
        McpAvailability::DisabledByEnv
    } else if let Err(message) = &mcp_stores {
        McpAvailability::Failed {
            message: message.clone(),
        }
    } else {
        McpAvailability::Available
    };
    let mcp_stores = mcp_stores.ok();

    // Server-wide session policy: sessions minted here are valid across every
    // space, so the remember-me window and lockout thresholds come from the
    // environment rather than per-space `spaces.json` config.
    let session = SessionPolicy::from_env();

    let metrics = config.metrics_port.map(|_| Arc::new(Metrics::new()));
    let started = std::time::Instant::now();
    let (runtime, runtime_availability, chrome_sandbox) = match &root {
        Some(root) => space_runtime_factory(root),
        None => no_runtime(),
    };
    tracing::debug!(
        elapsed_ms = started.elapsed().as_millis(),
        "multi-space runtime configured"
    );
    let deps = InstanceDeps {
        root: root.clone(),
        assets: AssetFactories {
            client_bundle: Box::new(|| Box::new(EmbeddedSpace::<ClientAssets>::new())),
            base_fs: Box::new(|| {
                Box::new(
                    EmbeddedSpace::<BaseFsAssets>::new().with_copy_on_write(BUNDLED_COPY_ON_WRITE),
                )
            }),
        },
        runtime_enabled: Arc::new(std::sync::atomic::AtomicBool::new(true)),
        runtime_availability: runtime_availability.clone(),
        // Set from server.json when the manager boots.
        runtime_idle_timeout: Default::default(),
        runtime,
        metrics: metrics.clone(),
        auth: InstanceAuth::accounts(store.clone(), authenticator.clone(), session),
        version: crate::VERSION.to_string(),
        main_port: config.port,
        disable_service_worker: config.disable_service_worker,
        shell_disabled: config.shell_disabled,
        shutdown: shutdown_rx.clone(),
        search: match &root {
            Some(root) => silverbullet_server::search::SpaceSearch::in_root(
                silverbullet_server::search::search_root(root),
            ),
            None => silverbullet_server::search::SpaceSearch::in_memory(),
        },
        access_extension: extension.access(),
        mount_directory: Default::default(),
        runtime_provider: extension.runtime_provider(),
    };

    let known_users = store.usernames();
    let started = std::time::Instant::now();
    let manager = match source {
        StackSource::DataRoot(root) => MultiManager::boot(root, deps, known_users)?,
        StackSource::InMemory(stack) => {
            MultiManager::boot_in_memory(stack.spaces, stack.server, deps, known_users)?
        }
    };
    tracing::debug!(
        elapsed_ms = started.elapsed().as_millis(),
        "multi-dashboard booted"
    );
    // Compiled Lua caches of gone, idle or outdated spaces: now and daily.
    manager.start_lua_cache_sweeps();
    if root.is_some() {
        tracing::info!(
            "SilverBullet multi-space mode: {} space(s) configured",
            manager.registry().current().instances.len()
        );
    }
    if config.shell_disabled {
        // Warn only when the environment overrides the space configuration.
        let overridden = manager
            .registry()
            .current()
            .instances
            .values()
            .filter(|instance| instance.config.shell.enabled && !instance.config.read_only)
            .count();
        if overridden > 0 {
            tracing::warn!(
                "SB_SHELL_BACKEND disables shell command execution server-wide, \
                 overriding {overridden} space(s) that enable it in spaces.json"
            );
        }
    }

    if let (Some(mport), Some(metrics)) = (config.metrics_port, metrics.clone()) {
        let maddr = format!("{}:{}", config.bind_host, mport);
        let listener = tokio::net::TcpListener::bind(&maddr)
            .await
            .map_err(|e| format!("failed to bind metrics on {maddr}: {e}"))?;
        let mrouter = axum::Router::new().route(
            "/metrics",
            axum::routing::get(move || {
                let metrics = metrics.clone();
                async move {
                    (
                        [(
                            axum::http::header::CONTENT_TYPE,
                            "text/plain; version=0.0.4",
                        )],
                        metrics.gather(),
                    )
                }
            }),
        );
        tracing::info!("metrics on http://{maddr}/metrics");
        tokio::spawn(async move {
            let _ = axum::serve(listener, mrouter).await;
        });
    }

    let providers = Arc::new(match &root {
        Some(root) => silverbullet_server::auth::oidc::store::ProviderStore::open(root)?,
        None => silverbullet_server::auth::oidc::store::ProviderStore::empty_in_memory(),
    });
    if let Some(config) = provider_from_env() {
        providers
            .pin(config)
            .map_err(|e| format!("invalid SB_OIDC_* provider settings: {e}"))?;
        tracing::info!("SSO provider set from SB_OIDC_* environment variables");
    }
    let mut admin_state = AdminState::new(
        manager.clone(),
        store.clone(),
        authenticator.clone(),
        runtime_availability,
    )
    .with_provider_store(providers.clone());
    if let Some(status) = chrome_sandbox {
        admin_state = admin_state.with_chrome_sandbox(status);
    }
    if let Some(update_check) = root
        .as_deref()
        .and_then(|root| UpdateCheck::from_env(root, crate::VERSION, config.product))
    {
        tracing::info!("Update check enabled (daily, anonymous; set SB_UPDATE_CHECK=0 to disable)");
        // Without a shutdown signal (tests) the state is still reported but
        // no background task is started.
        if let Some(rx) = shutdown_rx.clone() {
            update_check.clone().spawn(rx);
        }
        admin_state = admin_state.with_update_check(update_check);
    }
    admin_state = match &mcp_stores {
        Some((_, grants)) => admin_state.with_mcp(grants.clone(), mcp_availability),
        None => admin_state.with_mcp_availability(mcp_availability),
    };
    let admin_state = Arc::new(admin_state);
    let version_store = store.clone();
    let users = store.clone();
    let central_login = Arc::new(
        LoginManager::new(
            authenticator.clone(),
            Arc::new(silverbullet_server::multi::access::AnyUserAuth {
                store: store.clone(),
            }),
            session.session_idle_secs,
            manager.login_limits().clone(),
            String::new(),
        )
        .with_credential_version(Arc::new(move |username| {
            version_store
                .credential_version(username)
                .unwrap_or_default()
        }))
        .with_server_wide_session(),
    );
    let routing_manager = manager.clone();
    let primary_manager = manager.clone();
    let name_manager = manager.clone();
    let central = Arc::new(
        silverbullet_server::handlers::central_auth::CentralAuth::new(
            providers.clone(),
            authenticator.clone(),
            store.clone(),
            central_login.clone(),
            Box::new(EmbeddedSpace::<ClientAssets>::new()),
            Arc::new(move |url| {
                let table = routing_manager.registry().current();
                let hostname = url.host_str()?;
                let host_scope = match url.port() {
                    Some(port) => format!("{hostname}:{port}"),
                    None => hostname.to_owned(),
                };
                let host_scope =
                    silverbullet_server::multi::validate::normalize_host_authority(&host_scope);
                let configured_host = table.instances.values().any(|instance| {
                    instance.config.binding.host_scope().as_deref() == Some(&host_scope)
                });
                let central_host = routing_manager
                    .primary_url()
                    .or_else(|| providers.configured().map(|c| c.central_origin.clone()))
                    .and_then(|origin| {
                        silverbullet_server::auth::oidc::config::validated_url(&origin).ok()
                    })
                    .is_some_and(|origin| origin.origin() == url.origin());
                if !configured_host && !central_host {
                    return None;
                }
                let (_, prefix) = table.resolve_main(&host_scope, url.path())?;
                Some(format!("{prefix}/"))
            }),
        )?
        .with_primary_url(Arc::new(move || primary_manager.primary_url()))
        .with_server_name(Arc::new(move || name_manager.server_name()))
        .with_enrollment(enrollment(manager.clone(), store.clone())),
    );
    let ext_ctx = MultiStackContext {
        users: store.clone(),
        manager: manager.clone(),
        authenticator: authenticator.clone(),
    };
    let extra_admin = extension.admin_routes(&ext_ctx);
    let extra_user = extension.user_routes(&ext_ctx);
    let extra_top = extension.extra_routes(&ext_ctx);
    let dashboard_bundle: Box<dyn SpacePrimitives> = match extension.dashboard_overlay() {
        Some(overlay) => Box::new(FallthroughSpacePrimitives::new(
            overlay,
            Box::new(EmbeddedSpace::<ClientAssets>::new()),
        )),
        None => Box::new(EmbeddedSpace::<ClientAssets>::new()),
    };
    let mut dashboard_state = DashboardState::new(
        manager.clone(),
        store,
        authenticator.clone(),
        session,
        dashboard_bundle,
    );
    if let Some((_, grants)) = &mcp_stores {
        dashboard_state = dashboard_state.with_mcp_grants(grants.clone());
    }
    let dashboard_state = Arc::new(dashboard_state);
    let dashboard = if accountless {
        build_accountless_dashboard_router(dashboard_state)
    } else {
        build_dashboard_router(
            dashboard_state,
            build_admin_api_router(admin_state, extra_admin),
            extra_user,
        )
    };
    let mcp_stores_loaded = mcp_stores.is_some();
    let gate = manager.clone();
    let mcp_enabled: Arc<dyn Fn() -> bool + Send + Sync> =
        Arc::new(move || mcp_env_enabled && mcp_stores_loaded && gate.mcp_enabled());
    let oauth = mcp_stores
        .as_ref()
        .map(|(_, grants)| (authenticator.clone(), grants.clone()));
    let (mcp, mcp_host) = mcp_router(&manager, &users, oauth, mcp_enabled.clone());
    let renewal = Arc::new(SessionRenewal {
        authenticator: authenticator.clone(),
        users: users.clone(),
        default_idle_secs: session.session_idle_secs,
    });
    let mut router = build_main_router(manager, Some(dashboard), crate::VERSION.to_string())
        .merge(silverbullet_server::handlers::central_auth::router(central))
        .merge(mcp)
        .merge(extra_top);
    if let Some((clients, grants)) = mcp_stores {
        spawn_client_gc(clients.clone(), grants.clone());
        let state = Arc::new(McpOAuthState {
            authenticator,
            accounts: mcp_host,
            clients,
            cimd: Arc::new(CimdFetcher::new()),
            grants,
            codes: CodeStore::new(),
            consent: Arc::new(SessionConsent {
                csrf: central_login,
                bundle: Box::new(EmbeddedSpace::<ClientAssets>::new()),
            }),
            now: wall_clock(),
        });
        router = router.merge(mcp_oauth::router(state, mcp_enabled));
    }
    // Outermost, so every surface (spaces, Dashboard, central sign-in) slides
    // the session it was called with.
    let router = with_session_renewal(router, renewal);
    let log = if root.is_some() {
        format!(
            "SilverBullet multi-space server running: {} (Dashboard at /.dashboard)",
            crate::server::listen_address(config)
        )
    } else {
        // `run_publish` announces itself
        String::new()
    };
    Ok((router, log))
}

fn warn_ignored_env() {
    for var in IGNORED_IN_MULTI {
        if std::env::var(var).map(|v| !v.is_empty()).unwrap_or(false) {
            tracing::warn!(
                "{var} is ignored: a multi-space server is configured through the Dashboard \
                 (spaces.json, users.json and server.json)"
            );
        }
    }
}

/// The accounts and session secret of the data folder `root`.
fn open_accounts(root: &Path) -> Result<(Arc<UserStore>, Arc<Authenticator>), String> {
    std::fs::create_dir_all(root).map_err(|e| format!("could not create data folder: {e}"))?;
    warn_if_world_readable(&root.join("spaces.json"));
    warn_if_world_readable(&root.join("users.json"));
    warn_if_world_readable(&root.join(MULTI_AUTH_FILE_NAME));

    let started = std::time::Instant::now();
    let store = UserStore::open(root)?.ok_or_else(|| {
        "no users.json found: this folder is not fully provisioned, complete setup first"
            .to_string()
    })?;
    tracing::debug!(
        elapsed_ms = started.elapsed().as_millis(),
        "multi-space users loaded"
    );
    // `users.json` holding `{}` is an accountless server: its spaces are
    // served as configured, and there is no Dashboard to log in to.
    if store.is_empty() {
        tracing::info!("users.json has no accounts: serving spaces without a Dashboard login");
    }
    let started = std::time::Instant::now();
    let authenticator = Arc::new(
        Authenticator::load_or_init_with_stamp_named(
            root,
            "account-managed-session-v1",
            MULTI_AUTH_FILE_NAME,
        )
        .map_err(|e| format!("could not initialize server authentication: {e}"))?
        .with_browser_sessions(Arc::new(
            BrowserSessions::load(root).map_err(|e| e.to_string())?,
        )),
    );

    tracing::debug!(
        elapsed_ms = started.elapsed().as_millis(),
        "multi-space authentication loaded"
    );
    Ok((store, authenticator))
}

/// No browser for any space: an in-memory server never starts Chrome, whose
/// profiles live on disk.
fn no_runtime() -> (
    RuntimeFactory,
    RuntimeAvailability,
    Option<ChromeSandboxStatus>,
) {
    (
        Arc::new(|_: &RuntimeRequest| None),
        RuntimeAvailability::Failed {
            message: "the Runtime API is not available on this server".into(),
        },
        None,
    )
}

/// `0` or `false` turns an `SB_MCP*` switch off; anything else leaves it on.
fn env_off(key: &str) -> bool {
    matches!(std::env::var(key).as_deref(), Ok("0") | Ok("false"))
}

/// The embedded `Library/Std` pages, the skills `help` lists for a space
/// whose runtime cannot answer.
fn bundled_std_pages() -> Vec<(String, Vec<u8>)> {
    let base = EmbeddedSpace::<BaseFsAssets>::new();
    base.fetch_file_list()
        .unwrap_or_default()
        .into_iter()
        .filter(|meta| meta.name.starts_with("Library/Std/") && meta.name.ends_with(".md"))
        .filter_map(|meta| {
            let (bytes, _) = base.read_file(&meta.name).ok()?;
            Some((meta.name, bytes))
        })
        .collect()
}

/// `/.mcp` for multi-space mode. `enabled` covers the admin toggle
/// (`server.json`, applied without a restart) and `SB_MCP=0`; when false the
/// endpoint answers 404. The host is also the authorization server's
/// account host.
fn mcp_router(
    manager: &Arc<MultiManager>,
    users: &Arc<UserStore>,
    oauth: Option<(Arc<Authenticator>, Arc<GrantStore>)>,
    enabled: Arc<dyn Fn() -> bool + Send + Sync>,
) -> (axum::Router, Arc<MultiHost>) {
    let mut host = MultiHost::new(manager.clone(), users.clone());
    if let Some((authenticator, grants)) = oauth {
        host = host.with_oauth(authenticator, grants);
    }
    let host = Arc::new(host);
    let tools =
        Arc::new(Tools::new(host.clone(), crate::VERSION).with_bundled_pages(bundled_std_pages()));
    let router = silverbullet_server_mcp::mcp_router_gated(tools, host.clone(), enabled);
    (router, host)
}

/// The MCP grant and client stores. A corrupt or unwritable file turns MCP
/// off (OAuth routes and `/.mcp`) instead of stopping the server.
fn load_mcp_stores(
    root: &std::path::Path,
) -> Result<(Arc<ClientRegistry>, Arc<GrantStore>), String> {
    let clients = ClientRegistry::load(root).map_err(|e| {
        tracing::error!("MCP is off: could not load MCP client registrations: {e}");
        format!("could not load MCP client registrations: {e}")
    })?;
    let grants = GrantStore::load(root).map_err(|e| {
        tracing::error!("MCP is off: could not load MCP grants: {e}");
        format!("could not load MCP grants: {e}")
    })?;
    Ok((Arc::new(clients), Arc::new(grants)))
}

/// Drops stale client registrations now and once a day.
fn spawn_client_gc(clients: Arc<ClientRegistry>, grants: Arc<GrantStore>) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(24 * 3600));
        loop {
            interval.tick().await;
            let now = (wall_clock())();
            let (clients, grants) = (clients.clone(), grants.clone());
            let _ = tokio::task::spawn_blocking(move || {
                clients.gc(now, &|id| grants.has_live_grant_for_client(id, now))
            })
            .await;
        }
    });
}

/// The SSO provider from `SB_OIDC_ISSUER`, `SB_OIDC_CLIENT_ID` and
/// `SB_OIDC_CENTRAL_ORIGIN`, with an optional `SB_OIDC_CLIENT_SECRET` and
/// `SB_OIDC_BUTTON_LABEL`. Set, it replaces the Dashboard's at each start.
fn provider_from_env() -> Option<silverbullet_server::auth::oidc::config::ProviderConfig> {
    let var = |key: &str| std::env::var(key).ok().filter(|v| !v.is_empty());
    Some(silverbullet_server::auth::oidc::config::ProviderConfig {
        provider_id: String::new(),
        issuer: var("SB_OIDC_ISSUER")?,
        central_origin: var("SB_OIDC_CENTRAL_ORIGIN")?,
        client_id: var("SB_OIDC_CLIENT_ID")?,
        client_secret: var("SB_OIDC_CLIENT_SECRET").unwrap_or_default(),
        workspace_domain: String::new(),
        button_label: var("SB_OIDC_BUTTON_LABEL").unwrap_or_else(|| "Sign in".into()),
    })
}

/// Enrollment at first SSO sign-in, from `SB_OIDC_ENROLL_GROUPS` and
/// `SB_OIDC_ADMIN_GROUPS` (comma-separated). Each new account gets a private
/// space at `/<username>`.
fn enrollment(
    manager: Arc<MultiManager>,
    store: Arc<UserStore>,
) -> silverbullet_server::handlers::central_auth::Enrollment {
    let groups = |key: &str| -> Vec<String> {
        std::env::var(key)
            .unwrap_or_default()
            .split(',')
            .map(str::trim)
            .filter(|group| !group.is_empty())
            .map(str::to_string)
            .collect()
    };
    silverbullet_server::handlers::central_auth::Enrollment {
        groups: groups("SB_OIDC_ENROLL_GROUPS"),
        admin_groups: groups("SB_OIDC_ADMIN_GROUPS"),
        enrolled: Arc::new(move |username| {
            manager.set_known_users(store.usernames());
            if let Err(e) = manager.ensure_personal_space(username) {
                tracing::warn!(%username, error = ?e, "could not create the enrolled account's space");
            }
        }),
    }
}

pub(crate) async fn run_multi(
    config: Config,
    shutdown: crate::server::Shutdown,
    extensions: ExtensionsFactory,
) -> Result<(), String> {
    let root = PathBuf::from(&config.data_folder);
    let extension = extensions(&root)?;
    let source = StackSource::DataRoot(root);
    let (router, log) =
        build_multi_stack(&config, source, Some(shutdown.rx.clone()), extension).await?;
    tracing::info!("{log}");
    crate::server::serve(&config, router, shutdown).await
}

/// Built without the `runtime-chrome` feature: no headless runtime, reported
/// the same way as a host with no Chrome installed.
#[cfg(not(feature = "runtime-chrome"))]
pub(crate) fn space_runtime_factory(
    _server_root: &std::path::Path,
) -> (
    RuntimeFactory,
    RuntimeAvailability,
    Option<ChromeSandboxStatus>,
) {
    tracing::info!("runtime API disabled: built without the runtime-chrome feature");
    let factory: RuntimeFactory = Arc::new(|_: &RuntimeRequest| None);
    (factory, RuntimeAvailability::NoChrome, None)
}

#[cfg(feature = "runtime-chrome")]
pub(crate) fn space_runtime_factory(
    server_root: &std::path::Path,
) -> (
    RuntimeFactory,
    RuntimeAvailability,
    Option<ChromeSandboxStatus>,
) {
    use silverbullet_server_runtime_chrome::RuntimeUnavailable;

    let (pool, availability) =
        match silverbullet_server_runtime_chrome::ChromeConfig::from_env_for_multi(server_root) {
            Ok(mut config) => {
                // Read once, here: the pool decides the sandbox for its lifetime.
                config.no_sandbox = ServerConfig::load(&server_root.join("server.json"))
                    .is_ok_and(|server| server.runtime.chrome_no_sandbox);
                match silverbullet_server_runtime_chrome::ChromePool::new(config) {
                    Ok(pool) => (Some(pool), RuntimeAvailability::Available),
                    Err(e) => {
                        tracing::warn!(
                            "runtime API disabled: could not create the Chrome pool: {e}"
                        );
                        (
                            None,
                            RuntimeAvailability::Failed {
                                message: e.to_string(),
                            },
                        )
                    }
                }
            }
            Err(RuntimeUnavailable::NoChrome) => {
                tracing::info!("runtime API disabled: no Chrome or Chromium found");
                (None, RuntimeAvailability::NoChrome)
            }
        };
    let chrome_sandbox = pool.as_ref().map(|pool| {
        let pool = Arc::downgrade(pool);
        let status: ChromeSandboxStatus =
            Arc::new(move || pool.upgrade().and_then(|pool| pool.sandbox()));
        status
    });
    let profile_root = std::fs::canonicalize(server_root).unwrap_or_else(|_| server_root.into());
    let factory: RuntimeFactory = Arc::new(move |req: &RuntimeRequest| {
        let pool = pool.as_ref()?;
        if req.read_only {
            return None;
        }
        let page = silverbullet_server_runtime_chrome::SpacePage {
            server_url: req.server_url.clone(),
            headless_token: req.headless_token.to_string(),
            cookie_name: silverbullet_server::auth::headless_cookie_name(req.space_id),
            profile: silverbullet_server_runtime_chrome::profile_dir_name(
                &profile_root,
                req.space_id,
                req.username,
            ),
        };
        let logs = silverbullet_server::runtime::LogBuffer::new();
        let transport = pool.transport_for(page, logs.clone());
        Some(Box::new(silverbullet_server::runtime::ClientRuntime::new(
            transport, logs,
        )))
    });
    (factory, availability, chrome_sandbox)
}

#[cfg(unix)]
fn warn_if_world_readable(path: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;
    if let Ok(meta) = std::fs::metadata(path) {
        if meta.permissions().mode() & 0o077 != 0 {
            tracing::warn!(
                "{} is group/world-readable — it contains auth config; chmod 600 recommended",
                path.display()
            );
        }
    }
}

#[cfg(not(unix))]
fn warn_if_world_readable(_path: &std::path::Path) {}
