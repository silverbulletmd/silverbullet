//! The multi-space orchestrator: owns the persisted `MultiConfig`, the built
//! instances, and the swap-on-change lifecycle. Every mutation follows one
//! path: validate -> persist (atomic) -> rebuild changed instances -> swap the
//! routing table.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};

use silverbullet_server_common::starter_kits::{self, PreparedStarter, StarterResult};

use crate::multi::config::{Binding, MountConfig, MultiConfig, SpaceAccess, SpaceConfig};
use crate::multi::instance::{
    build_instance, resolve_folder, InstanceDeps, InstanceStatus, SpaceInstance,
};
use crate::multi::mounts::validate::introduced_mount_problems;
use crate::multi::registry::{Registry, RoutingTable};
use crate::multi::search_policy;
use crate::multi::server_config::{ServerConfig, ServerConfigPatch};
#[cfg(test)]
use crate::multi::validate::root_prefix_conflict_warnings;
use crate::multi::validate::{
    introduced_root_prefix_conflicts_between_scopes, introduced_root_prefix_conflicts_for_primary,
    root_prefix_conflict_warnings_for_primary, validate_for_primary, FieldError,
};

mod install;
#[cfg(test)]
pub(in crate::multi) use install::retire_services;
mod search_model;

#[derive(Debug)]
pub enum ApiError {
    Validation(Vec<FieldError>),
    NotFound,
    /// The request clashes with the current state (409).
    Conflict(String),
    Internal(String),
}

/// What an ordinary account is allowed to learn about a space it can open.
///
/// Deliberately an allowlist, not a redaction of `SpaceConfig`: that type
/// carries `#[serde(flatten)] extra`, so a denylist would expose every field
/// added later by default. Adding a field here is a conscious edit.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VisibleSpace {
    pub id: String,
    pub name: String,
    pub binding: Binding,
    pub access: SpaceAccess,
    /// What the space is for, as its settings say; empty when unset. Members
    /// can see it already: the MCP and public pages show it.
    pub description: String,
    pub can_open: bool,
    /// False when this account's grants unlist the space. Ordinary accounts
    /// never receive such spaces; admins get them marked, to manage them.
    pub listed: bool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedRuntime {
    pub space_name: String,
    #[serde(flatten)]
    pub instance: crate::runtime::RuntimeInstance,
}

pub struct MultiManager {
    /// The data folder `spaces.json` and `server.json` live in. `None` for an
    /// in-memory server, whose configuration is fixed when it starts.
    root: Option<PathBuf>,
    pub(super) git_connections: Mutex<()>,
    deps: InstanceDeps,
    /// Current persisted config + built instances, mutated under one lock so
    /// concurrent admin calls serialize.
    state: Mutex<Inner>,
    registry: Registry,
    /// Usernames that `members` entries are validated against. Set at boot
    /// and refreshable via `set_known_users` as accounts are added/removed.
    known_users: RwLock<BTreeSet<String>>,
    /// Relays mounted spaces' change events into their hosts' served events,
    /// restarted whenever instances are installed.
    relays: crate::multi::mounts::MountRelays,
}

struct Inner {
    server_config: ServerConfig,
    config: MultiConfig,
    instances: HashMap<String, Arc<SpaceInstance>>,
}

/// What a config change takes out of service. Dropping a `SpaceInstance`
/// drops its `RevisionEngine`, whose `Drop` joins the history thread -- and
/// that thread may be inside a `git fetch`/`git push`, bounded by the
/// transfer rather than by `ConnectTimeout`. Doing that under `state`'s lock
/// stalls every admin call on an unrelated space's network round trip, so
/// each mutation declares this *before* taking the lock: locals drop in
/// reverse declaration order, which puts this drop after the guard's.
#[derive(Default)]
struct Retired {
    instances: Vec<Arc<SpaceInstance>>,
    table: Option<Arc<RoutingTable>>,
}

impl Drop for MultiManager {
    fn drop(&mut self) {
        self.shutdown_runtimes();
    }
}

impl MultiManager {
    /// Load spaces.json (hard error when malformed), build all instances, and
    /// return the manager. `known_users` seeds member validation; refresh it
    /// later via `set_known_users` as accounts change.
    pub fn boot(
        root: PathBuf,
        deps: InstanceDeps,
        known_users: BTreeSet<String>,
    ) -> Result<Arc<Self>, String> {
        let config_path = root.join("spaces.json");
        // `load` reads a missing file as no spaces; the sweep must not.
        let config_exists = config_path.exists();
        let mut config = MultiConfig::load(&config_path)?;
        super::git_connection::recover(&root, &mut config)?;
        let server_config = ServerConfig::load(&root.join("server.json"))?;
        Self::start(
            Some(root),
            config,
            server_config,
            config_exists,
            deps,
            known_users,
        )
    }

    /// A manager over `spaces` and `server` as given, with no data folder:
    /// nothing is read from or written to disk besides the space folders,
    /// which must be absolute, and every configuration change is refused.
    /// `deps` must have no `root` either.
    pub fn boot_in_memory(
        mut spaces: MultiConfig,
        server: ServerConfig,
        deps: InstanceDeps,
        known_users: BTreeSet<String>,
    ) -> Result<Arc<Self>, String> {
        if deps.root.is_some() {
            return Err("an in-memory server has no data folder".into());
        }
        for space in spaces.spaces.values_mut() {
            space.normalize();
        }
        Self::start(None, spaces, server, false, deps, known_users)
    }

    fn start(
        root: Option<PathBuf>,
        config: MultiConfig,
        mut server_config: ServerConfig,
        sweep_search: bool,
        deps: InstanceDeps,
        known_users: BTreeSet<String>,
    ) -> Result<Arc<Self>, String> {
        // A stored allowHosts entry that is no longer valid (a loopback host
        // without a port) is dropped, not fatal: the server must still start.
        server_config.drop_invalid_allow_hosts();
        server_config
            .validate(&config)
            .map_err(|errors| format!("invalid server.json: {errors:?}"))?;
        // A space whose folder can't be served safely (it overlaps the data
        // folder's reserved directories, which hold every space's search index
        // and the git keys) is skipped, not fatal: it comes up errored, with
        // the reason in `/api/spaces` and the log (the space's own 503 page stays generic), while
        // the other spaces start. Admin changes still refuse such a folder.
        if let Some(root) = &root {
            for (id, reason) in super::data_root::folder_conflicts(root, &config) {
                tracing::error!(space_id = id.as_str(), "space {id} is skipped: {reason}");
            }
        }
        let primary_host = server_config.primary_host();
        let errors = validate_for_primary(
            &config,
            root.as_deref(),
            &known_users,
            primary_host.as_deref(),
        );
        if !errors.is_empty() {
            let msgs: Vec<String> = errors
                .iter()
                .map(|e| format!("{}: {}", e.field, e.message))
                .collect();
            let source = if root.is_some() {
                "spaces.json"
            } else {
                "space configuration"
            };
            return Err(format!("invalid {source}: {}", msgs.join("; ")));
        }
        for warning in root_prefix_conflict_warnings_for_primary(&config, primary_host.as_deref())
            .into_values()
            .collect::<BTreeSet<_>>()
        {
            tracing::warn!("{warning}");
        }
        deps.runtime_enabled.store(
            server_config.runtime_api,
            std::sync::atomic::Ordering::SeqCst,
        );
        deps.runtime_idle_timeout.store(
            server_config.runtime_idle_timeout.saturating_mul(60),
            std::sync::atomic::Ordering::SeqCst,
        );
        crate::multi::egress_policy().set_allow_hosts(&server_config.proxy.allow_hosts);
        // Before any instance opens its index (see `search_policy::boot`).
        let deps = InstanceDeps {
            search: search_policy::boot(deps.search, &server_config, &config, sweep_search),
            ..deps
        };
        deps.auth
            .login_limits()
            .apply(&server_config.login_protection);
        let instances: HashMap<String, Arc<SpaceInstance>> = config
            .spaces
            .iter()
            .map(|(id, cfg)| (id.clone(), Arc::new(build_instance(id, cfg, &deps))))
            .collect();
        publish_prefix_roots(&instances, primary_host.as_deref());
        deps.mount_directory.publish(&instances);
        let relays = crate::multi::mounts::MountRelays::default();
        relays.restart(&instances);
        let table = RoutingTable::build_for_primary(instances.clone(), primary_host.as_deref());
        Ok(Arc::new(Self {
            root,
            git_connections: Mutex::new(()),
            deps,
            state: Mutex::new(Inner {
                server_config,
                config,
                instances,
            }),
            registry: Registry::new(table),
            known_users: RwLock::new(known_users),
            relays,
        }))
    }

    /// The data folder every configuration change is saved in; an in-memory
    /// server refuses the change.
    pub fn data_root(&self) -> Result<&Path, ApiError> {
        self.root.as_deref().ok_or_else(|| {
            ApiError::Conflict("this server's configuration is fixed when it starts".into())
        })
    }

