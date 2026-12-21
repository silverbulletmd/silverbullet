//! Multi-space server mode: N spaces served from one process, each bound to a
//! URL prefix or hostname, configured via `spaces.json` and managed through
//! the `/.dashboard` UI. See docs/Administration/Server/Dashboard.md.

pub mod access;
pub mod admin_api;
pub mod config;
pub mod dashboard;
pub mod data_root;
pub mod dispatch;
pub mod git_connection;
pub mod instance;
pub mod manager;
pub mod migrate;
pub mod mounts;
pub mod policy;
pub mod registry;
pub(crate) mod search_admin;
pub mod search_policy;
pub mod server_config;
pub mod session_renewal;
pub mod setup;
pub mod setup_api;
pub mod users;
pub mod validate;

fn egress_policy() -> std::sync::Arc<silverbullet_server_common::egress::EgressPolicy> {
    use silverbullet_server_common::egress::EgressPolicy;

    #[cfg(not(test))]
    {
        EgressPolicy::process()
    }
    #[cfg(test)]
    {
        // Parallel tests boot independent servers, each replacing the entire allow list.
        thread_local!(static POLICY: std::sync::Arc<EgressPolicy> = Default::default());
        POLICY.with(std::sync::Arc::clone)
    }
}
