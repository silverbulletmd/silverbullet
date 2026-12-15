use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::config::MultiConfig;
use super::validate::FieldError;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerConfig {
    #[serde(default, skip_serializing_if = "serde_json::Map::is_empty")]
    pub login_protection: crate::auth::lockout::settings::Settings,
    pub primary_url: Option<String>,
    #[serde(default = "default_server_name")]
    pub server_name: String,
    #[serde(default = "default_true")]
    pub runtime_api: bool,
    /// Minutes without a Runtime API request before a runtime is stopped
    /// (keeping its index); `0` never stops it.
    #[serde(default = "default_runtime_idle_timeout")]
    pub runtime_idle_timeout: u64,
    /// Whether the MCP endpoint (`/.mcp`) is served. Off until an admin turns
    /// it on, so a `server.json` without the key keeps it off.
    #[serde(default)]
    pub mcp: bool,
    /// Omitted on save when unset, so saving never writes the defaults into `server.json`.
    #[serde(default, skip_serializing_if = "SearchConfig::is_default")]
    pub search: SearchConfig,
    /// Omitted on save when unset, like `search`.
    #[serde(default, skip_serializing_if = "ProxyConfig::is_default")]
    pub proxy: ProxyConfig,
    /// Omitted on save when unset, like `search`.
    #[serde(default, skip_serializing_if = "RuntimeConfig::is_default")]
    pub runtime: RuntimeConfig,
    /// Settings this version does not know, kept on save. A `defaultFont`
    /// from versions with a server-wide default font lands here, ignored.
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// `search` block of `server.json`. Search limits are fixed, so an older
/// `limits` key just lands in `extra`: ignored, and kept on save.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SearchConfig {
    /// Catalog id of the embedding model for semantic search
    /// (`semantic::catalog`); unset means full-text search only. Set from
    /// the dashboard or by hand; read at boot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Kept so settings this version does not know survive a save.
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

impl SearchConfig {
    fn is_default(&self) -> bool {
        self.model.is_none() && self.extra.is_empty()
    }
}

/// `proxy` block of `server.json`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyConfig {
    /// Internal hosts `/.proxy` may reach (`host` or `host:port`, IP literals
    /// allowed). Everything internal is refused unless listed here.
    #[serde(default)]
    pub allow_hosts: Vec<String>,
    /// Kept so settings this version does not know survive a save.
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

impl ProxyConfig {
    fn is_default(&self) -> bool {
        self.allow_hosts.is_empty() && self.extra.is_empty()
    }
}

/// `runtime` block of `server.json`: set by hand, read when the server starts.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeConfig {
    /// Starts headless Chrome without its sandbox, for setups where a
    /// sandboxed launch does not fail but the sandbox does not work either.
    #[serde(default)]
    pub chrome_no_sandbox: bool,
    /// Kept so settings this version does not know survive a save.
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

impl RuntimeConfig {
    fn is_default(&self) -> bool {
        !self.chrome_no_sandbox && self.extra.is_empty()
    }
}

/// A change to some server settings: each field left `None` stays as it is.
#[derive(Debug, Default)]
pub struct ServerConfigPatch {
    pub primary_url: Option<String>,
    pub server_name: Option<String>,
    pub runtime_api: Option<bool>,
    pub mcp: Option<bool>,
    pub runtime_idle_timeout: Option<u64>,
    pub proxy_allow_hosts: Option<Vec<String>>,
}

fn default_true() -> bool {
    true
}

pub const DEFAULT_RUNTIME_IDLE_TIMEOUT: u64 = 30;
/// One week, in minutes.
pub const MAX_RUNTIME_IDLE_TIMEOUT: u64 = 7 * 24 * 60;

fn default_runtime_idle_timeout() -> u64 {
    DEFAULT_RUNTIME_IDLE_TIMEOUT
}

pub fn default_server_name() -> String {
    "SilverBullet".into()
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            login_protection: Default::default(),
            primary_url: None,
            server_name: default_server_name(),
            runtime_api: true,
            runtime_idle_timeout: DEFAULT_RUNTIME_IDLE_TIMEOUT,
            mcp: false,
            search: SearchConfig::default(),
            proxy: ProxyConfig::default(),
            runtime: RuntimeConfig::default(),
            extra: BTreeMap::new(),
        }
    }
}

impl ServerConfig {
    pub fn primary_host(&self) -> Option<String> {
        self.primary_url.as_deref().and_then(|value| {
            let url = reqwest::Url::parse(value).ok()?;
            let host = url.host_str()?.trim_end_matches('.').to_ascii_lowercase();
            Some(match url.port() {
                Some(port) => format!("{host}:{port}"),
                None => host,
            })
        })
    }

    pub fn load(path: &Path) -> Result<Self, String> {
        match std::fs::read_to_string(path) {
            Ok(value) => serde_json::from_str(&value)
                .map_err(|error| format!("invalid server.json: {error}")),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(error) => Err(format!("could not read {}: {error}", path.display())),
        }
    }

