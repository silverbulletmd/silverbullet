---
description: Git-backed revision history integrated into the editor.
tags: glossary
references:
- server/src/revisions/store.rs
- server/src/revisions/engine.rs
- server/src/auth/identity.rs
- client/navigator/views/revisions.ts
---
SilverBullet can automatically keep a full revision history of your [[Reference/Concepts/Space]] backed by a [Git](https://git-scm.com/) repository.

# Browsing history
If revisions are enabled, there will be three additional views in the editor:

* ${widgets.commandButton("Revision: Page History")} lists the current page’s revisions, newest first. Selecting one opens a preview showing the change as a color-coded diff, switch to **Content** to read the whole page as it was at that point. **Restore** puts that version back into the editor as a single undo step.
* ${widgets.commandButton("Revision: Space History")} lists commits across the whole space.
* ${widgets.commandButton("Revision: Recent Changes")} sums up what changed, page by page (see [[#Recent changes]]).

Whatever has changed since the last commit heads both history views as an **Uncommitted changes** entry — in the space-wide log it opens up to list every file involved. Selecting it shows the change. There is nothing to restore, since it is what is already on disk.

# Recent changes
${widgets.commandButton("Revision: Recent Changes")} (`Ctrl-Alt-u`, `Ctrl-Alt-h` on Mac) shows what changed lately, page by page, newest first. Each row names the page, the headings that were touched, a short excerpt of what was added, who made the change, and how many lines were added and removed.

* Edits to the same page less than an hour apart are folded into one row, an editing burst.
* A renamed page gets its own row, naming the old and new names; edits made under the new name show up as a separate row. A deleted page also gets a row of its own.
* Only pages are listed, not attachments or anything in `Library/`. A page created and deleted within one editing burst does not show up.
* Select a row to open the page; on a deleted page's row, this shows what was deleted instead. Press `Space` to preview a row's changes across the whole burst without leaving the list. Use **Load more…** at the end to go further back.
* It opens as a modal window by default. Use the placement button to dock it in a sidebar instead; SilverBullet remembers your choice.
* A change appears once it is committed, so there can be a short delay after you edit. Use `Revision: Create snapshot` to commit right away.

# Modes
The revision mode is configured at a per-space level in [[Dashboard]]:

* **Managed:** Creates a git repository in the space folder if there isn’t one, and commits your changes for you.
* **Unmanaged:** Reads the history of a repository that is already there, and **never** commits to it. For a space you version yourself.
* **Disabled:** Nothing. No history is read or written, all `Revisions: *` commands are hidden.

# Automatic commits
In _Managed_ mode, changes are committed a short while after things go quiet — about 30 seconds by default, and at least every 5 minutes during a long editing session. You can change this per space, under **Commit frequency**: **Responsive** (the default), **Balanced**, or **Relaxed**. A slower setting means fewer, larger commits.

Commits are attributed to whoever made the change:

* If known, the acting account’s **Full name** and **Email**.
* **SilverBullet**, for a change made through SilverBullet with no account attached — a single-user server without authentication.
* **External**, for a change SilverBullet detected, but did not make: e.g. another editor, a script, or coding agent.

`Revision: Create snapshot` can be used with write access to commit everything outstanding immediately rather than waiting.

# Syncing with a remote
A managed space can fetch, merge and push its revision repository. Follow [[Administration/Server/Git Sync]] for setup, timing and recovery. This is primarily for history and backup. Use a shared Server space for collaboration.

## Connect a repository
See [[Administration/Server/Git Sync#Connect a repository]].

## Change or pause a connection
See [[Administration/Server/Git Sync#Change or pause a connection]].

## Progress and timing
See [[Administration/Server/Git Sync#Progress and timing]].

## Conflicts
See [[Administration/Server/Git Sync#Conflicts]].

## Scope
See [[Administration/Server/Git Sync#Scope]].
