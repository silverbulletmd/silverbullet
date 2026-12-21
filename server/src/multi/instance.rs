//! Materialize a `SpaceConfig` into a running space: Core's regular
//! `ServerState` + router, as the standalone binary builds it. A
//! build failure produces an `Errored` instance (never a crash) so one broken
//! space can't take the server down.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use silverbullet_server_common::space::{
    DiskSpacePrimitives, FallthroughSpacePrimitives, ReadOnlySpacePrimitives,
};
use silverbullet_server_common::{BootConfig, SpacePrimitives};

use crate::auth::{
    headless_cookie_name, Authenticator, JwtAuthorizer, LockoutTimer, LoginManager,
    RequestAuthorizer,
};
use crate::multi::access::{SessionPolicy, SpaceUsersAuth, UserTokenAuthorizer};
use crate::multi::config::{Binding, SpaceAccess, SpaceConfig};
use crate::multi::data_root::{folder_conflict, watcher_ignore, ServerControlFileFilter};
use crate::multi::policy::{AccessExtension, SpaceAccessPolicy};
use crate::multi::users::UserStore;
use crate::multi::validate::normalize_prefix;
use crate::shell::ShellConfig;
use crate::state::{ServerState, ServerVersion, SpacePrefixes};

/// Factories that produce the read-only asset layers (client bundle + base_fs).
/// Injected because the embedded assets live in the bin crate, not here.
pub struct AssetFactories {
    pub client_bundle: Box<dyn Fn() -> Box<dyn SpacePrimitives> + Send + Sync>,
    pub base_fs: Box<dyn Fn() -> Box<dyn SpacePrimitives> + Send + Sync>,
}

/// Everything the runtime factory needs to (maybe) build a backend for a space.
pub struct RuntimeRequest<'a> {
    pub space_id: &'a str,
    /// The user the runtime runs as; `None` for an accountless space.
    pub username: Option<&'a str>,
    pub server_url: String,
    pub headless_token: &'a str,
    pub read_only: bool,
}

/// Builds a runtime backend for a space, or `None` when unavailable/disabled.
pub type RuntimeFactory =
    Arc<dyn Fn(&RuntimeRequest) -> Option<Box<dyn crate::runtime::RuntimeBackend>> + Send + Sync>;

/// Shared inputs for building every space instance.
pub struct InstanceDeps {
    /// The data folder. `None` for an in-memory server: every space folder is
    /// absolute, and nothing is written into it.
    pub root: Option<PathBuf>,
    pub assets: AssetFactories,
    pub runtime: RuntimeFactory,
    pub runtime_enabled: Arc<std::sync::atomic::AtomicBool>,
    /// Whether this server can run runtimes at all. When it cannot, spaces get
    /// no runtime, so `/.runtime/*` answers "not enabled" and `/.help`
    /// reports none, rather than every call failing to start one.
    pub runtime_availability: crate::runtime::RuntimeAvailability,
    /// Seconds without a request before a runtime is stopped; `0` never.
    pub runtime_idle_timeout: Arc<std::sync::atomic::AtomicU64>,
    pub metrics: Option<Arc<crate::metrics::Metrics>>,
    /// Authentication source for every instance built by this manager.
    pub auth: InstanceAuth,
    pub version: String,
    pub main_port: u16,
    pub disable_service_worker: bool,
    /// Process-global shell kill switch from `SB_SHELL_BACKEND` (see
    /// `shell::disabled_by_env`). When set, no space runs shell commands
    /// regardless of its own `spaces.json` settings. It only ever disables:
    /// a space that turned the shell off stays off.
    pub shell_disabled: bool,
    /// Process-wide shutdown signal, cloned into every instance's
    /// `ServerState::shutdown`. See that field's doc comment.
    pub shutdown: Option<tokio::sync::watch::Receiver<()>>,
    /// The server's search: which engine serves each space and where its
    /// indexes live. `MultiManager::boot` boots it (`search_policy::boot`).
    pub search: crate::search::SpaceSearch,
    /// What the host adds to the standard access rules; `NoAccessExtension`
    /// for the standalone Server.
    pub access_extension: Arc<dyn AccessExtension>,
    /// The running instances, where a host space finds the spaces it mounts.
    pub mount_directory: Arc<crate::multi::mounts::MountDirectory>,
    /// Supplies writable spaces' runtimes in place of the Chrome-backed
    /// default, which it may fall back to; `None` for the standalone Server.
    pub runtime_provider: Option<Arc<dyn crate::runtime::RuntimeProvider>>,
}

/// An account-managed multi-space server shares one user store, JWT signing
/// secret, salt, browser session, and session policy across all of its spaces.
pub enum InstanceAuth {
    Accounts {
        users: Arc<UserStore>,
        authenticator: Arc<Authenticator>,
        /// Remember-me window and lockout thresholds for every space's
        /// `/.auth`. Server-wide, like the session it issues.
        session: SessionPolicy,
        /// The one failure budget behind every password sign-in on this
        /// server: each space's `/.auth`, central sign-in and the Dashboard.
        login_limits: LockoutTimer,
    },
}

impl InstanceAuth {
    pub fn accounts(
        users: Arc<UserStore>,
        authenticator: Arc<Authenticator>,
        session: SessionPolicy,
    ) -> Self {
        Self::Accounts {
            users,
            authenticator,
            session,
            login_limits: LockoutTimer::from_config(
                session.lockout_time_secs,
                session.lockout_limit,
            ),
        }
    }

    pub fn login_limits(&self) -> &LockoutTimer {
        let Self::Accounts { login_limits, .. } = self;
        login_limits
    }
}

struct AccountIdentity {
    store: Arc<UserStore>,
    policy: Arc<SpaceAccessPolicy>,
}

impl crate::auth::IdentityResolver for AccountIdentity {
    fn resolve(&self, username: Option<&str>) -> crate::auth::UserProfile {
        let Some(username) = username else {
            return crate::auth::UserProfile::default();
        };
        let profile = self.store.profile(username).unwrap_or_default();
        crate::auth::UserProfile {
            username: Some(username.to_string()),
            full_name: profile.full_name,
            email: profile.email,
        }
    }

    fn no_accounts_notice(&self) -> Option<&'static str> {
        self.store
            .is_empty()
            .then(|| self.store.no_accounts_notice())
    }

    fn accounts(&self) -> Option<Vec<crate::auth::UserProfile>> {
        let names = self.policy.roster();
        Some(
            names
                .into_iter()
                .map(|name| {
                    let profile = self.store.profile(&name).unwrap_or_default();
                    crate::auth::UserProfile {
                        username: Some(name),
                        full_name: profile.full_name,
                        email: None,
                    }
                })
                .collect(),
        )
    }
}

fn account_identity(
    users: Arc<UserStore>,
    policy: Arc<SpaceAccessPolicy>,
) -> Arc<dyn crate::auth::IdentityResolver> {
    Arc::new(AccountIdentity {
        store: users,
        policy,
    })
}

/// Whether a space built successfully.
#[derive(Debug)]
pub enum InstanceStatus {
    Running,
    Errored(String),
}

/// A materialized space: its config plus a ready-to-mount router (or `None`
/// when the build errored).
pub struct SpaceInstance {
    pub id: String,
    pub config: SpaceConfig,
    pub prefix: String,
    pub space_prefixes: SpacePrefixes,
    pub status: InstanceStatus,
    /// `None` when errored.
    pub router: Option<axum::Router>,
    /// Built before the rest of the space, so an errored space still answers
    /// who may see it.
    pub access_policy: Arc<SpaceAccessPolicy>,
    /// `None` when errored, or when the space is not managed-revisions. The
    /// admin git-sync routes reach the live engine through this rather than
    /// through the space's own router, which they are not nested inside.
    pub revisions: Option<Arc<crate::revisions::RevisionEngine>>,
    pub runtime: Option<Arc<dyn crate::runtime::RuntimeBackend>>,
    pub(crate) runtime_authorizer: Option<Arc<dyn RequestAuthorizer>>,
    /// `None` when errored. The size policy reads `SpaceInstance::pages`.
    pub(super) search: Option<Arc<dyn crate::search::SearchBackend>>,
    /// The space's own pages and their change events, for readers outside
    /// the router (the MCP skill list). `None` when errored.
    pub pages: Option<crate::search::PageSource>,
    pub(super) last_pages: Option<u64>,
    /// The space's own files (its disk stack, read-only wrap included,
    /// before any mount overlay) as other spaces mount them. `None` when
    /// errored.
    pub source_view: Option<Arc<crate::multi::mounts::SourceView>>,
    /// Everything the space serves: its own files, what it mounts and the
    /// bundled fallback, as its clients list them. `None` when errored.
    pub space: Option<Arc<dyn SpacePrimitives>>,
    /// The space's own change events: its watcher, or its write events when
    /// unwatched; never what it mounts. `None` when errored.
    pub own_events: Option<tokio::sync::broadcast::Sender<crate::watcher::FsEvent>>,
    /// `Some` only when the space mounts others (`config.mounts`).
    pub mounts: Option<Arc<crate::multi::mounts::HostMounts>>,
    /// Fired when this instance is replaced (`retire_services`), or dropped,
    /// to end the `/.events` streams it serves: the client then reconnects
    /// to the new instance and catches up. `None` when errored.
    pub(super) retired: Option<Arc<tokio::sync::watch::Sender<()>>>,
}

/// Resolve a space's folder: empty -> `<root>/spaces/<id>`, `"."` -> `<root>`
/// itself, relative -> under root, absolute -> as-is.
pub fn resolve_folder(root: &Path, id: &str, folder: &str) -> PathBuf {
    if folder.is_empty() {
        root.join("spaces").join(id)
    } else if folder == "." {
        root.to_path_buf()
    } else {
        let p = Path::new(folder);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            root.join(p)
        }
    }
}

