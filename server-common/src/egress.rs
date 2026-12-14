//! Outbound requests made on behalf of a user (`/.proxy`) must not reach the
//! server's own network: loopback, cloud metadata endpoints, the LAN.
//!
//! [`EgressPolicy::send`] resolves a name once, refuses every internal address
//! it resolves to, and connects only to an address it has checked (so a name
//! cannot answer differently the second time). It follows redirects itself, so
//! each hop is checked the same way. Hosts an admin lists in `proxy.allowHosts`
//! are exempt.

use std::collections::HashMap;
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::pin::Pin;
use std::sync::{Arc, LazyLock, Mutex, OnceLock, RwLock};

use reqwest::header::LOCATION;
use reqwest::{Method, StatusCode, Url};

const MAX_REDIRECTS: usize = 10;

/// How many pinned clients to keep before starting over.
const MAX_CACHED_CLIENTS: usize = 64;

/// Headers that must not follow a redirect to another origin.
const CROSS_ORIGIN_STRIPPED: [&str; 4] = [
    "authorization",
    "cookie",
    "proxy-authorization",
    "www-authenticate",
];

/// A name resolved to addresses; the seam tests replace.
pub type ResolveFuture = Pin<Box<dyn Future<Output = std::io::Result<Vec<IpAddr>>> + Send>>;
pub type Resolver = Arc<dyn Fn(String) -> ResolveFuture + Send + Sync>;

fn system_resolver() -> Resolver {
    Arc::new(|host: String| {
        Box::pin(async move {
            let addrs = tokio::net::lookup_host((host.as_str(), 0)).await?;
            Ok(addrs.map(|a| a.ip()).collect())
        })
    })
}

/// A host that resolves to, or is, an internal address that is not allowed.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("internal address refused: {host} is {addr}. To allow this host, add it to proxy.allowHosts (Settings, Advanced)")]
pub struct EgressRefused {
    pub host: String,
    pub addr: IpAddr,
}