    /// The server-wide password sign-in budget, live-configured from
    /// `server.json`'s `loginProtection`.
    pub fn login_limits(&self) -> &crate::auth::LockoutTimer {
        self.deps.auth.login_limits()
    }

    pub(super) fn login_protection(&self) -> serde_json::Value {
        self.login_limits().status()
    }

    pub(super) fn set_login_protection(
        &self,
        update: crate::auth::lockout::settings::Update,
    ) -> Result<(), ApiError> {
        let root = self.data_root()?;
        let mut inner = self.state.lock().unwrap();
        let mut config = inner.server_config.clone();
        self.login_limits()
            .update_settings(&mut config.login_protection, update)
            .map_err(|message| {
                ApiError::Validation(vec![FieldError {
                    field: "loginProtection".into(),
                    message,
                }])
            })?;
        config
            .save(&root.join("server.json"))
            .map_err(ApiError::Internal)?;
        self.login_limits().apply(&config.login_protection);
        inner.server_config = config;
        Ok(())
    }

    pub fn primary_url(&self) -> Option<String> {
        self.state.lock().unwrap().server_config.primary_url.clone()
    }

    pub fn runtime_enabled(&self) -> bool {
        self.deps
            .runtime_enabled
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Minutes, as stored in `server.json`.
    pub fn runtime_idle_timeout(&self) -> u64 {
        self.state
            .lock()
            .unwrap()
            .server_config
            .runtime_idle_timeout
    }

    pub fn mcp_enabled(&self) -> bool {
        self.state.lock().unwrap().server_config.mcp
    }

    pub fn proxy_allow_hosts(&self) -> Vec<String> {
        self.state
            .lock()
            .unwrap()
            .server_config
            .proxy
            .allow_hosts
            .clone()
    }

    pub fn server_name(&self) -> String {
        self.state.lock().unwrap().server_config.server_name.clone()
    }

    /// The server's search (its semantic model, for the admin API).
    pub fn search(&self) -> &crate::search::SpaceSearch {
        &self.deps.search
    }

    pub fn set_primary_url(&self, value: &str) -> Result<(), ApiError> {
        self.set_server_config(ServerConfigPatch {
            primary_url: Some(value.into()),
            ..Default::default()
        })
    }

    /// Applies every field of `patch` together: all of it is checked before
    /// `server.json` is saved once, so a rejected field changes nothing.
    pub fn set_server_config(&self, patch: ServerConfigPatch) -> Result<(), ApiError> {
        let root = self.data_root()?;
        let mut inner = self.state.lock().unwrap();
        let mut config = inner.server_config.clone();
        if let Some(value) = patch.primary_url {
            config.primary_url = Some(value);
        }
        if let Some(value) = patch.server_name {
            config.server_name = value;
        }
        if let Some(value) = patch.runtime_api {
            config.runtime_api = value;
        }
        if let Some(value) = patch.mcp {
            config.mcp = value;
        }
        if let Some(minutes) = patch.runtime_idle_timeout {
            if minutes > super::server_config::MAX_RUNTIME_IDLE_TIMEOUT {
                return Err(ApiError::Validation(vec![FieldError {
                    field: "runtimeIdleTimeout".into(),
                    message: format!(
                        "runtimeIdleTimeout must be at most {} minutes",
                        super::server_config::MAX_RUNTIME_IDLE_TIMEOUT
                    ),
                }]));
            }
            config.runtime_idle_timeout = minutes;
        }
        if let Some(hosts) = patch.proxy_allow_hosts {
            config.proxy.allow_hosts = hosts;
        }
        config
            .validate(&inner.config)
            .map_err(ApiError::Validation)?;
        let current_primary = inner.server_config.primary_host();
        let proposed_primary = config.primary_host();
        let known_users = self.known_users.read().unwrap().clone();
        let errors = validate_for_primary(
            &inner.config,
            Some(root),
            &known_users,
            proposed_primary.as_deref(),
        );
        if !errors.is_empty() {
            return Err(ApiError::Validation(errors));
        }
        let errors = introduced_root_prefix_conflicts_between_scopes(
            &inner.config,
            current_primary.as_deref(),
            &inner.config,
            proposed_primary.as_deref(),
        );
        if !errors.is_empty() {
            return Err(ApiError::Validation(errors));
        }
        config
            .save(&root.join("server.json"))
            .map_err(ApiError::Internal)?;
        self.deps
            .runtime_enabled
            .store(config.runtime_api, std::sync::atomic::Ordering::SeqCst);
        self.deps.runtime_idle_timeout.store(
            config.runtime_idle_timeout * 60,
            std::sync::atomic::Ordering::SeqCst,
        );
        crate::multi::egress_policy().set_allow_hosts(&config.proxy.allow_hosts);
        if !config.runtime_api {
            for instance in inner.instances.values() {
                if let Some(runtime) = &instance.runtime {
                    runtime.reset();
                }
            }
        }
        publish_prefix_roots(&inner.instances, proposed_primary.as_deref());
        self.registry.swap(RoutingTable::build_for_primary(
            inner.instances.clone(),
            proposed_primary.as_deref(),
        ));
        inner.server_config = config;
        Ok(())
    }

    pub fn runtime_instances(&self) -> Vec<ManagedRuntime> {
        let runtimes: Vec<_> = self
            .state
            .lock()
            .unwrap()
            .instances
            .values()
            .filter_map(|instance| Some((instance.config.name.clone(), instance.runtime.clone()?)))
            .collect();
        let mut instances: Vec<_> = runtimes
            .into_iter()
            .flat_map(|(space_name, runtime)| {
                runtime
                    .runtime_instances()
                    .into_iter()
                    .map(move |instance| ManagedRuntime {
                        space_name: space_name.clone(),
                        instance,
                    })
            })
            .collect();
        instances.sort_by(|a, b| {
            (&a.space_name, &a.instance.space_id, &a.instance.username).cmp(&(
                &b.space_name,
                &b.instance.space_id,
                &b.instance.username,
            ))
        });
        instances
    }

    pub fn manage_runtime(
        &self,
        id: &str,
        reset: bool,
    ) -> Result<bool, crate::runtime::RuntimeError> {
        let runtimes: Vec<_> = self
            .state
            .lock()
            .unwrap()
            .instances
            .values()
            .filter_map(|instance| instance.runtime.clone())
            .collect();
        for runtime in runtimes {
            if runtime.manage_runtime(id, reset)? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub fn revoke_user_runtime(&self, username: &str) {
        for instance in self.state.lock().unwrap().instances.values() {
            if let Some(runtime) = &instance.runtime {
                runtime.revoke_user(username);
            }
        }
    }

    pub fn shutdown_runtimes(&self) {
        for instance in self.state.lock().unwrap().instances.values() {
            if let Some(runtime) = &instance.runtime {
                runtime.shutdown();
            }
        }
    }

    pub fn registry(&self) -> &Registry {
        &self.registry
    }

    /// The live built instance for `id`, if any — the admin git-sync routes
    /// use this to reach a running space's `RevisionEngine` and resolved
    /// folder, since they are not nested inside that space's own router.
    pub fn instance(&self, id: &str) -> Option<Arc<SpaceInstance>> {
        self.state.lock().unwrap().instances.get(id).cloned()
    }

    /// Tells clients of `space_id`, and of every running host that mounts
    /// it, that who may write where changed: each is sent one resync, after
    /// which clients re-fetch their listings. Nothing is rebuilt.
    ///
    /// Cost: on a watched space `own_events` is the raw watcher channel, so
    /// the resync also has the revision engine and search rescan the space,
    /// and a host may get it twice (relayed from its source, and sent here).
    /// Rule edits are rare admin actions, so that is accepted.
    pub fn announce_permission_change(&self, space_id: &str) {
        let inner = self.state.lock().unwrap();
        let announce = |instance: &SpaceInstance| {
            let events = match &instance.mounts {
                Some(mounts) => Some(mounts.served_events()),
                None => instance.own_events.as_ref(),
            };
            if let Some(events) = events {
                // No receivers is fine: nobody is connected.
                let _ = events.send(crate::watcher::FsEvent::resync());
            }
        };
        if let Some(instance) = inner.instances.get(space_id) {
            announce(instance);
        }
        for host in inner.config.hosts_mounting(space_id) {
            if let Some(instance) = inner.instances.get(host) {
                announce(instance);
            }
        }
    }

    /// Replace the set of usernames `members` entries are validated against.
    pub fn set_known_users(&self, users: BTreeSet<String>) {
        *self.known_users.write().unwrap() = users;
    }

    /// Remove `username` from every space's `members` map (e.g. after the
    /// account is deleted, so the membership doesn't linger and point at a
    /// nonexistent user) and, atomically with that sweep, replace
    /// `known_users` with `new_known_users` (normally the store's usernames
    /// *after* the deletion). Both happen while `state`'s lock is held, so no
    /// concurrent `create`/`update`/`set_password` call — each of which reads
    /// `known_users` inside `apply_locked` while also holding `state`'s lock —
    /// can observe a moment where `known_users` has shrunk but a space still
    /// references the deleted user, or vice versa. That was the actual race:
    /// with the sweep and the `known_users` update as two separate critical
    /// sections, a create/update landing between them could validate against
    /// the stale (still-containing-the-deleted-user) `known_users` and
    /// persist a fresh `members` entry for an account that no longer exists —
    /// which then hard-fails the *next* boot, since boot validates against
    /// the current, already-shrunk usernames.
    ///
    /// `known_users` is written first (still a no-op on disk/instances until
    /// `apply_locked` runs below), then the sweep computes whether any space
    /// actually referenced `username`; if none did, this returns early with
    /// `known_users` already updated and no persist/rebuild — still race-free
    /// as a no-op relative to unrelated mutations, which serialize behind the
    /// same lock. Note this acquires `known_users`'s write lock while holding
    /// `state`'s lock — the same nesting order `apply_locked` already uses
    /// when it read-locks `known_users`, so this introduces no lock-order
    /// inversion.
    pub fn remove_member_everywhere(
        &self,
        username: &str,
        new_known_users: BTreeSet<String>,
    ) -> Result<(), ApiError> {
        self.data_root()?;
        let mut retired = Retired::default();
        let mut inner = self.state.lock().unwrap();
        *self.known_users.write().unwrap() = new_known_users;
        // Again under the lock, for a grant made since `forget_user`. The
        // account is already gone, so the member sweep runs either way.
        let forgotten = self
            .deps
            .access_extension
            .forget_user(username)
            .map_err(ApiError::Internal);
        let mut new_config = inner.config.clone();
        let mut changed = false;
        for space in new_config.spaces.values_mut() {
            if space.members.remove(username).is_some() {
                changed = true;
            }
        }
        if changed {
            self.apply_locked(&mut inner, new_config, &mut retired, None, true)?;
        }
        forgotten
    }

    /// Has the access extension drop what it holds for `username`. Run
    /// before the account is deleted, so a failure leaves it in place and
    /// the delete can be retried.
    pub fn forget_user(&self, username: &str) -> Result<(), ApiError> {
        let _inner = self.state.lock().unwrap();
        self.deps
            .access_extension
            .forget_user(username)
            .map_err(ApiError::Internal)
    }

    /// The access extension's refusals for each space whose mounts go from
    /// what `current` has (none for a new space) to something else. A mount
    /// whose source `proposed` no longer has went with that space's delete,
    /// which the extension can't refuse, so it doesn't count as a change.
    fn extension_mount_problems(
        &self,
        current: &MultiConfig,
        proposed: &MultiConfig,
    ) -> Vec<crate::multi::validate::FieldError> {
        let mut ids: Vec<&String> = proposed.spaces.keys().collect();
        ids.sort();
        ids.into_iter()
            .flat_map(|id| {
                let had: Vec<MountConfig> = current
                    .spaces
                    .get(id)
                    .map(|s| &s.mounts[..])
                    .unwrap_or(&[])
                    .iter()
                    .filter(|m| proposed.spaces.contains_key(&m.source))
                    .cloned()
                    .collect();
                let mounts = &proposed.spaces[id].mounts;
                if had == *mounts {
                    return Vec::new();
                }
                self.deps.access_extension.check_mounts(id, &had, mounts)
            })
            .collect()
    }

    /// Validate + persist + rebuild + swap. Called with the state lock held by
    /// the CRUD methods (single mutation path). On validation or persist
    /// failure, `inner` is left completely untouched.
    fn apply_locked(
        &self,
        inner: &mut Inner,
        mut new_config: MultiConfig,
        retired: &mut Retired,
        journal_id: Option<&str>,
        preserve_sync_history: bool,
    ) -> Result<(), ApiError> {
        let root = self.data_root()?;
        inner
            .server_config
            .clone()
            .validate(&new_config)
            .map_err(ApiError::Validation)?;
        let errors = introduced_folder_conflicts(root, &inner.config, &new_config);
        if !errors.is_empty() {
            return Err(ApiError::Validation(errors));
        }
        for (id, config) in &mut new_config.spaces {
            if let Some(previous) = inner.config.spaces.get(id) {
                for (name, entry) in &mut config.members {
                    if !entry.runtime_api_explicit
                        && previous
                            .members
                            .get(name)
                            .is_some_and(|old| !old.runtime_api)
                    {
                        entry.runtime_api = false;
                    }
                    entry.runtime_api_explicit = true;
                    if entry.role == super::config::MemberRole::Read
                        && previous
                            .members
                            .get(name)
                            .is_some_and(|old| old.role == super::config::MemberRole::Write)
                    {
                        entry.runtime_api = false;
                    }
                }
            }
        }
        let known_users = self.known_users.read().unwrap().clone();
        let primary_host = inner.server_config.primary_host();
        let errors = validate_for_primary(
            &new_config,
            Some(root),
            &known_users,
            primary_host.as_deref(),
        );
        if !errors.is_empty() {
            return Err(ApiError::Validation(errors));
        }
        let errors = introduced_root_prefix_conflicts_for_primary(
            &inner.config,
            &new_config,
            primary_host.as_deref(),
        );
        if !errors.is_empty() {
            return Err(ApiError::Validation(errors));
        }
        let errors = self.extension_mount_problems(&inner.config, &new_config);
        if !errors.is_empty() {
            return Err(ApiError::Validation(errors));
        }
        let errors = introduced_mount_problems(&inner.config, &new_config, root);
        if !errors.is_empty() {
            return Err(ApiError::Validation(errors));
        }
        new_config
            .save(&root.join("spaces.json"))
            .map_err(ApiError::Internal)?;
        for (id, instance) in &inner.instances {
            if new_config.spaces.get(id) != Some(&instance.config) {
                // A deleted space's runtime profiles would never be used again.
                if !new_config.spaces.contains_key(id) {
                    if let Some(runtime) = &instance.runtime {
                        runtime.reset();
                    }
                }
                install::retire_services(instance);
            }
        }
        if let Some(id) = journal_id {
            super::git_connection::finish_change(root, id).map_err(ApiError::Internal)?;
        }
        let rebuild = |id: &str, cfg: &SpaceConfig, existing: &SpaceInstance| {
            &existing.config != cfg || (journal_id == Some(id) && !preserve_sync_history)
        };
        self.install_instances(inner, &new_config, &rebuild, preserve_sync_history, retired);
        inner.config = new_config;
        Ok(())
    }

    pub(super) fn change_git(
        &self,
        id: &str,
        preserve_sync_history: bool,
        change: impl FnOnce(&SpaceInstance, &mut SpaceConfig) -> Result<(), String>,
    ) -> Result<(), ApiError> {
        let root = self.data_root()?;
        let mut retired = Retired::default();
        let mut inner = self.state.lock().unwrap();
        let instance = inner.instances.get(id).cloned().ok_or(ApiError::NotFound)?;
        let repo = super::admin_api::syncable_repo(&instance)
            .ok_or_else(|| ApiError::Internal("this space cannot sync".into()))?;
        if instance.config.read_only {
            return Err(ApiError::Internal("this space is read only".into()));
        }
        if let Some(engine) = &instance.revisions {
            engine.quiesce_sync();
        }
        let mut new_config = inner.config.clone();
        let result = (|| {
            super::git_connection::begin_change(root, id, &repo, instance.config.git_sync.clone())
                .map_err(ApiError::Internal)?;
            change(&instance, new_config.spaces.get_mut(id).unwrap())
                .map_err(ApiError::Internal)?;
            super::git_connection::sync_git_config(&repo).map_err(ApiError::Internal)?;
            self.apply_locked(
                &mut inner,
                new_config,
                &mut retired,
                Some(id),
                preserve_sync_history,
            )
        })();
        if result.is_err() {
            super::git_connection::recover(root, &mut inner.config).map_err(ApiError::Internal)?;
            if let Some(engine) = &instance.revisions {
                engine.set_sync_paused(instance.config.git_sync().paused);
            }
        } else if let Some(current) = inner.instances.get(id) {
            if let Some(engine) = &current.revisions {
                engine.set_sync_paused(current.config.git_sync().paused);
            }
        }
        result
    }

    pub fn create(
        &self,
        mut cfg: SpaceConfig,
        starter: PreparedStarter,
    ) -> Result<(String, StarterResult), ApiError> {
        let root = self.data_root()?;
        cfg.normalize();
        let mut retired = Retired::default();
        let mut inner = self.state.lock().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        if cfg.folder.is_empty() {
            cfg.folder = format!("spaces/{id}");
        }
        let folder = resolve_folder(root, &id, &cfg.folder);
        std::fs::create_dir_all(&folder).map_err(|e| {
            ApiError::Validation(vec![FieldError {
                field: "folder".into(),
                message: format!("could not create folder {}: {e}", folder.display()),
            }])
        })?;
        let mut new_config = inner.config.clone();
        new_config.spaces.insert(id.clone(), cfg.clone());
        self.apply_locked(&mut inner, new_config, &mut retired, None, true)?;
        // Copying a large Git starting point must not block other space operations.
        drop(inner);
        let outcome = starter_kits::apply(starter, &folder, &cfg.index_page, &cfg.space_ignore);
        Ok((id, outcome))
    }

    /// Gives `username` a private space of their own at `/<username>`, with
    /// the defaults a new space gets, unless they're already a member of one.
    pub fn ensure_personal_space(&self, username: &str) -> Result<(), ApiError> {
        let is_member = {
            let inner = self.state.lock().unwrap();
            inner
                .instances
                .values()
                .any(|inst| inst.config.members.contains_key(username))
        };
        if is_member {
            return Ok(());
        }
        let cfg: SpaceConfig = serde_json::from_value(serde_json::json!({
            "name": username,
            "binding": { "prefix": format!("/{username}") },
            "members": { username: {} },
        }))
        .map_err(|e| ApiError::Internal(e.to_string()))?;
        self.create(cfg, PreparedStarter::None).map(|_| ())
    }

    pub fn update(&self, id: &str, mut cfg: SpaceConfig) -> Result<(), ApiError> {
        cfg.normalize();
        let mut retired = Retired::default();
        let mut inner = self.state.lock().unwrap();
        if !inner.config.spaces.contains_key(id) {
            return Err(ApiError::NotFound);
        }
        cfg.git_sync = inner
            .config
            .spaces
            .get(id)
            .and_then(|space| space.git_sync.clone());
        cfg.client_identity_path = inner
            .config
            .spaces
            .get(id)
            .and_then(|space| space.client_identity_path.clone());
        cfg.former_prefixes = inner
            .config
            .spaces
            .get(id)
            .map(|space| space.former_prefixes.clone())
            .unwrap_or_default();
        let mut new_config = inner.config.clone();
        new_config.spaces.insert(id.to_string(), cfg);
        self.apply_locked(&mut inner, new_config, &mut retired, None, true)
    }

    /// Removes the space; its folder stays on disk.
    pub fn delete(&self, id: &str) -> Result<(), ApiError> {
        self.remove(id, false).map(|_| ())
    }

    /// Removes the space and permanently deletes its folder. Refused, with
    /// the space kept, when the folder is unsafe to delete
    /// (`data_root::deletable_folder`). The `Ok` message is set when the space
    /// was removed but its folder could not be deleted.
    pub fn delete_with_files(&self, id: &str) -> Result<Option<String>, ApiError> {
        self.remove(id, true)
    }

    fn remove(&self, id: &str, delete_files: bool) -> Result<Option<String>, ApiError> {
        let folder = {
            let mut retired = Retired::default();
            let mut inner = self.state.lock().unwrap();
            if !inner.config.spaces.contains_key(id) {
                return Err(ApiError::NotFound);
            }
            let folder = if delete_files {
                let root = self.data_root()?;
                let folder = super::data_root::deletable_folder(root, &inner.config, id).map_err(
                    |message| {
                        ApiError::Validation(vec![FieldError {
                            field: "deleteFiles".into(),
                            message,
                        }])
                    },
                )?;
                Some(folder)
            } else {
                None
            };
            let mut new_config = inner.config.clone();
            new_config.spaces.remove(id);
            // A mount of the deleted space would be left dangling.
            for space in new_config.spaces.values_mut() {
                space.mounts.retain(|mount| mount.source != id);
            }
            self.apply_locked(&mut inner, new_config, &mut retired, None, true)?;
            // Ids are never reused, so a grant left behind can't come back
            // to life; the delete has already happened and stands.
            if let Err(e) = self.deps.access_extension.forget_space(id) {
                tracing::warn!("space {id} deleted, but forgetting its grants failed: {e}");
            }
            folder
            // The lock, then the retired instance (its watcher and index
            // worker), drop here, before the folder is deleted.
        };
        self.remove_search_index(id);
        self.remove_lua_cache(id);
        let warning = folder.filter(|f| f.exists()).and_then(|folder| {
            let error = std::fs::remove_dir_all(&folder).err()?;
            tracing::warn!("could not delete {}: {error}", folder.display());
            Some(format!(
                "The space was removed, but its folder {} could not be deleted: {error}",
                folder.display()
            ))
        });
        Ok(warning)
    }

    /// Removes a deleted space's indexes in the background
    /// (`SpaceSearch::remove_space`), unless a space with that id exists again.
    fn remove_search_index(&self, id: &str) {
        if !self.state.lock().unwrap().config.spaces.contains_key(id) {
            self.deps.search.remove_space(id);
        }
    }

    /// Removes a deleted space's compiled Lua cache, unless a space with that
    /// id exists again. Its instance, which held the cache open, is retired.
    fn remove_lua_cache(&self, id: &str) {
        let Some(root) = &self.root else { return };
        if !self.state.lock().unwrap().config.spaces.contains_key(id) {
            crate::lua_cache::remove_space_cache(&root.join(crate::lua_cache::LUA_CACHE_DIR), id);
        }
    }

    /// Sweeps the compiled Lua caches now and every day after
    /// (`lua_cache::sweep`), while the manager lives. Needs a tokio runtime.
    pub fn start_lua_cache_sweeps(self: &Arc<Self>) {
        let manager = Arc::downgrade(self);
        crate::lua_cache::spawn_sweeps(move || {
            let Some(manager) = manager.upgrade() else {
                return false;
            };
            manager.sweep_lua_caches();
            true
        });
    }

    fn sweep_lua_caches(&self) {
        let Some(root) = &self.root else { return };
        let live: std::collections::HashSet<String> = self
            .state
            .lock()
            .unwrap()
            .config
            .spaces
            .keys()
            .cloned()
            .collect();
        let codegen =
            crate::handlers::lua_bundle::read_codegen(&*(self.deps.assets.client_bundle)());
        crate::lua_cache::sweep(
            &root.join(crate::lua_cache::LUA_CACHE_DIR),
            &live,
            codegen.as_deref(),
            crate::lua_cache::unix_ms(),
        );
    }

    /// JSON view for GET /spaces: id -> { config,
    /// status: { state: "running"|"errored", reason? } }.
    pub fn list(&self) -> serde_json::Value {
        let inner = self.state.lock().unwrap();
        let mut out = serde_json::Map::new();
        let primary_host = inner.server_config.primary_host();
        let warnings =
            root_prefix_conflict_warnings_for_primary(&inner.config, primary_host.as_deref());
        for (id, inst) in &inner.instances {
            out.insert(id.clone(), space_json(inst, warnings.get(id)));
        }
        serde_json::Value::Object(out)
    }

    /// Every space's id and display name.
    pub fn space_names(&self) -> BTreeMap<String, String> {
        let inner = self.state.lock().unwrap();
        inner
            .instances
            .iter()
            .map(|(id, inst)| (id.clone(), inst.config.name.clone()))
            .collect()
    }

    /// User-facing space list. Administrators can reach every space; ordinary
    /// accounts see public spaces and spaces that explicitly list them as a
    /// member. Computed from the live config on every request so access
    /// changes take effect immediately.
    ///
    /// Returns `VisibleSpace`, not the stored config — see that type.
    pub fn list_accessible(&self, username: &str, admin: bool) -> Vec<VisibleSpace> {
        let mut out = self.list_openable(username, admin);
        if !admin {
            out.retain(|space| space.listed);
        }
        out
    }

    /// `list_accessible` without hiding unlisted spaces: for callers that
    /// decide access (MCP tools, the MCP sign-in screen), not browsing.
    pub fn list_openable(&self, username: &str, admin: bool) -> Vec<VisibleSpace> {
        let inner = self.state.lock().unwrap();
        let mut out: Vec<VisibleSpace> = inner
            .instances
            .iter()
            .filter_map(|(id, inst)| {
                let can_open =
                    crate::auth::AccessPolicy::level_for(&*inst.access_policy, Some(username))
                        > crate::auth::AccessLevel::None;
                let listed =
                    crate::auth::AccessPolicy::listed_for(&*inst.access_policy, Some(username));
                (admin || can_open).then(|| VisibleSpace {
                    id: id.clone(),
                    name: inst.config.name.clone(),
                    binding: inst.config.binding.clone(),
                    access: inst.config.access(),
                    description: inst.config.description.clone(),
                    can_open,
                    listed,
                })
            })
            .collect();
        out.sort_by(|a, b| a.name.cmp(&b.name));
        out
    }

    /// The spaces `username` may put in an MCP grant: each one they can open
    /// and read now, with their own level there. Consent and the dashboard's
    /// grant editor both offer exactly these.
    pub fn grantable(
        &self,
        username: &str,
        admin: bool,
    ) -> Vec<(VisibleSpace, Arc<SpaceInstance>, crate::auth::AccessLevel)> {
        self.list_openable(username, admin)
            .into_iter()
            .filter_map(|space| {
                let instance = self.instance(&space.id)?;
                let level =
                    crate::auth::AccessPolicy::level_for(&*instance.access_policy, Some(username));
                (level >= crate::auth::AccessLevel::Read).then_some((space, instance, level))
            })
            .collect()
    }

    /// JSON view for GET /spaces/{id}; `None` when there is no such space.
    pub fn get(&self, id: &str) -> Option<serde_json::Value> {
        let inner = self.state.lock().unwrap();
        inner.instances.get(id).map(|inst| {
            space_json(
                inst,
                root_prefix_conflict_warnings_for_primary(
                    &inner.config,
                    inner.server_config.primary_host().as_deref(),
                )
                .get(id),
            )
        })
    }

    /// Shallow-merge a partial body into a stored space config.
    ///
    /// The merge runs over the config's own serialization, never over
    /// `space_json`: its derived fields would be captured by the `extra` flatten
    /// and written verbatim into spaces.json.
    ///
    /// A present top-level key replaces that field entirely — `members` in the
    /// body is the complete new membership map, not a delta.
    pub fn patch(
        &self,
        id: &str,
        patch: serde_json::Map<String, serde_json::Value>,
    ) -> Result<(), ApiError> {
        let mut retired = Retired::default();
        let mut inner = self.state.lock().unwrap();
        let Some(existing) = inner.config.spaces.get(id).cloned() else {
            return Err(ApiError::NotFound);
        };
        // A legacy `public` key without an accompanying `access` must still
        // take effect: the base config's own `access` (every stored config
        // is normalized, so it always has one) would otherwise always win
        // and the legacy key would silently do nothing.
        let legacy_public_without_access =
            patch.contains_key("public") && !patch.contains_key("access");
        let mut merged =
            serde_json::to_value(&existing).map_err(|e| ApiError::Internal(e.to_string()))?;
        let obj = merged
            .as_object_mut()
            .ok_or_else(|| ApiError::Internal("space config is not a JSON object".into()))?;
        for (k, v) in patch {
            // Derived keys the API emits itself: ignore rather than reject, so
            // a GET -> edit -> PATCH round-trip works without the caller
            // having to strip what the server just handed it.
            if DERIVED_KEYS.contains(&k.as_str()) {
                continue;
            }
            obj.insert(k, v);
        }
        if legacy_public_without_access {
            obj.remove("access");
        }
        let mut cfg: SpaceConfig = serde_json::from_value(merged).map_err(|e| {
            ApiError::Validation(vec![FieldError {
                field: String::new(),
                message: e.to_string(),
            }])
        })?;
        cfg.git_sync = existing.git_sync.clone();
        cfg.client_identity_path = existing.client_identity_path.clone();
        cfg.former_prefixes = existing.former_prefixes.clone();
        cfg.normalize();
        let mut new_config = inner.config.clone();
        new_config.spaces.insert(id.to_string(), cfg);
        self.apply_locked(&mut inner, new_config, &mut retired, None, true)
    }
}

fn publish_prefix_roots(
    instances: &HashMap<String, Arc<SpaceInstance>>,
    primary_host: Option<&str>,
) {
    let mut scopes: HashMap<Option<String>, Vec<String>> = HashMap::new();
    for inst in instances.values() {
        let roots = scopes
            .entry(inst.config.binding.effective_host_scope(primary_host))
            .or_default();
        if !inst.prefix.is_empty() {
            roots.push(inst.prefix.clone());
        }
    }
    for roots in scopes.values_mut() {
        roots.sort();
    }
    for inst in instances.values() {
        inst.space_prefixes
            .set(scopes[&inst.config.binding.effective_host_scope(primary_host)].clone());
    }
}

/// The folder errors `new` introduces (see `data_root::folder_conflict`): a
/// new space's, or a changed folder's. A space that keeps its folder keeps
/// its conflict without an error: it was skipped at boot and stays errored
/// until its folder is fixed or it is deleted, and other changes to it (a
/// member removed with their account, a rename) or to other spaces must
/// still apply.
fn introduced_folder_conflicts(
    root: &Path,
    current: &MultiConfig,
    new: &MultiConfig,
) -> Vec<FieldError> {
    let mut introduced = super::data_root::folder_conflicts(root, new);
    introduced.retain(|id, _| !kept_folder(current.spaces.get(id), new.spaces.get(id)));
    super::data_root::folder_errors(introduced)
}

/// Whether a space present before (`old`) and after (`new`) a change keeps
/// its folder.
pub(super) fn kept_folder(old: Option<&SpaceConfig>, new: Option<&SpaceConfig>) -> bool {
    old.zip(new)
        .is_some_and(|(old, new)| old.folder == new.folder)
}

/// The keys [`space_json`] adds to a space's config: [`MultiManager::patch`]
/// ignores them.
const DERIVED_KEYS: [&str; 3] = ["status", "bindingWarning", "mountClashes"];

fn space_json(inst: &SpaceInstance, warning: Option<&String>) -> serde_json::Value {
    let mut v = serde_json::to_value(&inst.config).unwrap_or_default();
    v["status"] = match &inst.status {
        InstanceStatus::Errored(reason) => {
            serde_json::json!({ "state": "errored", "reason": reason })
        }
        _ => serde_json::json!({ "state": "running" }),
    };
    if let Some(warning) = warning {
        v["bindingWarning"] = serde_json::json!(warning);
    }
    // Present, `null` when it follows the default (its config omits it).
    v["semanticSearch"] = serde_json::json!(inst.config.semantic_search);
    let clashes = inst
        .mounts
        .as_ref()
        .map(|m| m.hidden_host_files())
        .unwrap_or_default();
    if !clashes.is_empty() {
        v["mountClashes"] = serde_json::json!(clashes);
    }
    v
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::multi::config::{Binding, MemberEntry, MemberRole, SpaceConfig};
    use crate::multi::instance::{AssetFactories, InstanceAuth, InstanceDeps};
    use silverbullet_server_common::space::MemorySpacePrimitives;

    mod in_memory;
    mod listing;
    mod mounts;
    mod search;

    pub(crate) fn deps(root: &std::path::Path) -> InstanceDeps {
        InstanceDeps {
            root: Some(root.to_path_buf()),
            assets: AssetFactories {
                client_bundle: Box::new(|| Box::new(MemorySpacePrimitives::new())),
                base_fs: Box::new(|| Box::new(MemorySpacePrimitives::new())),
            },
            runtime_enabled: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            runtime_availability: crate::runtime::RuntimeAvailability::Available,
            runtime_idle_timeout: Default::default(),
            runtime: Arc::new(|_| None),
            metrics: None,
            auth: InstanceAuth::accounts(
                crate::multi::users::UserStore::create_empty(root).unwrap(),
                std::sync::Arc::new(crate::auth::Authenticator::from_secret_bytes(
                    vec![8; 32],
                    "v1".into(),
                )),
                crate::multi::access::SessionPolicy::default(),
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

    fn payload(name: &str, binding: Binding) -> SpaceConfig {
        SpaceConfig::test(name, binding)
    }

    pub(crate) fn boot(root: &std::path::Path) -> std::sync::Arc<MultiManager> {
        MultiManager::boot(root.to_path_buf(), deps(root), BTreeSet::new()).unwrap()
    }

    fn boot_with_users(root: &std::path::Path, users: &[&str]) -> std::sync::Arc<MultiManager> {
        MultiManager::boot(
            root.to_path_buf(),
            deps(root),
            users.iter().map(|u| u.to_string()).collect(),
        )
        .unwrap()
    }

    fn legacy_root_mix(root: &Path) -> Arc<MultiManager> {
        let config = MultiConfig {
            spaces: [
                (
                    "root".into(),
                    payload("Root", Binding::Prefix { prefix: "".into() }),
                ),
                (
                    "work".into(),
                    payload(
                        "Work",
                        Binding::Prefix {
                            prefix: "/work".into(),
                        },
                    ),
                ),
            ]
            .into_iter()
            .collect(),
        };
        config.save(&root.join("spaces.json")).unwrap();
        boot(root)
    }

    #[tokio::test]
    async fn legacy_root_mix_rejects_expansion_without_changing_disk_or_registry() {
        let dir = tempfile::tempdir().unwrap();
        let m = legacy_root_mix(dir.path());
        let warning = "Root and prefixed bindings share the default hostname: \"Root\" (/), \"Work\" (/work). Move these spaces to separate hostnames or remove the root binding.";
        assert_eq!(
            root_prefix_conflict_warnings(&m.state.lock().unwrap().config),
            HashMap::from([
                ("root".into(), warning.into()),
                ("work".into(), warning.into()),
            ])
        );
        let before_disk = std::fs::read(dir.path().join("spaces.json")).unwrap();
        let before_registry = m.registry().current();
        let error = m
            .create(
                payload(
                    "Wiki",
                    Binding::Prefix {
                        prefix: "/wiki".into(),
                    },
                ),
                PreparedStarter::None,
            )
            .unwrap_err();
        let ApiError::Validation(errors) = error else {
            panic!("{error:?}")
        };
        assert_eq!(errors.len(), 1);
        assert!(errors[0].field.ends_with(".binding"));
        assert_ne!(errors[0].field, "root.binding");
        assert!(errors[0].message.contains("/wiki"));
        assert!(errors[0].message.contains("Root"));
        assert_eq!(
            std::fs::read(dir.path().join("spaces.json")).unwrap(),
            before_disk
        );
        assert!(Arc::ptr_eq(&before_registry, &m.registry().current()));
        assert_eq!(m.list().as_object().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn explicit_primary_hostname_and_implicit_bindings_share_warnings_routes_and_prefixes() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("server.json"),
            r#"{"primaryUrl":"https://manager.example.test"}"#,
        )
        .unwrap();
        let config = MultiConfig {
            spaces: [
                (
                    "root".into(),
                    payload(
                        "Root",
                        Binding::Host {
                            host: "Manager.Example.test.".into(),
                            prefix: String::new(),
                        },
                    ),
                ),
                (
                    "notes".into(),
                    payload(
                        "Notes",
                        Binding::Prefix {
                            prefix: "/notes".into(),
                        },
                    ),
                ),
            ]
            .into_iter()
            .collect(),
        };
        config.save(&dir.path().join("spaces.json")).unwrap();
        let m = boot(dir.path());
        let listed = m.list();
        assert!(listed["root"]["bindingWarning"].as_str().is_some());
        assert!(listed["notes"]["bindingWarning"].as_str().is_some());
        assert_eq!(
            m.instance("root").unwrap().space_prefixes.current(),
            vec!["/notes"]
        );
        assert_eq!(
            m.instance("notes").unwrap().space_prefixes.current(),
            vec!["/notes"]
        );
        assert_eq!(
            m.registry()
                .current()
                .resolve_main("manager.example.test", "/notes/x")
                .unwrap()
                .0
                .id,
            "notes"
        );
        let error = m
            .create(
                payload(
                    "Wiki",
                    Binding::Prefix {
                        prefix: "/wiki".into(),
                    },
                ),
                PreparedStarter::None,
            )
            .unwrap_err();
        assert!(matches!(error, ApiError::Validation(_)));
    }

    #[tokio::test]
    async fn changing_primary_hostname_cannot_introduce_a_cross_representation_root_mix() {
        let dir = tempfile::tempdir().unwrap();
        let m = boot(dir.path());
        m.create(
            payload(
                "Root",
                Binding::Host {
                    host: "manager.example.test".into(),
                    prefix: String::new(),
                },
            ),
            PreparedStarter::None,
        )
        .unwrap();
        m.create(
            payload(
                "Notes",
                Binding::Prefix {
                    prefix: "/notes".into(),
                },
            ),
            PreparedStarter::None,
        )
        .unwrap();
        let error = m
            .set_primary_url("https://manager.example.test")
            .unwrap_err();
        assert!(matches!(error, ApiError::Validation(_)));
        assert_eq!(m.primary_url(), None);
    }

    #[tokio::test]
    async fn legacy_root_mix_accepts_unrelated_patches_and_conflict_removal() {
        for remove_root in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let m = legacy_root_mix(dir.path());
            m.patch(
                "work",
                serde_json::json!({"description": "Updated"})
                    .as_object()
                    .unwrap()
                    .clone(),
            )
            .unwrap();
            assert_eq!(m.get("work").unwrap()["description"], "Updated");
            m.delete(if remove_root { "root" } else { "work" }).unwrap();
            assert_eq!(m.registry().current().instances.len(), 1);
        }
        let dir = tempfile::tempdir().unwrap();
        let m = legacy_root_mix(dir.path());
        m.patch(
            "work",
            serde_json::json!({"binding": {"host": "team.example.com", "prefix": "/work"}})
                .as_object()
                .unwrap()
                .clone(),
        )
        .unwrap();
        assert_eq!(
            m.get("work").unwrap()["binding"]["host"],
            "team.example.com"
        );
        let before_disk = std::fs::read(dir.path().join("spaces.json")).unwrap();
        let before_registry = m.registry().current();
        let error = m
            .patch(
                "work",
                serde_json::json!({"binding": {"prefix": "/work"}})
                    .as_object()
                    .unwrap()
                    .clone(),
            )
            .unwrap_err();
        let ApiError::Validation(errors) = error else {
            panic!("{error:?}")
        };
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].field, "work.binding");
        assert!(errors[0].message.contains("Root"));
        assert_eq!(
            std::fs::read(dir.path().join("spaces.json")).unwrap(),
            before_disk
        );
        assert!(Arc::ptr_eq(&before_registry, &m.registry().current()));
        assert!(root_prefix_conflict_warnings(&m.state.lock().unwrap().config).is_empty());
    }

    #[tokio::test]
    async fn server_name_defaults_and_persists_without_losing_settings() {
        let dir = tempfile::tempdir().unwrap();
        let m = boot(dir.path());
        assert_eq!(m.server_name(), "SilverBullet");
        drop(m);
        std::fs::write(
            dir.path().join("server.json"),
            r#"{"primaryUrl":"https://manager.example.test","future":true}"#,
        )
        .unwrap();
        let m = boot(dir.path());
        m.set_server_config(ServerConfigPatch {
            server_name: Some("  Notebook Server  ".into()),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(m.server_name(), "Notebook Server");
        m.set_primary_url("https://other.example.test").unwrap();
        assert_eq!(m.server_name(), "Notebook Server");
        assert!(m
            .set_server_config(ServerConfigPatch {
                server_name: Some("  ".into()),
                ..Default::default()
            })
            .is_err());
        assert!(m
            .set_server_config(ServerConfigPatch {
                server_name: Some("x".repeat(101)),
                ..Default::default()
            })
            .is_err());
        drop(m);
        let m = boot(dir.path());
        assert_eq!(m.server_name(), "Notebook Server");
        assert_eq!(
            m.primary_url().as_deref(),
            Some("https://other.example.test")
        );
        let persisted = ServerConfig::load(&dir.path().join("server.json")).unwrap();
        assert_eq!(persisted.extra["future"], true);
    }

    #[tokio::test]
    async fn a_stored_loopback_allow_host_without_a_port_does_not_stop_boot() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("server.json"),
            r#"{"proxy":{"allowHosts":["localhost","localhost:11434"]}}"#,
        )
        .unwrap();
        let m = boot(dir.path());
        assert_eq!(m.proxy_allow_hosts(), ["localhost:11434"]);
    }

    #[tokio::test]
    async fn primary_origin_persists_and_accepts_same_host_prefixed_bindings() {
        let dir = tempfile::tempdir().unwrap();
        let m = boot(dir.path());
        assert_eq!(m.primary_url(), None);
        m.set_primary_url("https://Manager.Example.test/").unwrap();
        assert_eq!(
            m.primary_url().as_deref(),
            Some("https://manager.example.test")
        );
        assert!(m
            .create(
                payload(
                    "Notes",
                    Binding::Prefix {
                        prefix: "/notes".into()
                    }
                ),
                PreparedStarter::None
            )
            .is_ok());
        m.create(
            payload(
                "Notes",
                Binding::Host {
                    host: "manager.example.test".into(),
                    prefix: "/wiki".into(),
                },
            ),
            PreparedStarter::None,
        )
        .unwrap();
        m.create(
            payload(
                "Notes",
                Binding::Host {
                    host: "notes.example.test".into(),
                    prefix: String::new(),
                },
            ),
            PreparedStarter::None,
        )
        .unwrap();
        drop(m);
        assert_eq!(
            boot(dir.path()).primary_url().as_deref(),
            Some("https://manager.example.test")
        );
    }

    #[tokio::test]
    async fn primary_origin_accepts_existing_prefix_spaces() {
        let dir = tempfile::tempdir().unwrap();
        let m = boot(dir.path());
        m.create(
            payload(
                "Notes",
                Binding::Prefix {
                    prefix: "/notes".into(),
                },
            ),
            PreparedStarter::None,
        )
        .unwrap();
        m.set_primary_url("https://manager.example.test").unwrap();
        assert!(dir.path().join("server.json").exists());
    }

    #[tokio::test]
    async fn a_legacy_payload_is_normalized_on_create() {
        let dir = tempfile::tempdir().unwrap();
        let manager = boot(dir.path());
        let cfg: SpaceConfig = serde_json::from_str(
            r#"{"name":"W","folder":"w","binding":{"prefix":"/w"},"public":true}"#,
        )
        .unwrap();
        let id = manager.create(cfg, PreparedStarter::None).unwrap().0;
        let stored = manager.get(&id).unwrap();
        assert_eq!(stored["access"], serde_json::json!("write"));
        assert!(stored.get("public").is_none());

        // Update: a legacy `public: false` payload is normalized too.
        let mut cfg: SpaceConfig =
            serde_json::from_str(r#"{"name":"W","binding":{"prefix":"/w"},"public":false}"#)
                .unwrap();
        cfg.folder = stored["folder"].as_str().unwrap().to_string();
        manager.update(&id, cfg).unwrap();
        let stored = manager.get(&id).unwrap();
        assert_eq!(stored["access"], serde_json::json!("none"));
        assert!(stored.get("public").is_none());

        // Patch: the legacy key must take effect, not be a silent no-op.
        for (public, access) in [(true, "write"), (false, "none")] {
            let mut body = serde_json::Map::new();
            body.insert("public".into(), serde_json::json!(public));
            manager.patch(&id, body).unwrap();
            let v = manager.get(&id).unwrap();
            assert_eq!(v["access"], serde_json::json!(access), "{v}");
            assert!(v.get("public").is_none());
        }
    }

    #[tokio::test]
    async fn malformed_config_fails_boot() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("spaces.json"), "{ nope").unwrap();
        assert!(
            MultiManager::boot(dir.path().to_path_buf(), deps(dir.path()), BTreeSet::new())
                .is_err()
        );
    }

    #[tokio::test]
    async fn create_keeps_the_space_and_reports_a_failed_starter() {
        let dir = tempfile::tempdir().unwrap();
        let m = boot(dir.path());
        let (id, result) = m
            .create(
                payload(
                    "Work",
                    Binding::Prefix {
                        prefix: "/work".into(),
                    },
                ),
                PreparedStarter::Kit {
                    id: "nope".into(),
                    interface: None,
                },
            )
            .unwrap();
        assert!(matches!(result, StarterResult::Failed { ref error } if error.contains("nope")));
        assert!(m.get(&id).is_some());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn create_applies_the_starter_without_holding_the_state_lock() {
        let dir = tempfile::tempdir().unwrap();
        let m = boot(dir.path());
        let src = tempfile::tempdir().unwrap();
        // Copying from a FIFO blocks until a writer opens it, pausing the apply.
        let fifo = src.path().join("index.md");
        let c_path = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(c_path.as_ptr(), 0o644) }, 0);
        let creator = {
            let m = m.clone();
            tokio::task::spawn_blocking(move || {
                m.create(
                    payload(
                        "Work",
                        Binding::Prefix {
                            prefix: "/work".into(),
                        },
                    ),
                    PreparedStarter::Files(src),
                )
            })
        };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let unlocked_while_applying = loop {
            if let Ok(inner) = m.state.try_lock() {
                if !inner.config.spaces.is_empty() {
                    break true;
                }
            }
            if std::time::Instant::now() > deadline {
                break false;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        };
        // Opening the writer releases the blocked copy; how the platform copies
        // a FIFO afterwards is irrelevant here.
        drop(std::fs::OpenOptions::new().write(true).open(&fifo));
        let (id, _) = creator.await.unwrap().unwrap();
        assert!(unlocked_while_applying);
        assert!(m.get(&id).is_some());
    }

    #[tokio::test]
    async fn create_defaults_folder_seeds_index_persists_and_routes() {
        let dir = tempfile::tempdir().unwrap();
        let m = boot(dir.path());
        let id = m
            .create(
                payload(
                    "Work",
                    Binding::Prefix {
                        prefix: "/work".into(),
                    },
                ),
                PreparedStarter::Kit {
                    id: "personal-space".into(),
                    interface: None,
                },
            )
            .unwrap()
            .0;
        assert!(
            std::fs::read_to_string(dir.path().join("spaces").join(&id).join("index.md"))
                .unwrap()
                .contains("Recent quick notes")
        );
        let (inst, prefix) = m
            .registry()
            .current()
            .resolve_main("localhost", "/work/x")
            .unwrap();
        assert_eq!(inst.id, id);
        assert_eq!(prefix, "/work");
        let cfg = crate::multi::config::MultiConfig::load(&dir.path().join("spaces.json")).unwrap();
        assert_eq!(cfg.spaces[&id].name, "Work");
    }

    #[tokio::test]
    async fn duplicate_prefix_is_rejected_and_not_persisted() {
        let dir = tempfile::tempdir().unwrap();
        let m = boot(dir.path());
        m.create(
            payload(
                "A",
                Binding::Prefix {
                    prefix: "/x".into(),
                },
            ),
            PreparedStarter::None,
        )
        .unwrap();
        let e = m
            .create(
                payload(
                    "B",
                    Binding::Prefix {
                        prefix: "/x".into(),
                    },
                ),
                PreparedStarter::None,
            )
            .unwrap_err();
        assert!(matches!(e, ApiError::Validation(_)));
        let cfg = crate::multi::config::MultiConfig::load(&dir.path().join("spaces.json")).unwrap();
        assert_eq!(cfg.spaces.len(), 1);
    }

    #[tokio::test]
    async fn update_rebinds_and_delete_removes_but_keeps_files() {
        let dir = tempfile::tempdir().unwrap();
        let m = boot(dir.path());
        let id = m
            .create(
                payload(
                    "A",
                    Binding::Prefix {
                        prefix: "/a".into(),
                    },
                ),
                PreparedStarter::Kit {
                    id: "personal-space".into(),
                    interface: None,
                },
            )
            .unwrap()
            .0;
        let mut cfg = payload(
            "A",
            Binding::Prefix {
                prefix: "/b".into(),
            },
        );
        cfg.folder = format!("spaces/{id}");
        m.update(&id, cfg).unwrap();
        assert!(m
            .registry()
            .current()
            .resolve_main("localhost", "/a/x")
            .is_none());
        assert!(m
            .registry()
            .current()
            .resolve_main("localhost", "/b/x")
            .is_some());

        m.delete(&id).unwrap();
        assert!(m.registry().current().instances.is_empty());
        assert!(
            dir.path()
                .join("spaces")
                .join(&id)
                .join("index.md")
                .exists(),
            "files kept"
        );
        assert!(matches!(m.delete(&id), Err(ApiError::NotFound)));
    }

    /// `deps` whose client bundle names codegen `cg1`, so instances open a compiled Lua cache.
    fn deps_with_codegen(root: &Path) -> InstanceDeps {
        InstanceDeps {
            assets: AssetFactories {
                client_bundle: Box::new(|| {
                    let bundle = MemorySpacePrimitives::new();
                    silverbullet_server_common::SpacePrimitives::write_file(
                        &bundle,
                        ".client/lua-codegen.json",
                        br#"{"codegen": "cg1"}"#,
                        None,
                    )
                    .unwrap();
                    Box::new(bundle)
                }),
                base_fs: Box::new(|| Box::new(MemorySpacePrimitives::new())),
            },
            ..deps(root)
        }
    }

    fn create_at(m: &MultiManager, name: &str, prefix: &str) -> String {
        m.create(
            payload(
                name,
                Binding::Prefix {
                    prefix: prefix.into(),
                },
            ),
            PreparedStarter::None,
        )
        .unwrap()
        .0
    }

    #[tokio::test]
    async fn delete_removes_the_spaces_compiled_lua_cache() {
        let dir = tempfile::tempdir().unwrap();
        let m = MultiManager::boot(
            dir.path().into(),
            deps_with_codegen(dir.path()),
            BTreeSet::new(),
        )
        .unwrap();
        let gone = create_at(&m, "Gone", "/gone");
        let kept = create_at(&m, "Kept", "/kept");
        let caches = dir.path().join(crate::lua_cache::LUA_CACHE_DIR);
        assert!(caches.join(&gone).join("cg1").is_dir());
        m.delete(&gone).unwrap();
        assert!(!caches.join(&gone).exists());
        assert!(caches.join(&kept).join("cg1").is_dir());
    }

    #[tokio::test]
    async fn lua_cache_sweep_removes_unknown_spaces_but_not_open_ones() {
        let dir = tempfile::tempdir().unwrap();
        let m = MultiManager::boot(
            dir.path().into(),
            deps_with_codegen(dir.path()),
            BTreeSet::new(),
        )
        .unwrap();
        let live = create_at(&m, "Live", "/live");
        let caches = dir.path().join(crate::lua_cache::LUA_CACHE_DIR);
        std::fs::create_dir_all(caches.join("ghost/cg1")).unwrap();
        m.start_lua_cache_sweeps();
        for _ in 0..200 {
            if !caches.join("ghost").exists() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(!caches.join("ghost").exists());
        assert!(caches.join(&live).join("cg1").is_dir());
    }

    #[tokio::test]
    async fn delete_with_files_removes_the_folder_but_refuses_the_data_folder() {
        let dir = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let m = boot(dir.path());
        let create = |name: &str, prefix: &str, folder: &str| {
            let mut cfg = payload(
                name,
                Binding::Prefix {
                    prefix: prefix.into(),
                },
            );
            cfg.folder = folder.into();
            m.create(cfg, PreparedStarter::None).unwrap().0
        };
        let root_space = create("Root", "/root", ".");
        let at = |name: &str| elsewhere.path().join(name).to_string_lossy().into_owned();
        let notes = create("Notes", "/notes", &at("notes"));
        let other = create("Other", "/other", &at("other"));
        std::fs::write(elsewhere.path().join("notes/page.md"), "gone").unwrap();
        std::fs::write(elsewhere.path().join("other/page.md"), "kept").unwrap();

        let e = m.delete_with_files(&root_space).unwrap_err();
        assert!(
            matches!(&e, ApiError::Validation(errors) if errors[0].field == "deleteFiles"),
            "{e:?}"
        );
        assert!(
            m.get(&root_space).is_some(),
            "a refused delete keeps the space"
        );

        assert_eq!(m.delete_with_files(&notes).unwrap(), None);
        assert!(m.get(&notes).is_none());
        assert!(!elsewhere.path().join("notes").exists(), "folder deleted");
        assert!(m.get(&other).is_some());
        assert!(
            elsewhere.path().join("other/page.md").exists(),
            "other space untouched"
        );
        assert!(dir.path().join("spaces.json").exists(), "data folder kept");
    }

    #[tokio::test]
    async fn ensure_personal_space_creates_one_private_space_per_user() {
        let dir = tempfile::tempdir().unwrap();
        let m = boot(dir.path());
        m.set_known_users(["morgan".to_string()].into_iter().collect());

        m.ensure_personal_space("morgan").unwrap();
        m.ensure_personal_space("morgan").unwrap();

        let cfg = crate::multi::config::MultiConfig::load(&dir.path().join("spaces.json")).unwrap();
        assert_eq!(cfg.spaces.len(), 1);
        let space = cfg.spaces.values().next().unwrap();
        assert_eq!(
            space.binding,
            Binding::Prefix {
                prefix: "/morgan".into()
            }
        );
        assert_eq!(space.access(), SpaceAccess::None);
        assert!(space.members.contains_key("morgan"));
    }

    #[tokio::test]
    async fn remove_member_everywhere_sweeps_all_spaces_and_is_a_noop_when_absent() {
        let dir = tempfile::tempdir().unwrap();
        let m = boot(dir.path());
        m.set_known_users(["bob".to_string(), "eve".to_string()].into_iter().collect());
        let mut a = payload(
            "A",
            Binding::Prefix {
                prefix: "/a".into(),
            },
        );
        a.members.insert("bob".into(), Default::default());
        a.members.insert("eve".into(), Default::default());
        let id_a = m.create(a, PreparedStarter::None).unwrap().0;
        let mut b = payload(
            "B",
            Binding::Prefix {
                prefix: "/b".into(),
            },
        );
        b.members.insert("eve".into(), Default::default());
        let id_b = m.create(b, PreparedStarter::None).unwrap().0;

        let known = ["bob".to_string(), "eve".to_string()]
            .into_iter()
            .collect::<BTreeSet<_>>();
        m.remove_member_everywhere("ghost", known.clone()).unwrap();

        let known_after_bob: BTreeSet<String> = ["eve".to_string()].into_iter().collect();
        m.remove_member_everywhere("bob", known_after_bob).unwrap();
        let cfg = crate::multi::config::MultiConfig::load(&dir.path().join("spaces.json")).unwrap();
        assert!(!cfg.spaces[&id_a].members.contains_key("bob"));
        assert!(
            cfg.spaces[&id_a].members.contains_key("eve"),
            "unrelated member untouched"
        );
        assert!(cfg.spaces[&id_b].members.contains_key("eve"));
    }

    /// Regression test for the delete-user race: once `known_users` has been
    /// shrunk atomically with the membership sweep, a subsequent config
    /// mutation that tries to reintroduce the deleted user as a member must
    /// be rejected by validation — it should never be possible to persist a
    /// `members` entry for a user `remove_member_everywhere` already erased
    /// from `known_users`.
    #[tokio::test]
    async fn remove_member_everywhere_shrinks_known_users_atomically_with_sweep() {
        let dir = tempfile::tempdir().unwrap();
        let m = boot(dir.path());
        m.set_known_users(["bob".to_string()].into_iter().collect());
        let mut a = payload(
            "A",
            Binding::Prefix {
                prefix: "/a".into(),
            },
        );
        a.members.insert("bob".into(), Default::default());
        m.create(a, PreparedStarter::None).unwrap();

        // Simulate deleting "bob": the store's usernames no longer include
        // him, and that's exactly what's passed in as the new known-users
        // set alongside the sweep.
        m.remove_member_everywhere("bob", BTreeSet::new()).unwrap();

        // A racing create that tries to add "bob" as a member must now be
        // rejected — known_users was shrunk atomically with the sweep, not
        // as some later, separate step.
        let mut b = payload(
            "B",
            Binding::Prefix {
                prefix: "/b".into(),
            },
        );
        b.members.insert("bob".into(), Default::default());
        let e = m.create(b, PreparedStarter::None).unwrap_err();
        assert!(matches!(e, ApiError::Validation(_)), "{e:?}");
    }

    #[tokio::test]
    async fn admin_edits_cannot_change_the_client_identity_path() {
        let dir = tempfile::tempdir().unwrap();
        let m = boot(dir.path());
        let id = m
            .create(
                payload(
                    "Work",
                    Binding::Prefix {
                        prefix: "/work".into(),
                    },
                ),
                PreparedStarter::None,
            )
            .unwrap()
            .0;
        let mut cfg: SpaceConfig = serde_json::from_value(m.get(&id).unwrap()).unwrap();
        // Only migration writes the value, so seed it behind the manager's back.
        cfg.client_identity_path = Some("/data".into());
        cfg.former_prefixes = vec!["/".into()];
        {
            let mut inner = m.state.lock().unwrap();
            let mut new_config = inner.config.clone();
            new_config.spaces.insert(id.clone(), cfg.clone());
            let mut retired = Retired::default();
            m.apply_locked(&mut inner, new_config, &mut retired, None, true)
                .unwrap();
        }
        let mut body = serde_json::Map::new();
        body.insert("clientIdentityPath".into(), serde_json::json!("/evil"));
        body.insert("formerPrefixes".into(), serde_json::json!(["/evil"]));
        body.insert("name".into(), serde_json::json!("Renamed"));
        m.patch(&id, body).unwrap();
        assert_eq!(m.get(&id).unwrap()["clientIdentityPath"], "/data");
        assert_eq!(
            m.get(&id).unwrap()["formerPrefixes"],
            serde_json::json!(["/"])
        );
        assert_eq!(m.get(&id).unwrap()["name"], "Renamed");
        cfg.client_identity_path = Some("/evil".into());
        cfg.former_prefixes = vec!["/evil".into()];
        m.update(&id, cfg).unwrap();
        assert_eq!(m.get(&id).unwrap()["clientIdentityPath"], "/data");
        assert_eq!(
            m.get(&id).unwrap()["formerPrefixes"],
            serde_json::json!(["/"])
        );
    }

    #[tokio::test]
    async fn patch_updates_one_field_and_preserves_the_rest() {
        let dir = tempfile::tempdir().unwrap();
        let m = boot_with_users(dir.path(), &["bob"]);
        let mut cfg = payload(
            "Work",
            Binding::Prefix {
                prefix: "/work".into(),
            },
        );
        cfg.read_only = true;
        cfg.index_page = "home".into();
        cfg.members.insert("bob".into(), Default::default());
        let id = m.create(cfg, PreparedStarter::None).unwrap().0;

        let mut body = serde_json::Map::new();
        body.insert("name".into(), serde_json::json!("Renamed"));
        m.patch(&id, body).unwrap();

        let v = m.get(&id).unwrap();
        assert_eq!(v["name"], "Renamed");
        assert_eq!(v["readOnly"], true);
        assert_eq!(v["indexPage"], "home");
        assert_eq!(v["binding"]["prefix"], "/work");
        assert!(
            v["members"].get("bob").is_some(),
            "membership was wiped: {v}"
        );
    }

    #[tokio::test]
    async fn patch_replaces_members_wholesale() {
        let dir = tempfile::tempdir().unwrap();
        let m = boot_with_users(dir.path(), &["bob", "carol"]);
        let mut cfg = payload(
            "Work",
            Binding::Prefix {
                prefix: "/work".into(),
            },
        );
        cfg.members.insert("bob".into(), Default::default());
        cfg.members.insert("carol".into(), Default::default());
        let id = m.create(cfg, PreparedStarter::None).unwrap().0;

        let mut body = serde_json::Map::new();
        body.insert("members".into(), serde_json::json!({ "carol": {} }));
        m.patch(&id, body).unwrap();

        let v = m.get(&id).unwrap();
        assert!(v["members"].get("carol").is_some());
        assert!(
            v["members"].get("bob").is_none(),
            "shallow merge must replace the map, not union it: {v}"
        );
    }

    #[tokio::test]
    async fn patch_ignores_derived_keys_and_does_not_persist_them() {
        let dir = tempfile::tempdir().unwrap();
        let m = boot(dir.path());
        let id = m
            .create(
                payload(
                    "Work",
                    Binding::Prefix {
                        prefix: "/work".into(),
                    },
                ),
                PreparedStarter::None,
            )
            .unwrap()
            .0;

        // A naive GET -> edit -> PATCH round-trip hands back the keys the API
        // emitted itself. They must not reach the config's `extra` map.
        let mut body = serde_json::Map::new();
        body.insert("name".into(), serde_json::json!("Renamed"));
        body.insert("status".into(), serde_json::json!({ "state": "running" }));
        body.insert(
            "bindingWarning".into(),
            serde_json::json!("Advisory warning"),
        );
        m.patch(&id, body).unwrap();

        let raw = std::fs::read_to_string(dir.path().join("spaces.json")).unwrap();
        assert!(!raw.contains("\"status\""), "derived key persisted: {raw}");
        assert!(
            !raw.contains("bindingWarning"),
            "derived key persisted: {raw}"
        );
    }
}
