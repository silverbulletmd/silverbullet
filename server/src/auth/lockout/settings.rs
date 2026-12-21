use super::proxy::Proxy;
use super::{Policy, DEFAULT_MAX_CHECKS, DEFAULT_MAX_KEYS};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::num::NonZeroU32;
use std::time::Duration;

/// One layer of login protection settings: the environment, `server.json`'s
/// `loginProtection`, or a Dashboard change. An unset field falls through to
/// the layer below, ending at the defaults derived in `Environment::resolve`.
/// Deserializing enforces the value rules for every layer.
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
pub struct Settings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<NonZeroU32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time: Option<NonZeroU32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ip_limit: Option<NonZeroU32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ip_time: Option<NonZeroU32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pair_limit: Option<NonZeroU32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pair_time: Option<NonZeroU32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_time: Option<NonZeroU32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_concurrent: Option<NonZeroU32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trusted_proxies: Option<Vec<Proxy>>,
}

impl Settings {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    /// `self`, with every field `top` sets replaced by `top`'s.
    fn overlay(&self, top: &Self) -> Self {
        Self {
            enabled: top.enabled.or(self.enabled),
            limit: top.limit.or(self.limit),
            time: top.time.or(self.time),
            ip_limit: top.ip_limit.or(self.ip_limit),
            ip_time: top.ip_time.or(self.ip_time),
            pair_limit: top.pair_limit.or(self.pair_limit),
            pair_time: top.pair_time.or(self.pair_time),
            max_time: top.max_time.or(self.max_time),
            max_concurrent: top.max_concurrent.or(self.max_concurrent),
            trusted_proxies: top
                .trusted_proxies
                .clone()
                .or_else(|| self.trusted_proxies.clone()),
        }
    }

    /// `self`, keeping only the fields `mask` also sets.
    fn masked(&self, mask: &Self) -> Self {
        Self {
            enabled: mask.enabled.and(self.enabled),
            limit: mask.limit.and(self.limit),
            time: mask.time.and(self.time),
            ip_limit: mask.ip_limit.and(self.ip_limit),
            ip_time: mask.ip_time.and(self.ip_time),
            pair_limit: mask.pair_limit.and(self.pair_limit),
            pair_time: mask.pair_time.and(self.pair_time),
            max_time: mask.max_time.and(self.max_time),
            max_concurrent: mask.max_concurrent.and(self.max_concurrent),
            trusted_proxies: mask
                .trusted_proxies
                .as_ref()
                .and(self.trusted_proxies.clone()),
        }
    }

    /// The camelCase names of the fields this layer sets.
    fn fields(&self) -> Vec<String> {
        match serde_json::to_value(self) {
            Ok(Value::Object(map)) => map.into_iter().map(|(field, _)| field).collect(),
            _ => Vec::new(),
        }
    }
}

/// The environment variable behind each field. `SB_LOCKOUT_MAX_KEYS` is not
/// here: counter storage is configured only from the environment.
const ENV: &[(&str, &str)] = &[
    ("enabled", "SB_LOCKOUT_ENABLED"),
    ("limit", "SB_LOCKOUT_LIMIT"),
    ("time", "SB_LOCKOUT_TIME"),
    ("ipLimit", "SB_LOCKOUT_IP_LIMIT"),
    ("ipTime", "SB_LOCKOUT_IP_TIME"),
    ("pairLimit", "SB_LOCKOUT_PAIR_LIMIT"),
    ("pairTime", "SB_LOCKOUT_PAIR_TIME"),
    ("maxTime", "SB_LOCKOUT_MAX_TIME"),
    ("maxConcurrent", "SB_LOGIN_MAX_CONCURRENT"),
    ("trustedProxies", "SB_TRUSTED_PROXIES"),
];
const MAX_KEYS_VAR: &str = "SB_LOCKOUT_MAX_KEYS";
const MIN_MAX_KEYS: usize = 3;

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Update {
    #[serde(default)]
    pub changes: Settings,
    #[serde(default)]
    pub reset: bool,
    #[serde(default)]
    pub confirm_proxies: bool,
}

/// The environment layer, read once at startup, plus the base lockout
/// thresholds that the defaults derive from.
pub(super) struct Environment {
    settings: Settings,
    /// Field name to the environment variable that locks it.
    managed: BTreeMap<&'static str, &'static str>,
    seconds: u64,
    limit: u32,
    max_keys: usize,
}