    /// Removes `proxy.allowHosts` entries that fail validation, logging each
    /// as an error naming the fix. For a config read at startup, so a stored
    /// entry that is no longer acceptable does not keep the server down.
    pub fn drop_invalid_allow_hosts(&mut self) {
        self.proxy.allow_hosts.retain(|entry| {
            match silverbullet_server_common::egress::validate_allow_host(entry) {
                Ok(_) => true,
                Err(error) => {
                    tracing::error!("ignoring proxy.allowHosts entry in server.json: {error}");
                    false
                }
            }
        });
    }

    pub fn validate(&mut self, _spaces: &MultiConfig) -> Result<(), Vec<FieldError>> {
        crate::auth::lockout::settings::validate(&self.login_protection).map_err(|message| {
            vec![FieldError {
                field: "loginProtection".into(),
                message,
            }]
        })?;
        self.server_name = self.server_name.trim().to_owned();
        if self.server_name.is_empty() || self.server_name.chars().count() > 100 {
            return Err(vec![FieldError {
                field: "serverName".into(),
                message: "server name must contain between 1 and 100 characters".into(),
            }]);
        }
        let mut errors = Vec::new();
        let mut allow_hosts = Vec::new();
        for entry in &self.proxy.allow_hosts {
            match silverbullet_server_common::egress::validate_allow_host(entry) {
                Ok(normalized) if !allow_hosts.contains(&normalized) => {
                    allow_hosts.push(normalized)
                }
                Ok(_) => {}
                Err(error) => errors.push(FieldError {
                    field: "proxy.allowHosts".into(),
                    message: error.to_string(),
                }),
            }
        }
        if !errors.is_empty() {
            return Err(errors);
        }
        self.proxy.allow_hosts = allow_hosts;
        let Some(value) = &self.primary_url else {
            return Ok(());
        };
        let origin = canonical_origin(value).map_err(|message| {
            vec![FieldError {
                field: "primaryUrl".into(),
                message,
            }]
        })?;
        self.primary_url = Some(origin);
        Ok(())
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        use std::io::Write;
        let tmp = path.with_extension("json.tmp");
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp).map_err(|error| error.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))
                .map_err(|error| error.to_string())?;
        }
        let json = serde_json::to_vec_pretty(self).map_err(|error| error.to_string())?;
        file.write_all(&json)
            .and_then(|_| file.sync_all())
            .map_err(|error| error.to_string())?;
        drop(file);
        std::fs::rename(&tmp, path).map_err(|error| error.to_string())
    }
}