#[derive(Debug, thiserror::Error)]
pub enum EgressError {
    #[error("{0}")]
    Refused(#[from] EgressRefused),
    #[error("invalid URL: {0}")]
    InvalidUrl(String),
    #[error("could not resolve {0}")]
    Resolve(String),
    #[error("too many redirects")]
    TooManyRedirects,
    #[error("{0}")]
    Request(#[from] reqwest::Error),
}

/// Why an `allowHosts` entry was rejected.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum InvalidAllowHost {
    #[error("{0:?} is not a host or host:port (no scheme or path)")]
    Malformed(String),
    /// A loopback host without a port would open every local port, the
    /// server's own and anything beside it.
    #[error("{0:?} would open every local port, including SilverBullet itself; add the port, for example localhost:11434")]
    LoopbackNeedsPort(String),
    /// A range is all ports of all its addresses; loopback needs one exact
    /// `host:port` instead.
    #[error("{0:?} includes loopback addresses, which would open every local port, including SilverBullet itself; list a loopback host with its port instead, for example localhost:11434")]
    RangeIncludesLoopback(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum HostKey {
    Ip(IpAddr),
    Name(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum AllowEntry {
    /// A name or address, on one port or (without one) all.
    Host { host: HostKey, port: Option<u16> },
    /// Every address in a CIDR range, on all ports.
    Range(Range),
}

/// A CIDR range, `addr/prefix`, kept as its network address.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Range {
    net: IpAddr,
    prefix: u8,
}

/// `ip` with all but its first `prefix` bits cleared.
fn network(ip: IpAddr, prefix: u8) -> IpAddr {
    match ip {
        IpAddr::V4(ip) => {
            let mask = u32::MAX.checked_shl(32 - u32::from(prefix)).unwrap_or(0);
            IpAddr::V4(Ipv4Addr::from(u32::from(ip) & mask))
        }
        IpAddr::V6(ip) => {
            let mask = u128::MAX.checked_shl(128 - u32::from(prefix)).unwrap_or(0);
            IpAddr::V6(Ipv6Addr::from(u128::from(ip) & mask))
        }
    }
}

/// Every loopback and unspecified address, as `is_loopback_host` sees them.
const LOOPBACK_RANGES: [&str; 6] = [
    "127.0.0.0/8",
    "0.0.0.0/32",
    "::/127",
    "::ffff:127.0.0.0/104",
    "::ffff:0.0.0.0/128",
    "::127.0.0.0/104",
];

impl Range {
    fn parse(value: &str) -> Option<Range> {
        let (addr, prefix) = value.split_once('/')?;
        let addr = addr.parse::<IpAddr>().ok()?;
        if prefix.is_empty() || !prefix.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let prefix = prefix.parse::<u8>().ok()?;
        let bits = if addr.is_ipv4() { 32 } else { 128 };
        (prefix <= bits).then(|| Range {
            net: network(addr, prefix),
            prefix,
        })
    }

    fn holds(&self, ip: IpAddr) -> bool {
        ip.is_ipv4() == self.net.is_ipv4() && network(ip, self.prefix) == self.net
    }

    /// Whether `ip` is inside; an IPv4-mapped address also counts as its IPv4
    /// form.
    fn contains(&self, ip: IpAddr) -> bool {
        self.holds(ip)
            || matches!(ip, IpAddr::V6(v6) if v6.to_ipv4_mapped().is_some_and(|v4| self.holds(IpAddr::V4(v4))))
    }

    fn overlaps(&self, other: &Range) -> bool {
        self.holds(other.net) || other.holds(self.net)
    }

    fn includes_loopback(&self) -> bool {
        LOOPBACK_RANGES
            .iter()
            .filter_map(|r| Range::parse(r))
            .any(|loopback| self.overlaps(&loopback))
    }
}

impl std::fmt::Display for Range {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}/{}", self.net, self.prefix)
    }
}

fn host_key(host: &str) -> Option<HostKey> {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if host.is_empty() {
        return None;
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        return Some(HostKey::Ip(ip));
    }
    let name = host.trim_end_matches('.').to_ascii_lowercase();
    let valid = !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.' || c == '_');
    valid.then_some(HostKey::Name(name))
}

/// Splits `host`, `host:port`, `[v6]` or `[v6]:port`; a bare IPv6 literal has
/// no port.
fn split_authority(value: &str) -> Option<(HostKey, Option<u16>)> {
    if value.parse::<IpAddr>().is_ok() {
        return Some((host_key(value)?, None));
    }
    if let Some(literal) = value.strip_prefix('[').and_then(|v| v.strip_suffix(']')) {
        if literal.parse::<Ipv6Addr>().is_ok() {
            return Some((host_key(literal)?, None));
        }
    }
    let (host, port) = match value.rsplit_once(':') {
        Some((host, port)) if !host.is_empty() => {
            if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            (host, Some(port.parse::<u16>().ok().filter(|p| *p != 0)?))
        }
        _ => (value, None),
    };
    if host.contains(':') && !(host.starts_with('[') && host.ends_with(']')) {
        return None;
    }
    Some((host_key(host)?, port))
}

/// The `host:port` of `url` as `allows` and `check` expect it, with the port
/// the request goes to: the url crate drops a port equal to the scheme's
/// default, so `https://h:443` and `https://h` both give `h:443`. IPv6 literals
/// are bracketed only when a port follows.
pub fn authority_of(url: &Url) -> Option<String> {
    let host = url.host_str()?;
    Some(match url.port_or_known_default() {
        Some(port) => format!("{host}:{port}"),
        None => host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_string(),
    })
}

/// Checks an `allowHosts` entry. Returns it normalized.
pub fn validate_allow_host(entry: &str) -> Result<String, InvalidAllowHost> {
    let bad = || InvalidAllowHost::Malformed(entry.to_string());
    let trimmed = entry.trim();
    if trimmed.contains('/') {
        let range = Range::parse(trimmed).ok_or_else(bad)?;
        if range.includes_loopback() {
            return Err(InvalidAllowHost::RangeIncludesLoopback(trimmed.to_string()));
        }
        return Ok(range.to_string());
    }
    let (host, port) = split_authority(trimmed).ok_or_else(bad)?;
    if port.is_none() && is_loopback_host(&host) {
        return Err(InvalidAllowHost::LoopbackNeedsPort(trimmed.to_string()));
    }
    let host = match host {
        HostKey::Ip(IpAddr::V6(ip)) if port.is_some() => format!("[{ip}]"),
        HostKey::Ip(ip) => ip.to_string(),
        HostKey::Name(name) => name,
    };
    Ok(match port {
        Some(port) => format!("{host}:{port}"),
        None => host,
    })
}

/// `localhost`, `*.localhost`, 127/8, `0.0.0.0`, `::1`, `::`, and IPv4-mapped or
/// -compatible forms of those.
fn is_loopback_host(host: &HostKey) -> bool {
    let v4 = |ip: Ipv4Addr| ip.octets()[0] == 127 || ip.is_unspecified();
    match host {
        HostKey::Name(name) => name == "localhost" || name.ends_with(".localhost"),
        HostKey::Ip(IpAddr::V4(ip)) => v4(*ip),
        HostKey::Ip(IpAddr::V6(ip)) => {
            ip.is_loopback() || ip.is_unspecified() || ip.to_ipv4().is_some_and(v4)
        }
    }
}

/// An entry without a port that names a loopback host, or a range that
/// includes one, is dropped (it is refused when saved; this covers one that
/// slips through).
fn parse_entry(entry: &str) -> Option<AllowEntry> {
    let entry = entry.trim();
    if entry.contains('/') {
        return Range::parse(entry)
            .filter(|range| !range.includes_loopback())
            .map(AllowEntry::Range);
    }
    let (host, port) = split_authority(entry)?;
    (port.is_some() || !is_loopback_host(&host)).then_some(AllowEntry::Host { host, port })
}

fn v4_internal(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 0
        || a == 127
        || a == 10
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 100 && (64..=127).contains(&b))
}

/// Whether `ip` is loopback, unspecified, link-local, private, carrier-grade
/// NAT, or an IPv6 form embedding one of those.
pub fn is_internal(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => v4_internal(ip),
        IpAddr::V6(ip) => {
            if ip.is_unspecified() || ip.is_loopback() {
                return true;
            }
            let segments = ip.segments();
            if segments[0] & 0xffc0 == 0xfe80 || segments[0] & 0xfe00 == 0xfc00 {
                return true;
            }
            // `::ffff:a.b.c.d`, the deprecated `::a.b.c.d`, and NAT64
            // `64:ff9b::a.b.c.d` all carry an IPv4 address in the low 32 bits.
            let embedded = ip.to_ipv4().is_some() || segments[..6] == [0x64, 0xff9b, 0, 0, 0, 0];
            embedded && v4_internal(low_v4(ip))
        }
    }
}

