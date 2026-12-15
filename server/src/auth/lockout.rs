use std::collections::HashMap;
use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, FromRequestParts};
use axum::http::request::Parts;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use sha2::{Digest, Sha256};

pub mod proxy;
pub mod settings;
use proxy::Proxy;

const DEFAULT_MAX_KEYS: usize = 32768;
const DEFAULT_MAX_CHECKS: usize = 4;

/// The TCP peer of a request, as login handlers extract it. `serve_unix`
/// reports unix-socket connections as loopback, so this is `None` only where
/// no listener supplied an address (in-process tests).
pub struct ClientPeer(pub Option<IpAddr>);

impl<S: Send + Sync> FromRequestParts<S> for ClientPeer {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Infallible> {
        Ok(Self(
            parts
                .extensions
                .get::<ConnectInfo<SocketAddr>>()
                .map(|ConnectInfo(addr)| addr.ip()),
        ))
    }
}

#[derive(Clone)]
pub struct LockoutTimer(Arc<Shared>);

struct Shared {
    env: settings::Environment,
    policy: RwLock<Arc<Policy>>,
    state: Mutex<State>,
    tunnel: OnceLock<IpAddr>,
}

struct Policy {
    enabled: bool,
    period: Duration,
    limit: u32,
    ip_limit: u32,
    pair_limit: u32,
    ip_time: Duration,
    pair_time: Duration,
    max_time: Duration,
    max_checks: usize,
    max_keys: usize,
    proxies: Vec<Proxy>,
}

impl Policy {
    fn trusts(&self, ip: IpAddr) -> bool {
        self.proxies.iter().any(|proxy| proxy.matches(ip))
    }

    /// Whether `ip` is in a Cloudflare network the operator opted into.
    fn cloudflare(&self, ip: IpAddr) -> bool {
        self.proxies.contains(&Proxy::Cloudflare) && Proxy::Cloudflare.matches(ip)
    }
}

fn header_ip(headers: &HeaderMap, name: &str) -> Option<IpAddr> {
    let ip: IpAddr = headers.get(name)?.to_str().ok()?.parse().ok()?;
    Some(ip.to_canonical())
}

/// The address login limits count against. Starting at the TCP peer, it
/// follows `X-Forwarded-For` from right to left only while the current hop is
/// a trusted proxy. Only a direct connection from an opted-in Cloudflare
/// network may name the client in `CF-Connecting-IP`; local Cloudflare Tunnel
/// connectors use the configured chain instead.
fn client_ip(policy: &Policy, peer: IpAddr, headers: &HeaderMap) -> IpAddr {
    if policy.cloudflare(peer) {
        return header_ip(headers, "cf-connecting-ip").unwrap_or(peer);
    }
    let mut ip = peer;
    for value in headers.get_all("x-forwarded-for").iter().rev() {
        let Ok(chain) = value.to_str() else {
            return ip;
        };
        for hop in chain.rsplit(',') {
            if !policy.trusts(ip) {
                return ip;
            }
            let Ok(next) = hop.trim().parse::<IpAddr>() else {
                return ip;
            };
            // Cloudflare appends the address it saw and vouches for no more.
            if policy.cloudflare(ip) {
                return next.to_canonical();
            }
            ip = next.to_canonical();
        }
    }
    ip
}

#[derive(Default)]
struct State {
    counters: HashMap<Key, Counter>,
    last_cleanup: Option<Instant>,
    checking: usize,
}

type Account = [u8; 32];

#[derive(Clone, Copy, Hash, Eq, PartialEq)]
enum Key {
    Account(Account),
    Source(Option<IpAddr>),
    Pair(Account, Option<IpAddr>),
}

