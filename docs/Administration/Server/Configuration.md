---
references:
- bin/silverbullet/src/config.rs
- bin/silverbullet/src/server.rs
- server/src/multi/config.rs
- server/src/multi/server_config.rs
- bin/silverbullet/src/multi.rs
---
While most of SilverBullet’s configuration happens through the [[Dashboard]], a few options remain configurable via environment variables.

# General
* `SB_FOLDER`: The data folder, e.g. `SB_FOLDER=/home/user/silverbullet`, when it isn’t passed as an argument. It holds the server configuration and, by default, the spaces. See [[#Data folder]]. For `silverbullet publish`, it is the folder to publish instead, see [[Publishing#Publish a folder as a website]].
* `SB_DISABLE_SERVICE_WORKER`: Set to any value to disable the client-side service worker for all clients. In this mode, [[Features/Sync]] is disabled (so your space is not copied into the browser) and the app will not function when offline. All loads and saves will go directly to the server.
* `SB_FS_WATCH`: Controls how the server detects files changed on disk by other programs, for the whole server instance. `auto` (default) watches the space folder natively and pushes changes to open clients, so an externally edited page updates in the editor within moments. `poll` scans for changes instead — use it when the space lives on a network mount (NFS/SMB) where writes from *other* machines produce no native file-system events. `off` disables watching entirely: clients fall back to checking for changes periodically, as they did before this existed.
* `SB_FS_POLL_INTERVAL`: How often `SB_FS_WATCH=poll` scans, in whole seconds (default `30`). Only consulted in poll mode. Each scan re-checks every file in the space, so a short interval is expensive on a large space or a network mount. Lower it only if you need external edits picked up faster than the default. Values that are not a positive whole number are ignored with a warning.

# Data folder
The data folder holds the server’s configuration and, by default, its spaces:

* `spaces.json`: every space, with its address, folder, access, members and settings.
* `users.json`: the accounts. A file containing just `{}` makes a server without accounts, see [[Dashboard#Servers without accounts]].
* `server.json`: server-wide settings from the administrator’s screens in the [[Dashboard]], such as the [[Integrations/Runtime API]], [[Integrations/MCP]] and the semantic [[Features/Search]] model.
* `spaces/`: the space folders created in the Dashboard. A space can also point to a folder elsewhere.
* `search/`: the [[Features/Search]] indexes.
* `.chrome-data`: the [[Integrations/Runtime API]]’s browser profiles.

When the server starts with an empty data folder, it runs the setup wizard, see [[Dashboard#Setup wizard]]. Keep the data folder on persistent storage, and back it up as a whole.

Configure spaces in the [[Dashboard]]. Settings it doesn’t show, such as a space’s description, head HTML, theme colour, ignore patterns and log push, go in the space’s entry in `spaces.json`. Edit it while the server is stopped.

# Network
* `SB_HOSTNAME`: Set to the hostname to bind to (defaults to `127.0.0.1`, set to `0.0.0.0` to accept outside connections for the local setup, defaults to `0.0.0.0` for docker and for `silverbullet publish`, see [[Publishing#Publish a folder as a website]])
* `SB_PORT`: Sets the port to listen to, e.g. `SB_PORT=1234`, default is `3000`
* `SB_UNIX_SOCKET`: Instead of listening to a TCP port, listen to a Unix socket at the specified path, e.g. `SB_UNIX_SOCKET=/tmp/silverbullet.sock`. This applies to the setup wizard and the running server. When this is set, `SB_HOSTNAME` and `SB_PORT` are ignored.

# Certificates
SilverBullet verifies the TLS certificates of servers it connects to, such as a sync server, a single sign-on provider, or a site fetched through the proxy. It trusts the certificate authorities built into SilverBullet and those in the operating system’s trust store (the Keychain on macOS, the certificate store on Windows, and the system CA bundle on Linux). To trust a private certificate authority, add it to the operating system’s trust store, or point `SB_CA_CERTS` at it. Changes apply after a restart.

* `SB_CA_CERTS`: Path to a PEM file with one or more extra CA certificates to trust, e.g. `SB_CA_CERTS=/etc/silverbullet/company-ca.pem`. These are trusted in addition to the defaults. On Linux, `SSL_CERT_FILE` and `SSL_CERT_DIR` are also honoured, but they replace the system bundle rather than add to it.
* `SB_ACCEPT_INVALID_CERTS`: Set to `1` (or `true`) to skip certificate verification for all outgoing connections. This is only meant for testing with self-signed certificates: it lets anyone on the network intercept those connections. Prefer `SB_CA_CERTS`.

# Authentication
These apply to every space and the [[Dashboard]]. Accounts and [[Authentication#API|API tokens]] are managed in the Dashboard.

* `SB_TRUSTED_PROXIES` accepts exact IP addresses of trusted TCP reverse proxies and the optional `cloudflare` alias, separated by commas. By default SilverBullet uses the TCP peer address for login limits. If you run a reverse proxy, configure it to overwrite or append the actual client address to `X-Forwarded-For` and list only the proxy addresses you control. SilverBullet reads the chain from right to left until the first untrusted address. Unix socket connections share one source budget and ignore this header.

* `SB_SESSION_DAYS`: How many days a browser session stays signed in without being used, defaults to `30`. Every visit extends it, so you stay signed in as long as you come back within this window. Sessions started with “Shared computer” end when the browser closes, or after 12 hours without use. See [[Authentication#Staying signed in]].
* `SB_REMEMBER_ME_HOURS` (deprecated): Used as the session length, in hours, when `SB_SESSION_DAYS` is not set. Switch to `SB_SESSION_DAYS`.

## Password sign-in limits
The Dashboard, central sign-in and spaces share in-memory counters within one server process. Restarting clears them. Successful verification clears the account and matching pair counters. The source IP retains its failure history. Clients sharing a public IP can therefore share a cooldown. A blocked request gets HTTP 429 and a `Retry-After` delay in seconds. Retrying while blocked does not extend the cooldown.

Administrators can change these limits under **Dashboard → Settings → Authentication → Login protection**. Saving changes updates `loginProtection` in `server.json` and applies them immediately. Existing cooldowns continue until they expire. Checks already running finish under the previous policy.

Environment variables take precedence over saved settings, which take precedence over defaults. The Dashboard shows the environment variable next to each locked field. Choose **Restore defaults** and then **Confirm restore** to remove editable overrides, including manually trusted proxies. Restart the server after changing environment variables or editing the file by hand.

For a direct connection from **Cloudflare Proxy**, select **Trust Cloudflare Proxy** under **Trusted proxies**, or set `SB_TRUSTED_PROXIES=cloudflare`. SilverBullet uses `CF-Connecting-IP` for login limits only when the TCP peer belongs to a bundled [Cloudflare network](https://www.cloudflare.com/ips/). SilverBullet bundles the ranges and never downloads them at startup. Maintainers update the list manually, and servers receive changes through upgrades. Cloudflare shares these networks across customers, so restrict origin access and follow [Cloudflare’s origin authentication guidance](https://developers.cloudflare.com/fundamentals/reference/http-headers/). You can combine the alias with explicit proxies, for example `SB_TRUSTED_PROXIES=cloudflare,127.0.0.1`.

For **Cloudflare Tunnel**, trust the connector’s exact IP address. When a login arrives from a private or loopback address with Cloudflare headers, SilverBullet may suggest that address as a possible tunnel connector. These headers alone cannot identify a trusted proxy. The **Trusted proxies** section opens automatically when a possible tunnel is detected. Check the address against your own configuration, then add it for review, confirm the proxy handles `X-Forwarded-For` correctly and save.

All times are in seconds. The defaults in the table assume no overrides.

| Variable | Default | What it controls |
| --- | ---: | --- |
| `SB_LOCKOUT_ENABLED` | true | Enable failure counters and cooldowns. Accepts `true`, `false`, `1` or `0` |
| `SB_LOCKOUT_LIMIT` | 10 | Failed checks per account before a cooldown |
| `SB_LOCKOUT_IP_LIMIT` | 30 | Failed checks per source IP, defaults to three times the account limit |
| `SB_LOCKOUT_PAIR_LIMIT` | 5 | Failed checks for one account from one IP, defaults to half the account limit rounded up, with a minimum of two unless the account limit is one |
| `SB_LOCKOUT_TIME` | 60 | Initial account cooldown and the quiet period needed to forget past failures |
| `SB_LOCKOUT_IP_TIME` | 60 | Initial IP cooldown, defaults to `SB_LOCKOUT_TIME` |
| `SB_LOCKOUT_PAIR_TIME` | 1 | Initial cooldown for an account and IP pair |
| `SB_LOCKOUT_MAX_TIME` | 480 | Maximum cooldown, defaults to eight times `SB_LOCKOUT_TIME` and cannot be shorter than the longest initial cooldown |
| `SB_LOGIN_MAX_CONCURRENT` | 4 | Maximum number of simultaneous credential checks |
| `SB_LOCKOUT_MAX_KEYS` | 32768 | Internal counter storage limit across all three scopes, minimum 3. Configurable outside the Dashboard |

Each further failure during recovery doubles the applicable cooldown up to the maximum. If multiple cooldowns apply, the longest one determines when you can retry. Counters expire after a quiet period of `SB_LOCKOUT_TIME` following any cooldown.

Use positive integers for numeric settings. Invalid numeric environment overrides are ignored. Setting `SB_LOCKOUT_LIMIT` or `SB_LOCKOUT_TIME` to zero disables all failure counters. The concurrency cap still applies. The server returns HTTP 429 when all workers are busy or a new entry cannot fit. Session validation, session renewal, authenticated API requests and sync do not use this budget.

The server logs `login_verified`, `login_failed`, `login_threshold` and `login_throttled` events with the source IP when available. Threshold and throttling events include the scope. Protect these logs as they can contain personal data.

# Docker
Configuration only relevant to docker deployments:

* `PUID`: Runs the server process with the specified UID (default: whatever user owns the `/data` mapped folder)
* `PGID`: Runs the server process with the specified GID (default: whatever group owns the `/data` mapped folder)\

# Runtime API
* `SB_CHROME_PATH`: Optional explicit path to the Chrome, Chromium, or headless-shell binary. Falls back to the `CHROMIUM_PATH` environment variable (pre-set in the default Docker image), then auto-detection, which prefers headless shell on `PATH`.
* `SB_CHROME_SHOW`: Set to any non-empty value to run Chrome with a visible window instead of headless (useful for debugging). Requires full Chrome/Chromium. Auto-detection skips headless shell in this mode.
* `SB_CHROME_LOG_CONSOLE`: Forward the headless Chrome page’s `console.*` output to the server log. Enabled by default. Set to `0` to disable. The same log is also available via `/.runtime/logs` (e.g. `sb logs`).

# Metrics
SilverBullet offers a few basic Prometheus metrics, these can be configured with the following environment variables:

* `SB_METRICS_PORT`: HTTP port to expose metrics (under the default `/metrics` endpoint) on

# Update check
Server checks about once a day whether a newer SilverBullet release exists and whether the version you run has a known security issue. [[Features/Desktop]] doesn’t run this check.

* `SB_UPDATE_CHECK`: Set to `0` (or `false` or `off`) to turn the update check off. It is on by default.

**What is sent.** Every 24 hours, give or take up to 2 hours of random jitter, the Server makes one request:

```
GET https://silverbullet.md/api/server/update-check?v=<version>&os=<os>&arch=<arch>&kind=<kind>
User-Agent: SilverBullet-Server/<version>
```

**What admins see.** In the [[Dashboard]], admins see a red warning on every page when the running version has a known security issue, with the version to update to and a link to the details. It cannot be dismissed. Otherwise, a small notice appears when a newer stable release is available (on an [edge build](https://github.com/silverbulletmd/silverbullet/releases/tag/edge): a newer edge build). Admins can hide it with its × until the next release, or on edge until the following week.