fn low_v4(ip: Ipv6Addr) -> Ipv4Addr {
    let [.., a, b, c, d] = ip.octets();
    Ipv4Addr::new(a, b, c, d)
}

pub struct EgressPolicy {
    /// Admits every destination; only [`EgressPolicy::unrestricted`] sets it.
    unrestricted: bool,
    allow: RwLock<Vec<AllowEntry>>,
    resolver: Resolver,
    /// One client per name and the checked addresses it is pinned to, so
    /// connections and TLS sessions are reused. A client only ever connects to
    /// the addresses it was built with.
    pinned_clients: Mutex<HashMap<(String, Vec<IpAddr>), reqwest::Client>>,
    /// The client for IP-literal targets, which need no pinning.
    direct_client: OnceLock<reqwest::Client>,
}

/// A client for one hop: never redirects (`send` follows redirects itself) and
/// never goes through an environment proxy (`HTTP_PROXY` and the like), which
/// would resolve the name itself, past the checked addresses.
fn egress_client_builder() -> reqwest::ClientBuilder {
    crate::http_client::client_builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
}

impl Default for EgressPolicy {
    fn default() -> Self {
        Self::new(Vec::new())
    }
}

impl EgressPolicy {
    pub fn new(allow_hosts: Vec<String>) -> Self {
        Self::with_resolver(allow_hosts, system_resolver())
    }

    /// For tests: names resolve through `resolver` instead of DNS.
    pub fn with_resolver(allow_hosts: Vec<String>, resolver: Resolver) -> Self {
        let policy = Self {
            unrestricted: false,
            allow: RwLock::default(),
            resolver,
            pinned_clients: Mutex::default(),
            direct_client: OnceLock::new(),
        };
        policy.set_allow_hosts(&allow_hosts);
        policy
    }