impl Key {
    fn scope(self) -> &'static str {
        match self {
            Self::Account(_) => "account",
            Self::Source(_) => "source",
            Self::Pair(..) => "pair",
        }
    }

    fn limit(self, policy: &Policy) -> u32 {
        match self {
            Self::Account(_) => policy.limit,
            Self::Source(_) => policy.ip_limit,
            Self::Pair(..) => policy.pair_limit,
        }
    }

    fn initial_delay(self, policy: &Policy) -> Duration {
        match self {
            Self::Account(_) => policy.period,
            Self::Source(_) => policy.ip_time,
            Self::Pair(..) => policy.pair_time,
        }
    }
}

#[derive(Default)]
struct Counter {
    pending: u32,
    failures: u32,
    last_failure: Option<Instant>,
    cooldown: Duration,
}

impl Counter {
    fn remaining(&self, now: Instant) -> Duration {
        self.last_failure.map_or(Duration::ZERO, |last| {
            self.cooldown.saturating_sub(now.duration_since(last))
        })
    }

    fn expired(&self, now: Instant, period: Duration) -> bool {
        self.pending == 0
            && self
                .last_failure
                .is_none_or(|last| now.duration_since(last) >= self.cooldown.saturating_add(period))
    }
}

#[derive(Debug)]
pub(crate) struct Throttled {
    seconds: u64,
    scope: &'static str,
}

impl IntoResponse for Throttled {
    fn into_response(self) -> Response {
        let message = if matches!(self.scope, "busy" | "capacity") {
            format!("Sign-in is busy. Try again in {} seconds.", self.seconds)
        } else {
            format!(
                "Too many failed attempts. Try again in {} seconds.",
                self.seconds
            )
        };
        (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, self.seconds.to_string())],
            Json(serde_json::json!({"status":"error","error":message})),
        )
            .into_response()
    }
}

impl LockoutTimer {
    pub fn from_config(seconds: u64, limit: u32) -> Self {
        Self::with_settings(seconds, limit, |name| std::env::var(name).ok())
    }

    fn with_settings(seconds: u64, limit: u32, get: impl Fn(&str) -> Option<String>) -> Self {
        let env = settings::Environment::read(seconds, limit, get);
        let policy = RwLock::new(Arc::new(env.resolve(&settings::Settings::default())));
        Self(Arc::new(Shared {
            env,
            policy,
            state: Mutex::default(),
            tunnel: OnceLock::new(),
        }))
    }

    fn source(&self, peer: Option<IpAddr>, headers: &HeaderMap) -> Option<IpAddr> {
        let peer = peer?.to_canonical();
        let policy = self.0.policy.read().unwrap();
        self.note_possible_tunnel(&policy, peer, headers);
        Some(client_ip(&policy, peer, headers))
    }

    /// Remembers a private peer that sends Cloudflare headers, so the
    /// Dashboard can suggest reviewing it. These headers are only a hint and
    /// never grant proxy trust.
    fn note_possible_tunnel(&self, policy: &Policy, peer: IpAddr, headers: &HeaderMap) {
        let local = match peer {
            IpAddr::V4(v) => v.is_loopback() || v.is_private(),
            IpAddr::V6(v) => v.is_loopback() || v.is_unique_local(),
        };
        if local
            && !policy.trusts(peer)
            && headers.contains_key("cf-ray")
            && header_ip(headers, "cf-connecting-ip").is_some()
            && self.0.tunnel.set(peer).is_ok()
        {
            tracing::warn!(%peer, "Possible Cloudflare Tunnel. Review trusted proxies in Authentication settings.");
        }
    }

    pub(crate) fn begin(
        &self,
        peer: Option<IpAddr>,
        headers: &HeaderMap,
        username: &str,
    ) -> Result<Check, Throttled> {
        let source = self.source(peer, headers);
        let account = Sha256::digest(username.as_bytes()).into();
        self.reserve(source, account, Instant::now())
            .inspect_err(|err| {
                tracing::warn!(
                    event = "login_throttled",
                    ?source,
                    scope = err.scope,
                    retry_after = err.seconds
                );
            })
    }

