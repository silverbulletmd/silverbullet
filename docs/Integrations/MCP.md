---
tags: maturity/experimental
references:
- server-mcp/**
- bin/silverbullet/src/multi.rs
---
SilverBullet can act as an [MCP](https://modelcontextprotocol.io) (Model Context Protocol) server, so AI assistants can read, write, query and pimp up your spaces.

MCP is available on SilverBullet Server and in [[Features/Desktop]]. The endpoint is `/.mcp` on your server, for example `https://notes.example.com/.mcp`. On a server it is off by default: an admin turns it on under **Settings → APIs** in the [[Dashboard]].

# Tools
The HTTP endpoint offers these tools:

* `help`: the first call. Lists the spaces you can use, whether each has a runtime, each space's description, and the skills available. A space's description (set in its General settings) is where you tell an assistant what the space is for, so it picks the right one. Tools take a space by its name or its id, the id is needed only when two of your spaces share a name.
* `read`, `write` and `edit`: read pages (a part of one, several at once, or rendered with queries evaluated and lint problems listed), write whole pages, or make targeted edits. Writing a page with Space Lua or Space Style reloads it and reports any load errors.
* `search`: full-text (and, where enabled, semantic) [[Features/Search]] over a space.
* `lua`: run [[Reference/Space Lua]] in the live space, with the result and console output. Needs the [[Integrations/Runtime API]].
* `screenshot`: render a page or part of it. Needs the [[Integrations/Runtime API]].

# Local read-only connection
Run `silverbullet mcp-stdio [FOLDER]` to expose a single local space to an MCP client over standard input and output. `FOLDER` defaults to the current directory. Configure the client to launch `silverbullet` with `mcp-stdio` and, optionally, the folder as arguments; no HTTP server or sign-in is needed.

This connection offers only `help`, `read`, and full-text `search`. It cannot change the space, run Lua, render pages, or take screenshots. Search is indexed in memory, and the folder is normally watched for changes. The client can read the exposed space, so only use it with assistants you trust.

# Skills
Skills are pages tagged `meta/skill` in their frontmatter (the ones bundled with SilverBullet, in installed libraries, and your own), plus library pages tagged `meta/library` outside `Library/Std`. `help` lists them with their descriptions (for a library without one, its first sentence), and an agent loads one by reading the page, similar to how an AI agent handles skills natively.

# Access
The assistant acts as the account that approved the connection, and only for the spaces you ticked on the consent page. Each space has its own access: **Read and write** (the default for spaces you can write to) or **Read only**. Spaces you can only read are offered too, as Read only. On a read-only space `write`, `edit`, `lua` and `screenshot` are refused with “Space … is read-only for this connection”, and `help` marks the space read-only; the space itself enforces this, not just the tools. Other spaces are reported as unavailable. A connection follows your account: it never gets more access than you have, so if you are lowered to reader in a space the assistant can only read it, and if an admin removes you from a space or removes your account, the assistant loses it at once. `lua` and `screenshot` additionally follow the account’s per-space [[Integrations/Runtime API]] permission, and are unavailable while the Runtime API is disabled.

# How changes are shown
Changes an assistant makes can be marked with a label, so they show as “Ada Lovelace (Claude)” instead of just your name: in the editor of anyone who has the page open, in the page’s [[Features/Revisions|revision history]] (committed with your own email), and as their own row under **Edits by person** in the [[Features/Workbench/Overview|Workbench overview]]. On the consent page, **Mark changes made by this app** is ticked by default and **Shown as** starts as the app’s name; a preview shows the result. The label is 1 to 40 characters. With the box unticked, changes look like yours and nothing about the app is recorded with them.

The label is a courtesy to readers, not proof of which program made a change: an app picks its own name, and you can rename or hide its label. Writes that `lua` scripts make are not labelled yet.

# Changing a connection
**Connected apps** in your Profile lists each app with its spaces, their access and its label. **Edit** changes the spaces, the access per space and the label; the app uses the new settings on its next call, without signing in again. A space the app loses answers as unavailable.

# Setup
Clients sign in with standard OAuth: you add the server URL, your browser opens a SilverBullet page where you log in, choose the spaces, their access and how changes are shown, and press Allow, and the client keeps the connection. If the page shows the wrong account, **Not … ? Use a different account** signs you out and back in, returning to the same page.

## Codex
```shell
codex mcp add silverbullet --url https://notes.example.com/.mcp
codex mcp login silverbullet
```

## Claude Code
```shell
claude mcp add --transport http silverbullet https://notes.example.com/.mcp
```

Then run `/mcp` inside Claude Code and choose to sign in.

## Claude.ai and ChatGPT
Add a custom connector (Claude.ai: Settings, Connectors; ChatGPT: Settings, Connectors, developer mode) with the URL `https://notes.example.com/.mcp` and sign in when asked.

## Other clients
Any client that speaks Streamable HTTP MCP and supports OAuth 2.1 should work. A client identifies itself with a client ID metadata document (an https URL as its client ID) or registers dynamically. Most clients are public and rely on PKCE alone; a client whose metadata document registers `private_key_jwt` (as ChatGPT does) must also sign a client assertion at the token endpoint with a key from its published JWKS (RS256, PS256 or ES256).

# Desktop
SilverBullet Desktop serves MCP too, for the spaces registered in the app, on a loopback listener at `http://127.0.0.1:3999/.mcp`. It is off by default. Turn it on or change the port under **Settings → Advanced → MCP**, which also shows the setup commands with your port filled in.

The same settings list every app that has connected, by the name it gives, with when it was last used. Each has its own **Mark changes made by this app** and **Shown as** (ticked, and the app’s name, by default), and can be removed. Requests from an app that doesn’t say who it is, or that Desktop no longer recognises after a restart, still work and are shown under **Unidentified apps**. In a space joined from a SilverBullet Server, the label travels with sync, so the server’s history shows it too. Sync has to send the change within about 30 seconds of the app making it; a change that waits longer, for example while offline, shows under your name alone. Desktop’s MCP has no per-space grant: it can use every registered space as you can.

# Security
A connection carries the authority of the account that approved it, limited to the spaces chosen on the consent page. Page content read through MCP reaches the assistant (and its provider), and `lua` can do anything a user can script, so only connect assistants you trust with the spaces involved. Pages in shared spaces can be written by other people, and a page can contain text meant to steer the assistant, so be careful with spaces others can edit. Desktop's endpoint has no sign-in or consent page: while it is on, any program on your computer can use every registered space through it.

Connected apps are listed under **Connected apps** in your Profile (admins see everyone’s under **Status → Connected apps** in the [[Dashboard]], and can revoke but not edit them), each with a Revoke button. Changing your password, choosing “sign out everywhere” or having your account disabled disconnects all your apps and removes them from the list.