//! The SilverBullet HTTP server library: an `axum` router over
//! `silverbullet_server_common`'s synchronous `SpacePrimitives`. Handlers are thin
//! `async` wrappers that delegate storage I/O to `spawn_blocking` so business
//! logic stays synchronous. The router is reusable, so an embedder can mount
//! additional routes on top of it.

pub mod auth;
pub mod forwarding;
pub mod fs_guard;
pub mod handlers;
pub mod link_resolve;
pub mod listing_cache;
pub mod lua_cache;
pub mod metrics;
pub mod multi;
pub mod page_watch;
pub mod path_rules;
pub mod revisions;
pub mod router;
pub mod runtime;
pub mod search;
pub mod shell;
mod ssr;
pub mod state;
pub mod update_check;
pub mod watcher;

pub use fs_guard::FsGuard;
pub use listing_cache::ListingCachedSpace;
pub use router::{build_router, metrics_router};
pub use state::{ServerState, ServerVersion};
pub use watcher::{start_watcher, start_watcher_for_reading, FsAction, FsEvent, WatchMode};

#[cfg(test)]
mod test_support {
    use crate::state::ServerState;
    use silverbullet_server_common::space::MemorySpacePrimitives;
    use silverbullet_server_common::{BootConfig, RevisionsMode};

    pub async fn wait_for_native_watcher(guard: &crate::FsGuard) {
        tokio::time::timeout(std::time::Duration::from_secs(30), async {
            while guard.forwarding().unwrap().polls() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("native watcher did not become ready");
    }

    /// An `ServerState` backed by a fresh in-memory space and a fresh in-memory
    /// "bundle" (also a MemorySpacePrimitives). Tests seed files as needed.
    pub fn test_state() -> ServerState {
        let bundle = MemorySpacePrimitives::new();
        let space: std::sync::Arc<dyn silverbullet_server_common::SpacePrimitives> =
            std::sync::Arc::new(MemorySpacePrimitives::new());
        let (search, search_gate) = crate::search::in_memory_full_text(space.clone());
        ServerState {
            search,
            search_gate,
            space,
            client_bundle: Box::new(bundle),
            boot_config: BootConfig {
                space_folder_path: "/tmp".into(),
                space_name: "Test".into(),
                index_page: "index".into(),
                read_only: false,
                log_push: false,
                enable_client_encryption: false,
                account_managed: false,
                shell_backend: "local".into(),
                disable_service_worker: true,
                ephemeral_storage: false,
                sync_protocol_version: 2,
                folders: true,
                revisions: RevisionsMode::Disabled,
                public_url: None,
            },
            space_prefixes: Default::default(),
            bundled_repositories: Vec::new(),
            space_folder_path: "/tmp".into(),
            client_space_path: "/tmp".into(),
            version: "test-version".into(),
            host_url_prefix: String::new(),
            additional_head_html: String::new(),
            theme_color: "#fcfcfd".into(),
            space_description: "Powerful and programmable note taking app".into(),
            authorizer: None,
            anonymous_readable: false,
            anonymous_writable: false,
            access_policy: std::sync::Arc::new(crate::auth::AuthorizedPolicy),
            login: None,
            egress: Default::default(),
            shell: crate::shell::ShellConfig {
                enabled: true,
                whitelist: vec![],
            },
            metrics: None,
            runtime: None,
            fs_events: None,
            shutdown: None,
            fs_guard: Default::default(),
            revisions: None,
            identity: crate::auth::username_only(),
            page_watch: std::sync::Arc::new(crate::page_watch::PageWatch::none()),
            mounts: None,
            lua_cache: None,
        }
    }
}