    fn reserve(
        &self,
        source: Option<IpAddr>,
        account: Account,
        now: Instant,
    ) -> Result<Check, Throttled> {
        let policy = self.0.policy.read().unwrap().clone();
        let mut state = self.0.state.lock().unwrap();
        if state.checking >= policy.max_checks {
            return Err(Throttled {
                seconds: 1,
                scope: "busy",
            });
        }
        let keys = [
            Key::Source(source),
            Key::Account(account),
            Key::Pair(account, source),
        ];
        if policy.enabled {
            if state
                .last_cleanup
                .is_none_or(|last| now.duration_since(last) >= Duration::from_secs(1))
            {
                state.counters.retain(|_, c| !c.expired(now, policy.period));
                state.last_cleanup = Some(now);
            }
            let mut missing = 0;
            let mut denied = None;
            for key in keys {
                let Some(c) = state.counters.get_mut(&key) else {
                    missing += 1;
                    continue;
                };
                if c.expired(now, policy.period) {
                    *c = Counter::default();
                }
                let wait = c.remaining(now);
                // After a cooldown admit one trial. Reserve before hashing so
                // simultaneous requests cannot all consume the last slot.
                let available = key.limit(&policy).saturating_sub(c.failures).max(1);
                if !wait.is_zero() || c.pending >= available {
                    let seconds = wait
                        .as_secs()
                        .saturating_add(u64::from(wait.subsec_nanos() > 0))
                        .max(1);
                    if denied
                        .as_ref()
                        .is_none_or(|d: &Throttled| d.seconds < seconds)
                    {
                        denied = Some(Throttled {
                            seconds,
                            scope: key.scope(),
                        });
                    }
                }
            }
            if let Some(reason) = denied {
                return Err(reason);
            }
            if state.counters.len() + missing > policy.max_keys {
                return Err(Throttled {
                    seconds: 1,
                    scope: "capacity",
                });
            }
            for key in keys {
                state.counters.entry(key).or_default().pending += 1;
            }
        }
        state.checking += 1;
        Ok(Check {
            timer: self.clone(),
            policy,
            keys,
            source,
            outcome: None,
        })
    }
}

// Owned by the blocking job so disconnecting a client cannot free a running slot.
pub(crate) struct Check {
    timer: LockoutTimer,
    policy: Arc<Policy>,
    keys: [Key; 3],
    source: Option<IpAddr>,
    outcome: Option<bool>,
}

impl Check {
    pub(crate) async fn verify(self, verify: impl FnOnce() -> bool + Send + 'static) -> bool {
        tokio::task::spawn_blocking(move || self.finish(verify()))
            .await
            .unwrap_or(false)
    }

    pub(crate) fn finish(mut self, valid: bool) -> bool {
        self.outcome = Some(valid);
        valid
    }
}