impl Environment {
    pub(super) fn read(seconds: u64, limit: u32, get: impl Fn(&str) -> Option<String>) -> Self {
        let mut env = Self {
            settings: Settings::default(),
            managed: BTreeMap::new(),
            seconds,
            limit,
            max_keys: DEFAULT_MAX_KEYS,
        };
        for &(field, var) in ENV {
            let Some(raw) = get(var) else { continue };
            let raw = raw.trim();
            // A legacy zero disables counters, even if the file enables them.
            // `ENV` lists `enabled` first, so the zero wins over it.
            if matches!(field, "limit" | "time") && raw == "0" {
                env.settings.enabled = Some(false);
                env.managed.insert("enabled", var);
                env.managed.insert(field, var);
                continue;
            }
            let value = match field {
                "enabled" => match raw {
                    "true" | "1" => Some(json!(true)),
                    "false" | "0" => Some(json!(false)),
                    _ => None,
                },
                "trustedProxies" => Some(json!(raw
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .filter(|s| {
                        let valid = Proxy::parse(s).is_ok();
                        if !valid {
                            tracing::warn!("Ignoring invalid {var} address");
                        }
                        valid
                    })
                    .collect::<Vec<_>>())),
                _ => raw.parse::<u64>().ok().map(Value::from),
            };
            match value.map(|value| serde_json::from_value::<Settings>(json!({ field: value }))) {
                Some(Ok(one)) => {
                    env.settings = env.settings.overlay(&one);
                    env.managed.insert(field, var);
                }
                _ => tracing::warn!(setting = var, "Ignoring invalid login protection override"),
            }
        }
        if let Some(raw) = get(MAX_KEYS_VAR) {
            match raw.trim().parse::<usize>() {
                Ok(n) if n >= MIN_MAX_KEYS => env.max_keys = n,
                _ => tracing::warn!(
                    setting = MAX_KEYS_VAR,
                    "Ignoring invalid login protection override"
                ),
            }
        }
        env
    }

    pub(super) fn managed(&self) -> &BTreeMap<&'static str, &'static str> {
        &self.managed
    }

    pub(super) fn resolve(&self, file: &Settings) -> Policy {
        let s = file.overlay(&self.settings);
        let secs =
            |value: Option<NonZeroU32>, default: u64| value.map_or(default, |v| u64::from(v.get()));
        let seconds = secs(s.time, self.seconds);
        let limit = s.limit.map_or(self.limit, NonZeroU32::get);
        let period = Duration::from_secs(seconds);
        let ip_time = Duration::from_secs(secs(s.ip_time, seconds));
        let pair_time = Duration::from_secs(secs(s.pair_time, 1));
        Policy {
            enabled: limit > 0 && seconds > 0 && s.enabled.unwrap_or(true),
            period,
            limit,
            ip_limit: s.ip_limit.map_or(limit.saturating_mul(3), NonZeroU32::get),
            pair_limit: s
                .pair_limit
                .map_or(limit.div_ceil(2).max(2).min(limit), NonZeroU32::get),
            ip_time,
            pair_time,
            max_time: Duration::from_secs(secs(s.max_time, seconds.saturating_mul(8)))
                .max(period)
                .max(ip_time)
                .max(pair_time),
            max_keys: self.max_keys,
            max_checks: s
                .max_concurrent
                .map_or(DEFAULT_MAX_CHECKS, |v| v.get() as usize),
            proxies: s.trusted_proxies.unwrap_or_default(),
        }
    }

    /// Applies a Dashboard update to the file layer. Leaves `file` unchanged
    /// on error.
    pub(super) fn update(&self, file: &mut Settings, update: Update) -> Result<(), String> {
        for field in update.changes.fields() {
            if let Some(var) = self.managed.get(field.as_str()) {
                return Err(format!("{field} is managed by {var}"));
            }
        }
        let base = if update.reset {
            // Values the environment locks stay saved for when it stops.
            file.masked(&self.settings)
        } else {
            file.clone()
        };
        if let Some(proxies) = &update.changes.trusted_proxies {
            let existing = self.resolve(&base).proxies;
            if !update.confirm_proxies && proxies.iter().any(|p| !existing.contains(p)) {
                return Err("Confirm the new trusted proxies before saving.".into());
            }
        }
        *file = base.overlay(&update.changes);
        Ok(())
    }
}

impl super::LockoutTimer {
    pub(crate) fn update_settings(
        &self,
        file: &mut Settings,
        update: Update,
    ) -> Result<(), String> {
        self.0.env.update(file, update)
    }

    pub(crate) fn apply(&self, file: &Settings) {
        let policy = self.0.env.resolve(file);
        *self.0.policy.write().unwrap() = std::sync::Arc::new(policy);
    }

    pub(crate) fn status(&self) -> Value {
        let p = self.0.policy.read().unwrap();
        let hint = self.0.tunnel.get().filter(|ip| !p.trusts(**ip));
        json!({
            "values":{
                "enabled":p.enabled,"limit":p.limit,"time":p.period.as_secs(),
                "ipLimit":p.ip_limit,"ipTime":p.ip_time.as_secs(),
                "pairLimit":p.pair_limit,"pairTime":p.pair_time.as_secs(),
                "maxTime":p.max_time.as_secs(),"maxKeys":p.max_keys,
                "maxConcurrent":p.max_checks,"trustedProxies":p.proxies
            },
            "managed": self.0.env.managed(),
            "possibleTunnel":hint
        })
    }
}