/// The space's compiled Lua cache under `<data root>/lua-cache/<id>`, for the
/// codegen the client bundle names. `None` in memory, without a codegen, or
/// when the folder can't be opened.
fn open_lua_cache(
    root: Option<&Path>,
    id: &str,
    client_bundle: &dyn SpacePrimitives,
) -> Option<Arc<crate::lua_cache::LuaCache>> {
    let root = root?;
    let codegen = crate::handlers::lua_bundle::read_codegen(client_bundle)?;
    let dir = root.join(crate::lua_cache::LUA_CACHE_DIR).join(id);
    match crate::lua_cache::LuaCache::open(dir, codegen) {
        Ok(cache) => Some(cache),
        Err(error) => {
            tracing::warn!(
                space_id = id,
                "Couldn't open the compiled Lua cache: {error}"
            );
            None
        }
    }
}

/// Session validity only: revocation on password change or account deletion.
/// Whether the account may touch *this* space is the policy's decision, so a
/// read-role member's token must verify here rather than being rejected.
fn session_claims_filter(
    store: Arc<UserStore>,
) -> Box<dyn Fn(&crate::auth::authenticator::Claims) -> bool + Send + Sync> {
    Box::new(move |claims| {
        store.session_is_current(&claims.username, claims.credential_version.as_deref())
    })
}

fn any_account_filter(store: Arc<UserStore>) -> Box<dyn Fn(&str) -> bool + Send + Sync> {
    Box::new(move |username| store.user_exists(username))
}

pub fn build_instance(id: &str, config: &SpaceConfig, deps: &InstanceDeps) -> SpaceInstance {
    let prefix = normalize_prefix(config.binding.prefix());
    let started = std::time::Instant::now();
    let InstanceAuth::Accounts { users, .. } = &deps.auth;
    let access_policy = Arc::new(SpaceAccessPolicy::new(
        id.to_string(),
        config,
        users.clone(),
        deps.access_extension.clone(),
    ));
    let result = try_build_parts(id, config, &prefix, deps, access_policy.clone());
    tracing::debug!(
        space_id = id,
        elapsed_ms = started.elapsed().as_millis(),
        "space state built"
    );
    match result {
        Ok(BuiltParts {
            state,
            forwarder,
            pages,
            source_view,
            own_events,
            retired,
        }) => {
            // A public space renders pages with aliases from its catalog;
            // starting the scan now keeps the first visitor from waiting on it.
            if crate::handlers::seo::is_public(&state)
                && tokio::runtime::Handle::try_current().is_ok()
            {
                state.page_watch.catalog();
            }
            let state = Arc::new(state);
            let router = crate::build_router(state.clone());
            if let Some(forwarder) = &forwarder {
                forwarder.attach(router.clone(), state.clone(), &retired);
            }
            SpaceInstance {
                id: id.to_string(),
                config: config.clone(),
                prefix,
                space_prefixes: state.space_prefixes.clone(),
                status: InstanceStatus::Running,
                access_policy,
                runtime_authorizer: state.authorizer.clone(),
                revisions: state.revisions.clone(),
                runtime: state.runtime.clone(),
                search: Some(state.search.clone()),
                pages: Some(pages),
                last_pages: None,
                source_view: Some(source_view),
                space: Some(state.space.clone()),
                own_events: Some(own_events),
                mounts: state.mounts.clone(),
                retired: Some(retired),
                router: Some(router),
            }
        }
        Err(reason) => {
            tracing::warn!("space {id} is errored: {reason}");
            SpaceInstance {
                id: id.to_string(),
                config: config.clone(),
                prefix,
                status: InstanceStatus::Errored(reason),
                space_prefixes: Default::default(),
                router: None,
                access_policy,
                revisions: None,
                runtime: None,
                runtime_authorizer: None,
                search: None,
                pages: None,
                last_pages: None,
                source_view: None,
                space: None,
                own_events: None,
                mounts: None,
                retired: None,
            }
        }
    }
}

#[cfg(test)]
fn try_build_state(
    id: &str,
    config: &SpaceConfig,
    prefix: &str,
    deps: &InstanceDeps,
) -> Result<ServerState, String> {
    let InstanceAuth::Accounts { users, .. } = &deps.auth;
    let policy = Arc::new(SpaceAccessPolicy::new(
        id.to_string(),
        config,
        users.clone(),
        deps.access_extension.clone(),
    ));
    try_build_parts(id, config, prefix, deps, policy).map(|parts| parts.state)
}

/// A built space: its state, plus the [`SpaceInstance`] fields of the same
/// names.
struct BuiltParts {
    state: ServerState,
    /// Serves a provider's runtime once the router is built.
    forwarder: Option<Arc<crate::runtime::provider::RouterForwarder>>,
    pages: crate::search::PageSource,
    source_view: Arc<crate::multi::mounts::SourceView>,
    own_events: tokio::sync::broadcast::Sender<crate::watcher::FsEvent>,
    retired: Arc<tokio::sync::watch::Sender<()>>,
}