impl Drop for Check {
    fn drop(&mut self) {
        let policy = &self.policy;
        let mut state = self.timer.0.state.lock().unwrap();
        let now = Instant::now();
        state.checking -= 1;
        let mut threshold = None;
        for key in self.keys.into_iter().filter(|_| policy.enabled) {
            let Some(c) = state.counters.get_mut(&key) else {
                continue;
            };
            c.pending -= 1;
            match self.outcome {
                Some(true) if !matches!(key, Key::Source(_)) => {
                    c.failures = 0;
                    c.last_failure = None;
                    c.cooldown = Duration::ZERO;
                }
                Some(false) => {
                    c.failures = c.failures.saturating_add(1);
                    c.last_failure = Some(now);
                    if c.failures >= key.limit(policy) {
                        if c.failures == key.limit(policy) {
                            threshold = Some(key.scope());
                        }
                        c.cooldown = if c.cooldown.is_zero() {
                            key.initial_delay(policy)
                        } else {
                            c.cooldown.saturating_mul(2).min(policy.max_time)
                        };
                    }
                }
                _ => {}
            }
            if c.pending == 0 && c.failures == 0 {
                state.counters.remove(&key);
            }
        }
        drop(state);
        if let Some(scope) = threshold {
            tracing::warn!(event="login_threshold",source=?self.source,scope);
        }
        match self.outcome {
            Some(true) => tracing::info!(event="login_verified",source=?self.source),
            Some(false) => tracing::warn!(event="login_failed",source=?self.source),
            None => tracing::error!(event="login_interrupted",source=?self.source),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source(n: u8) -> Option<IpAddr> {
        Some(IpAddr::from([192, 0, 2, n]))
    }

    fn defaults(seconds: u64, limit: u32) -> LockoutTimer {
        LockoutTimer::with_settings(seconds, limit, |_| None)
    }

    #[test]
    fn overrides_control_each_budget_and_resource_bound() {
        let timer = LockoutTimer::with_settings(10, 5, |name| {
            Some(
                match name {
                    "SB_LOCKOUT_IP_LIMIT" => "2",
                    "SB_LOCKOUT_PAIR_LIMIT" => "1",
                    "SB_LOCKOUT_IP_TIME" => "15",
                    "SB_LOCKOUT_PAIR_TIME" => " 7 ",
                    "SB_LOCKOUT_MAX_TIME" => "17",
                    "SB_LOGIN_MAX_CONCURRENT" => "1",
                    "SB_LOCKOUT_MAX_KEYS" => "5",
                    _ => return None,
                }
                .into(),
            )
        });
        let start = |ip, user| timer.reserve(source(ip), [user; 32], Instant::now());
        let job = start(1, 1).unwrap();
        assert_eq!(start(2, 2).err().unwrap().scope, "busy");
        job.finish(false);
        assert_eq!(start(1, 1).err().unwrap().seconds, 7);
        start(1, 2).unwrap().finish(false);
        assert_eq!(start(1, 3).err().unwrap().seconds, 15);
        assert_eq!(start(2, 3).err().unwrap().scope, "capacity");
        for c in timer.0.state.lock().unwrap().counters.values_mut() {
            c.last_failure = Some(Instant::now() - Duration::from_secs(16));
        }
        start(1, 1).unwrap().finish(false);
        assert_eq!(start(1, 3).err().unwrap().seconds, 17);
    }

    #[test]
    fn invalid_overrides_preserve_derived_defaults() {
        let timer = LockoutTimer::with_settings(20, 7, |name| {
            Some(
                match name {
                    "SB_LOCKOUT_MAX_KEYS" => "2",
                    "SB_LOCKOUT_IP_LIMIT" => "4294967296",
                    "SB_LOCKOUT_PAIR_LIMIT" => "bad",
                    "SB_TRUSTED_PROXIES" | "SB_LOCKOUT_LIMIT" | "SB_LOCKOUT_TIME"
                    | "SB_LOCKOUT_ENABLED" => return None,
                    _ => "0",
                }
                .into(),
            )
        });
        let p = timer.0.policy.read().unwrap();
        assert_eq!((p.ip_limit, p.pair_limit), (21, 4));
        assert_eq!(
            (
                p.ip_time.as_secs(),
                p.pair_time.as_secs(),
                p.max_time.as_secs()
            ),
            (20, 1, 160)
        );
        assert_eq!(
            (p.max_checks, p.max_keys),
            (DEFAULT_MAX_CHECKS, DEFAULT_MAX_KEYS)
        );
    }

    #[test]
    fn budgets_are_independent_and_success_preserves_source_history() {
        let timer = defaults(60, 4);
        let now = Instant::now();
        let attempt = |ip, user| timer.reserve(source(ip), [user; 32], now);
        attempt(1, 1).unwrap().finish(false);
        attempt(1, 1).unwrap().finish(false);
        assert_eq!(attempt(1, 1).err().unwrap().scope, "pair");
        attempt(2, 1).unwrap().finish(false);
        attempt(2, 1).unwrap().finish(false);
        assert_eq!(attempt(3, 1).err().unwrap().scope, "account");
        attempt(1, 2).unwrap().finish(true);
        for id in 3..13 {
            attempt(1, id).unwrap().finish(false);
        }
        assert_eq!(attempt(1, 13).err().unwrap().scope, "source");
        attempt(2, 8).unwrap().finish(true);
    }

    #[test]
    fn reservations_bound_concurrency_and_release_on_drop() {
        let timer = defaults(60, 1);
        let start = |id| timer.reserve(source(id), [id; 32], Instant::now());
        let pending = start(1).unwrap();
        assert!(start(1).is_err());
        pending.finish(true);
        let jobs: Vec<_> = (0..DEFAULT_MAX_CHECKS)
            .map(|id| start(id as u8).unwrap())
            .collect();
        assert_eq!(start(10).err().unwrap().scope, "busy");
        drop(jobs);
        start(10).unwrap().finish(true);
        assert!(timer.0.state.lock().unwrap().counters.is_empty());
    }

    #[test]
    fn cooldown_doubles_then_expires_without_extending_on_rejection() {
        let timer = defaults(60, 1);
        let start = || timer.reserve(source(1), [1; 32], Instant::now());
        start().unwrap().finish(false);
        assert_eq!(start().err().unwrap().seconds, 60);
        let age = |seconds| {
            let mut state = timer.0.state.lock().unwrap();
            for c in state.counters.values_mut() {
                c.last_failure = Some(Instant::now() - Duration::from_secs(seconds));
            }
        };
        age(61);
        start().unwrap().finish(false);
        assert_eq!(start().err().unwrap().seconds, 120);
        age(181);
        start().unwrap().finish(true);
        assert!(timer.0.state.lock().unwrap().counters.is_empty());
    }

    #[test]
    fn disabling_cooldowns_keeps_the_worker_cap() {
        for timer in [defaults(60, 0), defaults(0, 1)] {
            let start = || timer.reserve(None, [0; 32], Instant::now());
            start().unwrap().finish(false);
            let jobs: Vec<_> = (0..DEFAULT_MAX_CHECKS).map(|_| start().unwrap()).collect();
            assert!(start().is_err());
            drop(jobs);
        }
    }

    #[test]
    fn only_trusted_peers_can_supply_addresses() {
        let timer = defaults(60, 10);
        timer.apply(
            &serde_json::from_value(
                serde_json::json!({"trustedProxies":["192.0.2.1","192.0.2.2"]}),
            )
            .unwrap(),
        );
        let peer = source;
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            "192.0.2.9, 192.0.2.3, 192.0.2.2".parse().unwrap(),
        );
        assert_eq!(timer.source(peer(1), &headers), source(3));
        assert_eq!(timer.source(peer(4), &headers), source(4));
        assert_eq!(timer.source(None, &headers), None);
        headers.insert("x-forwarded-for", "192.0.2.9, invalid".parse().unwrap());
        assert_eq!(timer.source(peer(1), &headers), source(1));
    }
    #[test]
    fn environment_wins_and_locked_values_survive_reset() {
        let t = LockoutTimer::with_settings(60, 10, |name| {
            (name == "SB_LOCKOUT_LIMIT").then(|| "4".to_string())
        });
        let mut file = serde_json::from_value(serde_json::json!({"limit":7,"time":15})).unwrap();
        t.apply(&file);
        assert_eq!(t.status()["values"]["limit"], 4);
        assert_eq!(t.status()["values"]["time"], 15);
        assert_eq!(t.status()["managed"]["limit"], "SB_LOCKOUT_LIMIT");
        let patch = serde_json::from_value(serde_json::json!({"changes":{"limit":3}})).unwrap();
        assert!(t.update_settings(&mut file, patch).is_err());
        t.update_settings(
            &mut file,
            settings::Update {
                reset: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            serde_json::to_value(&file).unwrap(),
            serde_json::json!({"limit":7})
        );
        let t = LockoutTimer::with_settings(60, 10, |name| {
            (name == "SB_LOCKOUT_TIME").then(|| "0".to_string())
        });
        assert_eq!(t.status()["managed"]["enabled"], "SB_LOCKOUT_TIME");
        assert_eq!(t.status()["values"]["enabled"], false);
    }

    #[test]
    fn possible_tunnel_is_only_a_hint() {
        let t = defaults(60, 10);
        let peer = || Some(IpAddr::from([127, 0, 0, 1]));
        let mut headers = HeaderMap::new();
        headers.insert("cf-ray", "request".parse().unwrap());
        headers.insert("cf-connecting-ip", "192.0.2.5".parse().unwrap());
        headers.insert("x-forwarded-for", "192.0.2.5".parse().unwrap());
        assert_eq!(
            t.source(peer(), &headers),
            Some(IpAddr::from([127, 0, 0, 1]))
        );
        assert_eq!(t.status()["possibleTunnel"], "127.0.0.1");
        t.apply(
            &serde_json::from_value(serde_json::json!({"trustedProxies":["127.0.0.1"]})).unwrap(),
        );
        assert!(t.status()["possibleTunnel"].is_null());
        assert_eq!(t.source(peer(), &headers), source(5));
    }

    #[test]
    fn in_flight_checks_keep_their_policy_and_disabled_checks_do_not_touch_counters() {
        let t = defaults(60, 1);
        let start = || t.reserve(None, [0; 32], Instant::now());
        let job = start().unwrap();
        t.apply(&serde_json::from_value(serde_json::json!({"enabled":false})).unwrap());
        let disabled = start().unwrap();
        job.finish(false);
        t.apply(&Default::default());
        disabled.finish(true);
        assert!(start().is_err());
    }

    #[test]
    fn cloudflare_is_opt_in_for_ipv4_and_ipv6_and_can_mix_with_exact_peers() {
        let t = LockoutTimer::with_settings(60, 10, |name| {
            (name == "SB_TRUSTED_PROXIES").then(|| "cloudflare, 127.0.0.1".into())
        });
        let mut h = HeaderMap::new();
        h.insert("cf-connecting-ip", "192.0.2.5".parse().unwrap());
        let peer = Some;
        for ip in ["173.245.48.1", "2606:4700::1", "::ffff:104.16.0.1"] {
            let ip = ip.parse::<IpAddr>().unwrap();
            assert_eq!(
                defaults(60, 10).source(peer(ip), &h),
                Some(ip.to_canonical())
            );
            assert_eq!(t.source(peer(ip), &h), source(5));
            assert_eq!(
                t.source(peer(ip), &HeaderMap::new()),
                Some(ip.to_canonical())
            );
        }
        assert_eq!(t.source(peer(source(4).unwrap()), &h), source(4));
        h.insert(
            "x-forwarded-for",
            "192.0.2.6, 173.245.48.1".parse().unwrap(),
        );
        assert_eq!(t.source(peer("127.0.0.1".parse().unwrap()), &h), source(6));
        assert_eq!(
            t.status()["values"]["trustedProxies"],
            serde_json::json!(["cloudflare", "127.0.0.1"])
        );
        assert_eq!(
            t.status()["managed"]["trustedProxies"],
            "SB_TRUSTED_PROXIES"
        );
    }

    #[test]
    fn new_proxies_require_confirmation_and_reset_removes_them() {
        let t = defaults(60, 10);
        let mut file = settings::Settings::default();
        let change = |confirmed| {
            serde_json::from_value(serde_json::json!({"changes":{"trustedProxies":["cloudflare"]},"confirmProxies":confirmed})).unwrap()
        };
        assert!(t.update_settings(&mut file, change(false)).is_err());
        t.update_settings(&mut file, change(true)).unwrap();
        t.apply(&file);
        assert_eq!(
            t.status()["values"]["trustedProxies"],
            serde_json::json!(["cloudflare"])
        );
        t.update_settings(
            &mut file,
            settings::Update {
                reset: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(file.is_empty());
    }
}
