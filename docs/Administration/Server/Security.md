---
tags: administration
references:
- server/src/router.rs
- server/src/handlers/fs.rs
- client/markdown_renderer/sanitize_html.ts
- server/src/multi/config.rs
---
SilverBullet [[Reference/Concepts/Space|spaces]] are scriptable environments. This is where a lot of SilverBullet’s power and flexibility comes from. This page lays out the trust model that follows from that, so you can configure a deployment that matches who you’re sharing it with. For a more basic walk-through of concrete setups, see [[Security Profiles]].

You need to trust people with `write` access. Anyone who can write to a space can author [[Reference/Space Lua]] and other dynamic content that runs in the browser of anyone who later opens that space.

# Access levels
Each space resolves to one of three [[Dashboard#Access|access levels]] for a given visitor, plus a separate admin flag:

* **`none`:** Not visible. Requests are refused.
* **`read`:** May view content, will run all scripts and queries locally. Cannot modify anything or reach any capability endpoint.
* **`write`:** Full access to the space’s content **and** capabilities.

Admins get `write` on every space by default (lowered or removed per space in its [[Dashboard#Access|access settings]]), plus the `/.dashboard` management UI, which reaches every space.

# What `write` really means
`write` is not just “can edit files” in the narrow sense — a `write` member can create content that runs, unattended, as whoever else opens that space. That includes admins.

The practical rule: **grant `write` only to people you’d trust to act as any member of every space they can reach.** If someone doesn’t clear that bar, don’t add them as a `write` member of a space other trusted people also use, give them their own space, on its own (sub)domain instead (see [[Security Profiles#Software team]]). SilverBullet does not offer an in-between “can edit, but can’t script” role within a single space.

# Capability endpoints
A few endpoints can reach beyond the space’s own content, and all require `write`:

* **Shell** (`/.shell`) — runs any command on the server. (Off by default)
* **HTTP proxy** (`/.proxy`, exposed to Lua as [[API/net#net.proxyFetch(url, options?)|net.proxyFetch]]) — fetches an external URL through the server, on the server’s network. It refuses internal addresses (loopback, private and link-local ranges, cloud metadata), also after DNS resolution and across redirects; to let it reach a local or LAN service, list the host (`host` or `host:port`; a loopback host such as `localhost` or `127.0.0.1` needs a port, for example `localhost:11434`, because a bare one would open every local port, SilverBullet itself included) under **Allowed internal hosts** in the dashboard’s Settings → Advanced (`proxy.allowHosts` in `server.json`). An entry can also be a range of addresses in CIDR notation, such as `192.168.1.0/24` or `fd00::/8`: it allows every port of every address in it, whether a URL names the address or a host that resolves to it. A range that includes a loopback address (`127.0.0.0/8`, `::1`) is refused. Listed hosts, and addresses inside a listed range, are fetched over plain `http://`; a host name that only resolves into a range is fetched over `https://` unless it is listed too.
* **Runtime API** (`/.runtime`) — evaluates Lua and scripts via a headless browser instance, see [[Integrations/Runtime API]].

# Headless Chrome’s sandbox
The [[Integrations/Runtime API]] runs space code in headless Chrome, which keeps its pages in Chrome’s own sandbox when it can. The server starts Chrome sandboxed and falls back to `--no-sandbox` only when that launch fails because of the sandbox (Chrome says it runs as root or finds no usable sandbox); any other launch failure is reported as an error and the next launch tries the sandbox again. It logs one warning naming the reason, and the Dashboard’s runtime status shows `Chrome: sandboxed` or `Chrome: not sandboxed: <reason>`. Chrome cannot use its sandbox:

* **As root.** In the Docker image, Chrome avoids running as root: when the server does (the data folder is owned by root, or `PUID=0`), Chrome is started as an unprivileged `chrome` user instead, which the image creates on first use with a free ID (64000 unless taken). That user must be able to pass through every folder above the data folder's `.chrome-data`; if one is private to root (mode `0700` or `0750`), Chrome runs as root as before, without its sandbox, and the container log names that folder. Give it `o+x` (or run the container with `PUID`) to fix that. The same fallback applies, with its reason in the container log, when the data folder is on a mount that refuses or ignores `chown` (CIFS/SMB shares, NFS with `root_squash`), so `chrome` cannot write its profile; running the container with `PUID`/`PGID` matching the mount’s owner avoids it.
* **Without user namespaces.** On Linux the sandbox needs unprivileged user namespaces. Docker’s default seccomp profile blocks them, so in the Docker image Chrome runs without its sandbox (as a non-root user) unless you allow them. The least-privilege way is a custom seccomp profile: start from [Docker’s default profile](https://github.com/moby/profiles/blob/main/seccomp/default.json) and allow `unshare` and `clone` with user namespaces (`CLONE_NEWUSER`), then run the container with `--security-opt seccomp=/path/to/profile.json`. `--security-opt seccomp=unconfined` also works, but drops the container’s whole syscall filter. Don’t run the container `--privileged` for this. On Ubuntu 23.10 and later, AppArmor also restricts user namespaces for unconfined programs, see [Chromium’s notes](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md).

To skip the sandboxed launch, for example where Chrome starts sandboxed but then misbehaves, set `"runtime": {"chromeNoSandbox": true}` in `server.json` and restart the server.

Without its sandbox, a flaw in Chrome reached by space code gets the rights of the user Chrome runs as. Only people with `write` access can run space code there (see above).

Chrome’s sandbox limits what a page can do to the machine, not where it can connect. Headless Chrome is a browser running on the server, so space code there can make its own requests (`fetch`, `js.import`) without going through `/.proxy`. Those come from the server’s network, and the proxy’s refusal of internal addresses does not apply to them: they can reach loopback, LAN and cloud-metadata addresses the server itself can reach. If that matters for your network, limit what the server machine or container can connect to (for example with a firewall or a Docker network without LAN access), or don’t grant the Runtime API.

# Reporting a vulnerability
See [SECURITY.md](https://github.com/silverbulletmd/silverbullet/blob/main/SECURITY.md).