    /// A policy that admits every destination, for a single-user local app
    /// (Desktop) that proxies to its own machine. Resolution pinning and the
    /// capped, manual redirect following stay the same. Never the default.
    pub fn unrestricted() -> Self {
        Self {
            unrestricted: true,
            ..Self::new(Vec::new())
        }
    }

    /// Whether a target keeps `http://`: listed hosts, and under an
    /// unrestricted policy the local-looking hosts that always got it.
    pub fn keeps_http(&self, authority: &str) -> bool {
        if self.allows(authority) {
            return true;
        }
        if !self.unrestricted {
            return false;
        }
        let host = authority
            .rsplit_once(':')
            .filter(|(h, _)| !h.contains(':') || h.ends_with(']'))
            .map_or(authority, |(h, _)| h)
            .trim_start_matches('[')
            .trim_end_matches(']');
        host.parse::<IpAddr>()
            .is_ok_and(|ip| ip.is_loopback() || is_internal(ip))
            || host == "localhost"
            || host == "host.docker.internal"
    }

    /// The policy shared by every space of this process; the server manager
    /// keeps its allow list current.
    pub fn process() -> Arc<Self> {
        static PROCESS: LazyLock<Arc<EgressPolicy>> = LazyLock::new(Default::default);
        PROCESS.clone()
    }

    /// Replaces the allow list; takes effect on the next request. Entries that
    /// do not parse are dropped (they were validated when saved).
    pub fn set_allow_hosts(&self, allow_hosts: &[String]) {
        *self.allow.write().expect("egress lock poisoned") =
            allow_hosts.iter().filter_map(|e| parse_entry(e)).collect();
    }

    /// Whether `authority` (`host` or `host:port`) is in the allow list. An
    /// entry without a port covers every port; one with a port matches only
    /// that port, so pass the port the request goes to (see [`authority_of`]).
    /// An address inside a listed range is listed; a name is not, until
    /// [`EgressPolicy::check`] sees what it resolves to.
    pub fn allows(&self, authority: &str) -> bool {
        let Some((host, port)) = split_authority(authority) else {
            return false;
        };
        self.allow
            .read()
            .expect("egress lock poisoned")
            .iter()
            .any(|entry| match entry {
                AllowEntry::Host { host: h, port: p } => *h == host && (p.is_none() || *p == port),
                AllowEntry::Range(range) => {
                    matches!(host, HostKey::Ip(ip) if range.contains(ip))
                }
            })
    }

    /// Whether `addr` is inside a listed range.
    fn in_range(&self, addr: IpAddr) -> bool {
        self.allow
            .read()
            .expect("egress lock poisoned")
            .iter()
            .any(|entry| matches!(entry, AllowEntry::Range(range) if range.contains(addr)))
    }

    /// Admits `addr` for `host` (`host` or `host:port`) unless it is internal
    /// and neither the host is allowed nor `addr` is inside an allowed range.
    pub fn check(&self, host: &str, addr: IpAddr) -> Result<(), EgressRefused> {
        if !self.unrestricted && is_internal(addr) && !self.allows(host) && !self.in_range(addr) {
            return Err(EgressRefused {
                host: host.to_string(),
                addr,
            });
        }
        Ok(())
    }

    /// Resolves `url`'s host once and checks every address. Returns the
    /// addresses to connect to, empty for an IP literal.
    async fn vet(&self, url: &Url) -> Result<Vec<IpAddr>, EgressError> {
        let host = url
            .host_str()
            .ok_or_else(|| EgressError::InvalidUrl("no host".into()))?;
        let authority = authority_of(url).unwrap_or_else(|| host.to_string());
        let bare = host.trim_start_matches('[').trim_end_matches(']');
        if let Ok(ip) = bare.parse::<IpAddr>() {
            self.check(&authority, ip)?;
            return Ok(Vec::new());
        }
        let addrs = (self.resolver)(bare.to_string())
            .await
            .map_err(|_| EgressError::Resolve(host.to_string()))?;
        if addrs.is_empty() {
            return Err(EgressError::Resolve(host.to_string()));
        }
        for addr in &addrs {
            self.check(&authority, *addr)?;
        }
        Ok(addrs)
    }