fn try_build_parts(
    id: &str,
    config: &SpaceConfig,
    prefix: &str,
    deps: &InstanceDeps,
    access_policy: Arc<SpaceAccessPolicy>,
) -> Result<BuiltParts, String> {
    let root = deps.root.as_deref();
    if let Some(reason) = root.and_then(|root| folder_conflict(root, id, &config.folder)) {
        return Err(reason);
    }
    let folder = match root {
        Some(root) => resolve_folder(root, id, &config.folder),
        None => PathBuf::from(&config.folder),
    };
    if !folder.is_dir() {
        return Err(format!("space folder does not exist: {}", folder.display()));
    }
    let folder_str = folder.to_string_lossy().to_string();
    if root.is_some() {
        // Read-only spaces migrate too: their configuration would otherwise stop
        // loading, since CONFIG is no longer a Library Page
        silverbullet_server_common::space::migrate_config_page(&folder, &config.space_ignore);
        silverbullet_server_common::space::remove_legacy_repository_pages(&folder);
    }

    // An in-memory server writes nothing, not even a case probe. Read-only
    // spaces on a data root keep the write probe and watcher they always had.
    let only_read = root.is_none();
    let disk = if only_read {
        DiskSpacePrimitives::for_reading(&folder_str, &config.space_ignore)
    } else {
        DiskSpacePrimitives::new(&folder_str, &config.space_ignore)
    }
    .map_err(|e| format!("failed to open space folder {folder_str}: {e}"))?;
    let search_ignore = disk.gitignore_matcher();
    let listing = Arc::new(crate::ListingCachedSpace::new(disk));
    let mut disk: Box<dyn SpacePrimitives> = Box::new(listing.clone());
    let folder_is_server_root =
        root.is_some_and(|root| folder.canonicalize().ok() == root.canonicalize().ok());
    // A space rooted at the data root itself: the server's own files and
    // directories stay out of its sight, its watcher's and its index's.
    let data_root_space = folder_is_server_root;
    if data_root_space {
        disk = Box::new(ServerControlFileFilter::new(disk));
    }
    let disk: Arc<dyn SpacePrimitives> = if config.read_only {
        Arc::new(ReadOnlySpacePrimitives::new(disk))
    } else {
        Arc::from(disk)
    };
    let source_view = Arc::new(crate::multi::mounts::SourceView::new(config, disk.clone()));
    let (disk, mounts) = crate::multi::mounts::overlay(config, deps, disk);
    // Keep the space index below the fallback layer. Library queries
    // also consult the shared index of the unlayered base.
    let search_space = disk.clone();
    let base_fs: Arc<dyn SpacePrimitives> = Arc::from((deps.assets.base_fs)());
    let bundled_repositories = silverbullet_server_common::space::bundled_repositories(&*base_fs);
    let space: Arc<dyn SpacePrimitives> = Arc::new(FallthroughSpacePrimitives::new(
        Box::new(disk),
        Box::new(base_fs.clone()),
    ));

    // Authentication establishes identity. Account-managed servers share that
    // identity across every prefix; each space still grades it against its
    // own live access policy.
    let InstanceAuth::Accounts {
        users: account_store,
        authenticator,
        session,
        login_limits,
    } = &deps.auth;

    let anonymous_readable = config.access() != SpaceAccess::None;

    // Whether a stranger off the internet can author content here. SSR renders
    // page markdown with raw HTML intact, so `anonymous_readable` alone is not
    // a safe gate for it: on an anonymously *writable* space that would serve
    // an attacker's stored HTML to every later visitor and crawler.
    let anonymous_writable = config.access() == SpaceAccess::Write;

    let jwt: Box<dyn RequestAuthorizer> = Box::new(
        JwtAuthorizer::with_filter(
            authenticator.clone(),
            String::new(),
            String::new(),
            session_claims_filter(account_store.clone()),
        )
        .for_space(id),
    );
    let tokens: Box<dyn RequestAuthorizer> = Box::new(UserTokenAuthorizer::new(
        jwt,
        account_store.clone(),
        any_account_filter(account_store.clone()),
    ));
    let authorizer: Option<Arc<dyn RequestAuthorizer>> = Some(Arc::new(
        crate::auth::AnonymousFallbackAuthorizer::new(tokens),
    ));
    let verifier = Arc::new(SpaceUsersAuth {
        store: account_store.clone(),
        policy: access_policy.clone(),
    });
    let version_store = account_store.clone();
    let login = Some(Arc::new(
        LoginManager::new(
            authenticator.clone(),
            verifier,
            session.session_idle_secs,
            login_limits.clone(),
            prefix.to_string(),
        )
        .with_credential_version(Arc::new(move |username| {
            version_store
                .credential_version(username)
                .unwrap_or_default()
        }))
        .with_server_wide_session()
        .for_space(id),
    ));

    let server_url = match &config.binding {
        Binding::Prefix { .. } => format!("http://127.0.0.1:{}{prefix}", deps.main_port),
        Binding::Host { .. } => format!(
            "http://{}:{}{prefix}",
            crate::multi::registry::runtime_host(id),
            deps.main_port
        ),
    };
    let chrome = if !config.read_only
        && deps.runtime_availability == crate::runtime::RuntimeAvailability::Available
    {
        Some(crate::runtime::scoped::ScopedRuntime::new(
            id.into(),
            server_url.clone(),
            deps.runtime.clone(),
            access_policy.clone(),
            Some(account_store.clone()),
            deps.runtime_enabled.clone(),
            deps.runtime_idle_timeout.clone(),
        ))
    } else {
        None
    };
    let enable_client_encryption = authorizer.is_some() && config.access() == SpaceAccess::None;
    // Chrome's runtimes sign in with their headless cookie whichever backend
    // serves the space, since a provider may fall back to them.
    let authorizer = match &chrome {
        Some(runtime) => Some(Arc::new(crate::runtime::scoped::ScopedRuntimeAuthorizer {
            inner: authorizer,
            cookie_name: headless_cookie_name(id),
            runtime: runtime.clone(),
        }) as Arc<dyn RequestAuthorizer>),
        None => Some(Arc::new(crate::auth::headless_token::RejectHeadlessCookie {
            inner: authorizer,
            cookie_name: headless_cookie_name(id),
        }) as Arc<dyn RequestAuthorizer>),
    };
    let chrome = chrome.map(|runtime| runtime as Arc<dyn crate::runtime::RuntimeBackend>);
    // A provider keeps its state under the data root, which an in-memory
    // server does not have.
    let (runtime, forwarder) = match (&deps.runtime_provider, root) {
        (Some(provider), Some(data_root)) if !config.read_only => {
            let authority = server_url
                .strip_prefix("http://")
                .and_then(|rest| rest.split('/').next())
                .unwrap_or("localhost")
                .to_string();
            let forwarder = Arc::new(crate::runtime::provider::RouterForwarder::new(
                id,
                authority,
                authenticator.clone(),
            ));
            let space = crate::runtime::RuntimeSpace {
                space_id: id.to_string(),
                data_root: data_root.to_path_buf(),
                door: crate::runtime::RuntimeDoor::new(
                    access_policy.clone(),
                    Some(account_store.clone()),
                ),
                forwarder: forwarder.clone(),
                chrome: chrome.clone(),
            };
            match provider.runtime_for(space) {
                Some(runtime) => (
                    Some(Arc::new(crate::runtime::provider::Switchable::new(
                        runtime,
                        deps.runtime_enabled.clone(),
                    ))
                        as Arc<dyn crate::runtime::RuntimeBackend>),
                    Some(forwarder),
                ),
                None => (chrome, None),
            }
        }
        _ => (chrome, None),
    };

    let shell_enabled = config.shell.enabled && !config.read_only && !deps.shell_disabled;
    let fs_guard = Arc::new(crate::fs_guard::FsGuard::default());
    let started = std::time::Instant::now();
    // On the data root, the server's own directories (search indexes, git
    // keys) change behind the space's back: the watcher must not report them
    // to clients, the listing cache or the index.
    let watch_ignore = if data_root_space {
        watcher_ignore(&config.space_ignore)
    } else {
        config.space_ignore.clone()
    };
    let start_watcher = if only_read {
        crate::start_watcher_for_reading
    } else {
        crate::start_watcher
    };
    let fs_events = start_watcher(
        &folder,
        &watch_ignore,
        crate::watcher::instance_watch_mode(),
        fs_guard.clone(),
    );
    if let Some(events) = &fs_events {
        listing.attach(events);
    }
    tracing::debug!(
        space_id = id,
        elapsed_ms = started.elapsed().as_millis(),
        "space watcher started"
    );
    let started = std::time::Instant::now();
    let sync_settings = match root {
        Some(root)
            if !config.git_sync().mode.is_off()
                && config.revisions == silverbullet_server_common::RevisionsMode::Managed =>
        {
            let gs = config.git_sync();
            Some(crate::revisions::SyncSettings {
                server_root: root.to_path_buf(),
                space_id: id.to_string(),
                mode: gs.mode,
                paused: gs.paused
                    || config.read_only
                    || root
                        .canonicalize()
                        .ok()
                        .zip(folder.canonicalize().ok())
                        .is_some_and(|(root, folder)| root.starts_with(folder)),
                pull_interval: gs.effective_pull_interval(),
            })
        }
        _ => None,
    };
    let (quiet, max_interval) = config.revisions_commit().effective();
    // Revisions write into the space folder, which an in-memory server never does.
    let store = root.and_then(|root| {
        crate::revisions::RevisionStore::open(&folder, config.revisions).filter(|store| {
            !store
                .repo_root()
                .and_then(|repo| repo.canonicalize().ok())
                .zip(root.canonicalize().ok())
                .is_some_and(|(repo, root)| root.starts_with(repo))
        })
    });
    let revisions_mode = if store.is_some() {
        config.revisions
    } else {
        silverbullet_server_common::RevisionsMode::Disabled
    };
    let revisions = store.map(|store| {
        crate::revisions::RevisionEngine::start_with_fs_guard(
            store,
            fs_events.as_ref().map(|tx| tx.subscribe()),
            crate::revisions::Timing::from_parts(quiet, max_interval),
            sync_settings,
            fs_guard.clone(),
        )
    });

    tracing::debug!(
        space_id = id,
        elapsed_ms = started.elapsed().as_millis(),
        "space revisions started"
    );

    // `own_events`: the watcher, or write events when unwatched. A host
    // serves them, minus what its mounted folders hide, with its sources' relayed
    // events; the revision engine and listing cache keep the raw watcher.
    let (space, own_events) = crate::search::change_events(space, fs_events.as_ref());
    let served_events =
        crate::multi::mounts::served_events(mounts.as_ref(), &own_events, fs_events.is_some());
    let pages = crate::search::PageSource::new(
        Arc::new(crate::search::SpaceSearchView::new(
            search_space.clone(),
            search_ignore.clone(),
        )),
        served_events.clone(),
    );
    let search = super::search_policy::open(
        deps,
        id,
        config,
        &folder,
        search_space,
        search_ignore.clone(),
        served_events.subscribe(),
    );
    let search = deps.search.with_std(search, base_fs, search_ignore);
    let client_space_path = config
        .client_identity_path
        .clone()
        .unwrap_or_else(|| folder_str.clone());
    // Ends this instance's `/.events` streams when it's replaced or dropped,
    // and on process shutdown.
    let (retired, streams_end) = tokio::sync::watch::channel(());
    let retired = Arc::new(retired);
    if let (Some(mut shutdown), Ok(_)) =
        (deps.shutdown.clone(), tokio::runtime::Handle::try_current())
    {
        // Process shutdown also stops the runtime. Retiring the instance does
        // both itself (`retire_services`), and ends this watch with it
        let mut replaced = retired.subscribe();
        let retired = Arc::downgrade(&retired);
        let runtime = runtime.as_ref().map(Arc::downgrade);
        tokio::spawn(async move {
            tokio::select! {
                _ = shutdown.changed() => {
                    if let Some(retired) = retired.upgrade() {
                        retired.send_replace(());
                    }
                    if let Some(runtime) = runtime.and_then(|r| r.upgrade()) {
                        runtime.shutdown();
                    }
                }
                _ = replaced.changed() => {}
            }
        });
    }
    let client_bundle = (deps.assets.client_bundle)();
    let lua_cache = open_lua_cache(root, id, &*client_bundle);
    let state = ServerState {
        space,
        client_bundle,
        boot_config: BootConfig {
            space_folder_path: client_space_path.clone(),
            space_name: config.name.clone(),
            index_page: config.index_page.clone(),
            read_only: config.read_only,
            log_push: config.log_push,
            enable_client_encryption,
            // Accounts never appear on a running accountless server: the
            // admin API needs an admin, setup refuses an existing
            // `users.json`, and the store is not reloaded from disk.
            account_managed: !account_store.is_empty(),
            shell_backend: if shell_enabled {
                "local".into()
            } else {
                "noop".into()
            },
            disable_service_worker: deps.disable_service_worker,
            ephemeral_storage: false,
            sync_protocol_version: 2,
            folders: true,
            revisions: revisions_mode,
            public_url: None,
        },
        space_prefixes: Default::default(),
        bundled_repositories,
        space_folder_path: folder_str,
        client_space_path,
        version: ServerVersion::Static(deps.version.clone()),
        host_url_prefix: prefix.to_string(),
        additional_head_html: config.head_html.clone(),
        theme_color: config.theme_color.clone(),
        space_description: if config.description.is_empty() {
            crate::multi::config::LEGACY_DEFAULT_DESCRIPTION.into()
        } else {
            config.description.clone()
        },
        authorizer,
        anonymous_readable,
        anonymous_writable,
        access_policy: access_policy.clone(),
        login,
        egress: crate::multi::egress_policy(),
        shell: ShellConfig {
            enabled: shell_enabled,
            whitelist: config.shell.whitelist.clone(),
        },
        metrics: deps.metrics.clone(),
        runtime,
        // `/.events` needs a watcher, or mounts to relay.
        fs_events: (fs_events.is_some() || mounts.is_some()).then(|| served_events.clone()),
        shutdown: Some(streams_end),
        fs_guard,
        revisions,
        identity: account_identity(account_store.clone(), access_policy.clone()),
        search,
        search_gate: deps.search.gate.clone(),
        page_watch: Arc::new(
            crate::page_watch::PageWatch::new(Some(pages.clone()))
                .with_base(Arc::from((deps.assets.base_fs)())),
        ),
        mounts,
        lua_cache,
    };
    Ok(BuiltParts {
        state,
        forwarder,
        pages,
        source_view,
        own_events,
        retired,
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::multi::config::{Binding, MemberEntry, ShellSettings, SpaceConfig};
    use crate::multi::users::Profile;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use silverbullet_server_common::space::MemorySpacePrimitives;

    mod search;

    pub(crate) fn test_deps(root: &std::path::Path) -> InstanceDeps {
        InstanceDeps {
            root: Some(root.to_path_buf()),
            assets: AssetFactories {
                client_bundle: Box::new(|| Box::new(MemorySpacePrimitives::new())),
                base_fs: Box::new(|| Box::new(MemorySpacePrimitives::new())),
            },
            runtime: Arc::new(|_req| None),
            runtime_enabled: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            runtime_availability: crate::runtime::RuntimeAvailability::Available,
            runtime_idle_timeout: Default::default(),
            metrics: None,
            auth: InstanceAuth::accounts(
                crate::multi::users::UserStore::create_empty(root).unwrap(),
                Arc::new(Authenticator::from_secret_bytes(vec![8; 32], "v1".into())),
                SessionPolicy::default(),
            ),
            version: "test".into(),
            main_port: 3000,
            disable_service_worker: true,
            shell_disabled: false,
            shutdown: None,
            search: crate::search::SpaceSearch::in_memory(),
            access_extension: std::sync::Arc::new(crate::multi::policy::MountsOn),
            mount_directory: Default::default(),
            runtime_provider: None,
        }
    }

    /// An API token for an admin account in `deps`' user store, for calls that
    /// need a signed-in caller (anonymous callers never reach `/.help`).
    fn admin_bearer(deps: &InstanceDeps) -> String {
        let InstanceAuth::Accounts { users, .. } = &deps.auth;
        users
            .create_user("admin", "adminpw1", true, Profile::default())
            .unwrap();
        format!("Bearer {}", users.create_token("admin", "test").unwrap())
    }

    fn space(binding: Binding, folder: &str) -> SpaceConfig {
        SpaceConfig {
            folder: folder.into(),
            access: Some(SpaceAccess::None),
            ..SpaceConfig::test("S", binding)
        }
    }

    #[test]
    fn resolves_folders_default_relative_absolute() {
        let root = std::path::Path::new("/root");
        assert_eq!(resolve_folder(root, "id1", ""), root.join("spaces/id1"));
        assert_eq!(resolve_folder(root, "id1", "."), root.to_path_buf());
        assert_eq!(resolve_folder(root, "id1", "sub/dir"), root.join("sub/dir"));
        let abs = if cfg!(windows) { r"C:\abs" } else { "/abs" };
        assert_eq!(
            resolve_folder(root, "id1", abs),
            std::path::PathBuf::from(abs)
        );
    }

    #[tokio::test]
    async fn builds_running_single_instance_with_auth_and_prefix() {
        let dir = tempfile::tempdir().unwrap();
        let deps = test_deps(dir.path());
        let folder = dir.path().join("spaces/x");
        std::fs::create_dir_all(&folder).unwrap();
        let cfg = space(
            Binding::Prefix {
                prefix: "/work/".into(),
            },
            folder.to_str().unwrap(),
        );
        let inst = build_instance("x", &cfg, &deps);
        assert!(
            matches!(inst.status, InstanceStatus::Running),
            "{:?}",
            inst.status
        );
        assert_eq!(inst.prefix, "/work");
        assert!(inst.router.is_some());
    }

    /// An instance's own process-shutdown watcher ends with the instance, so
    /// rebuilding a space doesn't leave one behind each time.
    #[tokio::test]
    async fn a_replaced_or_dropped_instance_stops_watching_for_shutdown() {
        let dir = tempfile::tempdir().unwrap();
        let (shutdown, rx) = tokio::sync::watch::channel(());
        let deps = InstanceDeps {
            shutdown: Some(rx.clone()),
            ..test_deps(dir.path())
        };
        let folder = dir.path().join("spaces/x");
        std::fs::create_dir_all(&folder).unwrap();
        let cfg = space(
            Binding::Prefix {
                prefix: "/x/".into(),
            },
            folder.to_str().unwrap(),
        );
        let watchers = || shutdown.receiver_count();
        let before = watchers();
        let settled = |count: usize| async move {
            for _ in 0..100 {
                if watchers() == count {
                    return true;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            false
        };

        let replaced = build_instance("x", &cfg, &deps);
        assert!(
            settled(before + 1).await,
            "the instance watches for shutdown: {before} -> {}",
            watchers()
        );
        crate::multi::manager::retire_services(&replaced);
        assert!(settled(before).await, "a retired instance still watches");
        drop(replaced);

        let dropped = build_instance("x", &cfg, &deps);
        assert!(settled(before + 1).await);
        drop(dropped);
        assert!(settled(before).await, "a dropped instance still watches");
    }

    #[tokio::test]
    async fn x_space_path_reports_client_identity() {
        use tower::ServiceExt;
        let dir = tempfile::tempdir().unwrap();
        let deps = test_deps(dir.path());
        let folder = dir.path().join("spaces/x");
        std::fs::create_dir_all(&folder).unwrap();
        let mut cfg = space(
            Binding::Prefix {
                prefix: "/work".into(),
            },
            folder.to_str().unwrap(),
        );
        cfg.access = Some(SpaceAccess::Write);
        cfg.client_identity_path = Some("/data".into());
        let state = Arc::new(try_build_state("x", &cfg, "/work", &deps).unwrap());
        assert_eq!(state.space_folder_path, folder.to_string_lossy());
        assert_eq!(state.client_space_path, "/data");
        let router = crate::build_router(state);
        let get = |uri: &'static str| {
            let router = router.clone();
            async move {
                router
                    .oneshot(
                        Request::builder()
                            .header("X-Sync-Mode", "true")
                            .uri(uri)
                            .body(Body::empty())
                            .unwrap(),
                    )
                    .await
                    .unwrap()
            }
        };
        let response = get("/.fs").await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["x-space-path"], "/data");
        let response = get("/.config").await;
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let config: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(config["spaceFolderPath"], "/data");

        // Captured shares are stamped with this id on the client, so it must
        // follow the client identity, not the folder a migration moved.
        let owner_id = |folder: &std::path::Path| {
            let deps = test_deps(dir.path());
            let mut cfg = cfg.clone();
            cfg.folder = folder.to_string_lossy().to_string();
            let state = Arc::new(try_build_state("x", &cfg, "/work", &deps).unwrap());
            let router = crate::build_router(state);
            async move {
                let response = router
                    .oneshot(
                        Request::builder()
                            .uri("/.config")
                            .body(Body::empty())
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                    .await
                    .unwrap();
                let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                v["shareOwnerId"].as_str().unwrap().to_string()
            }
        };
        let other = dir.path().join("spaces/y");
        std::fs::create_dir_all(&other).unwrap();
        assert_eq!(owner_id(&folder).await, owner_id(&other).await);
    }

    /// An open space built with `availability`, and the status
    /// and body of `method uri` on it.
    async fn ask_open_space(
        availability: crate::runtime::RuntimeAvailability,
        method: &str,
        uri: &str,
    ) -> (StatusCode, serde_json::Value) {
        use tower::ServiceExt;
        let dir = tempfile::tempdir().unwrap();
        let deps = InstanceDeps {
            runtime_availability: availability,
            ..test_deps(dir.path())
        };
        let folder = dir.path().join("spaces/x");
        std::fs::create_dir_all(&folder).unwrap();
        let mut cfg = space(
            Binding::Prefix {
                prefix: "/work".into(),
            },
            folder.to_str().unwrap(),
        );
        cfg.access = Some(SpaceAccess::Write);
        let bearer = admin_bearer(&deps);
        let state = try_build_state("x", &cfg, "/work", &deps).unwrap();
        let body = if method == "POST" {
            Body::from("1 + 1")
        } else {
            Body::empty()
        };
        let response = crate::build_router(Arc::new(state))
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(uri)
                    .header("authorization", bearer)
                    .body(body)
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, serde_json::from_slice(&bytes).unwrap())
    }

    #[tokio::test]
    async fn a_server_without_runtimes_answers_runtime_calls_not_enabled() {
        use crate::runtime::RuntimeAvailability;
        for availability in [
            RuntimeAvailability::NoChrome,
            RuntimeAvailability::Failed {
                message: "no pool".into(),
            },
        ] {
            let (status, body) = ask_open_space(availability, "POST", "/.runtime/lua").await;
            assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(
                body,
                serde_json::json!({ "error": "Runtime API is not enabled" })
            );
        }
    }

    #[tokio::test]
    async fn provider_runtime_is_used_without_chrome() {
        use crate::runtime::{LogEntry, RuntimeBackend, RuntimeError, RuntimeProvider};
        use tower::ServiceExt;

        struct Stub;
        impl RuntimeBackend for Stub {
            fn eval_global(
                &self,
                _fn_name: &str,
                _arg: &str,
                _timeout: std::time::Duration,
            ) -> Result<serde_json::Value, RuntimeError> {
                Ok(serde_json::json!({ "result": "from the provider" }))
            }
            fn logs(&self, _limit: usize, _since: Option<i64>) -> Vec<LogEntry> {
                Vec::new()
            }
            fn ready(&self) -> bool {
                true
            }
        }
        /// Records whether it was handed a Chrome runtime.
        #[derive(Default)]
        struct Provider(std::sync::Mutex<Option<bool>>);
        impl RuntimeProvider for Provider {
            fn runtime_for(
                &self,
                space: crate::runtime::RuntimeSpace,
            ) -> Option<Arc<dyn RuntimeBackend>> {
                *self.0.lock().unwrap() = Some(space.chrome.is_some());
                Some(Arc::new(Stub))
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let provider = Arc::new(Provider::default());
        let deps = InstanceDeps {
            runtime_availability: crate::runtime::RuntimeAvailability::NoChrome,
            runtime_provider: Some(provider.clone()),
            ..test_deps(dir.path())
        };
        let folder = dir.path().join("spaces/x");
        std::fs::create_dir_all(&folder).unwrap();
        let mut cfg = space(
            Binding::Prefix {
                prefix: "/work".into(),
            },
            folder.to_str().unwrap(),
        );
        cfg.access = Some(SpaceAccess::Write);
        let bearer = admin_bearer(&deps);
        let instance = build_instance("x", &cfg, &deps);
        assert_eq!(*provider.0.lock().unwrap(), Some(false));
        let response = instance
            .router
            .unwrap()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/.runtime/lua")
                    .header("authorization", bearer)
                    .body(Body::from("1 + 1"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(String::from_utf8_lossy(&bytes).contains("from the provider"));
    }

    #[tokio::test]
    async fn help_reports_the_servers_runtime_availability() {
        use crate::runtime::RuntimeAvailability;
        let (status, body) = ask_open_space(RuntimeAvailability::NoChrome, "GET", "/.help").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["runtime"], false);
        let (status, body) = ask_open_space(RuntimeAvailability::Available, "GET", "/.help").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["runtime"], true);
    }

    /// A space that already has its own copy of a bundled skill when the
    /// server starts: the first `/.help` still knows the bundled original.
    #[tokio::test]
    async fn help_marks_an_override_present_at_boot() {
        use tower::ServiceExt;
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("base");
        std::fs::create_dir_all(base.join("Library/Std/Docs")).unwrap();
        std::fs::write(
            base.join("Library/Std/Docs/Querying.md"),
            "---\ntags: meta/skill\ndescription: Read before querying.\n---\nBundled",
        )
        .unwrap();
        let folder = dir.path().join("spaces/x");
        std::fs::create_dir_all(folder.join("Library/Std/Docs")).unwrap();
        std::fs::write(
            folder.join("Library/Std/Docs/Querying.md"),
            "---\ntags: meta/skill\ndescription: Mine.\n---\nOwn",
        )
        .unwrap();
        let base_dir = base.clone();
        let deps = InstanceDeps {
            assets: AssetFactories {
                client_bundle: Box::new(|| Box::new(MemorySpacePrimitives::new())),
                base_fs: Box::new(move || {
                    Box::new(
                        silverbullet_server_common::space::ReadOnlyDirSpacePrimitives::new(
                            &base_dir,
                        )
                        .unwrap(),
                    )
                }),
            },
            ..test_deps(dir.path())
        };
        let mut cfg = space(
            Binding::Prefix {
                prefix: "/work".into(),
            },
            folder.to_str().unwrap(),
        );
        cfg.access = Some(SpaceAccess::Write);
        let bearer = admin_bearer(&deps);
        let state = try_build_state("x", &cfg, "/work", &deps).unwrap();
        let response = crate::build_router(Arc::new(state))
            .oneshot(
                Request::builder()
                    .uri("/.help")
                    .header("authorization", bearer)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let data: server_space_tools::help::HelpData = serde_json::from_slice(&bytes).unwrap();
        let querying = data
            .skills
            .iter()
            .find(|s| s.page == "Library/Std/Docs/Querying")
            .unwrap();
        assert!(querying.overrides_bundled, "{querying:?}");
        assert_eq!(querying.description.as_deref(), Some("Mine."));
    }

    #[tokio::test]
    async fn turning_the_runtime_api_off_live_disables_the_space_runtime() {
        use tower::ServiceExt;
        let dir = tempfile::tempdir().unwrap();
        let deps = test_deps(dir.path());
        let folder = dir.path().join("spaces/x");
        std::fs::create_dir_all(&folder).unwrap();
        let mut cfg = space(
            Binding::Prefix {
                prefix: "/work".into(),
            },
            folder.to_str().unwrap(),
        );
        cfg.access = Some(SpaceAccess::Write);
        let bearer = admin_bearer(&deps);
        let router = crate::build_router(Arc::new(
            try_build_state("x", &cfg, "/work", &deps).unwrap(),
        ));
        let ask = |method: &str, uri: &str| {
            let router = router.clone();
            let request = Request::builder()
                .method(method)
                .uri(uri)
                .header("authorization", bearer.clone())
                .body(if method == "POST" {
                    Body::from("1 + 1")
                } else {
                    Body::empty()
                })
                .unwrap();
            async move {
                let response = router.oneshot(request).await.unwrap();
                let status = response.status();
                let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                    .await
                    .unwrap();
                let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                (status, body)
            }
        };
        assert_eq!(ask("GET", "/.help").await.1["runtime"], true);

        deps.runtime_enabled
            .store(false, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(ask("GET", "/.help").await.1["runtime"], false);
        let (status, body) = ask("POST", "/.runtime/lua").await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            body,
            serde_json::json!({ "error": "Runtime API is not enabled" })
        );

        deps.runtime_enabled
            .store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(ask("GET", "/.help").await.1["runtime"], true);
    }

    #[tokio::test]
    async fn managed_revisions_inits_git_and_starts_the_engine() {
        let dir = tempfile::tempdir().unwrap();
        let deps = test_deps(dir.path());
        let folder = dir.path().join("spaces/x");
        std::fs::create_dir_all(&folder).unwrap();
        let mut cfg = space(
            Binding::Prefix {
                prefix: "/work".into(),
            },
            folder.to_str().unwrap(),
        );
        cfg.revisions = silverbullet_server_common::RevisionsMode::Managed;
        let state = try_build_state("x", &cfg, "/work", &deps).unwrap();
        assert!(folder.join(".git").exists());
        assert!(state.revisions.is_some());
    }

    #[tokio::test]
    async fn building_a_space_moves_its_config_into_library() {
        let dir = tempfile::tempdir().unwrap();
        let deps = test_deps(dir.path());
        let folder = dir.path().join("spaces/x");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("CONFIG.md"), "cfg").unwrap();
        let cfg = space(
            Binding::Prefix {
                prefix: "/work".into(),
            },
            folder.to_str().unwrap(),
        );
        try_build_state("x", &cfg, "/work", &deps).unwrap();
        assert!(!folder.join("CONFIG.md").exists());
        assert_eq!(
            std::fs::read_to_string(folder.join("Library/Config.md")).unwrap(),
            "cfg"
        );
    }

    #[tokio::test]
    async fn shell_kill_switch_overrides_per_space_settings() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("spaces/x");
        std::fs::create_dir_all(&folder).unwrap();
        let mut cfg = space(
            Binding::Prefix {
                prefix: "/work".into(),
            },
            folder.to_str().unwrap(),
        );
        cfg.shell = ShellSettings {
            enabled: true,
            whitelist: vec!["git".into()],
        };

        let mut deps = test_deps(dir.path());
        let state = try_build_state("x", &cfg, "/work", &deps).unwrap();
        assert!(state.shell.enabled);
        assert_eq!(state.boot_config.shell_backend, "local");

        // The process-wide shell override takes precedence over space configuration.
        deps.shell_disabled = true;
        let state = try_build_state("x", &cfg, "/work", &deps).unwrap();
        assert!(!state.shell.enabled);
        assert_eq!(state.boot_config.shell_backend, "noop");
    }

    #[tokio::test]
    async fn missing_folder_yields_errored_instance() {
        let dir = tempfile::tempdir().unwrap();
        let deps = test_deps(dir.path());
        let cfg = space(
            Binding::Prefix {
                prefix: "/x".into(),
            },
            dir.path().join("nope").to_str().unwrap(),
        );
        let inst = build_instance("x", &cfg, &deps);
        match &inst.status {
            InstanceStatus::Errored(reason) => assert!(reason.contains("folder"), "{reason}"),
            other => panic!("expected errored, got {other:?}"),
        }
        assert!(inst.router.is_none());
    }

    #[tokio::test]
    async fn config_lists_the_bundled_repositories_and_not_the_spaces_own() {
        use tower::ServiceExt;
        let dir = tempfile::tempdir().unwrap();
        let deps = InstanceDeps {
            assets: AssetFactories {
                client_bundle: Box::new(|| Box::new(MemorySpacePrimitives::new())),
                base_fs: Box::new(|| {
                    let base = MemorySpacePrimitives::new();
                    base.write_file("Library/Repository/Shipped.md", b"x", None)
                        .unwrap();
                    Box::new(base)
                }),
            },
            ..test_deps(dir.path())
        };
        let folder = dir.path().join("open");
        std::fs::create_dir_all(folder.join("Library/Repository")).unwrap();
        std::fs::write(folder.join("Library/Repository/Mine.md"), "x").unwrap();
        let mut cfg = space(
            Binding::Prefix {
                prefix: "/o".into(),
            },
            folder.to_str().unwrap(),
        );
        cfg.access = Some(SpaceAccess::Write);
        let state = try_build_state("o", &cfg, "/o", &deps).unwrap();
        let response = crate::build_router(Arc::new(state))
            .oneshot(
                Request::builder()
                    .uri("/.config")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let config: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(
            config["bundledRepositories"],
            serde_json::json!(["Library/Repository/Shipped"])
        );
    }

    #[tokio::test]
    async fn single_auth_space_401s_without_credentials() {
        use tower::ServiceExt;
        let dir = tempfile::tempdir().unwrap();
        let deps = test_deps(dir.path());
        let folder = dir.path().join("locked");
        std::fs::create_dir_all(&folder).unwrap();
        let cfg = space(
            Binding::Prefix {
                prefix: "/l".into(),
            },
            folder.to_str().unwrap(),
        );
        let inst = build_instance("l", &cfg, &deps);
        let resp = inst
            .router
            .unwrap()
            .oneshot(
                axum::http::Request::builder()
                    .uri("/.config")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), axum::http::StatusCode::UNAUTHORIZED);
    }

    fn space_users_model(
        binding: Binding,
        access: SpaceAccess,
        members: std::collections::BTreeMap<String, MemberEntry>,
        folder: &str,
    ) -> SpaceConfig {
        SpaceConfig {
            folder: folder.into(),
            access: Some(access),
            members,
            ..SpaceConfig::test("S", binding)
        }
    }

    /// An account-managed instance at the given `access` level, with no
    /// members and no admins — only `access` decides what an anonymous or
    /// unknown caller may do. Returns the `TempDir` guard alongside the
    /// state: the space folder must outlive the caller's use of the state
    /// (e.g. a request through its router), so the guard has to be bound in
    /// the caller's own scope rather than dropped here.
    fn state_with_access(access: SpaceAccess) -> (tempfile::TempDir, ServerState) {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::multi::users::UserStore::create_empty(dir.path()).unwrap();
        let mut deps = test_deps(dir.path());
        deps.auth = InstanceAuth::accounts(
            store,
            Arc::new(Authenticator::from_secret_bytes(vec![8; 32], "v1".into())),
            SessionPolicy::default(),
        );
        let folder = dir.path().join("space");
        std::fs::create_dir_all(&folder).unwrap();
        let cfg = space_users_model(
            Binding::Prefix {
                prefix: "/s".into(),
            },
            access,
            Default::default(),
            folder.to_str().unwrap(),
        );
        let state = try_build_state("s", &cfg, "/s", &deps).unwrap();
        (dir, state)
    }

    /// The client offers account UI (profile, Logout) only when the server
    /// has accounts to sign in to; an accountless store, on disk or in
    /// memory as `publish` keeps it, has none.
    #[tokio::test]
    async fn config_reports_account_managed_only_when_accounts_exist() {
        use tower::ServiceExt;
        let dir = tempfile::tempdir().unwrap();
        let on_disk = crate::multi::users::UserStore::create_empty(dir.path()).unwrap();
        let with_accounts = tempfile::tempdir().unwrap();
        let populated = crate::multi::users::UserStore::create_empty(with_accounts.path()).unwrap();
        populated
            .create_user("admin", "adminpw1", true, Profile::default())
            .unwrap();
        let cases = [
            (on_disk, false),
            (crate::multi::users::UserStore::empty_in_memory(), false),
            (populated, true),
        ];
        for (store, expected) in cases {
            let mut deps = test_deps(dir.path());
            deps.auth = InstanceAuth::accounts(
                store,
                Arc::new(Authenticator::from_secret_bytes(vec![8; 32], "v1".into())),
                SessionPolicy::default(),
            );
            let folder = dir.path().join("space");
            std::fs::create_dir_all(&folder).unwrap();
            let cfg = space_users_model(
                Binding::Prefix {
                    prefix: "/s".into(),
                },
                SpaceAccess::Read,
                Default::default(),
                folder.to_str().unwrap(),
            );
            let state = try_build_state("s", &cfg, "/s", &deps).unwrap();
            let response = crate::build_router(Arc::new(state))
                .oneshot(
                    Request::builder()
                        .uri("/.config")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(body["accountManaged"], expected, "{body}");
        }
    }

    fn read_public_state() -> (tempfile::TempDir, Arc<ServerState>) {
        let (dir, state) = state_with_access(SpaceAccess::Read);
        (dir, Arc::new(state))
    }

    #[tokio::test]
    async fn a_read_public_space_serves_config_to_an_anonymous_caller() {
        use tower::ServiceExt;
        let (_dir, state) = read_public_state();
        let response = crate::build_router(state)
            .oneshot(
                Request::builder()
                    .uri("/.config")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn a_read_public_space_refuses_an_anonymous_write() {
        use tower::ServiceExt;
        let (_dir, state) = read_public_state();
        let response = crate::build_router(state)
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri("/.fs/index.md")
                    .body(Body::from("hi"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert!(response.headers().get("location").is_some());
    }

    /// Who may reach and author a space anonymously, per access mode. Every
    /// row is security: SSR is gated on `anonymous_readable` and
    /// `anonymous_writable` (stranger-authored markdown must not be rendered
    /// into the shell), and client encryption must be off wherever anonymous
    /// access is on.
    #[tokio::test]
    async fn the_access_matrix_decides_anonymous_reach() {
        // Account-managed: (access, readable, writable, client encryption).
        for (access, readable, writable, encryption) in [
            (SpaceAccess::None, false, false, true),
            (SpaceAccess::Read, true, false, false),
            (SpaceAccess::Write, true, true, false),
        ] {
            let (_dir, state) = state_with_access(access);
            assert!(state.login.is_some(), "{access:?}: login manager");
            assert!(state.authorizer.is_some(), "{access:?}: authorizer");
            assert_eq!(state.anonymous_readable, readable, "{access:?} readable");
            assert_eq!(state.anonymous_writable, writable, "{access:?} writable");
            assert_eq!(
                state.boot_config.enable_client_encryption, encryption,
                "{access:?} encryption"
            );
        }
    }

    #[tokio::test]
    async fn a_private_account_managed_space_still_refuses_an_anonymous_caller() {
        use tower::ServiceExt;
        // The fallback authorizer grants an anonymous identity so the policy
        // can grade it; on a private space the policy still says `None`.
        let (_dir, state) = state_with_access(SpaceAccess::None);
        let state = Arc::new(state);
        let response = crate::build_router(state)
            .oneshot(
                Request::builder()
                    .uri("/.config")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn a_private_account_managed_space_redirects_page_navigation_to_login() {
        use tower::ServiceExt;
        // The SPA-shell gate has to grade the request the way the middleware
        // does. Asking the authorizer a yes/no question cannot work here:
        // `AnonymousFallbackAuthorizer` always says yes, so the gate would be
        // vacuously open and the `?from=` deep-link return would be lost.
        let (_dir, state) = state_with_access(SpaceAccess::None);
        state
            .client_bundle
            .write_file(".client/index.html", b"<html></html>", None)
            .unwrap();
        let response = crate::build_router(Arc::new(state))
            .oneshot(
                Request::builder()
                    .uri("/SomePage?headless=1&filter=a%2Bb")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FOUND);
        assert_eq!(
            response.headers().get("location").unwrap(),
            "/s/.auth?from=/s/SomePage%3Fheadless%3D1%26filter%3Da%252Bb"
        );
    }

    #[tokio::test]
    async fn a_read_public_space_serves_the_shell_for_page_navigation() {
        use tower::ServiceExt;
        let (_dir, state) = read_public_state();
        state
            .client_bundle
            .write_file(".client/index.html", b"<html></html>", None)
            .unwrap();
        state
            .space
            .write_file("SomePage.md", b"Published page", None)
            .unwrap();
        let response = crate::build_router(state)
            .oneshot(
                Request::builder()
                    .uri("/SomePage")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn members_backed_space_401s_anon_200s_member_403s_outsider() {
        use tower::ServiceExt;
        let dir = tempfile::tempdir().unwrap();
        let mut deps = test_deps(dir.path());
        let store = crate::multi::users::UserStore::create_empty(dir.path()).unwrap();
        store
            .create_user("bob", "bobpw12345", false, Profile::default())
            .unwrap();
        store
            .create_user("eve", "evepw12345", false, Profile::default())
            .unwrap();
        let bob_token = store.create_token("bob", "t").unwrap();
        let eve_token = store.create_token("eve", "t").unwrap();
        let authenticator = Arc::new(Authenticator::from_secret_bytes(vec![8; 32], "v1".into()));
        deps.auth = InstanceAuth::accounts(store, authenticator, SessionPolicy::default());

        let folder = dir.path().join("members");
        std::fs::create_dir_all(&folder).unwrap();
        let mut members = std::collections::BTreeMap::new();
        members.insert("bob".to_string(), MemberEntry::default());
        let cfg = space_users_model(
            Binding::Prefix {
                prefix: "/m".into(),
            },
            SpaceAccess::None,
            members,
            folder.to_str().unwrap(),
        );
        let inst = build_instance("m", &cfg, &deps);
        assert!(
            matches!(inst.status, InstanceStatus::Running),
            "{:?}",
            inst.status
        );
        let router = inst.router.unwrap();

        let anon = router
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .uri("/.config")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(anon.status(), axum::http::StatusCode::UNAUTHORIZED);

        let member_resp = router
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .uri("/.config")
                    .header("authorization", format!("Bearer {bob_token}"))
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(member_resp.status(), axum::http::StatusCode::OK);

        // Eve holds a valid account and token, so she is authenticated — the
        // policy just grades her below `Read`. That is a known-account
        // refusal (403), distinct from an anonymous visitor (401).
        let outsider_resp = router
            .oneshot(
                axum::http::Request::builder()
                    .uri("/.config")
                    .header("authorization", format!("Bearer {eve_token}"))
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(outsider_resp.status(), axum::http::StatusCode::FORBIDDEN);
    }

    /// End-to-end through the real authorizer chain: a member hitting
    /// `/.accounts` on a members-backed space must see the roster with
    /// themselves marked, not an empty list.
    #[tokio::test]
    async fn accounts_endpoint_reports_the_roster_to_a_member() {
        use tower::ServiceExt;
        let dir = tempfile::tempdir().unwrap();
        let mut deps = test_deps(dir.path());
        let store = crate::multi::users::UserStore::create_empty(dir.path()).unwrap();
        store
            .create_user(
                "bob",
                "bobpw12345",
                false,
                Profile {
                    full_name: Some("Bob Smith".into()),
                    email: None,
                },
            )
            .unwrap();
        store
            .create_user("root", "rootpw12345", true, Profile::default())
            .unwrap();
        let bob_token = store.create_token("bob", "t").unwrap();
        let authenticator = Arc::new(Authenticator::from_secret_bytes(vec![8; 32], "v1".into()));
        deps.auth = InstanceAuth::accounts(store, authenticator, SessionPolicy::default());

        let folder = dir.path().join("members");
        std::fs::create_dir_all(&folder).unwrap();
        let mut members = std::collections::BTreeMap::new();
        members.insert("bob".to_string(), MemberEntry::default());
        let cfg = space_users_model(
            Binding::Prefix {
                prefix: "/m".into(),
            },
            SpaceAccess::None,
            members,
            folder.to_str().unwrap(),
        );
        let inst = build_instance("m", &cfg, &deps);
        let router = inst.router.unwrap();

        let resp = router
            .oneshot(
                axum::http::Request::builder()
                    .uri("/.accounts")
                    .header("authorization", format!("Bearer {bob_token}"))
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), axum::http::StatusCode::OK);
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        let names: Vec<&str> = v
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["username"].as_str().unwrap())
            .collect();
        assert_eq!(names, vec!["bob", "root"], "body was {v}");
        assert_eq!(v[0]["me"], true, "the caller must be marked: {v}");
        assert_eq!(v[0]["fullName"], "Bob Smith");
    }

    /// Public read lets any account in, but the roster is for collaborators:
    /// an account with no entry on the space must not learn who the members
    /// and admins are.
    #[tokio::test]
    async fn accounts_endpoint_hides_the_roster_from_a_public_reader() {
        use tower::ServiceExt;
        let dir = tempfile::tempdir().unwrap();
        let mut deps = test_deps(dir.path());
        let store = crate::multi::users::UserStore::create_empty(dir.path()).unwrap();
        store
            .create_user(
                "bob",
                "bobpw12345",
                false,
                Profile {
                    full_name: Some("Bob Smith".into()),
                    email: None,
                },
            )
            .unwrap();
        store
            .create_user("eve", "evepw12345", false, Profile::default())
            .unwrap();
        store
            .create_user("root", "rootpw12345", true, Profile::default())
            .unwrap();
        let eve_token = store.create_token("eve", "t").unwrap();
        let authenticator = Arc::new(Authenticator::from_secret_bytes(vec![8; 32], "v1".into()));
        deps.auth = InstanceAuth::accounts(store, authenticator, SessionPolicy::default());

        let folder = dir.path().join("public");
        std::fs::create_dir_all(&folder).unwrap();
        let mut members = std::collections::BTreeMap::new();
        members.insert("bob".to_string(), MemberEntry::default());
        let cfg = space_users_model(
            Binding::Prefix {
                prefix: "/p".into(),
            },
            SpaceAccess::Read,
            members,
            folder.to_str().unwrap(),
        );
        let inst = build_instance("p", &cfg, &deps);
        let router = inst.router.unwrap();

        let resp = router
            .oneshot(
                axum::http::Request::builder()
                    .uri("/.accounts")
                    .header("authorization", format!("Bearer {eve_token}"))
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), axum::http::StatusCode::OK);
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v.as_array().unwrap().len(), 1, "body was {v}");
        assert_eq!(v[0]["username"], "eve");
        assert_eq!(v[0]["me"], true);
    }

    #[tokio::test]
    async fn root_folder_space_cannot_read_server_control_files() {
        use tower::ServiceExt;
        let dir = tempfile::tempdir().unwrap();
        let mut deps = test_deps(dir.path());
        let store = crate::multi::users::UserStore::create_empty(dir.path()).unwrap();
        store
            .create_user("admin", "adminpw1", true, Profile::default())
            .unwrap();
        std::fs::write(dir.path().join("spaces.json"), "{}").unwrap();
        std::fs::write(dir.path().join("server.json"), "{}").unwrap();
        std::fs::write(dir.path().join("server.json.tmp"), "{}").unwrap();
        std::fs::write(dir.path().join(crate::auth::MULTI_AUTH_FILE_NAME), "secret").unwrap();
        std::fs::write(dir.path().join("authentication.json"), "provider-secret").unwrap();
        std::fs::write(
            dir.path()
                .join("authentication.11111111-1111-4111-8111-111111111111.tmp"),
            "provider-temp-secret",
        )
        .unwrap();
        std::fs::write(
            dir.path().join(".silverbullet.browser-sessions.json"),
            "browser-session-secret",
        )
        .unwrap();
        std::fs::write(
            dir.path()
                .join(".silverbullet.browser-sessions.22222222-2222-4222-8222-222222222222.tmp"),
            "browser-session-temp-secret",
        )
        .unwrap();
        std::fs::write(dir.path().join("note.md"), "visible").unwrap();
        for directory in [
            "git-keys",
            "git-drafts",
            "git-connections",
            "nodejs-runtime",
        ] {
            std::fs::create_dir(dir.path().join(directory)).unwrap();
            std::fs::write(dir.path().join(directory).join("sample"), "private state").unwrap();
        }
        let authenticator = Arc::new(Authenticator::from_secret_bytes(vec![8; 32], "v1".into()));
        deps.auth = InstanceAuth::accounts(
            store.clone(),
            authenticator.clone(),
            SessionPolicy::default(),
        );

        let mut cfg = space_users_model(
            Binding::Prefix { prefix: "/".into() },
            SpaceAccess::None,
            Default::default(),
            dir.path().to_str().unwrap(),
        );
        cfg.revisions = silverbullet_server_common::RevisionsMode::Managed;
        let instance = build_instance("root", &cfg, &deps);
        assert!(instance.revisions.is_none());
        assert!(
            crate::revisions::git::run(dir.path(), &["rev-parse", "--verify", "HEAD"], &[])
                .is_err()
        );
        let router = instance.router.unwrap();
        let version = store.credential_version("admin").unwrap();
        let jwt = authenticator
            .issue_jwt_with_version("admin", version, 3600)
            .unwrap();
        let get = |path: &str| {
            axum::http::Request::builder()
                .uri(path)
                .header("host", "localhost")
                .header("cookie", format!("auth_localhost={jwt}"))
                .body(axum::body::Body::empty())
                .unwrap()
        };

        assert_eq!(
            router
                .clone()
                .oneshot(get("/.fs/note.md"))
                .await
                .unwrap()
                .status(),
            axum::http::StatusCode::OK
        );
        for path in [
            "/.fs/users.json",
            "/.fs/spaces.json",
            "/.fs/server.json",
            "/.fs/server.json.tmp",
            "/.fs/.silverbullet.session.json",
            "/.fs/git-keys/sample",
            "/.fs/git-drafts/sample",
            "/.fs/git-connections/sample",
            "/.fs/nodejs-runtime/sample",
            "/.revisions/_sync",
            "/.fs/authentication.json",
            "/.fs/authentication.11111111-1111-4111-8111-111111111111.tmp",
            "/.fs/.silverbullet.browser-sessions.json",
            "/.fs/.silverbullet.browser-sessions.22222222-2222-4222-8222-222222222222.tmp",
        ] {
            assert_eq!(
                router.clone().oneshot(get(path)).await.unwrap().status(),
                axum::http::StatusCode::NOT_FOUND,
                "{path} must not expose server control state"
            );
        }

        // NTFS spellings of the same files: trailing dots and spaces, data
        // streams, and 8.3 short names.
        #[cfg(windows)]
        {
            let users_before = std::fs::read(dir.path().join("users.json")).unwrap();
            let dir_listing = std::process::Command::new("cmd")
                .args(["/c", "dir", "/x", "/a"])
                .arg(dir.path())
                .output()
                .unwrap();
            let dir_listing = String::from_utf8_lossy(&dir_listing.stdout).into_owned();
            let short_name = |long: &str| {
                dir_listing.lines().find_map(|line| {
                    let rest = line.trim_end().strip_suffix(long)?.trim_end();
                    let short = rest.rsplit(' ').next()?;
                    short.contains('~').then(|| short.to_string())
                })
            };
            let mut paths: Vec<String> = [
                "/.fs/users.json.",
                "/.fs/users.json%20",
                "/.fs/users.json...",
                "/.fs/users.json::%24DATA",
                "/.fs/spaces.json.",
                "/.fs/spaces.json::%24DATA",
                "/.fs/server.json::%24DATA",
                "/.fs/authentication.json::%24DATA",
                "/.fs/git-keys./sample",
                "/.fs/git-keys::%24INDEX_ALLOCATION/sample",
            ]
            .map(String::from)
            .to_vec();
            for long in [
                "users.json",
                "spaces.json",
                "server.json",
                "authentication.json",
            ] {
                if let Some(short) = short_name(long) {
                    paths.push(format!("/.fs/{short}"));
                }
            }
            for path in &paths {
                assert_eq!(
                    router.clone().oneshot(get(path)).await.unwrap().status(),
                    axum::http::StatusCode::NOT_FOUND,
                    "{path} must not expose server control state"
                );
            }
            if let Some(short) = short_name("users.json") {
                let put = axum::http::Request::builder()
                    .method("PUT")
                    .uri(format!("/.fs/{short}"))
                    .header("host", "localhost")
                    .header("cookie", format!("auth_localhost={jwt}"))
                    .body(axum::body::Body::from("{\"pwned\":true}"))
                    .unwrap();
                let status = router.clone().oneshot(put).await.unwrap().status();
                assert!(!status.is_success(), "PUT {short} answered {status}");
                assert_eq!(
                    std::fs::read(dir.path().join("users.json")).unwrap(),
                    users_before,
                    "PUT {short} must leave users.json alone"
                );
                assert!(
                    std::fs::read_dir(dir.path())
                        .unwrap()
                        .all(|e| e.unwrap().file_name() != std::ffi::OsStr::new(&short)),
                    "PUT {short} must not rename users.json to its short name"
                );
            }
        }
    }

    #[test]
    fn account_resolver_fills_the_profile_for_a_known_user() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::multi::users::UserStore::create_empty(dir.path()).unwrap();
        store
            .create_user(
                "ada",
                "pw123456",
                true,
                crate::multi::users::Profile {
                    full_name: Some("Ada Lovelace".into()),
                    email: Some("ada@example.org".into()),
                },
            )
            .unwrap();
        let cfg = SpaceConfig::test(
            "s",
            Binding::Prefix {
                prefix: "/s".into(),
            },
        );
        let policy = Arc::new(SpaceAccessPolicy::new(
            "s".into(),
            &cfg,
            store.clone(),
            Arc::new(crate::multi::policy::NoAccessExtension),
        ));
        let resolver = account_identity(store, policy);
        assert_eq!(
            resolver.resolve(Some("ada")),
            crate::auth::UserProfile {
                username: Some("ada".into()),
                full_name: Some("Ada Lovelace".into()),
                email: Some("ada@example.org".into()),
            }
        );
        assert_eq!(
            resolver.resolve(Some("ghost")),
            crate::auth::UserProfile {
                username: Some("ghost".into()),
                ..Default::default()
            }
        );
        assert_eq!(resolver.resolve(None), crate::auth::UserProfile::default());
    }

    #[test]
    fn the_account_directory_is_members_plus_admins() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::multi::users::UserStore::create_empty(dir.path()).unwrap();
        store
            .create_user(
                "root",
                "pw123456",
                true,
                crate::multi::users::Profile::default(),
            )
            .unwrap();
        store
            .create_user(
                "ada",
                "pw123456",
                false,
                crate::multi::users::Profile {
                    full_name: Some("Ada Lovelace".into()),
                    email: Some("ada@example.org".into()),
                },
            )
            .unwrap();
        store
            .create_user(
                "zoe",
                "pw123456",
                false,
                crate::multi::users::Profile::default(),
            )
            .unwrap();

        let mut cfg = SpaceConfig::test(
            "S",
            Binding::Prefix {
                prefix: "/s".into(),
            },
        );
        cfg.members
            .insert("ada".to_string(), MemberEntry::default());
        let policy = Arc::new(SpaceAccessPolicy::new(
            "s".into(),
            &cfg,
            store.clone(),
            Arc::new(crate::multi::policy::NoAccessExtension),
        ));
        let resolver = account_identity(store, policy);

        let accounts = resolver
            .accounts()
            .expect("account-managed deployments have a directory");
        let names: Vec<Option<String>> = accounts.iter().map(|a| a.username.clone()).collect();
        assert_eq!(
            names,
            vec![Some("ada".to_string()), Some("root".to_string())]
        );
        assert_eq!(accounts[0].full_name.as_deref(), Some("Ada Lovelace"));
        assert!(accounts.iter().all(|a| a.email.is_none()));
    }

    #[test]
    fn a_deployment_without_accounts_has_no_directory() {
        assert!(crate::auth::username_only().accounts().is_none());
    }

    #[tokio::test]
    async fn custom_access_extension_controls_policy_and_roster() {
        use crate::multi::policy::AccessExtension;
        use tower::ServiceExt;

        /// Only `carol` is granted, on space `c`; `root` gave up admin access.
        struct CarolOnly;
        impl AccessExtension for CarolOnly {
            fn grants(&self, space_id: &str, username: &str) -> Vec<MemberEntry> {
                if space_id == "c" && username == "carol" {
                    vec![MemberEntry::default()]
                } else {
                    Vec::new()
                }
            }
            fn grantees(&self, space_id: &str) -> std::collections::BTreeSet<String> {
                (space_id == "c")
                    .then(|| "carol".to_string())
                    .into_iter()
                    .collect()
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let mut deps = test_deps(dir.path());
        let store = crate::multi::users::UserStore::create_empty(dir.path()).unwrap();
        store
            .create_user("root", "rootpw12345", true, Profile::default())
            .unwrap();
        store
            .create_user("carol", "carolpw12345", false, Profile::default())
            .unwrap();
        let root_token = store.create_token("root", "t").unwrap();
        let carol_token = store.create_token("carol", "t").unwrap();
        let authenticator = Arc::new(Authenticator::from_secret_bytes(vec![8; 32], "v1".into()));
        deps.auth = InstanceAuth::accounts(store, authenticator, SessionPolicy::default());
        deps.access_extension = Arc::new(CarolOnly);

        let folder = dir.path().join("custom");
        std::fs::create_dir_all(&folder).unwrap();
        let cfg = space_users_model(
            Binding::Prefix {
                prefix: "/c".into(),
            },
            SpaceAccess::None,
            std::collections::BTreeMap::from([(
                "root".to_string(),
                MemberEntry::with_role(crate::multi::config::MemberRole::None),
            )]),
            folder.to_str().unwrap(),
        );
        let inst = build_instance("c", &cfg, &deps);
        let router = inst.router.unwrap();

        let resp = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/.fs")
                    .header("authorization", format!("Bearer {carol_token}"))
                    .header("X-Sync-Mode", "true")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        let resp = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/.fs")
                    .header("authorization", format!("Bearer {root_token}"))
                    .header("X-Sync-Mode", "true")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);

        let resp = router
            .oneshot(
                Request::builder()
                    .uri("/.accounts")
                    .header("authorization", format!("Bearer {carol_token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        let names: Vec<&str> = v
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["username"].as_str().unwrap())
            .collect();
        assert_eq!(names, vec!["carol"], "body was {v}");
    }

    #[tokio::test]
    async fn read_only_folders_from_extension_refuse_writes() {
        use crate::multi::policy::AccessExtension;
        use tower::ServiceExt;

        /// `carol` may write space `c`, except in `Library`.
        struct CarolLibraryLocked;
        impl AccessExtension for CarolLibraryLocked {
            fn grants(&self, space_id: &str, username: &str) -> Vec<MemberEntry> {
                if space_id == "c" && username == "carol" {
                    vec![MemberEntry::default()]
                } else {
                    Vec::new()
                }
            }
            fn read_only_folders(&self, space_id: &str, username: Option<&str>) -> Vec<String> {
                if space_id == "c" && username == Some("carol") {
                    vec!["Library".to_string()]
                } else {
                    Vec::new()
                }
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let mut deps = test_deps(dir.path());
        let store = crate::multi::users::UserStore::create_empty(dir.path()).unwrap();
        store
            .create_user("alice", "alicepw12345", true, Profile::default())
            .unwrap();
        store
            .create_user("carol", "carolpw12345", false, Profile::default())
            .unwrap();
        let alice_token = store.create_token("alice", "t").unwrap();
        let carol_token = store.create_token("carol", "t").unwrap();
        let authenticator = Arc::new(Authenticator::from_secret_bytes(vec![8; 32], "v1".into()));
        deps.auth = InstanceAuth::accounts(store, authenticator, SessionPolicy::default());
        deps.access_extension = Arc::new(CarolLibraryLocked);

        let folder = dir.path().join("custom");
        std::fs::create_dir_all(&folder).unwrap();
        let cfg = space_users_model(
            Binding::Prefix {
                prefix: "/c".into(),
            },
            SpaceAccess::None,
            std::collections::BTreeMap::new(),
            folder.to_str().unwrap(),
        );
        let inst = build_instance("c", &cfg, &deps);
        let router = inst.router.unwrap();
        let send = |method: &str, uri: &str, token: &str, body: &'static str| {
            let router = router.clone();
            let request = Request::builder()
                .method(method)
                .uri(uri)
                .header("authorization", format!("Bearer {token}"))
                .header("X-Sync-Mode", "true")
                .body(Body::from(body))
                .unwrap();
            async move { router.oneshot(request).await.unwrap() }
        };

        // alice (no rules) writes the file carol will find locked.
        let resp = send("PUT", "/.fs/Library/a.md", &alice_token, "hi").await;
        assert_eq!(resp.status(), StatusCode::OK);

        let resp = send("PUT", "/.fs/Library/a.md", &carol_token, "changed").await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let resp = send("PUT", "/.fs/Journal/a.md", &carol_token, "hi").await;
        assert_eq!(resp.status(), StatusCode::OK);
        let resp = send("DELETE", "/.fs/Library/", &carol_token, "").await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let resp = send("PUT", "/.fs/Library/New/", &carol_token, "").await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let resp = send("DELETE", "/.fs/Library/a.md", &carol_token, "").await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        // On a case-insensitive disk `library/` is `Library/`, and a write
        // there would re-case the locked folder out from under its rule.
        let resp = send("PUT", "/.fs/library/b.md", &carol_token, "hi").await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let resp = send("PUT", "/.fs/LIBRARY/a.md", &carol_token, "changed").await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let resp = send("DELETE", "/.fs/library/", &carol_token, "").await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let on_disk: Vec<String> = std::fs::read_dir(&folder)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert!(on_disk.contains(&"Library".to_string()), "{on_disk:?}");
        assert!(!on_disk.contains(&"library".to_string()), "{on_disk:?}");

        let resp = send("GET", "/.fs/Library/a.md", &carol_token, "").await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers()["X-Permission"], "ro");
        let resp = send("HEAD", "/.fs/Library/a.md", &carol_token, "").await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers()["X-Permission"], "ro");
        let resp = send("GET", "/.fs/Journal/a.md", &carol_token, "").await;
        assert_eq!(resp.headers()["X-Permission"], "rw");

        let resp = send("GET", "/.fs?folders=1", &carol_token, "").await;
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        let perm_of = |name: &str| {
            v["files"]
                .as_array()
                .unwrap()
                .iter()
                .find(|f| f["name"] == name)
                .map(|f| f["perm"].clone())
        };
        assert_eq!(
            perm_of("Library/a.md"),
            Some(serde_json::json!("ro")),
            "{v}"
        );
        assert_eq!(
            perm_of("Journal/a.md"),
            Some(serde_json::json!("rw")),
            "{v}"
        );
        assert!(
            v["readOnlyFolders"]
                .as_array()
                .unwrap()
                .contains(&serde_json::json!("Library")),
            "{v}"
        );
    }
}
