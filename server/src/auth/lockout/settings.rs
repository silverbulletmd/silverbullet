use super::proxy::Proxy;
use super::{Policy, DEFAULT_MAX_CHECKS, DEFAULT_MAX_KEYS};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::time::Duration;

pub type Settings = Map<String, Value>;

const FIELDS: &[(&str, &str)] = &[
    ("enabled", "SB_LOCKOUT_ENABLED"),
    ("limit", "SB_LOCKOUT_LIMIT"),
    ("time", "SB_LOCKOUT_TIME"),
    ("ipLimit", "SB_LOCKOUT_IP_LIMIT"),
    ("ipTime", "SB_LOCKOUT_IP_TIME"),
    ("pairLimit", "SB_LOCKOUT_PAIR_LIMIT"),
    ("pairTime", "SB_LOCKOUT_PAIR_TIME"),
    ("maxTime", "SB_LOCKOUT_MAX_TIME"),
    ("maxConcurrent", "SB_LOGIN_MAX_CONCURRENT"),
    ("maxKeys", "SB_LOCKOUT_MAX_KEYS"),
    ("trustedProxies", "SB_TRUSTED_PROXIES"),
];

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

pub(super) struct Environment {
    values: Settings,
    managed: Settings,
    seconds: u64,
    limit: u32,
}

fn proxies(value: &Value) -> Result<Vec<Proxy>, String> {
    serde_json::from_value::<Vec<String>>(value.clone())
        .map_err(|_| "Trusted proxies must be a list of addresses.".to_owned())?
        .iter()
        .map(|s| Proxy::parse(s))
        .collect()
}

pub fn validate(settings: &Settings) -> Result<(), String> {
    for (field, value) in settings {
        if !FIELDS.iter().any(|(name, _)| name == field) {
            return Err(format!("Unknown login protection setting {field}"));
        }
        match field.as_str() {
            "enabled" if !value.is_boolean() => return Err("Enabled must be a boolean".into()),
            "enabled" => (),
            "trustedProxies" => {
                proxies(value)?;
            }
            _ => {
                let min = if field == "maxKeys" { 3 } else { 1 };
                if !value
                    .as_u64()
                    .is_some_and(|v| (min..=u32::MAX as u64).contains(&v))
                {
                    return Err(format!(
                        "{field} must be a whole number between {min} and {}",
                        u32::MAX
                    ));
                }
            }
        }
    }
    Ok(())
}

impl Environment {
    pub(super) fn read(seconds: u64, limit: u32, get: impl Fn(&str) -> Option<String>) -> Self {
        let mut values = Settings::new();
        let mut managed = Settings::new();
        for &(field, name) in FIELDS {
            let Some(raw) = get(name) else { continue };
            let raw = raw.trim();
            let value = match field {
                "enabled" => match raw {
                    "true" | "1" => Some(json!(true)),
                    "false" | "0" => Some(json!(false)),
                    _ => None,
                },
                "trustedProxies" => {
                    let ips: Vec<_> = raw
                        .split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .filter_map(|s| {
                            Proxy::parse(s)
                                .map(|p| p.name())
                                .map_err(|_| {
                                    tracing::warn!("Ignoring invalid SB_TRUSTED_PROXIES address")
                                })
                                .ok()
                        })
                        .collect();
                    Some(json!(ips))
                }
                "time" => raw.parse::<u64>().ok().map(Value::from),
                "limit" => raw.parse::<u32>().ok().map(Value::from),
                _ => raw
                    .parse::<u32>()
                    .ok()
                    .filter(|v| *v >= if field == "maxKeys" { 3 } else { 1 })
                    .map(Value::from),
            };
            if let Some(value) = value {
                values.insert(field.into(), value);
                managed.insert(field.into(), json!(name));
            } else {
                tracing::warn!(setting = name, "Ignoring invalid login protection override");
            }
        }
        // A legacy zero explicitly disables counters, even if the file enables them.
        for key in ["limit", "time"] {
            if values.get(key).and_then(Value::as_u64) == Some(0) {
                managed.insert("enabled".into(), managed[key].clone());
                values.insert("enabled".into(), json!(false));
            }
        }
        Self {
            values,
            managed,
            seconds,
            limit,
        }
    }

    pub(super) fn resolve(&self, file: &Settings) -> Policy {
        let get = |key: &str| self.values.get(key).or_else(|| file.get(key));
        let number = |key, default| get(key).and_then(Value::as_u64).unwrap_or(default);
        let seconds = number("time", self.seconds);
        let limit = number("limit", self.limit as u64) as u32;
        let ip_time = Duration::from_secs(number("ipTime", seconds));
        let pair_time = Duration::from_secs(number("pairTime", 1));
        let period = Duration::from_secs(seconds);
        Policy {
            enabled: limit > 0
                && seconds > 0
                && get("enabled").and_then(Value::as_bool).unwrap_or(true),
            period,
            limit,
            ip_limit: number("ipLimit", limit.saturating_mul(3) as u64) as u32,
            pair_limit: number("pairLimit", limit.div_ceil(2).max(2).min(limit) as u64) as u32,
            ip_time,
            pair_time,
            max_time: Duration::from_secs(number("maxTime", seconds.saturating_mul(8)))
                .max(period)
                .max(ip_time)
                .max(pair_time),
            max_keys: number("maxKeys", DEFAULT_MAX_KEYS as u64) as usize,
            max_checks: number("maxConcurrent", DEFAULT_MAX_CHECKS as u64) as usize,
            proxies: get("trustedProxies")
                .map(|v| proxies(v).expect("validated proxy addresses"))
                .unwrap_or_default(),
        }
    }

    pub(super) fn update(&self, file: &mut Settings, update: Update) -> Result<(), String> {
        if update.reset {
            file.retain(|field, _| field == "maxKeys" || self.managed.contains_key(field));
        }
        if update.changes.contains_key("maxKeys") {
            return Err("Configure counter storage with SB_LOCKOUT_MAX_KEYS.".into());
        }
        validate(&update.changes)?;
        for (field, value) in update.changes {
            if let Some(name) = self.managed.get(&field) {
                return Err(format!("{field} is managed by {name}"));
            }
            if field == "trustedProxies" && !update.confirm_proxies {
                let existing = self.resolve(file).proxies;
                if proxies(&value)?.iter().any(|ip| !existing.contains(ip)) {
                    return Err("Confirm the new trusted proxies before saving.".into());
                }
            }
            file.insert(field, value);
        }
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
                "maxConcurrent":p.max_checks,"trustedProxies":p.proxies.iter().map(Proxy::name).collect::<Vec<_>>()
            },
            "managed": self.0.env.managed,
            "possibleTunnel":hint
        })
    }
}