    /// The client for a hop to `host`: the shared one for an IP literal (no
    /// `pinned` addresses), otherwise one that resolves `host` only to `pinned`.
    fn client_for(&self, host: &str, pinned: Vec<IpAddr>) -> Result<reqwest::Client, EgressError> {
        if pinned.is_empty() {
            if let Some(client) = self.direct_client.get() {
                return Ok(client.clone());
            }
            let client = egress_client_builder().build()?;
            return Ok(self.direct_client.get_or_init(|| client).clone());
        }
        let mut key_addrs = pinned;
        key_addrs.sort();
        key_addrs.dedup();
        let key = (host.to_string(), key_addrs);
        let mut clients = self.pinned_clients.lock().expect("egress lock poisoned");
        if let Some(client) = clients.get(&key) {
            return Ok(client.clone());
        }
        // Port 0: connect on the port the URL names, or the scheme's default.
        let addrs: Vec<SocketAddr> = key.1.iter().map(|ip| SocketAddr::new(*ip, 0)).collect();
        let client = egress_client_builder()
            .resolve_to_addrs(host, &addrs)
            .build()?;
        if clients.len() >= MAX_CACHED_CLIENTS {
            clients.clear();
        }
        clients.insert(key, client.clone());
        Ok(client)
    }

    /// Sends the request, following up to 10 redirects, each one checked. A
    /// redirect that cannot be replayed (a streamed body to a 307 or 308) is
    /// returned as is for the caller to relay.
    pub async fn send(
        &self,
        method: Method,
        url: Url,
        headers: &[(String, String)],
        body: Option<reqwest::Body>,
    ) -> Result<reqwest::Response, EgressError> {
        let mut method = method;
        let mut url = url;
        let mut headers: Vec<(String, String)> = headers.to_vec();
        let mut body = body;
        for _ in 0..=MAX_REDIRECTS {
            if !matches!(url.scheme(), "http" | "https") {
                return Err(EgressError::InvalidUrl(format!(
                    "unsupported scheme {}",
                    url.scheme()
                )));
            }
            let pinned = self.vet(&url).await?;
            let client = self.client_for(url.host_str().unwrap_or_default(), pinned)?;
            let mut request = client.request(method.clone(), url.clone());
            for (k, v) in &headers {
                request = request.header(k, v);
            }
            let has_body = body.is_some();
            if let Some(body) = body.take() {
                request = request.body(body);
            }
            let response = request.send().await?;

            let status = response.status();
            let Some(location) = redirect_location(status, &response) else {
                return Ok(response);
            };
            let next = url
                .join(&location)
                .map_err(|e| EgressError::InvalidUrl(e.to_string()))?;
            match status {
                StatusCode::MOVED_PERMANENTLY | StatusCode::FOUND | StatusCode::SEE_OTHER => {
                    if method != Method::GET && method != Method::HEAD {
                        method = Method::GET;
                    }
                }
                _ if has_body => return Ok(response),
                _ => {}
            }
            if next.origin() != url.origin() {
                headers.retain(|(k, _)| {
                    !CROSS_ORIGIN_STRIPPED.contains(&k.to_ascii_lowercase().as_str())
                });
            }
            url = next;
        }
        Err(EgressError::TooManyRedirects)
    }
}

