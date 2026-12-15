use ipnet::IpNet;
use std::net::IpAddr;
use std::sync::LazyLock;

// Refresh cloudflare.txt manually from https://www.cloudflare.com/ips/ when ranges change.
static CLOUDFLARE: LazyLock<Vec<IpNet>> = LazyLock::new(|| {
    include_str!("cloudflare.txt")
        .lines()
        .map(|range| range.parse().expect("valid bundled Cloudflare range"))
        .collect()
});

/// A trusted proxy: an exact address, or the `cloudflare` alias for the
/// bundled Cloudflare networks. Stored and sent as the text `parse` accepts.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(try_from = "String", into = "String")]
pub enum Proxy {
    Cloudflare,
    Address(IpAddr),
}

impl Proxy {
    pub(super) fn parse(text: &str) -> Result<Self, String> {
        if text.eq_ignore_ascii_case("cloudflare") {
            return Ok(Self::Cloudflare);
        }
        text.parse::<IpAddr>()
            .map(|ip| Self::Address(ip.to_canonical()))
            .map_err(|_| "Use exact IPv4 or IPv6 addresses or select Cloudflare Proxy.".into())
    }

    pub(super) fn name(&self) -> String {
        match self {
            Self::Cloudflare => "cloudflare".into(),
            Self::Address(ip) => ip.to_string(),
        }
    }

    pub(super) fn matches(&self, ip: IpAddr) -> bool {
        match self {
            Self::Cloudflare => CLOUDFLARE.iter().any(|net| net.contains(&ip)),
            Self::Address(address) => *address == ip,
        }
    }
}

impl TryFrom<String> for Proxy {
    type Error = String;

    fn try_from(text: String) -> Result<Self, String> {
        Self::parse(&text)
    }
}

impl From<Proxy> for String {
    fn from(proxy: Proxy) -> Self {
        proxy.name()
    }
}
