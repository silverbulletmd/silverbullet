---
tags: administration
references:
- bin/silverbullet/src/boot.rs
- server/src/multi/setup.rs
- server/src/multi/setup_api.rs
- server/src/multi/users.rs
- server/src/multi/config.rs
- server/src/multi/admin_api.rs
- server/src/multi/access.rs
- server/src/multi/dashboard.rs
---
A single SilverBullet server can host any number of [[Reference/Concepts/Space|spaces]] — each with its own URL, access rules, and configuration — managed through a web-based dashboard.

# Setup wizard
When a server boots with an empty data folder it will run in setup mode. Setup mode has two steps:

1. **Account creation**: creates the first administrator account.
2. **Space creation**: creates your first space, starting from one of the [[Starter Kits]] (Personal space by default) or a public Git repository.

When the data folder has a `spaces.json` but no `users.json`, the setup wizard runs to create an administrator and keeps the existing spaces. See [[Administration/Server/Configuration#Data folder]] for what the data folder holds.

# Servers without accounts
A server whose `users.json` contains just `{}` has no accounts, so nobody can sign in. Its spaces are reachable only according to their [[#Access|access]] setting, and the Dashboard shows a “No accounts” notice instead of a login. You configure such a server by editing `spaces.json` while it is stopped. A missing `users.json` is different: it means setup, and the server runs the setup wizard to create an administrator.

# Accounts
![[Account]]
# Spaces
Spaces have a name and point to a folder where its content is kept. By default this will be inside the SilverBullet data folder, but you can pick any folder you like.

**New space** opens with a gallery of [[Starter Kits]] (Personal space, Team space, Blank space) and **From a Git repository**, which copies a public repository once or keeps the space in sync with it. Pointing it at a folder that already has notes creates the space without adding starter content.

**Space settings → General → Remove space** removes a space from the server and keeps its files on disk. Tick **Also delete all my files** to permanently delete the space's folder and everything in it as well; this cannot be undone. The server refuses to delete a folder that holds its own data (a space at `.`) or overlaps another space's folder; remove such a space without deleting its files and clean up by hand.

## Bindings
Each space has a public address composed from a hostname and a path (which can be `/`).

The setup wizard, **New space**, and **Space settings → General** use the same address editor. Choose the primary host, a previously configured custom hostname or `hostname:port`, or **New hostname**, then choose a path.

## Access
Access to a space can be configured to one of three levels:

* **`none`:** Not visible, no access.
* **`read`:** May read content. May not modify anything, and may not reach any capability endpoint (shell, proxy, runtime API).
* **`write`:** Full access to the space’s content and capabilities.

`write` carries real trust — see [[Security#What `write` really means]].

The effective level for a request is the **maximum** of these sources:

* **`access` — what a visitor with no session gets:** `none` (default), `read`, `write`.
* **`username.role` — what one account gets:** absent (no access), `read`, `write`, or `none` (see below).
* **admin:** `write` on every space where the admin has no `username.role` entry. An admin's own entry replaces that and counts like anyone else's: untick **Write** on their row to make them read-only, or **Read** to store `none` and give up their own access. Public access and group grants still apply. An admin who can't open a space can still manage it; their list shows it as **Manage only**. This is a policy, not a security boundary: any admin can tick the boxes again.

### Unlisted spaces
Spaces can be “unlisted” — meaning they will not show up in the Dashboard’s space list. This is merely a technique to hide, not to block access. Untick **Listed** next to a member in **Space settings → Access** to keep the space out of that member's space list and out of the overview an AI assistant gets from [[Integrations/MCP]]'s `help`.

### Mounts
A space can mount folders of other spaces. A mount shows one folder of another space (the source), such as `Shared/`, in this space (the host) at the same path. Pages in a mounted folder live in the source: editing them in the host edits the source. Add mounts under **Mounts** in the space settings, one row per space and folder. To mount two folders of the same space, add two rows.

What stays out of a mount:
* The source's `CONFIG.md`, `Library/Config.md`, index page and any path starting with a dot are never mounted. The host's own `CONFIG.md`, `Library/Config.md`, index page and dot paths always stay the host's.
* A space's own mounts aren't passed on: mounting a folder of a space that itself mounts folders shows only that space's own pages.

Who can edit a mounted page: someone with write access in both the host and the source. Everyone else who can read the host sees mounted pages read-only. Visitors who aren't signed in never edit mounted pages. An access token scoped to the host can still edit mounted pages if the account that owns it can write in the source.

History of a mounted page comes from its source. The host's Space History and Recent Changes include changes to its mounted folders, labeled with the space name, unless the host has revisions turned off.

Some rules to know:
* Mounted folders can't overlap, and a folder can't be mounted where the host already has files. The settings page lists such files; move them first.
* A mounted folder itself can't be deleted from the host, since that would empty it for every space that mounts it. Folders and pages inside it can be.
* Deleting a space removes it from other spaces' mounts.
* Two spaces can't mount each other.
* Mounting `Library/`, or a folder in it, brings its Space Lua into the host. Only mount a Library you trust.
* If the host is public, its mounted pages are public too.
* While any mounted source lets visitors edit, the host counts as publicly editable: search engines aren't invited in and pages aren't pre-rendered.

For example, to share a folder between two teams, create an [[#Unlisted spaces|unlisted]] space "Shared" that both teams can write to, with a folder `Shared/`. Mount that folder into "Design" and into "Support". Both teams now see `Shared/` in their own space and edit the same pages, while "Shared" stays out of their space lists.

# Dashboard access
When no space is bound to the server root (`/`), opening `/` redirects to `/.dashboard` instead of opening a space. Any account can log in there. Ordinary accounts see spaces with anonymous [[#Access|access]] and spaces where they are members, except [[#Unlisted spaces|unlisted]] ones; administrators see every space, plus two more sections: **Settings** holds server-wide settings (server name and address, sign-in, the search model, the [[Integrations/Runtime API]] and [[Integrations/MCP]]), and **Status** shows what is happening: active runtimes, every account’s connected MCP apps, each space’s search indexes with Rebuild, and the Git sync state of every space that syncs with a repository.

The Dashboard lives at the root of the server, under `/.dashboard` and `/.instance`. If a reverse proxy forwards only a space’s path, also forward these paths to reach the Dashboard.