fn redirect_location(status: StatusCode, response: &reqwest::Response) -> Option<String> {
    if !matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308) {
        return None;
    }
    response
        .headers()
        .get(LOCATION)?
        .to_str()
        .ok()
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn refuses_internal_ranges_including_mapped_ipv6() {
        for addr in [
            "127.0.0.1",
            "127.255.0.9",
            "0.0.0.0",
            "0.1.2.3",
            "169.254.169.254",
            "10.0.0.1",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.1",
            "100.64.0.1",
            "100.127.255.255",
            "::",
            "::1",
            "fe80::1",
            "fc00::1",
            "fd12:3456::1",
            "::ffff:127.0.0.1",
            "::ffff:10.1.2.3",
            "::ffff:169.254.169.254",
            "64:ff9b::7f00:1",
        ] {
            assert!(is_internal(ip(addr)), "{addr} should be internal");
        }
        for addr in [
            "8.8.8.8",
            "172.15.0.1",
            "172.32.0.1",
            "100.63.0.1",
            "100.128.0.1",
            "169.253.0.1",
            "2606:4700::1111",
            "::ffff:8.8.8.8",
            "fec0::1",
        ] {
            assert!(!is_internal(ip(addr)), "{addr} should be public");
        }
    }

    #[test]
    fn check_admits_an_allowed_host_and_names_the_setting() {
        let policy = EgressPolicy::new(vec!["nas.test".into(), "10.0.0.5:8080".into()]);
        assert!(policy.check("nas.test:9000", ip("192.168.1.9")).is_ok());
        assert!(policy.check("10.0.0.5:8080", ip("10.0.0.5")).is_ok());
        let refused = policy.check("10.0.0.5:9090", ip("10.0.0.5")).unwrap_err();
        assert!(refused.to_string().contains("internal address refused"));
        assert!(refused.to_string().contains("proxy.allowHosts"));
        assert!(policy.check("example.test", ip("8.8.8.8")).is_ok());
    }

    #[test]
    fn unrestricted_admits_loopback_and_keeps_http_for_local_hosts() {
        let policy = EgressPolicy::unrestricted();
        assert!(policy.check("127.0.0.1:8080", ip("127.0.0.1")).is_ok());
        assert!(policy.check("localhost", ip("::1")).is_ok());
        assert!(policy.keeps_http("127.0.0.1:8080"));
        assert!(policy.keeps_http("localhost:11434"));
        assert!(!policy.keeps_http("example.test"));
        assert!(EgressPolicy::default()
            .check("127.0.0.1", ip("127.0.0.1"))
            .is_err());
        assert!(!EgressPolicy::default().keeps_http("localhost"));
    }

    #[test]
    fn authority_of_matches_ipv6_entries() {
        let policy = EgressPolicy::new(vec!["[::1]:3000".into(), "[fd00::5]:8080".into()]);
        for (url, allowed) in [
            ("http://[::1]/x", false),
            ("http://[::1]:3000/x", true),
            ("http://[::1]:3001/x", false),
            ("http://[fd00::5]:8080/x", true),
            ("http://[fd00::5]:9/x", false),
            ("http://[fd00::5]/x", false),
        ] {
            let authority = authority_of(&Url::parse(url).unwrap()).unwrap();
            assert_eq!(policy.allows(&authority), allowed, "{url}");
        }
    }

    #[test]
    fn entries_on_a_default_port_match_urls_that_omit_it() {
        let policy = EgressPolicy::new(vec!["10.0.0.5:443".into(), "nas.test:80".into()]);
        for (url, allowed) in [
            ("https://10.0.0.5:443/x", true),
            ("https://10.0.0.5/x", true),
            ("http://10.0.0.5:443/x", true),
            ("http://10.0.0.5/x", false),
            ("http://nas.test/x", true),
            ("http://nas.test:80/x", true),
            ("https://nas.test:80/x", true),
            ("https://nas.test/x", false),
        ] {
            let authority = authority_of(&Url::parse(url).unwrap()).unwrap();
            assert_eq!(policy.allows(&authority), allowed, "{url}");
        }
    }

    /// A minimal HTTP/1.1 server that keeps connections open and counts how
    /// many it accepted.
    async fn keep_alive_server() -> (u16, Arc<std::sync::atomic::AtomicUsize>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let accepted = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count = accepted.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 1024];
                    loop {
                        let Ok(n) = stream.read(&mut chunk).await else {
                            return;
                        };
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                        while let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            buf.drain(..end + 4);
                            let reply = b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok";
                            if stream.write_all(reply).await.is_err() {
                                return;
                            }
                        }
                    }
                });
            }
        });
        (port, accepted)
    }

    async fn get_ok(policy: &EgressPolicy, url: &str) {
        let resp = policy
            .send(Method::GET, Url::parse(url).unwrap(), &[], None)
            .await
            .unwrap();
        assert_eq!(resp.text().await.unwrap(), "ok");
    }

    #[tokio::test]
    async fn requests_reuse_connections() {
        let (port, accepted) = keep_alive_server().await;
        let loopback: Resolver =
            Arc::new(|_| Box::pin(async { Ok(vec!["127.0.0.1".parse().unwrap()]) }));
        let policy = EgressPolicy::with_resolver(vec!["nas.test".into()], loopback);
        // By name, pinned to the checked address.
        get_ok(&policy, &format!("http://nas.test:{port}/a")).await;
        get_ok(&policy, &format!("http://nas.test:{port}/b")).await;
        assert_eq!(accepted.load(std::sync::atomic::Ordering::SeqCst), 1);
        // By IP literal.
        let policy = EgressPolicy::new(vec![format!("127.0.0.1:{port}")]);
        get_ok(&policy, &format!("http://127.0.0.1:{port}/a")).await;
        get_ok(&policy, &format!("http://127.0.0.1:{port}/b")).await;
        assert_eq!(accepted.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn every_request_is_resolved_and_checked_again() {
        let (port, accepted) = keep_alive_server().await;
        let answers = Arc::new(Mutex::new(vec!["127.0.0.1", "10.0.0.9"]));
        let resolver: Resolver = Arc::new(move |_| {
            let next = answers.lock().unwrap().remove(0);
            Box::pin(async move { Ok(vec![next.parse().unwrap()]) })
        });
        let policy = EgressPolicy::with_resolver(vec![format!("nas.test:{port}")], resolver);
        get_ok(&policy, &format!("http://nas.test:{port}/a")).await;
        // The second answer is checked too; a different port is not listed.
        let refused = policy
            .send(
                Method::GET,
                Url::parse(&format!("http://nas.test:{}/b", port.wrapping_add(1))).unwrap(),
                &[],
                None,
            )
            .await
            .unwrap_err();
        assert!(matches!(refused, EgressError::Refused(r) if r.addr == ip("10.0.0.9")));
        assert_eq!(accepted.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[test]
    fn allow_entries_validate() {
        for ok in ["nas.test", "NAS.test:8080", "10.0.0.5", "[::1]:3000"] {
            assert!(validate_allow_host(ok).is_ok(), "{ok}");
        }
        assert_eq!(validate_allow_host(" NAS.test:80 ").unwrap(), "nas.test:80");
        for bad in [
            "", "  ", "http://x", "x/y", "x:", "x:0", "x:99999", "a b", "x:y",
        ] {
            assert!(validate_allow_host(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn loopback_allow_entries_need_a_port() {
        for bare in [
            "localhost",
            "LocalHost.",
            "127.0.0.1",
            "127.1.2.3",
            "::1",
            "[::1]",
            "0.0.0.0",
            "::",
            "app.localhost",
            "::ffff:127.0.0.1",
            "::127.0.0.1",
            "::ffff:0.0.0.0",
        ] {
            let error = validate_allow_host(bare).unwrap_err();
            assert!(
                matches!(error, InvalidAllowHost::LoopbackNeedsPort(_)),
                "{bare}"
            );
            let message = error.to_string();
            assert!(message.contains("every local port"), "{message}");
            assert!(message.contains("localhost:11434"), "{message}");
        }
        for ok in [
            "localhost:11434",
            "[::1]:11434",
            "127.0.0.1:8080",
            "app.localhost:3000",
            "[::ffff:127.0.0.1]:80",
            // Not loopback: still fine without a port.
            "nas.local",
            "192.168.1.20",
            "10.0.0.5",
            "host.docker.internal",
            "notlocalhost",
        ] {
            assert!(validate_allow_host(ok).is_ok(), "{ok}");
        }
        // Malformed entries keep their own message.
        let message = validate_allow_host("http://localhost")
            .unwrap_err()
            .to_string();
        assert!(message.contains("no scheme or path"), "{message}");
    }

    #[test]
    fn ranges_validate_and_normalize() {
        for (entry, normal) in [
            ("192.168.1.0/24", "192.168.1.0/24"),
            (" 192.168.1.7/24 ", "192.168.1.0/24"),
            ("10.0.0.0/8", "10.0.0.0/8"),
            ("192.168.1.20/32", "192.168.1.20/32"),
            ("FD00::1/8", "fd00::/8"),
            ("fe80::/10", "fe80::/10"),
        ] {
            assert_eq!(validate_allow_host(entry).as_deref(), Ok(normal), "{entry}");
        }
        for bad in [
            "192.168.1.0/33",
            "fd00::/129",
            "192.168.1.0/",
            "/24",
            "nas.test/24",
            "192.168.1.0/24:80",
            "192.168.1.0/x",
            "[fd00::]/8",
        ] {
            assert!(
                matches!(
                    validate_allow_host(bad),
                    Err(InvalidAllowHost::Malformed(_))
                ),
                "{bad}"
            );
        }
    }

    #[test]
    fn ranges_that_include_loopback_are_refused() {
        for range in [
            "127.0.0.0/8",
            "127.1.0.0/16",
            "96.0.0.0/3",
            "0.0.0.0/0",
            "0.0.0.0/32",
            "::/0",
            "::1/128",
            "::/127",
            "::ffff:0:0/96",
            "::ffff:127.0.0.0/104",
        ] {
            let error = validate_allow_host(range).unwrap_err();
            assert!(
                matches!(error, InvalidAllowHost::RangeIncludesLoopback(_)),
                "{range}"
            );
            let message = error.to_string();
            assert!(message.contains("loopback"), "{message}");
            assert!(message.contains("localhost:11434"), "{message}");
        }
        for ok in [
            "192.168.0.0/16",
            "128.0.0.0/1",
            "fe80::/10",
            "::ffff:10.0.0.0/104",
        ] {
            assert!(validate_allow_host(ok).is_ok(), "{ok}");
        }
    }

    #[test]
    fn a_range_admits_every_address_inside_it() {
        let policy = EgressPolicy::new(vec!["192.168.1.0/24".into(), "fd00::/8".into()]);
        // A name that resolves into the range, and the address itself
        assert!(policy.check("printer.test:631", ip("192.168.1.40")).is_ok());
        assert!(policy.check("192.168.1.40:80", ip("192.168.1.40")).is_ok());
        assert!(policy.check("192.168.1.255", ip("192.168.1.255")).is_ok());
        assert!(policy
            .check("printer.test", ip("::ffff:192.168.1.9"))
            .is_ok());
        assert!(policy.check("box.test", ip("fd12::5")).is_ok());
        assert!(policy.check("printer.test", ip("192.168.2.1")).is_err());
        assert!(policy.check("box.test", ip("fe80::1")).is_err());
        // An IP literal inside a range is listed, so it keeps http://
        assert!(policy.allows("192.168.1.40:8080"));
        assert!(policy.allows("[fd00::7]:80"));
        assert!(policy.keeps_http("192.168.1.40:8080"));
        assert!(!policy.allows("192.168.2.1:80"));
        // A name is only known to be inside once it is resolved
        assert!(!policy.allows("printer.test:631"));
    }

    #[test]
    fn a_loopback_range_that_slips_through_allows_nothing() {
        let policy = EgressPolicy::new(vec!["127.0.0.0/8".into(), "::/0".into()]);
        assert!(policy.check("x.test", ip("127.0.0.1")).is_err());
        assert!(policy.check("x.test", ip("::1")).is_err());
        assert!(!policy.allows("127.0.0.1:8080"));
    }

    #[test]
    fn a_bare_loopback_entry_that_slips_through_allows_nothing() {
        let policy = EgressPolicy::new(vec![
            "localhost".into(),
            "127.0.0.1".into(),
            "[::1]".into(),
            "localhost:11434".into(),
            "nas.test".into(),
        ]);
        for authority in [
            "localhost:80",
            "127.0.0.1:8080",
            "[::1]:80",
            "localhost:11435",
        ] {
            assert!(!policy.allows(authority), "{authority}");
        }
        assert!(policy.allows("localhost:11434"));
        assert!(policy.allows("nas.test:9999"));
        assert!(policy.check("127.0.0.1:8080", ip("127.0.0.1")).is_err());
        assert!(policy.check("localhost:11434", ip("127.0.0.1")).is_ok());
    }
}