pub fn canonical_origin(value: &str) -> Result<String, String> {
    let authority = value
        .split_once("://")
        .map(|(_, rest)| rest.split('/').next().unwrap_or(rest))
        .unwrap_or("");
    if value.trim() != value || value.chars().any(char::is_control) || authority.contains('@') {
        return Err("the primary URL must be an origin without credentials".into());
    }
    let url =
        reqwest::Url::parse(value).map_err(|_| "enter a valid HTTP or HTTPS origin".to_string())?;
    if url.host_str().is_none() {
        return Err("the primary URL requires a hostname".into());
    }
    if !matches!(url.scheme(), "https" | "http") {
        return Err("use an HTTP or HTTPS origin".into());
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
        || value
            .split_once("://")
            .and_then(|(_, rest)| rest.split_once('/'))
            .is_some_and(|(_, path)| !path.is_empty())
        || value.contains('\\')
    {
        return Err(
            "the primary URL must be an origin without credentials, path, query, or fragment"
                .into(),
        );
    }
    Ok(url.origin().ascii_serialization())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_legacy_default_font_loads_and_is_ignored() {
        let mut config: ServerConfig = serde_json::from_str(r#"{"defaultFont":"inter"}"#).unwrap();
        config.validate(&MultiConfig::default()).unwrap();
        assert_eq!(config.extra["defaultFont"], "inter");
    }

    #[test]
    fn invalid_allow_hosts_are_dropped_on_load_but_refused_by_validate() {
        let mut config: ServerConfig = serde_json::from_str(
            r#"{"proxy":{"allowHosts":["localhost","localhost:11434","nas.local","x/y"]}}"#,
        )
        .unwrap();
        assert!(config.clone().validate(&MultiConfig::default()).is_err());
        config.drop_invalid_allow_hosts();
        assert_eq!(config.proxy.allow_hosts, ["localhost:11434", "nas.local"]);
        config.validate(&MultiConfig::default()).unwrap();
    }

    #[test]
    fn runtime_defaults_enabled_and_preserves_opt_out() {
        let config: ServerConfig = serde_json::from_str("{}").unwrap();
        assert_eq!(serde_json::to_value(config).unwrap()["runtimeApi"], true);
        let config: ServerConfig = serde_json::from_str(r#"{"runtimeApi":false}"#).unwrap();
        assert_eq!(serde_json::to_value(config).unwrap()["runtimeApi"], false);
    }

    #[test]
    fn server_config_mcp_defaults_false_and_roundtrips() {
        let config: ServerConfig = serde_json::from_str("{}").unwrap();
        assert!(!config.mcp);
        assert!(!ServerConfig::default().mcp);
        assert_eq!(serde_json::to_value(config).unwrap()["mcp"], false);
        let config: ServerConfig = serde_json::from_str(r#"{"mcp":true}"#).unwrap();
        assert!(config.mcp);
        assert_eq!(serde_json::to_value(config).unwrap()["mcp"], true);
    }

    #[test]
    fn validates_canonical_origins() {
        assert_eq!(
            canonical_origin("https://Manager.Example.test:443/").unwrap(),
            "https://manager.example.test"
        );
        for value in [
            "http://localhost:3000",
            "http://manager.localhost:3000",
            "http://127.0.0.1:3000",
            "http://[::1]:3000",
            "http://192.168.1.20:3000",
            "http://notes.home:3000",
        ] {
            assert!(canonical_origin(value).is_ok(), "{value}");
        }
        for value in [
            "ftp://example.test",
            "https://user@example.test",
            "https://example.test/path",
            "https://example.test/?query",
            "https://example.test/#fragment",
            "https://example.test\\path",
        ] {
            assert!(canonical_origin(value).is_err(), "{value}");
        }
    }

    #[test]
    fn chrome_no_sandbox_is_off_unless_set_and_kept_on_save() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("server.json");
        assert!(!ServerConfig::default().runtime.chrome_no_sandbox);
        std::fs::write(&path, r#"{"runtime":{"chromeNoSandbox":true}}"#).unwrap();
        let config = ServerConfig::load(&path).unwrap();
        assert!(config.runtime.chrome_no_sandbox);
        config.save(&path).unwrap();
        let saved: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["runtime"]["chromeNoSandbox"], true, "{saved}");
        ServerConfig::default().save(&path).unwrap();
        let saved: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert!(saved.get("runtime").is_none(), "{saved}");
    }

    #[test]
    fn primary_host_includes_an_explicit_non_default_port() {
        let config = ServerConfig {
            primary_url: Some("http://Manager.Example.test:3000".into()),
            ..Default::default()
        };
        assert_eq!(
            config.primary_host(),
            Some("manager.example.test:3000".into())
        );
    }

    #[test]
    fn saving_without_search_settings_adds_none() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("server.json");
        ServerConfig::default().save(&path).unwrap();
        let saved: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert!(saved.get("search").is_none(), "{saved}");

        std::fs::write(&path, r#"{"serverName":"Notes"}"#).unwrap();
        ServerConfig::load(&path).unwrap().save(&path).unwrap();
        let saved: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert!(saved.get("search").is_none(), "{saved}");
    }

    /// Search limits are no longer configurable; an older `server.json` that
    /// still sets them loads as before and keeps them, ignored, on save.
    #[test]
    fn old_search_limits_load_and_save_back_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("server.json");
        for limits in [
            serde_json::json!({"deadlineMs": 4500}),
            serde_json::json!("fast"),
        ] {
            let search = serde_json::json!({ "limits": limits });
            std::fs::write(&path, serde_json::json!({ "search": search }).to_string()).unwrap();
            let mut config = ServerConfig::load(&path).unwrap();
            config.server_name = "Renamed".into();
            config.save(&path).unwrap();
            let saved: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            assert_eq!(saved["search"], search, "{saved}");
            assert_eq!(saved["serverName"], "Renamed");
        }
    }

    #[test]
    fn search_model_round_trips_and_unknown_search_keys_survive() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("server.json");
        std::fs::write(
            &path,
            r#"{"search":{"model":"multilingual-e5-small","future":{"name":"example"},"limits":{"deadlineMs":4500}}}"#,
        )
        .unwrap();
        let config = ServerConfig::load(&path).unwrap();
        assert_eq!(
            config.search.model.as_deref(),
            Some("multilingual-e5-small")
        );
        config.save(&path).unwrap();
        let saved: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(
            saved["search"],
            serde_json::json!({
                "model": "multilingual-e5-small",
                "future": {"name": "example"},
                "limits": {"deadlineMs": 4500}
            })
        );
        std::fs::write(&path, r#"{"search":{"model":"no-such-model"}}"#).unwrap();
        assert_eq!(
            ServerConfig::load(&path).unwrap().search.model.as_deref(),
            Some("no-such-model"),
            "an unknown id loads; boot warns and stays full-text"
        );
    }

    #[test]
    fn preserves_unknown_fields() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("server.json");
        std::fs::write(
            &path,
            r#"{"future":{"setting":true},"primaryUrl":"https://manager.example.test"}"#,
        )
        .unwrap();
        let mut config = ServerConfig::load(&path).unwrap();
        config.primary_url = Some("https://other.example.test".into());
        config.save(&path).unwrap();
        assert_eq!(
            ServerConfig::load(&path).unwrap().extra["future"]["setting"],
            true
        );
    }
}
