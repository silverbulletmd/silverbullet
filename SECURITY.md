# Security policy

## Reporting a vulnerability

Please report security issues privately, not in a public issue, discussion or
pull request: email [support@silverbullet.md](mailto:support@silverbullet.md)
with "Security SilverBullet" in the subject line.

Include what an attacker needs (for example: an account with `write` access to
a space, or no account at all), the version or commit you tested, and the
steps to reproduce. We will confirm we received the report, keep you posted
while we work on a fix, and credit you in the advisory unless you prefer not
to be.

## Scope
In scope is anything that lets someone do more than the
[trust model](docs/Administration/Server/Security.md) allows, in particular:

- **Getting around the HTTP proxy's checks** (`/.proxy`, `net.proxyFetch`):
  reaching loopback, private, link-local or cloud-metadata addresses that are
  not listed in `proxy.allowHosts`, through redirects, DNS tricks or other
  means, or using the proxy without `write` access to the space.
- **Escaping a runtime API sandbox**: space code run by the Runtime API that
  reads or writes outside its space, starts processes, or acts as someone
  other than the person whose call it is serving. Headless Chrome is a
  browser on the server: space code there can make its own requests (`fetch`,
  `js.import`) from the server's network, including the LAN, as the trust
  model says, so that alone is not a vulnerability.
- Bypassing authentication or a space's access level, and attacks on the
  Dashboard.

Out of scope: what a person with `write` access can already do by design (see
the trust model: their Space Lua runs as whoever opens the space), the shell
endpoint when an administrator enabled it, and reports that need an already
compromised server or browser.

## Security releases
SilverBullet ships fixes as patch releases and lists them as security
advisories, which servers with the update check on show to administrators in
the Dashboard.