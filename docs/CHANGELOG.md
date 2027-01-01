An attempt at documenting the changes/new features introduced in each release.

## Edge
* **Space Lua now compiles to JavaScript** instead of being interpreted. Lua-heavy code (loops, function calls, table work) runs several times faster, up to 40× for numeric loops, with far less garbage collection. Compiled scripts are shared through the server: the built-in Library's scripts come precompiled, and once one client has compiled your space's own scripts, every client and device loads them compiled, also offline, so your space's Lua loads faster after the first load. 
  * A `-- lazy: true` line lets a `space-lua` block defer function and table definitions until first use. Blocks that export plain values or need computed initializers still run at boot ([[Reference/Space Lua#Definition loading]]).
  * Fix: in a `repeat … until` loop, the `until` condition now sees locals declared in the loop body, as in standard Lua.
* Fix: in a query, a `from` source, `limit` or `offset` that calls a function returning several values now uses the first value; before, such a `from` gave no results.
* Fix: in [[Workbench/Configuration]], a font or font size you are still editing no longer snaps back when saving another option reloads the configuration.
* Fix: **Check for updates** and **Update** in [[Features/Workbench/Libraries]] now notice when only a library's `files`, such as its plugs, changed. Before, such an update was missed unless the library's page changed too.
* Fix: when a plug could not load, for instance during a short outage, saving a page could hang until the page was reloaded.
* Fix: several ways to lose pages through sync or a crash:
  * An error response from a reverse proxy, such as HTTP 429 from a rate limiter, is no longer stored as a page's content and then synced over the original ([#2439](https://github.com/silverbulletmd/silverbullet/issues/2439)).
  * Sync no longer deletes files on the server after a request failed during the first sync, or after the browser was closed while it was clearing its local copy ([#2456](https://github.com/silverbulletmd/silverbullet/issues/2456)).
  * The server writes a saved page to disk before confirming the save, so a power loss right after no longer leaves it empty or missing ([#2453](https://github.com/silverbulletmd/silverbullet/issues/2453)).
* **Breaking (for some use cases):** For security reasons, the HTTP proxy (`/.proxy`, `net.proxyFetch`) now refuses internal addresses (localhost, your LAN, cloud metadata) by default. Proxying to a local or LAN service needs its host listed under **Allowed internal hosts** in the admin dashboard's **Settings → Advanced** .
* New command **Revision: Recent Changes** (`Ctrl-Alt-u`, `Ctrl-Alt-h` on Mac) lists recently changed pages with the headings touched and what was added, folding edits made within an hour into one entry ([[Features/Revisions#Recent changes]]).
* Schema support:
  * Enum values can now be styled: give each value an `icon`, `color`, `label` or `cssClass`.
  * `schema.identities { mention = true }` (or a function of the object) puts objects whose attribute names someone, such as an issue's `assignee`, in that person's [[^Library/Std/Editor/Mention Inbox|Mention Inbox]]. New `identity.list` and `identity.includes` read identity attributes in queries ([[API/identity]]).
* New widgets:
  * `widgets.table` ([[API/widgets]]): a table of query results whose columns come from the tag's schema, with per-column inline editing, sorting and filtering (remembered per device), and optional drag-to-reorder.
  * `widgets.board` ([[API/widgets]]): a Kanban-style card board of query results grouped by a tag schema enum or single-value attribute, with drag-and-drop across columns, optional rank reordering, inline card editing, collapsible lanes.
  * `widgets.calendar` ([[API/widgets]]): an interactive, schema-aware calendar of query results with configurable Month, Week, and Day views.
  * The [[Workbench/Data]] query editor can display results as a Board, Calendar or Interactive table (**Display as**), with a form for the widget's options and a read-only preview. Libraries can add their own with `queryWidget.define` ([[^Library/Std/Widgets/Query Widgets]]).
* First-class date-time support (triggered by the development of the calendar widget):
  * new `schema.dateTime()` (with optional `allowDate = true`) and `widgets.dateTimeInput` ([[API/widgets]]) store RFC 3339 timestamps with the local UTC offset and display and edit them in the viewer's local timezone across frontmatter/data forms.
  * New [[API/date]] functions for queries and scripts: `date.now`, `date.parse`, `date.format`, `date.add` (years to minutes), `date.diffDays`, `date.startOf`/`date.endOf` (week, month, year), `date.week` (ISO), `date.relative` ("3 days ago"), `date.isDate`/`date.isDateTime` and `date.fromParts`.
  * Fix: `date.tomorrow()` and `date.yesterday()` gave the wrong day late in the evening around a daylight saving change.
* **Security:** password sign-in limits now count failures per account, per source IP and per account/IP pair. Each has its own threshold and a cooldown that doubles up to a maximum, and the number of simultaneous credential checks is capped. A blocked sign-in gets HTTP 429 with `Retry-After`. Behind a reverse proxy, list its address in `SB_TRUSTED_PROXIES` (or pick Cloudflare) so limits apply to the real client address. Administrators can tune all of this under the admin dashboard's **Settings → Authentication → Login protection**, which takes effect without a restart. The existing `SB_LOCKOUT_LIMIT` and `SB_LOCKOUT_TIME` still work, joined by new `SB_LOCKOUT_*` variables ([[Administration/Server/Configuration#Password sign-in limits]]).
* **Security:** a published or anonymously readable space no longer serves pages whose names start with a `.`, or pages inside such a folder, through its server-rendered page URLs (such as `/.draft`). Only the file API refused them before, so anyone who guessed the name could read such a page. Thanks to Nuryudi BREAKDOWN (bakayaroww) for reporting this.
* **Security:** Git sync no longer checks out symbolic links from the remote as links. Anyone who could push to the remote could commit a link to a file or folder outside the space, which space members, or anonymous visitors of a public space, could then read and write through it. An incoming link now lands as a plain file holding the link's target, as Git already does on Windows. Links you create in the space yourself still work. Thanks to fangshaonian2020 for reporting this.
* **Security:** the [[Integrations/Runtime API]]'s headless Chrome now runs in Chrome's own sandbox when it can, and falls back to running without it when it cannot, such as in Docker's default seccomp profile. In the Docker image Chrome no longer runs as root, unless the data folder does not allow its own user.
* **Security (Windows):** a server on Windows no longer serves or writes other spellings that NTFS maps onto an existing file: data streams (`users.json::$DATA`), 8.3 short names (`USERS~1.JSO`), names ending in a dot or space, and device names such as `CON`. A space whose folder is the data folder could read server files such as `users.json` this way, or rename and overwrite them. Saving a page whose name Windows can't store (with `:`, `?`, `*`, `"`, `<`, `>` or `|`) now fails with “This name can't be stored on this system” instead of a server error. Names with a genuine `~`, such as `Draft~2`, still work.
* Convenience APIs: [[API/dom]] helpers: `dom.trackPointer` follows a pointer drag (frame-coalesced moves, drag cursor, cancel on Escape), and `dom.onConnected` runs code once an element is on screen.
* `view.define` takes a `priority` to order views that share a page dock: higher draws first, so a library can put its own page-bottom view above Linked Mentions ([[API/view]]).
* Links, URLs and bookmarks to a page's `aliases` now open that page ([[Frontmatter]]), and renaming a page that read-only pages link to offers to keep the old name as an alias (new [[API/editor|editor.choose]] dialog).
* On phones and tablets, double-tap text or tap the keyboard button to browse without opening the keyboard. Links, tasks and widgets still work. Double-tap text again to edit at that spot. The keyboard button replaces the lock button. **Editor: Toggle Read Only Mode** is still in the command palette.
* Wiki links built with `markdown.link` now show the target's `displayName` when no alias is given.
* Performance: a bunch of optimization of bundle size, lazy loading of code.
* The first sync in a new browser is faster, especially on slower connections. SilverBullet downloads files in batches and picks up where it left off if the download is interrupted.
* Fix: `assert` now behaves as in standard Lua: it returns all its arguments (so `local n = assert(tonumber(s))` works), only `nil` and `false` fail it (no longer `0` or `""`), and it raises its message as given, or `assertion failed!`.
* Fix: pages with queries, other widgets, or page-docked views such as Linked Mentions no longer jump around and resize the scrollbar as you scroll through them on first open. Opening a page now waits briefly for its widgets and measures those further down before showing it. In Safari, scrolling such a page with a mouse wheel no longer throws you back hundreds of pixels, which could make its end unreachable.
* Fix: [[Linked Mention|Linked Mentions]] show a mention's child bullets again, nested under it, as before 3.0. Child tasks keep a working checkbox and a link to where they live.
* Spaces can have a description, set in a space's **General** settings in the admin dashboard. [[Integrations/MCP]]'s `help` shows it next to each space, so an AI assistant knows which space to use for what; public spaces also use it as their page description.
* Space members can be unlisted: the space stays accessible but no longer shows in their space list or the [[Integrations/MCP]] overview, useful for shared library spaces ([[Administration/Server/Dashboard#Unlisted spaces]]).
* In [[Features/Search|Search]], choose **Library** to find examples and Space Lua code in the built-in `Library/Std` pages alongside your own libraries. **Content** and **All** keep their existing scope.
* [[Features/Search|Semantic search]] now considers the whole page along with the best passage, recognizes a close page name even with a typo and filters out weak matches for longer questions. Previews can highlight your words and take you to them inside the passage. These changes work with your existing model and index. In **Settings → Search**, turning on semantic search now uses Granite automatically. Existing E5 installations keep their model until you switch or turn semantic search off and back on. Granite is a smaller and better performing model, so for simplicity E5 is now removed from the UI.
* [[Features/Search#Related Pages|Related Pages]] now works without semantic search. It shows where two pages were mentioned together or which page they both link to. When semantic search is enabled, similar pages appear in the same list.
* [[Integrations/MCP]] can search several phrasings at once, narrow the search to selected pages and read passages from multiple pages in one call. [[Reference/API/search#Following connections|search.connections]] follows links, typed attributes and co-mentions to find what connects two or more notes. [[Reference/API/search#Searching near a page|search.explore]] ranks passages near a project or other starting page and shows the links that led there. Search hits and connections include source references that open the original passages.
* [[Integrations/MCP]] connections:
  * Changes an AI assistant makes can be marked with a label, such as “Ada Lovelace (Claude)”, in open editors, the revision history and **Edits by person** on the Workbench overview. The consent page ticks **Mark changes made by this app** by default, with the app’s name as the label; you can rename or hide it. Connections made before this keep showing your name alone until you turn the label on ([[Integrations/MCP#How changes are shown]]). Changes an assistant makes through [[Features/Desktop]] in a space joined from this server arrive with Desktop’s label too.
  * Access is chosen per space: **Read and write** or **Read only**, and spaces you can only read are now offered too. A read-only space refuses `write`, `edit`, `lua` and `screenshot`, enforced by the space itself. Existing connections keep read and write.
  * **Edit** in your Profile’s **Connected apps** changes a connection’s spaces, access and label; the app picks up the change on its next call, without signing in again ([[Integrations/MCP#Changing a connection]]).
  * Every consent page (MCP, OAuth and `sb` device sign-in) has **Not … ? Use a different account**, which signs you out and back in and returns to the same page.
* Admins' access can now be lowered or removed per space in its access settings; admins keep full access by default ([[Administration/Server/Dashboard#Access]]). An admin who was a member of a space before becoming admin now gets that membership's access there (for example read-only, or no Runtime API); tick the boxes on their row to restore full access.
* The Windows `silverbullet.exe` and `sb.exe` are now code-signed, so Windows Smart App Control and SmartScreen no longer block them as coming from an unknown publisher.
* [[Integrations/CLI]]: `sb` reads the token from the `SB_TOKEN` environment variable when `--token` is not given, so secret managers can supply it without exposing it on the command line.
* Fix: a data folder holding only `lost+found` (as on a freshly formatted volume) or Windows’ `$RECYCLE.BIN` and `System Volume Information` now counts as empty, so the server starts the setup wizard instead of the migration wizard, and a migration leaves these folders in place.

## 3.0.1
* Fix: plugs (`.plug.js` files) now **only** load from `Library/`, following [[Reference/Internals/ADR/012 Space Lua and Style Lives in Library]], move them under `Library/`. This should have been the case before, but wasn't implemented.
  * `.plug.js` and `.js.map` files are now listed as regular documents: they show up in the Library segment of the document picker and Space Tree.
* [[Workbench/Data]]: *Create page template* in a tag's Schema view turns its schema into a [[Reference/Concepts/Page Template]], so new pages start with the tag and its attributes.
* Fix: choosing *enum* as an attribute type in the [[Workbench/Data]] Schema view no longer errors and falls back to `string`. A new enum starts from the values already in use, and its allowed values save when you leave the field or press **Enter**.
* Security fix: on Windows, the server now rejects drive-relative paths such as `C:notes.md` and `\notes.md`, which could read or write files outside the space.
* Fix: [[Reference/Concepts/Linked Tasks]] now show each task's tags and attributes. They use the new `templates.taskItemFull`, which renders a task's full text; `templates.taskItem` is unchanged.
* Fix: ^superscript^ and ~subscript~ now render as superscript and subscript in the editor too, not only in transclusions and query results.
* Fix: a key binding set with `command.update` for the Table of Contents, or any other [[Reference/Concepts/View|view]] command, now sticks instead of being reset when the view is defined.
* Fix: [[Reference/Concepts/Virtual Pages|virtual pages]] whose pattern has several capture groups now pass all of them to `run`, not just the first.
* Fix: relative links starting with `./`, such as `[Other](./Other)`, now resolve to the current folder.
* Fix: a list item starting with a link whose text has escaped brackets, such as `- [\[Note\]](https://example.com)`, is no longer read as a task.
* Fix: numeric `width` and `height` for `embed.youtube`, `embed.vimeo` and `embed.peertube` now apply, as pixels.
* Fix: the image viewer's toolbar icons show on iOS Safari.

## 3.0.0
* [[Reference/Theming]]: themes are here along with a significant visual refresh. Themes can can be distributed as libraries. SilverBullet comes with **SilverBullet Light** and **SilverBullet Dark**. Pick a theme for the whole space in [[Workbench/Configuration]] (Appearance → Theme), or for one device with `Theme: Select`.
  * A theme is a `Library/` page tagged `meta/theme`: a few base colors give a complete theme, and it can suggest fonts. See [[Theming/Creating a Theme]].
  * New [[API/theme]] API to list themes and pick one for this device.
  * **Breaking for theme authors**, see [[Theming/Upgrading Existing Styles]].
* [[^Library/Std/APIs/Markup Bar|Markup bar]]: the keyboard bar’s concepts are now also available on desktop, in two places:
  * A **formatting bubble** over selected text.
  * A **⋮ handle** beside the line under the mouse.
  * Each surface has its own button list: `markupBar.mobile` (the phone bar), `markupBar.selection` (the bubble) and `markupBar.line` (the ⋮ menu, whose buttons also take `group` and `activeContexts`).
  * Turn either off for the space with `markupBar.selectionBubble` and `markupBar.lineHandle` (also in [[Workbench/Configuration]]), or per device with `Editor: Toggle Markup Bar`. Phones keep their bar above the keyboard as before.
* [[Workbench]]: Think _DevTools for SilverBullet_:
  * [[Workbench/Overview]]: “Fun facts” about your space (replacing the old Space Overview page that nobody found)
  * [[Workbench/Configuration]]: the [[Features/Workbench/Configuration]] moved into the Workbench. Changes here and in Data’s schemas save as you make them, no more Save button. Under Layout, **Use current layout** (or `Navigate: Save Layout as Default`) saves the side panels you have open, such as the Space Tree, as what people opening the space for the first time see.
  * [[Workbench/Data]]: for each tag, **Objects** builds queries visually (exportable as [[Space Lua/Integrated Query]] to paste in your page) and **Schema** shows and edits its attributes, saved to [[^Library/Config]].
  * [[Workbench/Console]]: Lua console to evaluate expressions, test things out, debug. Switch between space and page context to work with page variables. Also logs a lot of useful stuff.
  * [[Workbench/Code]]: all the [[Reference/Space Lua]] and [[Reference/Theming/Space Style]] that’s loaded, in what order.
  * [[Workbench/Libraries]]: the Libraries manager, moved from the [[Features/Workbench/Configuration]], with update checks for installed libraries and repositories.
  * [[Workbench/Maintenance]]: find broken links, conflicts, and other problems in your space.
* **Breaking:** [[Reference/Space Lua]] and [[Reference/Theming/Space Style]] blocks now **only** run from `Library/`. A `space-lua` or `space-style` block on any other page is shown but no longer runs, and gets a lint warning. See [[ADR/012 Space Lua and Style Lives in Library]] for the reasons. As part of this:
  * The `CONFIG` page moves to `Library/Config`. The server renames an existing `CONFIG.md` to `Library/Config.md` the first time it starts. Every `space-lua` block on `Library/Config` still runs at boot.
  * “Meta pages” are gone as a separate concept: a page under `Library/` is a [[Library Page|Library page]], defined by location only. `index.metaPages` is now `index.libraryPages`, and the `meta` search scope and picker mode are now `library`; the old names keep working.
  * Styles now load in the same order as scripts: by priority, highest first, with no priority counting as `0` (unprioritized styles used to load before all others), then by page name and position on the page.
  * The bundled repositories moved to `Library/Repository/Std`.
  * Repository maintainers: move your repository paths to `Library/Repository/*` as well
  * Library maintainers: make sure your libraries live under `Library/*`
* **Breaking (with migration wizard):** single-space mode is removed. SilverBullet Server now always runs with spaces and accounts managed in the [[Dashboard]]. For those still running in single-space mode, you will now launch into a migration wizard that will update your setup.
* [[Reference/Space Lua#Page variables|Page variables]]: turns a page into a small spreadsheet. Define values inline with `${name = expression}`, use them in any `${...}` on the page, and read or set them from other pages with [[API/pageVars]].
* Full text & semantic [[Features/Search]] is here: `Space: Search` (Cmd-Shift-f/Ctrl-Shift-f) searches every page through a full-text index and optionally a semantic search index (needs to be enabled explicitly, see [[Features/Search#Semantic search]]).
* [[Slash Command|Slash menu]]: now has grouping support.
* [[Space Tree]]: drag rows onto the top or bottom edge of another row to reorder them. The order is saved in [[^Library/Space Tree Outline]], and Move up, Move down and Reset order are in each row's menu. Add `[icon: …]` or `[hide: true]` after an entry there to give a page or folder its own icon, or to hide it and everything under it from the tree; **Set icon** and **Hide from tree** in the row menu do this for you.
  * The tree’s segments are now **Content** (default), **Library** and **All**, the same as [[Features/Search]]. Hidden pages show, dimmed, only under All. In the [[Page Picker]], **Library Pages** is now **Library** and also lists documents under `Library/`, and hidden pages show only under All.
  * **Breaking:** `pageDecoration.tree.priority` is removed; arrange the tree by dragging instead.
  * Fix: moving or renaming a folder no longer loses links between the pages inside it. A folder move now asks once for confirmation, shows a single progress indicator and one summary instead of a notification per page, and lists any file it could not move.
* Related Pages and [[Linked Mention|Linked Mentions]] show compact, formatted excerpts with clickable links. Space Lua widgets can use the same renderer through `widget.markdownSummary` (see [[API/widget]]).
* [[Live Object Edit]]: form-based editing for [[Frontmatter]] and [[Tag/data]] objects.
  * **Breaking:** the `frontmatterFolding` options are removed. Frontmatter now shows as a compact preview, and its YAML source appears when the cursor is inside it.
* Native menus in [[Features/Desktop]] now expose [[Workbench]] tabs, [[Features/Search]] and [[Features/Graph View]], with history and advanced maintenance grouped under Tools. Settings opens Workbench Configuration.
* `${...}` expressions and widgets now **compose everywhere** and **live update**: buttons and other widgets work inside table cells, inside Markdown returned by other widgets, in transcluded pages, and in query results and templates. There were a lot of weird restrictions here before, hopefully these have now been resolved.
* [[Features/Share]] refresh:
  * Sharing no longer changes the source page or stores `share.hash` in its frontmatter.
  * Support for publishing to other SilverBullet spaces (see [[^Library/Std/Infrastructure/SilverBullet Share]])
  * Sign in to GitHub with a device code instead of configuring a personal access token. Credentials stay on the current device and are never synced. `Credentials: List` and `Credentials: Clear` let you inspect and remove them. Sharing individual pages with another SilverBullet space now supports push, pull and sync with device-code sign-in. See [[API/auth]] and [[API/github]].
* [[Integrations/CLI]] unification. There is now a single `sb` CLI (installation instructions in [[Integrations/CLI#Installation]]) that can be used both remotely with Server, and locally with [[Features/Desktop]].
  * New `sb help` lists your spaces, the space's skills and an outline of it, and `sb help <topic>` prints a skill. The seven built-in skills are embedded in `sb`, and a reachable space's own copy wins. See [[Integrations/CLI#`help [topic]`]].
  * `sb lua` runs a Lua expression or script (`sb eval` and `sb script` still work as aliases). Like `sb query` and the new `sb screenshot --page <name>`, it first lets the index catch up with recent file changes and prints a note on stderr when it could not, and console output goes to stderr so stdout holds only the result.
  * `sb fs read` can take several paths, `--outline`, `--offset`/`--limit` and `--rendered` (the page with queries evaluated, plus its lint problems).
  * `sb fs write`, `sb fs edit` and `sb fs rm` take `--revision` (`--if-match` still works). Writing or editing a page with Space Lua or Space Style now reloads its scripts and reports its load errors and lint problems, and exits with code 9 ("written, but its scripts have problems") when there are any; `--no-reload` skips it. After changing files outside `sb` you still need `sb lua 'system.reboot()'`.
  * `--space` accepts a space's name in any case or its id. `sb fs` and `sb help` start a stopped folder space of [[Features/Desktop]] in the background and wait for it, up to `--timeout`.
* [[Reference/Concepts/Library|Libraries]] can now require other libraries with `requires:` in their frontmatter (full URIs, or paths relative to the library’s own URI). Installing a library installs what it requires, updating it installs requirements it gained, and a library another one requires can’t be removed until that one is. See [[Reference/Concepts/Library#Libraries that require other libraries]].
* Fix: On phones and tablets, tapping Search, Open page or Run command brings up the keyboard right away. Your own commands that open a picker can do the same with `opensInput` (see [[API/command]]).
* New `system.getPublicURI()` returns the address others can reach the space at, which `Navigate: Copy link to current position` now uses. In [[Features/Desktop]], a space synced with a server links to that server rather than the local `127.0.0.1` address. A space that doesn't sync has no shareable link, so `getPublicURI()` returns `nil` and the command copies a ref instead (see [[API/system]]).
* Dashboard widgets (`widgets.chip`, `widgets.stat`, `widgets.bars` and `widgets.grid`) have moved out of core to the optional [Dashboard library](https://github.com/silverbulletmd/silverbullet-libraries/blob/main/Library/silverbulletmd/Dashboard.md). Install it through [[Workbench/Libraries]] to keep using them.
* New [[API/object]] API to change, delete and create objects where they are written, for building small apps on your pages: `object.update` (frontmatter, task state and text, tags, inline attributes, data block keys, table cells), `object.delete`, `object.append` (tasks, items, table rows, data block documents) and `object.createPage`.
* More consistent [[Reference/Tag]] terminology: every object has exactly one root tag (`page`, `task`, `data`, ...), plus any number of user tags. Every built-in tag now has its own page under `Tag/` (formerly `Object/`), grouped into root, system, edge and index tags.
  * New `index.data(tag?)` returns the objects of every data block.
  * `tag.define` takes an `icon` and a `pageDecoration` that apply to every page with the tag, such as `tag.define { name = "person", icon = "user" }`, replacing the `transform` boilerplate. Changing it re-indexes just the pages with that tag. See [[Reference/Theming/Page Decorations#Apply to every page with a tag]].
  * Hashtags in headers and table rows are now recorded as tags, and every tag records the root tag it is used on as its `parent` (hashtags in paragraphs used to say `page`). Headers and table rows now get `itags` like other objects.
  * [[Tag/data]] block keys can no longer overwrite `ref`, `tag` or `itags`, and relations from data blocks now point at the object they’re written in. A data block named after a built-in tag (` ```#task `) is no longer indexed. Lint flags it.
* The [[Features/Graph View]] is now a view with **Local** and **Global** tabs (`Graph: Explore`, `Graph: Global Page Map`) that can dock in a sidebar or the bottom panel, where the local graph follows the page you open.
* New context menus for widgets and views.
  * Row actions in views (lists, trees, tables, and your own [[API/widget]] views) are now one ⋯ menu per row, which the menu key or Shift-F10 on the selected row also opens.
* [[Icons]]: every icon in SilverBullet is now a [Lucide](https://lucide.dev/icons) icon name, around 2,100 of them (up from 287 Feather icons), and the same names work everywhere: page decorations, tags, action and markup buttons, slash commands, views, and the new command `icon` field shown in the command palette.
  * Pick one with `Page: Set Icon` (sets the page's `pageDecoration.icon`), from the [[Workbench/Data]] schema view for tags, or from Space Lua with `editor.pickIcon`. Typing `icon:` in frontmatter completes icon names.
  * A tag has a single `icon` field: it labels the tag and is the default icon of the pages carrying it.
  * New `icon.svg`, `icon.resolve` and `icon.names` ([[API/icon]]); `icon.feather` and `icon.resolveFeather` are deprecated.
  * **Breaking:** inline `<svg>` icons and Feather's brand icons (`github`, `twitter`, …) are no longer supported. `md-*` editor icons and `feather:`-prefixed names keep working for this release, with a warning in the console; see [[Icons#Renamed and removed icons]].
* Plugs can declare dockable panel views in their manifest: a sandboxed HTML panel that can show in the modal window, a sidebar or the bottom panel, with tabs, and optionally rebuilt for each page opened.
* [[Baked Sections]] styling: now show a slim header and an end line in place of their markers and offer a drop-down menu.
* Lua:
  * Performance: `pairs()` no longer copies the whole table on each iteration, reducing pauses in views that loop over many pages.
  * Performance: queries with a `from x = ...` binding now evaluate the parts of `where` that don’t depend on `x` (such as expensive function calls) once per query instead of once per row (function calls in `where` are assumed to have no side effects, since they may now run once per query).
  * Eligible queries with a `limit` stop reading once enough rows are collected, and Workbench query previews avoid loading unnecessary rows.
  * A `${query[[...]]}` (or any expression) that returns an empty result now shows a subtle, inline _No results_ instead of an empty box. For a custom message, `${some(query[[...]]) or "_Nothing here yet_"}` still works.
  * New APIs: `net.listURI` and `net.deleteURI` list and delete files at a URI through the provider that serves it (see [[API/net]]), `crypto.sha1` computes SHA-1 digests (see [[API/crypto]]), `editor.pickMany` shows a checklist to tick items from (see [[API/editor]]), and `config.persist` writes one configuration value to the managed block of [[^Library/Config]] (see [[API/config]]).
  * `index.metaPages` now accepts an optional `tag` argument to filter meta pages by an additional tag, like `index.contentPages`. See [[API/index]].
  * `net.proxyFetch` now sets `ok` from the remote server’s status (2xx), as its `status` already was. It used to be true for any response the proxy relayed. Reading an `https:`, `github:`, `ghr:` or GitHub URI now fails with the status for anything but a missing page (which still reads as `nil`), instead of returning an error page as content. GitHub downloads and update checks are anonymous again, so stale credentials cannot make public libraries appear missing. Publishing still authenticates. See [[API/net]].
  * New `index.awaitPendingChanges()` picks up files changed outside the client, such as through the HTTP API, and waits until they are indexed. See [[API/index]].
  * New `markdown.link(target, alias?)` makes a wiki link to a page or any object (by its `ref`), and nothing when there's nothing to link to. The query builder, docs and standard library use it instead of `"[[" .. p.name .. "]]"`. See [[API/markdown]].
  * `markdown.expandMarkdown` takes a `pageName` option to evaluate the text as that page instead of the open one. See [[API/markdown]].
  * **Potentially breaking:** `command.define`, `slashCommand.define`, `identity.define`, `taskState.define`, `codeWidget.define`, `virtualPage.define` and `syntax.define` now _merge_ repeated definitions with the same name, like `tag.define` already did, so you can e.g. define a tag’s schema in one place and add a `transform` elsewhere. Previously, each call replaced the whole definition.
* [[Publishing#Publish a folder as a website|Publish a folder as a website]]: `silverbullet publish ./docs` serves a folder as a public, read-only site.
* [[Integrations/MCP]]: SilverBullet Server can now serve an MCP endpoint at `/.mcp`, so AI assistants can directly read, write, search and query your spaces. Clients sign in with OAuth and act as the account that approved them, on the spaces chosen on a consent page. MCP is off by default: an admin turns it on in the APIs tab.
* **Breaking:** the Docker image no longer runs a `CONTAINER_BOOT.md` file from the data folder at startup. To install extra packages or run setup steps, build your own image `FROM zefhemel/silverbullet` instead (see [[Administration/Server/Docker]]). This was a security-sketchy idea anyway.
* [[Administration/Server/Configuration#Update check|Update check]]: the Server checks about once a day for new releases and security advisories and shows them to admins in the Dashboard. Disable it with `SB_UPDATE_CHECK=0`.
* [[Starter Kits]]: creating a space now starts with a gallery of ready-made use cases (Personal space, Team space, Blank space), in the Dashboard's **New space** and the setup wizard, replacing the single welcome page. **From a Git repository** copies a public repository as a one-time starting point, or (in the Dashboard) creates the space and continues into [[Administration/Server/Git Sync]] to keep it in sync. Starter content is only added to folders without notes.
* [[Dashboard]]: **Admin** is now **Settings** in addition to more reshuffling of options and statues.
* [[Dashboard]]: **Remove space** has an **Also delete all my files** checkbox (off by default) that permanently deletes the space's folder too. It refuses the data folder itself and folders shared with another space.
* [[Authentication#Staying signed in|Staying signed in]]: browser sessions now stay signed in as long as you use them at least once every 30 days (`SB_SESSION_DAYS`), instead of logging you out a week after login. New option: **Shared computer**, which signs out when the browser closes and keeps no offline copy, service worker or local index on the device.
* [[Administration/Server/Configuration#Certificates|Certificates]]: outgoing connections (sync, single sign-on, the proxy, update checks) now trust the operating system’s certificate store in addition to the built-in one, so private CAs and corporate TLS inspection work. Trust extra CAs with `SB_CA_CERTS`, or skip verification for testing with `SB_ACCEPT_INVALID_CERTS=1`
* Wide tables (Markdown tables and query results) now break out of the text column, centered, using up to the full editor width before scrolling horizontally. Long text in cells wraps instead of widening the table.
* Performance: typing and moving the cursor no longer slow down as a page grows. The editor now redoes its live preview (links, tasks, tables, widgets) only for the blocks you edit instead of the whole page.
* Fix: HTTP caching, especially behind a CDN such as Cloudflare. Plugs, styles and attachments could come back from the CDN with the wrong content type, and a missing attachment or a login redirect could be cached for minutes. Changes to a space’s head HTML and similar settings now show at the space root right away, not only after the next release. After an upgrade, a tab still running the previous client keeps working until it reloads instead of breaking on code it loads later, and a server without a service worker (plain HTTP) can no longer keep serving the previous `client.js`.
* Fix: slow filesystem watcher registration no longer delays space startup. Polling tracks changes while native notifications start, and a resync reconciles changes made during registration.
* Fix: when several files changed outside the editor at once (another device, a script, an assistant), queries could miss all but the first for up to a minute; the rest are now indexed right away.
* Fix: moving a page to another folder (in the [[Features/Space Tree]] or with a rename) no longer rewrites short links to it, such as `[[Notes]]`, into the page’s old full path. A rename also waits for files changed outside the editor to be indexed, so links in them are updated too.
* Fix: the frontmatter and data block forms could show unstyled (plain inputs and buttons) on the first visit to a new space, until a reload. Their styles now ship with SilverBullet instead of loading from the space’s index, and space styles no longer wait for docked views to open.
* Fix: typing a page link next to a live query or widget no longer closes the completion list when the page autosaves.
* Fix: opening the command palette or a picker right after a page loaded could lose its focus to the editor, so what you typed went into the page instead.
* Fix: while Space Lua scripts reloaded (after editing a script page), widgets on the open page could briefly fail with errors such as "attempt to index a nil value", because they rendered against a half-loaded environment. Scripts now load into a fresh environment that takes over only once all of them have run.
* Fix: index-backed views no longer refresh halfway through a queued reindex, which could temporarily hide the page being edited.
* Fix: Git sync errors caused by unrelated histories now offer a recovery action to check and combine both histories. Automatic revisions created during the connection check no longer invalidate it.
* Fix: key bindings changed in the Configuration tab now take effect on macOS. A cross-platform (`Mod-…`) shortcut or a removed one used to leave the command’s built-in macOS binding in place ([#2178](https://github.com/silverbulletmd/silverbullet/issues/2178)). Bindings saved that way are repaired the next time you save.
* Fix: stale Android keyboard cursor updates no longer move typed characters to the wrong position during rapid editing.
* Fix: [[Single Sign-On|SSO]] administrators can be the sole administrator, allowing removal of the initial local account. The last enabled administrator remains protected from deletion, demotion and disabling.
* Fix: sandboxed widgets and document editors (such as the image viewer) no longer leak memory each time they render or open, which made long sessions gradually slower.
* Fix: public read-only pages render usable links to metadata pages, headings and editor positions in their initial HTML, while keeping code examples and Lua query strings out of the link graph.

## 2.12.1
* Security: the filesystem API refuses access to dot-prefixed files and directories, consistent with space listings.
* Fix: HTTP file validators respect `If-None-Match` precedence, and file reads and conditional writes tolerate proxies that weaken or transform ETags.
* Fix: YAML data blocks split only on standalone `---` lines. X-Ray includes attributes added during indexing.
* Fix: `system.reboot()` preserves external edits and clears cached widgets. Reopening a page restores a remembered scroll position of zero.
* The [[Runtime API]] uses far fewer resources when idle:
  * A runtime with no requests for 30 minutes is stopped and starts again on the next request. Change this with `SB_RUNTIME_IDLE_TIMEOUT` (single space) or in Admin → APIs (multi-space); `0` keeps runtimes running. See [[Runtime API#Idle stop]].
  * Each user of a space keeps one browser profile, reused after a stop or a server restart, so the client no longer rebuilds its index from scratch every time. Profiles left behind by earlier versions are deleted at startup.
  * The headless client no longer focuses its editor, which cuts its idle CPU use by about three quarters.
* Fix: the [[Runtime API]] returns JSON for query rows, null values, dates and other Lua values without serialization crashes, and remains usable after the client reloads its UI.
* SLIQ errors offer more specific explanations for common mistakes.
* Public spaces expose `robots.txt` and a sitemap of content pages, with canonical URLs and descriptions in the initial HTML. Metadata pages are excluded from the sitemap and marked `noindex`. Encoded page names render correctly, frontmatter is hidden, and missing pages return HTTP 404. Read-only spaces show a “Page not found” view with a link home.
* Client builds remove stale bundle chunks and omit source maps from release binaries.

## 2.12.0 
* Mobile improvements:
  * New: keyboard bar (bar positioned above the keyboard) with common editing operations, fully programmable via [[API/markupBar|API/keyboardBar]].
  * On mobile (narrow screens) left and right navigator drawers now have top-bar buttons that remain available after selecting a page. Closing a view (with the “x” button) removes its button.
  * Android PWA web apps now advertise a Web Share Target for links, text, and files, initially targeting Android Chrome.
  * Fix: pickers, prompts, and confirmations on narrow screens open below the top bar, keeping their controls accessible.
  * Fix (iOS): `File: Upload` opens the file picker on iPhone, iPad, and desktop, and dropping files into the Space tree uploads them on desktop Safari.
  * Fix (iOS): pressing Return in a list reliably continues it, instead of sometimes inserting extra blank lines or editing the wrong line, especially right after opening a page.
* Performance improvements:
  * Large spaces (tens of thousands of pages) are much faster: the first sync no longer slows down as it progresses, opening a page no longer re-reads the whole index after unrelated edits, and the space tree only renders the rows near what’s on screen, so a flat folder with thousands of pages opens and follows the editor without lag. The server also keeps the space’s file list in memory, kept current by its file watcher, instead of re-scanning the whole folder for every client every few seconds, which mattered most on network drives, Docker volumes, and Windows.
* More iteration on [[API/view]] and [[API/widget]] APIs, still WIP.
  * **Breaking:** `view.new` is gone, build live list, tree, table and content widgets with `widget.new { source = … }` or `widget.new { content = … }`, and pass them to `view.define` as `widget = …` (previously `view = …`). See [[Reference/Concepts/View#Widgets and views]].
  * Content views can show HTML and DOM widgets, not just Markdown, in every dock.
  * Views docked above or below the page can use `frame = "minimal"` to render as plain page content with hover-only buttons, replacing top and bottom widgets defined through `hooks:renderTopWidgets`/`hooks:renderBottomWidgets` (now deprecated). `refreshOn` also accepts the trigger names `"index"`, `"navigate"` and `"edit"`.
  * Inline list, tree, and table views can opt into a panel-style filter input with `filter = { inline = true }` and set a `title` for the embedded header.
* Page tags can define a **custom [[Live Preview]] for [[Frontmatter]]**, showing a page-specific header in place of the source while keeping the YAML one click away for editing. Go to definition jumps to the renderer’s Space Lua. See [[API/tag#Frontmatter live previews]]
* Top and bottom page widgets and page-docked views now have a Go to definition button (`</>`) that jumps to the Space Lua defining them.
* Pages and documents can be dragged from the Space tree into the editor to create links, or into a file manager to download them where supported.
* The [[Runtime API]] and [[Integrations/CLI]] can capture screenshots again: `sb screenshot` saves a PNG of the runtime client, optionally clipped to one element with `--selector`.
* Git sync connections can target a chosen remote branch, including when it differs from the space’s local branch. The connection overview shows both branches, and unrelated-history errors offer a recovery action to check and combine both histories. Automatic commits during the connection check no longer invalidate it, and a checked merge tolerates new commits on either side before its first sync.
* Fix: rendered Markdown preserves application links such as `message:` and custom protocols, including URLs without `//`.
* Fix: text you type right after another user’s newly added line (for example a comment at the end of a task they just wrote) is no longer highlighted as their change in your own editor.

## 2.11.1
* Fix (Windows): Git operations for revision history no longer open a terminal window and steal focus.
* Fix: HTML, CSS, and JavaScript files in a space open directly again, restoring print preview libraries that serve generated HTML from `/.fs/`.
* Fix: X-Ray and lint tooltips remain readable when dark mode follows the system setting, including when that setting changes while SilverBullet is open.
* Git connection checks now allow more time for large repositories and detect an existing remote’s default branch when a new space connects.
* `identity.mentions(recipient, options)` exposes the Mention Inbox data to Space Lua and the CLI.
* More non-Markdown files can now be edited with syntax highlighting in the editor. Supported supported audio, video, and PDF documents open in native in-editor viewers with efficient seeking. Do not ask for fancy code editing features, SB will not devolve in to a general purpose code editor! (famous last words)
* Files and folders can be dragged into the file tree to upload them.

## 2.11.0
* Significant **visual refresh**:
  * Doubling down on the monospace fonts. This is a more “techy” tool and it seems fitting..
  * More consistent UX across and control the increasingly large UI surface (mostly the [[Dashboard]] UI).
  * There are probably still issues, this will need some time
* Significant **multi-space server upgrade and revamp**:
  * The **Space Manager** is now the **Dashboard**, served at `/.dashboard`, old `/.spaces*` links redirect to the Dashboard.
  * Profile menu giving access to profile editing, list of all spaces, login, logout
  * Hostname and path-prefix bindings can now be composed, so one custom hostname can serve multiple non-overlapping spaces such as `/work` and `/wiki`, with shared setup, creation, and settings controls.
  * Read/Write/Runtime API permissions per user
  * SSO user creation asks for email before suggesting a username.
  * Public space support (no auth)
  * Admin tab:
    * [[Single Sign-On]] (Google Workspace Auth, Pocket ID, other OIDC provider support) support
    * Configurable Server name (used in headers)
    * Runtime management showing space/user, CPU, memory, and profile disk usage, with Stop and Reset controls.
  * **Breaking**: _shell commands are now off unless a space explicitly enables them_.
* Significant steps towards a more [[Collaboration|Collaborative Future]]:
  * **Near real-time sync**: changes made to pages are now synced (and will appear in other clients) within ~2-3s.
  * **Near real-time content updates**: if multiple clients/process edit the same page, SilverBullet will do its best to reconcile those changes with local ones. In cases of unresolvable conflicts a new _conflict widget_ will show helping you to resolve the conflict.
  * **At-mentions and Identities** ([[At-Mention]], [[Reference/Concepts/Identity]]): mention people, teams, or anything else with `@name`. Each name resolves to an [[Reference/Concepts/Identity]] — an account, something registered with `identity.define`, or simply a name you’ve mentioned — addressed by the `@<name:lower>` id, so `@Ada` and `@ada` converge on the same identity. `identity.own()` returns the identity the current user is. An identity is addressed as a [[Recipient]] (→ Mention Inbox) or credited as an author (see [[Authorship]]). (Note: upgrading triggers a full space reindex, since mention identifiers moved to the `@name` form.)
    * **[[Authorship]]**: a trailing `-- @name` (also `— @name`/`– @name`) signs a block instead of addressing it, crediting who wrote it without putting them in anyone’s Mention Inbox. `authors:` frontmatter does the page-level equivalent of `recipients:`. Sign the current block with the `Mention: Sign` command or the `/sign` slash command.
  * **HTML comments are now parsed as markdown** ([[Markdown/Comment]]): the body of a `<!-- ... -->` block is now parsed and rendered as ordinary markdown. This enables a communication channel (likely using [[Recipient|recipients]]) to communicate between team members.
  * [[Revisions]]: In three modes: **Managed** (SilverBullet commits your changes for you), **Unmanaged** (an existing git repository’s history is read, but SilverBullet never commits to it) or **Disabled**.
  * Accounts now carry a full name and email, used to attribute revision commits and shown as the presence label for concurrent edits.
  * Every user gets a **Profile** page ([[Authentication#Accounts]]) to set their own full name and email.
  * The editor learns who the space’s people are from a new `/.accounts` endpoint, which replaces `/.profile`: it reports every account with access to the space, with the current user marked, and never an email address.
  * The `revisions.authorEmailDomain` config option is gone: synthesized commit author emails now always use the `silverbullet.local` domain. (The old implementation depended on the [[Runtime API]] and silently fell back to the default anyway when that was unavailable.)
* **Completely revamped [[Reference/Concepts/View]] and dockable panel UX (includes a file tree!):** one configurable navigation UI that presents any object collection as a fuzzy-filterable list or tree, as a modal, sidebar or even inline in a page. A lot of views have been rebuilt on this. What it supports today:
  * **Docked views:** every `view.define`d view has a single, consistent notion of where it lives: `"modal"`, `"lhs"`/`"rhs"` sidebar, `"bhs"` resizable bottom panel, or `"page-top"`/`"page-bottom"` (rendered as an in-document widget). You can move them, and those docking positions and panel sizes persist between reloads.
  * The Table of Contents, Linked Mentions, Linked Tasks are now movable, dockable widgets rather than fixed page decorations.
  * **Inline views:** `view.new` creates views that are renderable inline using `${...}` expressions and support most of the dockable view features.
  * **Table views:** display source objects inline or in panels with automatic or explicit columns, Markdown cells, and row actions. Columns can declare reference, number, boolean, URL, text, or Markdown types for rendering.
  * See the [[API/view]] API docs to see how you can build your own.
* **New [[Reference/Theming/Page Decorations|page decorations]]:** `icon` gives a page its own (Feather) icon in views, auto complete, page links, and the top bar, `tree.priority` floats a page above its siblings in the otherwise alphabetical space tree, and `tree.hide` keeps a page out of the tree alone. `hide` now also hides a page from the tree, not just from the page picker and completions.
* Docker images:
  * Default images (`:latest`, `:edge` now default to have the runtime API enabled, and are larger due to including a Chromium build, use the new `:latest-slim` and `:edge-slim` images for the version without Chromium)
  * The data folder is now mounted at `/data` instead of `/space`. Existing `/space` mounts keep working.
* **[[Link|Wiki links]] now resolve by page name, not just by full path (think: Obsidian compatibility).** A `[[Note]]` link resolves to `some/folder/Note` when that name is unique in the space, matching how Obsidian resolves links, so an Obsidian-authored space works in SilverBullet without rewriting every link. See [[ADR/011 Link Resolution by Name]] for reasoning. The `linkWriteFormat` option decides how SilverBullet writes the links it generates (auto complete, rename backlink rewriting), it defaults to `full-path`, so generated links keep spelling out the whole path.
* Links to [[Virtual Pages]] now appear as valid links and no longer count as aspiring pages when their names match a registered pattern.
* **LAN HTTP support:** open SilverBullet via a LAN IP or hostname without TLS in online-only mode, with compatible hashing and text copying. Failed loads now preserve the current editor and page list instead of presenting empty content, direct requests update the connection indicator, and the browser warns before leaving an unsaved editor. See [[TLS]] for limitations.
* Fix: a linked-mention snippet that contained a `![[transclusion]]` inlined the entire target page into the Linked Mentions widget -- frontmatter first, rendered as garbage. Snippets now show such a mention as a plain link, and a transcluded page’s frontmatter no longer leaks into rendered widget content. (Triggers a full space reindex on upgrade.)
* Fix: better blockquote rendering:
  * Nested blockquotes now draw one accent bar per level, with real per-level indentation. Previously every level shared a single bar and the indent was an accident of the whitespace left behind by hidden quote markers.
  * A heading inside a blockquote or a list item no longer jumps sideways when you put the cursor in it: its `#` markers hang back into the margin the way a top-level heading’s always have, instead of shoving the whole line right.
  * A quoted heading’s accent bar now runs the full height of its line, instead of stopping short of the heading’s breathing room at both ends and breaking the bar into dashes.
* [[Dashboard|Multi-space]] mode: an **account menu** in the editor’s top bar.
* Fix: the first-run **setup wizard** and the [[Dashboard]] are usable on a phone.
* A batch of mobile (iOS) fixes:
  * Pickers no longer show keyboard shortcuts on touch devices, where they cannot be pressed and only crowd out the page names.
  * Filter boxes no longer autocapitalize or autocorrect: command and page names are identifiers, and the phone’s corrections only fought the fuzzy match.
  * Fix: the hamburger menu on a narrow screen stayed grey when the rest of the top bar turned yellow to signal a lost connection.
  * Fix: on iOS 27, a home-screen install drew its page title and top-bar buttons underneath the system’s new blurred top edge, leaving them smeared. The top bar now leaves that band clear.
* [[Reference/Space Lua]]: scripts that runs too long no longer freeze the editor: after a couple of seconds it offers to stop the script, while the rest of the app stays responsive.
* Fix: Space Lua patterns no longer mistake some non-ASCII characters for ASCII punctuation, which could corrupt page names in `string.gsub` or produce false matches.
* Fix: releasing a drag-selection on top of a link no longer navigates to it — only a real click (pointer down and up in the same spot) follows a link.
* Fix: on Safari/WebKit, selecting a word in a wrapped paragraph could highlight the entire visual line even though only the word was selected.
* Fix: a markdown table whose column happens to be named `ref`, `tag`, `tags`, `itags`, `page` or `tableref` no longer overwrites the indexed row’s own identity.
* Fix: the [[Runtime API]]’s headless Chrome crashed and restarted every few seconds on the `-runtime-api` docker image, spamming the server log (and the host’s console with core dumps) and leaving the API only intermittently available.
* Fix: the server-side rendered HTML of a public, read-only space now resolves `[[wiki links]]` the same way the client does (space-wide by basename), instead of emitting the raw link text as the href. Crawlers and no-JS visitors get working links.
* Fix: `.heif` files are now served as `image/heif` (their registered type) instead of `image/heic`
* Fix: a `.gitignore` file in the space root was applied as a SilverBullet ignore list
* Fix: the docker image ignored `PUID`/`PGID` and space folder ownership, running as `root` and creating root-owned files
* Fix: the FreeBSD **server** binary is being built and released again
* Fix: [[Dashboard|multi-space]] mode silently ignored `SB_REMEMBER_ME_HOURS`, `SB_LOCKOUT_TIME`, and `SB_LOCKOUT_LIMIT`, hardcoding “remember me” sessions to 7 days and lockout to 10 attempts per minute. All three now apply there too — server-wide, like the session itself — matching what [[Administration/Server/Configuration]] documents.
* The [[Runtime API]] now uses a separate Chrome process and temporary profile for each user and space, isolating cookies, browser storage, and logs. Runtime requests carry the user’s identity. Revoking access stops the affected browser. Chrome detection is reported at startup.
* Fix: the Runtime API failed to start when authentication was enabled.
* **[[Integrations/CLI|CLI]] remote file operations:** `sb fs` lists, reads, creates, edits, and deletes space files without the Runtime API. Exact text replacements support batches and revision checks to detect concurrent changes.
* Removed the experimental `sb repl` command and its dedicated runtime support. Use `sb lua`, `sb lua-script`, and `sb logs` for terminal access.
* Fix: moving a page with an image linked only from that page now updates the image link when the image moves with it, so the image remains visible and can move back with the page.
* Fix: plug projects can type-check against the published `@silverbulletmd/silverbullet/syscalls` package without errors from missing files and types inside the package.
* Fixes around casing in page/file names:
  * Renaming a page or folder to a different casing of the same name now works on case-insensitive filesystems (macOS, Windows)
  * Renames are now rejected when the new name differs only in casing from an existing page or document, so spaces stay portable between case-sensitive and case-insensitive hosts.
  * On case-insensitive filesystems, writing a file whose folder differs only in casing from an existing one now re-cases that folder to match — so writing `notes/foo` when the disk holds `Notes/` renames the folder, changing the reported path of every page inside it.

## 2.10.0
* [[Dashboard]]: multi-space hosting with multiple accounts is here. A fresh install pointed at an empty folder opens a browser-based first-run **setup wizard** that creates an admin account and your first space, then serves it in place with no restart. One server can host any number of [[Reference/Concepts/Space|spaces]], each bound to a URL prefix or hostname.
* [[Baked Sections]]: bake `${...}` Lua expressions and widgets into
  HTML-comment-delimited markdown (`<!--#lua EXPR -->` … `<!--/lua-->`).
* Space Lua: **code complete now shows documentation** (where available), all available via [[API/spacelua]] reflection APIs.
* Backend and CLI have been ported to Rust ([see background on this](https://no.silverbullet.plus/tech-stacks)), both should be behavior preserving (that is: you shouldn’t really notice):
  * The server backend (previously written in Go) has now been replaced by an adapted version of [SilverBullet+](https://silverbullet.plus/)’s backend written in Rust, more unifying those code bases.
  * CLI client reimplemented/back-ported to Rust as well.
  * This means the project is now all TypeScript + Rust.
* [[Frontmatter]] in the editor now has configurable folding: by default long frontmatter blocks fold automatically, and `frontmatterFolding` options let  you disable auto-folding, always fold frontmatter, or change the line threshold. A subtle right-side marker folds or unfolds the whole block, and folded frontmatter previews any `tags` value as tag chips. This is configurable via the [[Features/Workbench/Configuration]] as well.
* [[Page Picker]]: type `$` to switch to [[Markdown/Anchor|anchor]] navigation
* Pulling the “this was experimental card” for the CLI: removed the `sb get` command and the `/.runtime/objects/*` REST API, including their dedicated client-side query bridge. Use `sb query`, `sb eval`, or `sb script` for indexed-object access. This added too much complexity and another query language.
* Fix: `SB_SHELL_BACKEND=local` disabled shell command execution instead of enabling it.
* Fix: a `range` (or `pos`) attribute in your own content could overwrite the source offsets an indexed object uses to point back at its place in the page.
* Fix: only the first entry of a frontmatter list of wiki links formed a [[Tag/relation|relation]] (e.g. an `authors:` list of `[[...]]` items), so every entry after the first was missing from [[Features/Graph View]], linked mentions and rename refactoring.
* Fix: writing to a read-only path (anything served from the bundled library, a `SB_READ_ONLY` server) returned a 500, which clients could not tell apart from a temporary server fault — so a syncing client retried it forever. Read-only refusals now return 403, and the sync engine records the path and stops re-attempting it until the local file changes. This most often bit spaces holding a stale copy of a `Library/Std` page that a later release had dropped from the bundle.
* Fix: major typing/navigation slowdown on pages with many internal links in large spaces.
* Fix: the service worker precached client assets *through* the browser’s HTTP cache, so a stale client could be copied into its cache and then served as though it were the current build — leaving a “A new version of SilverBullet client is available.” notification that no reload could clear (only a hard reload, which bypasses the service worker, showed the real client, but the next normal reload brought the notification back). Precaching now bypasses the HTTP cache.
* The server now sets `Cache-Control` on client assets, which matters if you run SilverBullet behind a CDN.
* Lua: Space Lua comments are now parsed and retained in the AST instead of being stripped before parsing  (part of the enabler for code complete with documentation).
* Fix: first-ever load of an authenticated space no longer shows a spurious “Could not process config and no cached copy, please connect to the Internet” alert before redirecting to the login page (the login redirect aborted the remaining boot requests, which were misread as being offline).
* Fix: frontmatter link live preview now follows the editor’s regular markdown preview behavior: raw YAML syntax stays visible when markdown syntax rendering is enabled, and only the link currently being edited is revealed in clean mode.
* Fix: write-mode commands (those requiring read-write, e.g. the baking commands) are now hidden in the command palette and their keybindings disabled on **per-page** read-only pages (`perm: ro`), not just in fully read-only spaces.
* Runtime API: the embedded headless-Chrome runtime now logs its lifecycle (when it launches on first use, when it becomes ready, and on crash/restart), and forwards the headless page’s `console.*` output to the server log by default (disable with `SB_CHROME_LOG_CONSOLE=0` see [[Administration/Server/Configuration]]).
* New [[API/codeWidget]] Lua API: register a renderer for a fenced code block language from Lua (e.g. ` ```mermaid `), previously only possible with plugs. A `render(body)` function receives the code block contents and returns a widget (or markdown/HTML).
* HTML comments (both inline `<!-- ... -->` and block comments, including the baked-section `<!--#lua … -->` / `<!--/lua-->` markers) now render in a subtle gray and slightly smaller font in the editor, like code comments.
* Fix: Space Lua now correctly truncates a parenthesized expression to a single value (Lua 5.4 semantics). Previously `(string.gsub(...))` and other parenthesized multi-return calls leaked their extra return values into `return`, call-argument, and assignment positions (e.g. `table.insert(t, (string.gsub(...)))` inserted two elements). Parentheses now yield exactly one value.
* Fix: Lua pattern matching lost capture groups, because `ipairs` dropped `nil` values from the result table (by [henrikx](https://github.com/henrikx)).
* Fix: `lintObjects` threw when a page’s `pageMeta` was undefined (by [josh-j](https://github.com/josh-j)).
* Fix: `mq.poll` materialized the entire queue on every poll (by [josh-j](https://github.com/josh-j)).
* Fix: on Safari/WebKit, the first keystroke right after a paste could be inserted at the wrong position (e.g. pasting a URL inside `[text]()` and then pressing `)` produced `[text]()url)` instead of typing over the closing bracket). WebKit left the typing caret at the pre-paste position. The editor now re-syncs it after a paste.
* Navigating to a page via a link now always opens it fresh (at the top, or at an explicit `#header`/`@pos` pointer in the link) instead of restoring your previous cursor and scroll position. Returning to a page via browser Back/Forward or the [[Page Picker]] still restores where you were. Plugs/Lua can opt into restoring with the new `editor.open` syscall (see [[API/editor]]).
* Fix: modals now set `box-sizing`, so their padding no longer pushes content past the intended width (by [Federico Scodelaro](https://github.com/pudymody)).
* Favicon definitions cleaned up and documented following current best practices (by [Jorge Marin](https://github.com/chipironcin)).
* The server now compresses `GET` responses, reducing transfer sizes over slow connections.

## 2.9.0
* New [[Tag/relation|relation]] indexed object capturing generalized object-to-object relationships. This is a successor to `link`, which still exists as a virtual collection built on top of `relation`.
* New experimental [[Features/Graph View]]: an interactive, force-directed graph explorer over the [[Tag/relation|relation]] index. Try it via ${widgets.commandButton("Graph: Explore")} and ${widgets.commandButton("Graph: Global Page Map")}.
* Picker fuzzy search: replaced Fuse.js with a custom scorer that supports multi-token queries, path-aware ranking, and some typo tolerance.
* UX: a _lot_ of little visual tweaks and usability fixes all over the place that hopefully will trigger less of your OCD, including:
  * On narrow viewports (<800px) header `#` markers no longer get pushed off-screen when the cursor enters a heading
  * Positioning of the page title is now (more) left-aligned with editor text.
  * List/outline alignment: bullets, checkboxes and ordered-list numbers now line up in a clean column regardless of nesting depth, list type, or whether items are tasks, see [Outline Stress Test](https://github.com/silverbulletmd/silverbullet/blob/main/dev-docs/Outline%20Stress%20Test.md).
    * Note: potentially **breaking CSS change for theme authors**: per-nesting-level indent values previously carried by `.sb-line-ul.sb-line-li-N`, `.sb-line-ol.sb-line-li-N`, `.sb-line-task` and `.sb-line-blockquote.sb-line-li-N` selectors have been removed.
  * Task checkboxes are now drawn in CSS (`appearance: none` + bordered box + rotated-rectangle checkmark) instead of relying on the native checkboxes. Should improve rendering on webkit browsers, and gives more control over the width.
* Start of shared UI components (between SB core and plugs): component styles (for buttons, inputs, selects, checkboxes, tabs, alerts, badges, progress bars), and a `@silverbulletmd/silverbullet/ui` package export providing optional Preact wrappers. See [[Reference/Internals/Plugs/Plug Reference]] for notes on how to use this as a plug author. Built-in plugs like [[Features/Workbench/Configuration]]  and [[Features/Graph View]] use these components already. In addition, these now also load [[Reference/Theming/Space Style]] inside the iframe, so components should become themable.
* Technical simplification: replaced the CodeMirror-based mini-editor used in the page/command picker, prompt dialogs, and the top-bar page-name field with native text inputs, improving accessibility, mobile keyboard behavior, and removing several Safari/layout hacks.
  * Potentially **breaking CSS change for theme authors**: these three fields are no longer CodeMirror instances, so any styling that targeted them via `.sb-mini-editor`, the `.cm-content` / `.cm-line` / `.cm-scroller` rules inside `.sb-modal-box`, or the `.cm-scroller` / `.cm-content` rules under `#sb-current-page`, no longer applies. They are now native `<input>` elements sharing the `.sb-input` base class, each with a context-specific class to retarget:
    * Picker / command-palette filter: `.sb-input.sb-filter-input` (inside `.sb-modal-box .sb-header`)
    * Prompt dialog input: `.sb-input.sb-prompt-input` (inside `.sb-prompt`)
    * Top-bar page title: `.sb-input.sb-page-name-editor` (inside `#sb-current-page`)
* APIs:
  * Space Lua: added `spacelua.prettyPrintBlock` / `spacelua.prettyPrintExpression` to pretty-print a parsed Lua AST back to formatted source. Supports `indentWidth`, `quote` and `trailingComma` options. In preparation of future functionality that will manipulate existing Lua code.
* `index.contentPages` now accepts an optional `tag` argument to filter content pages by an additional tag, matching the other type-specific [[API/index]] helpers.
* Fix: forced space reindex handling
* Fix: with two windows/tabs open on the same space, a full reindex (e.g. after an index-version bump) could deadlock IndexedDB.
* Fix: an interrupted full reindex (e.g. the window closed mid-reindex) no longer leaves the space permanently un-indexed.
* Fix: Clicking a wiki link to a page now places the cursor just after the page’s frontmatter on first visit (matching fresh-load behavior), instead of at position 0. Pages already visited in the session still restore their previously saved cursor position.
* Fix: `$`-anchor refs now resolve through the index from every navigation path
* Fix: Ctrl/Cmd-clicking a link inside rendered widgets (query/template results) now navigates in a new window via the normal navigation path
* Fix: tag autocomplete no longer triggers while typing markdown header prefixes (`##`, `###`, etc.)
* Internal: the legacy Go server and `sb` CLI have been removed. The Rust server (`silverbullet`) and Rust `sb` CLI are now the only implementations. No user-facing behavior change is expected.

## 2.8.1
* Fix: cursor and clicks no longer drift by a line or two when working below a tall widget (e.g. arrow-up from a list under a `${query[[…]]}` now advances exactly one line). Some other cursor preservation issues addressed as well.
* Fix: arrow keys now reliably enter multi-line block widgets (queries, tables) line by line.
* Fix: Some finetuning of the markdown renderer.
* Fix: PWA boot no longer crashes silently when the server is unreachable and a boot-time file (e.g. `CONFIG.md`) was previously 404 — the 404 result is now cached so subsequent offline boots succeed instead of throwing a raw `TypeError: Failed to fetch` that the boot code swallowed.
* New [[API/index]] query-collection helpers: `index.objects` (the new alias for `index.tag`), plus `index.pages`, `index.subPages`, `index.contentPages`, `index.metaPages`, `index.aspiringPages`, `index.tasks`, `index.headers`, `index.items`, `index.paragraphs`, `index.tables`, `index.documents`, `index.links`, and `index.tags`. Each type-specific helper takes an optional extra tag for filtering (except `index.subPages`, which takes the parent page name, and `index.documents`/`index.links`/`index.tags`, which take no arguments).

## 2.8.0
* [[X-Ray]]: an editor lens (run `Editor: Toggle X-Ray`) to inspect indexed objects inline.
* New built-in [[Guides/Journal|Journal]] library.
* Runtime API: Expose objects (with filter) `/.runtime/objects/*` for external integrations and the [[Integrations/CLI]], see [[Runtime API]].
* New `SB_DISABLE_SERVICE_WORKER` : server-side switch to disable the client service worker for all clients, this will disable sync (all loads and saves will go directly to the server) and disable any offline support.
* UX: now showing spinners instead of underlying (Lua) code in states where widgets aren’t ready to render yet (e.g. before an initial index hasn’t completed)
* Fix: indexed `range` for `data` blocks (and `#tag` data blocks) now points at the YAML content instead of the surrounding fence markers. Multi-document blocks now compute per-doc ranges correctly.
* `sb` CLI changed how it encrypts secrets, so if you used token or password-based auth you need to re-add your space.
* Fix: indexed `range` for `space-lua` and `space-style` blocks now points at the inner code, not the ` ``` ` fences.
* Fix: [[Reference/Concepts/Page Template]]s are now fixed (required specifying of `suggestedName` before), now also supports objects as frontmatter
* Removed: tapping the top bar (page name / action buttons area) no longer scrolls the editor to the top.
* Fix: page decoration prefixes now consistently appear in query-driven lists
* Fix: Safari/WebKit no longer renders block lua widget (queries, etc.) borders at the wrong position on first paint (previously required hovering or resizing the window to clean up).
* Fix: page navigation should now glitch less.
* Fix: browser back/forward now restores the scroll position you last had on each page.

## 2.7.0
* [[Features/Workbench/Configuration]]: new UI for editing configuration, accessed via the `Configuration: Open` command (`Ctrl/Cmd-,`) and `Configuration: Key Bindings` commands. This is a work in progress, but should already be a big improvement over the old ways. It currently supports:
  * Changing (common) configuration options
  * Key binding management (oh my!)
  * A Library manager, superseding the old Library Manager UI (which now has been removed)
* [[Runtime API|CLI]] renamed from `silverbullet-cli` to `sb`, in addition:
  * renamed `lua` → `eval`
  * `luascript` → `script`
  * a new `describe` command that describes SLIQ and lists tags with defined schemas.
* New (experimental) [[Markdown/Anchor]] syntax (`$name`): a stable, space-globally unique name for (almost) any [[Object]], referenced from links via `[[$name]]`.
* Rebrand: “Lua Integrated Query” (LIQ) is now called [[Space Lua/Integrated Query|Space Lua Integrated Query]] (_SLIQ!_) (as coined by Matouš Jan Fialka)
* API extensions for [[API/config]]: `config.define` now propagates schema `default` values. New `config.defineCategory` / `config.getCategories` APIs, plus UI annotations for the configuration manager. The `ui.order` schema annotation and `config.defineCategory`’s `order` field have been renamed to `priority` and now sort *descending* (higher = appears earlier), matching the rest of SilverBullet’s `priority` conventions.
* Server no longer generates a default `CONFIG.md` in empty spaces, this page is now auto created by the configuration manager when required.
* The legacy `plug-manager` has now been removed (superseded by the Library manager part of the Configuration Manager UI)
* [[Development/Plug Development]] (now with new docs!) gains an optional `build:` section in manifests, running `esbuild`, `sass`, or `copy` transforms before asset bundling — enables plugs to ship bundled TSX/SCSS UIs.
* Keyboard shortcut for `Navigate: Home` changed to `Ctrl-Shift-h`/`Cmd-Shift-h`
* Action buttons: new `command` attribute for `actionButton.define`. When using this instead of a `run` callback, keyboard bindings will appear in the tooltip.
* Docker: removed `VOLUME` declaration from the Dockerfile (it gave a false sense of persistence `/space` must be explicitly mounted, as documented). This also fixed the silverbullet-website repo.
* Fix: [[Features/Sync]] now falls through to local data on browser-native network errors instead of returning 503. Previously synced spaces serve locally immediately after a service worker restart.
* Fix: navigation no longer blocks while the initial index is still running.
* Fix: rich text paste only worked on the second try
* Fix: indexing blew up with malformed bullet list items
* Fix: regression where aspiring pages were not deleted once the page was created.
* Fix: auto complete of meta pages was broken
* Fix: page rename failed when the page contains external URL links.
* Fix: too-tall mini editor in various pickers on Safari.
* Security fix: auth cookies now set stricter security flags (HttpOnly, Secure, SameSite). Auth config file corruption no longer fails silently.
* Potentially **breaking** CSS change for theme authors: `.sb-notifications` has moved in the DOM (notifications now portal to `document.body`).
* New [[API/system]] syscalls `system.loadPlug` / `system.unloadPlug` for per-path plug (re)loading.
* New [[API/editor]] syscall `editor.focus` for explicitly focusing the editor.
* Configuration Manager: Key Bindings tab now says “Filter commands” instead of “Search commands”.
* More sensible fallback values for config options before the initial index has populated defaults.
* Lint: the `name` attribute uniqueness check is now limited to `#meta/library` pages.
* [[Runtime API]] uses less browser memory by disabling unused Chrome address-bar renderers and tuning V8 for memory usage. Headless shell is now detected across platforms and included in the runtime Docker image, with per-user storage isolation preserved.
* [[Runtime API]]: better debug output when the headless Chrome instance fails to boot.
* Fix: more robust markdown tree traversal in the face of invalid markdown trees.
* Fix: [outline operation edge cases](https://github.com/silverbulletmd/silverbullet/issues/1936).
* Fix: button text wrapping.
* Fix: Runtime API fixed for users using PUID and PGUID users (by [Luminiferous348](https://github.com/Luminiferous348)).
* Fix: symlinks inside the space directory are no longer accidentally removed when cleaning up empty parent directories after a file delete.
* Fix: slash commands now resolve the syntax node ending at the cursor, so they no longer get incorrectly suppressed adjacent to comment blocks or links.
* Fix: [Service Worker is now built without `import` statements](https://github.com/silverbulletmd/silverbullet/pull/1949) so it loads on Firefox versions before 147 (by [Carlos Fdez. Llamas](https://github.com/sirikon)).

## 2.6.1
* **Technical: Deno → Node.js migration**: The TypeScript/client codebase has been migrated from Deno to Node.js, now using vitest for tests.
  * Bundle size optimization: chunked builds with ESBuild, JIT loading of larger modules (vim, syntax modes).
* **[[Runtime API]]** and accompanying [[Integrations/CLI]] (==Experimental==): programmatically interact with a (remote) SilverBullet server over via `silverbullet-cli` or a [[Runtime API|HTTP API]]: evaluate Lua expressions, run scripts, and retrieve console logs. Powered by a headless Chrome instance running the full SilverBullet client via CDP, so all results reflect live client state.
* New query shortcuts: `index.contentPages()` (pages excluding meta pages) and `index.metaPages()` (only meta pages) for convenient querying without manual tag filtering.
* [[Outlines]] commands have been thoroughly reworked. Should now be more robust and better tested outline move/indent operations. New features:
  * Now also works with numbered items (and renumbers them)
  * Now works with headers (moves around entire sections)
  * Now works with paragraphs
  * When ending an list item with a `:`, and pressing _Enter_, the next item will be indented one level
* Markdown support enhancements:
  * [[Markdown/Footnotes]]: both reference-style (`[^1]`) and inline (`^[text]`) footnotes with syntax highlighting, live preview on hover, reference completion, and invalid reference linting.
  * [[Live Preview]] for HTML tags
  * [Custom markdown syntax extensions](https://github.com/silverbulletmd/silverbullet/pull/1881) (==Experimental==): define custom inline syntax via [[API/syntax]] that gets parsed, highlighted, and rendered in live preview.
* [[Reference/Space Lua]] enhancements:
  * Performance: Lua interpreter hot-path optimizations, tree traversal and page index optimizations.
  * Performance: `LuaTable` internals tuned for faster Lua execution.
* [[Space Lua/Integrated Query]] improvements (courtesy of [Matouš Jan Fialka](https://github.com/mjf)):
  * [Unified field list syntax](https://github.com/silverbulletmd/silverbullet/pull/1909) for `from`, `select`, and `group by` clauses, enabling multi-source cross-joins
  * [Implicit single group](https://github.com/silverbulletmd/silverbullet/pull/1907) for aggregates without `group by`
  * `offset` clause support
  * Intra-aggregate `order by` support
  * [13 new aggregate functions](https://github.com/silverbulletmd/silverbullet/pull/1891) (`product`, `string_agg`, `yaml_agg`, `json_agg`, `bit_and`, `bit_or`, `bit_xor`, `bool_and`, `bool_or`, `stddev_pop`, `stddev_samp`, `var_pop`, `var_samp`), `aggregate.alias` API for custom aliases, and `index.aggregates` queryable collection
* Client upgrade notification: if the server is updated but the client version doesn’t match, a notification will appear instructing the user to reload.
* The [[^Library/Std/Widgets/Widgets#Table of contents]] widget is now **collapsible**, defaults to open (by [Dobli](https://github.com/Dobli)).
* [Improved Lua widget rendering](https://github.com/silverbulletmd/silverbullet/pull/1876) (by [Matouš Jan Fialka](https://github.com/mjf)): `${...}` expressions now render scalars, arrays, records, and arrays-of-tables with better HTML and markdown output.
* [[Reference/Concepts/Task]] `Task: Clean Completed` now handles more scenarios, and leaves a cleaner outline.
* [Panels now use Shadow DOM elements instead of iframes](https://github.com/silverbulletmd/silverbullet/pull/1819) (by [onespaceman](https://github.com/onespaceman)).
* `editor.flashNotification` now supports an optional third argument with `timeout` (use `0` for persistent notifications) and `actions` (buttons with callbacks).
* Fix: [table cell alignment for missing and misaligned cells](https://github.com/silverbulletmd/silverbullet/pull/1873)
* Fix: [handle tagged floats before plain object check in `renderCellContent`](https://github.com/silverbulletmd/silverbullet/pull/1876) (by [Matouš Jan Fialka](https://github.com/mjf)).
* Fix: document file opening with URL prefix.
* Fix: autofocus on authentication page.
* Fix: mini editor regressions.
* Mobile: “lock” button to toggle read-only, useful for navigating without accidentally editing.
* Action Button enhancements:
  * `standalone` option: only show certain action buttons in standalone/PWA mode (e.g. forward/back navigation buttons)
  * Support for opting out action buttons from the mobile dropdown menu
* Fix: “No such header #boot” errors in PWA mode.
* Fix: Edit buttons now work correctly for Lua expressions and code widgets whose bodies appear multiple times in the same page.
* Fix: [attribute rendering](https://github.com/silverbulletmd/silverbullet/pull/1880).
* Fix: [Markdown table rendering](https://github.com/silverbulletmd/silverbullet/pull/1879) and removal of deprecated command button remnants.
* [[Reference/Concepts/Task]] improvements (by [Matouš Jan Fialka](https://github.com/mjf)):
  * [Dropdown picker for custom task states](https://github.com/silverbulletmd/silverbullet/pull/1900) with autocomplete and per-state CSS styling via `data-task-state` attribute
  * [Improved task widget](https://github.com/silverbulletmd/silverbullet/pull/1905): toggle dropdown on re-click, narrowed decoration range for better cursor behavior
* [[API/shell#shell.run(cmd, args, stdin?)]]: `shell.run` now accepts an optional `stdin` parameter (by [Brett Anthoine](https://github.com/banthoine)).
* Sync: further edge case fixes (timestamp/content-length mismatch, service worker activation).
* Subtle **breaking** change: `template.each` now returns an empty string on empty results instead of `nil`.
* Fix: only `#meta` and `#meta/` prefixed tags are now considered meta tags, not e.g. `#metabase`.
* Fix: TOC rendering when headers contain a numbered list item.
* Fix: edge case where the markdown link regex could go into infinite loop (links with escaped square brackets).
* Fix: unwrap multi-return values in PropertyAccess and method calls (by [Brett Anthoine](https://github.com/banthoine)).
* Fix: allow colons in `SB_USER` password (by [Joshua Brunner](https://github.com/joshuabrunner)).
* Fix: mobile tasks caret jumping and empty widgets on navigation.
* Mobile: home button moved outside of the dropdown menu. Hamburger menu style tweaks.
* Fix: extended task state widget click behavior and rendering in widgets.
* Fix: safer handling of default template files in non-empty spaces.
* Frontmatter `tags:` key now has autocomplete support.
* [[API/tag#tag.define(spec)]]: new `tagPage` attribute to customize where clicking a tag navigates to (defaults to `tag:name`).
* Fix: 32-bit ARM Docker builds.
* Fix: reduce visual bouncing when navigating between pages.
* Fix: encode URLs with dots in path names on WebKit/Safari (fixes opening e.g. PDF files).
* [[Vim]] mode: [allow passing arguments to vim ex commands](https://github.com/silverbulletmd/silverbullet/pull/1924) (by [Felix Riedel](https://github.com/felixr)).
* Tweaked default `index` and `CONFIG` pages for new installations.
* Fix: tag stripping for page templates.
* Fix: widget glitching — widget HTML content is no longer cached (only heights), reducing storage usage and WebKit rendering issues.

## 2.5.0
* Changed keyboard bindings (sorry!). CodeMirror no longer directly allows `Alt-<letter>` and `Alt-<special-character>` [[Keyboard Shortcuts]], meaning I had to **remap a few key bindings**. It’s basically a mission impossible to pick great ones, but here are the new defaults:
  * `Quick note` is now bound to both `Ctrl-q q` (type `Ctrl-q` first, then hit `q` again) and `Ctrl-q Ctrl-q` (hit `Ctrl-q` twice)
  * `Navigate: Home` is now bound to `Ctrl-g h`
  * `Text: Marker` is now bound to `Ctrl-Alt-m`
  * [[Outlines]] commands generally now use a `Mod-.` (`Cmd-.` on mac, `Ctrl-.` on Linux/Windows) prefix:
    * `Outline: Move Right`: `Mod-. l`
    * `Outline: Move Left`: `Mod-. h`
    * `Outline: Move Up`: `Alt-ArrowUp` still works, but now also adds `Mod-. k` for consistency
    * `Outline: Move Down`: `Alt-ArrowDow` still works, but now also adds `Mod-. j` for consistency
    * `Outline: Toggle Fold`: `Mod-. Mod-.`
    * `Outline: * Fold` (other fold commands): keyboard disabled, readd yourself if you need them (see [[Keyboard Shortcuts]])
    * `Task: Cycle State`: `Mod-. t`
  * `Page: Rename` keyboard shortcut removed
  * `Page: Rename Linked Page` keyboard shortcut removed
  * `Sync: Space` keyboard shortcut removed
  * As documented in [[Keyboard Shortcuts]], it is now possible to specify _multiple_ keyboard shortcuts to a commands.
* [[Features/Sync]] reliability work:
  * Better indication whether your page is synced to the server: “Dirty state” (slightly tinted color of page name) is now aligned with actual synced-to-server state _unless_ the editor clearly indicates it is in offline mode (yellow top bar).
  * Sync snapshots are now persisted after every file sync, reducing (and hopefully eliminating) edge cases where the sync engine is killed mid-sync (for whatever reason) and the snapshot becomes of sync with “reality”.
  * The index status progress indicator (blue circle) should now be more reliably reflect the actual indexing status.
  * HTTP status codes >= 500 are now treated as offline (better offline detection).
* [[Space Lua/Integrated Query]] improvements (courtesy of [Matouš Jan Fialka](https://github.com/mjf)):
  * [[Space Lua/Integrated Query/Grouping|group by]] and `having` clauses with [[Space Lua/Integrated Query/Aggregating|aggregator]] support
  * `filter(where <cond>)` clause for per-row aggregate filtering
  * `nulls first`/`nulls last` in `order by`
  * Null/missing query cells now render as empty
* [[Reference/Space Lua]] engine general improvements (most courtesey of [Matouš Jan Fialka](https://github.com/mjf)):
  * [Native Lua pattern matching engine](https://github.com/silverbulletmd/silverbullet/pull/1838) (replacing previous implementation)
  * [Support for `<close>` attribute and __close metamethod](https://github.com/silverbulletmd/silverbullet/commit/9419cdcd9be61908330e1dce68a9156dbb911d23)
  * [Better arithmetic error messages](https://github.com/silverbulletmd/silverbullet/commit/5a20a5f8f476a98172609e80c799cd1d83765585)
  * [Refactor of control flow (performance)](https://github.com/silverbulletmd/silverbullet/commit/e5b4c8feb22a44cb4b22b3a77f9f2ed21dd09297)
  * [Improved numeric type semantics](https://github.com/silverbulletmd/silverbullet/pull/1803)
  * Implement `string.pack`, `string.unpack` and `string.packsize`
  * Implement `math.random`, `math.randomseed`, `math.tointeger`, `math.frexp` and `math.ldexp`
  * Implement `table.move`. Align `table.pack` and `table.unpack` with Lua semantics
  * [[API/table#table.select(table, keys...)]] (non-standard in Lua) API, convenient to use in [[Space Lua/Integrated Query]] `select` clauses, see example in docs.
  * [Extend `os` module](https://github.com/silverbulletmd/silverbullet/pull/1836)
  * Add `_VERSION` environment variable
  * `tostring()` now respects `__tostring` metamethod. `#` operator now respects `__len` metamethod
  * Fix: `table.sort` comparator, `string.gsub` table replacement, `math.modf` return types, number formatting in `..` and `table.concat`
  * **Load order** of scripts is now well defined: `order by (script.priority or 0) desc, script.ref`
* New _experimental_ API: [[API/tag#tag.define(spec)]], see linked page for docs and example uses. Brings back ability to define 📅 deadlines for tasks (see example). Another part of this is [[Reference/Concepts/Schema]] support for [[Reference/Tag|tags]]. When a schema is defined for a tag, you get:
  * [[Frontmatter]] **attribute completion and linting** (in-editor error indicators) for attributes defined as part of the tag’s schema.
  * [[Space Lua/Integrated Query]] **attribute code completion** _if_ you use the `from v = index.tag(“bla”)` style syntax (so explicitly bind your iterator variable).
  * Item-level linting (highlights the object in-line in case of validation errors).
* Tag schema updates:
  * `pos` (present in link, item and some other tags) is now _deprecated_, use `range` instead
  * `range` is a tuple of two numbers: _from_ and _to_ (e.g. `{0, 10}`) identify where the object appears in the page
* Editor improvements:
  * New `Page: Create Under Cursor` command, useful to pre-create an aspiring page link. Put your cursor in a wiki link to a non-existing page, and hit `Cmd-Shift-Enter` (`Ctrl-Shift-Enter`) to create it (empty) without navigating there.
  * [[Linked Mention|Linked Mentions]] now list full page path rather than abbreviated version.
  * Hide vertical scrollbar overflow for long page names.
  * Upload file: prompt user before replacing files and no-clobber behavior for paste uploads (by [Oliver Marriott](https://github.com/rktjmp)).
  * Trim user input from prompts where appropriate (by [rktjmp](https://github.com/rktjmp)).
  * Consider empty string as invalid path (by [rktjmp](https://github.com/rktjmp)).
* Styling changes:
  * Attribute names and values ([key: value] notation) now get different CSS classes in the editor: `sb-attribute-name` for names and `sb-attribute-value` for values.
  * The `diff` [[Markdown/Fenced Code Block]] language now uses colors to indicate additions and removals (by [Lajos Papp](https://github.com/silverbulletmd/silverbullet/pull/1807)).
* Configuration:
  * New `shortWikiLinks` config (defaulting to `true`) that decides whether a wiki link should be rendered in its short form (rendering just the last segment, e.g. `Person/John` would show as `John`). To always render the full name, put `config.set(“shortWikiLinks”, false)` in your `CONFIG`.
  * [[Authentication]]: how long “remember me” works is now configurable (by [Metin Yazici](https://github.com/silverbulletmd/silverbullet/pull/1796)) via [[Administration/Server/Configuration]] and more reliably persisted.
* Library Manager: SilverBullet now navigates to library page after installing one.
* Now excluding `.plug.js` and `.js.map` files from the document list.
* Fix: bring back [[Virtual Pages]].

## 2.4.0
* Indexer rework (note: upgrading will start a full space reindex automatically):
  * Performance: up to 2x faster
  * Internal refactor, actually adding at least (rudimentary) unit tests now (imagine!)
  * `item` and `task` now also index (wiki) links and inherited (wiki) links (links appearing in parent nodes), as [requested here](https://community.silverbullet.md/t/coming-from-logseq-outlines-and-linked-mentions/290) under `links` and `ilinks`. Updated the “Linked Tasks” widget now to rely on `ilinks`.
  * Rewrote snippet text for links (used in [[Linked Mention|Linked Mentions]]) to be more contextual, now also includes child bullet items, see [community discussion](https://community.silverbullet.md/t/coming-from-logseq-outlines-and-linked-mentions/290).
  * For consistency with items, `task` `refs` now point to the item’s position resulting in a slight positional shift, if you have code relying on this, you may have to adjust it.
  * Disabled indexing all paragraph text by default, this caused significant indexing overhead. [See discussion](https://community.silverbullet.md/t/who-is-using-paragraph-for-queries/3686).
    To re-enable: `config.set("index.paragraph.all", true)`
  * Better link support in frontmatter (by [Tomasz Gorochowik](https://github.com/silverbulletmd/silverbullet/pull/1711))
  * The `page:index` event now also receives a `text` and `meta` attributes.
* [[Transclusions]] improvements:
  * Now have an “eye” button to navigate to the transcluded location
  * Transclusions now only live preview when the cursor is outside of them (as with other pieces of markup)
  * Transclusions now properly support headers
  * Items and tasks are now transcluded with their children (based on `@pos` notation) (this is mostly helpful when used in queries)
* Page/document/meta picker tweaks:
  * Upgraded the [Fuse.js](https://www.fusejs.io) library and tuned the ranking parameters, hopefully leading to better results.
  * Meta picker now more consistent with page picker
  * You can now use `Alt-space` to complete a folder matching the first result — try it and let me know how this works for you in practice.
* **Built-in full-text search has been removed** from the main distribution, this has now been moved to [a separate repo](https://github.com/silverbulletmd/basic-search) (installable via the library manager). Rationale: full text indexing is expensive and the search results were quite bad. Recommendation: install [Silversearch](https://github.com/MrMugame/silversearch) as an alternative.
* [[Reference/Concepts/Task|Tasks]]:
  * `taskstate` objects are no more. Custom task states should now be defined using the [[API/taskState]] API.
  * **Removed:** deadline syntax (legacy syntax from v1) for tasks, please use attributes instead (e.g. `[deadline: "2026-01-01"]`).
* New APIs:
  * [[API/space#space.readFileWithMeta(name)]]
  * [[API/space#space.readPageWithMeta(name)]]
  * [[API/space#space.readRef(ref)]]
  * [[API/taskState#taskState.define(def)]] (see “Tasks” above)
* New commands:
  * `Navigate: Copy Ref To Current Position`
  * `Navigate: Copy Link To Current Position`
* Lua:
  * [SLIQ fix](https://github.com/silverbulletmd/silverbullet/issues/1705)
  * [Ctrl-click](https://github.com/silverbulletmd/silverbullet/pull/1713) navigate to definition on non-Mac operating systems
  * Support for `<const>` in Lua (by [Matouš Jan Fialka](https://github.com/silverbulletmd/silverbullet/pull/1715))
* Production builds now include sourcemaps for easier debugging in browser DevTools. If you don’t want to serve sourcemaps publicly, you can block `*.js.map` files at your reverse proxy level (see [[TLS#Blocking sourcemaps]]).
* Should now **deal better with authentication layers** (Cloudflare Zero Trust, Authelia, Pangolin)
* [Sync errors](https://github.com/silverbulletmd/silverbullet/issues/1720) now propagate better to the UI
* Document editors now fixed in Safari (by [MrMugame](https://github.com/silverbulletmd/silverbullet/pull/1710))
* `%` now supported in [page names](https://github.com/silverbulletmd/silverbullet/issues/1694)
* Lua widgets “flapping” should now be less

## 2.3.0
This release (re)introduces [[Features/Share]], formalizes [[Reference/Concepts/Library]], and introduces in initial version of the Library Manager, a type of package manager for SilverBullet. It also progresses on Lua 5.4 compatibility.

Here’s what’s new:

* [[Features/Share]]: a new mechanism to push content to external places and pull external content in (also used as the foundation of [[Reference/Concepts/Library]]). This partially replaces many [[Features/Export]] use cases. Export will be more for one-off use cases.
* [[Reference/Concepts/Library]]: are now a more “real” thing, and can be distributed via the Library Manager and curated with [[Repository]]. For instructions on how to build your own libraries, see [[Development/Library Development]]. Eventually, this mechanism will succeed the `plugs` configuration and `Plugs: Update` mechanism. Plug authors can already start to update their plugs to get ready, usually all that needs to be done is to add a `PLUG.md` file to their repository: [example](https://github.com/silverbulletmd/silverbullet-mermaid/blob/main/PLUG.md).
* [[Reference/Space Lua/Service]]: a new mechanism used behind the scenes to power [[Features/Share]], but also [[Features/Export]] and likely other features in the future. Built on top of [[Reference/Space Lua/Event]].
* [[Reference/Concepts/URI]] are now a more formalized and centralized mechanism, used by [[Features/Share]] and likely other features in the future.
* Removed “Import” support, succeeded by [[Features/Share]].
* [[Tag Picker]]: to quickly navigate to tag pages
* Space Lua improvements (courtesy of Matouš Jan Fialka):
  * Support for `goto` (yes, I said I’d never add it, but Matouš did anyway)
  * Significant [performance leaps](https://github.com/silverbulletmd/silverbullet/pull/1666)
  * Support [\t](https://github.com/silverbulletmd/silverbullet/pull/1698) in strings
* More of an in-your-face error when you’re not using [[TLS]] and you should, with instructions how to fix it: even though using plain HTTP was never a supported configuration, it hard-broke in 2.2.1
* Plugs are now loaded from anywhere in the space, as long as they end with `.plug.js` (so no longer need to be in `_plug`, in fact all shipped core plugs are now mounted under `Library/Std/Plugs`)
* Automatically follow system dark mode (by [Lelouch He](https://github.com/silverbulletmd/silverbullet/pull/1696))
* Fix Youtube embes (by [Rodolfo Souza](https://github.com/silverbulletmd/silverbullet/pull/1672))

Upgrade notes:

* If you have third-party plugs installed and intend to reinstall them as Libraries: be sure to delete the old versions first. You can do so by cleaning out your `_plug` folder right on the file system, or use the document picker, filter on `plug.js` and delete every single document that’s in the `_plug` folder that way.
* If you somehow end up in a state where SilverBullet doesn’t load properly, have a look at [[Troubleshooting]] for hints on what to try to fix it.

## 2.2.0
This is a dot release primarily because due to changes in how IndexedDB databases are named, a fully resync and reindex of your space will happen on all your devices. I’m sorry for the inconvenience, we try to limit how often this is required. If you’d like to clean up unnecessary databases afterwards you can run the `Client: Clean` command (once) afterwards.

* [[Client Encryption]]: when using a untrusted device (e.g. a public computer), enable this option when logging in (only supported with built-in [[Authentication]]) to encrypt all locally stored data (at a performance penalty).
* Lua fixes, making [[Reference/Space Lua]] more compatible with Lua 5.4 (most courtesy of of Matouš Jan Fialka):
  * [Fix length (`#` operator) features](https://github.com/silverbulletmd/silverbullet/pull/1637)
  * [Add `rawget` and `rawequal`](https://github.com/silverbulletmd/silverbullet/pull/1647)
  * [Allow `..` to also concatenate strings and numbers](https://github.com/silverbulletmd/silverbullet/pull/1648)
  * [Make truthiness more Lua compatible](https://github.com/silverbulletmd/silverbullet/pull/1644)
  * [Align arithmetic model with standard Lua](https://github.com/silverbulletmd/silverbullet/pull/1611)
  * [Add `huge` constant and `type` to `math.*` API](https://github.com/silverbulletmd/silverbullet/pull/1632)
  * [Add `load` function](https://github.com/silverbulletmd/silverbullet/pull/1631)
  * [Support %u in os.date](https://github.com/silverbulletmd/silverbullet/issues/1598)
  * [Pass on status code differently when using `http.request`](https://github.com/silverbulletmd/silverbullet/issues/1608)
* More video embeds in standard library (courtesy of Andy Costanza):
  * [Vimeo](https://github.com/silverbulletmd/silverbullet/pull/1616)
  * [Peertube](https://github.com/silverbulletmd/silverbullet/pull/1612)
* New `widget.htmlBlock` and `widget.markdownBlock` convenience APIs for creating block widgets (that take the full width of the screen rather than being inlined)
* The [[^Library/Std/APIs/DOM]] API now supports embedded widgets and markdown
* The markdown renderer now renders ${"`inline code`"} as a `code` tag with `.sb-code` class
* Atomic upgrades with `silverbullet update` and `silverbullet update-edge` (by [Mihai Maruseac](https://github.com/silverbulletmd/silverbullet/pull/1634))
* Added `Client : Clean` command that deletes all redundant IndexedDB databases (ones the client is not using)
* Very basic Prometheus metrics (see [[Administration/Server/Configuration#Metrics]])
* Fix: bottom search bar dark mode styling (by [numan](https://github.com/silverbulletmd/silverbullet/pull/1614))
* Fix: navigation with auto links (by [MrMugame](https://github.com/silverbulletmd/silverbullet/pull/1607))
* Fix: `SB_USER` now works with `SB_URL_PREFIX`

## 2.1.8
* New [[^Library/Std/APIs/Virtual Page]] API, internally used by:
  * [[^Library/Std/Infrastructure/Tag Page]]
* Some fixes in `tonumber` handling
* Default table renderer now renders `ref` attributes as links, so they’re clickable:
  ${query[[from index.tag "page" limit 3 select {ref=ref, lastModified=lastModified}]]}
* Fix: render TOC correctly when header itself contains a link (by [Oleksandr Kuvshynov](https://github.com/silverbulletmd/silverbullet/pull/1597))
* Fix: read-only pages are now _never_ saved back to your space (could happen, e.g. with tasks on tag pages)
* Fix: Table of Contents widget works again
* Fix: Poor behavior when multiple pages are delete in sequence (by [Oleksandr Kuvshynov](https://github.com/silverbulletmd/silverbullet/pull/1599))
* Lua:
  * Setting a table value to `nil` now deletes it as a key, so it no longer appears in `table.keys`

## 2.1.7
* Restructure of the `Library/Std` library, added some more (self) documentation. See [[^Library/Std]] as an entry point.
* Re-added `page:saved` event that was removed in 2.1
* When the clipboard API is used in Safari, will now give a proper error (Safari restriction) by ([Noah Stanley](https://github.com/silverbulletmd/silverbullet/pull/1575))
* Full text search results now show full page path
* Space folders now support symlinks again (regression from 2.1)
* Lua: fixes in arithmetic model (by [Matouš Jan Fialka](https://github.com/silverbulletmd/silverbullet/pull/1587))
* Lua: Removed unary plus from grammar (wasn’t actually supported) (by [Matouš Jan Fialka](https://github.com/silverbulletmd/silverbullet/pull/1585))
* Bugfix: auth and service worker caching fixes
* Bugfix: docker health check failed when SB_URL_PREFIX was used
* Bugfix: infinite item index loop in obscure cases

## 2.1.4 - 2.1.6
* Fixed broken auth in Safari
* Renamed the inconstently named `index.search.enable` to `index.search.enabled`
* Last opened (for pages) and last run (for commands) timestamps are now kept persistently between client loads (and tabs)
* Fixed docker user and group creation issues
* Removed `file:deleted` triggering when checking for `getFileMeta` (causing an infinite indexing loop in SilverSearch)
* Server: HTTP Gzip compression is now enabled for sensible content types
* Nicer syntax to query tag objects from the index: `tags.page` becomes an alias for `index.tag "page"` (implemented here: [[^Library/Std/APIs/Tag]])
* Hidden files and folders (starting with `.`) are no longer synced, as well as files without a file extension (those were not support anyway)

## 2.1.2
This is a major architectural overhaul compared to 2.0. Please — as always — make sure you regularly backup your space files to avoid any data loss. Nothing should happen, but better be safe than sorry!

* All new server written in Go (previously written using Deno). Uses significantly less memory and is significantly smaller in size.
* Docker base image is now based on Alpine (previously Ubuntu), further reducing memory and disk space usage.
* Significant engine re-architecture: see [[Architecture]] and [[Features/Sync]], now lives in the service worker and parallelizes sync. Once upgrading a full resync will need to happen. Documents are no longer synced by default (you can enable this via config, see [[Features/Sync]]).
* More configuration options for what to index (see [[^Library/Std/Config]] under the `index` section) for the purpose of reducing local storage size and needless CPU waste. Some useful ones:
  * `config.set("index.search.enabled", false)` to disable [[Features/Search]] entirely (saves on processing and storage if you don’t use it)
  * `config.set("index.paragraph.all", false)` to disable indexing all (untagged) paragraphs. This is also somewhat wasteful if you don’t query these.
* Disable ability to rename pages in read-only mode (by [Jelenkee](https://github.com/silverbulletmd/silverbullet/pull/1509))
* Improved docker build + health check (by [Zef](https://github.com/silverbulletmd/silverbullet/issues/1515))
* Added `templates.tagItem` template (by [Andy Costanza](https://github.com/silverbulletmd/silverbullet/commit/6d4f964a6e2a4f7dae04aa7558defcaa9f1f1a86))
* Support links in table queryable objects (by [Alex Dobin](https://github.com/silverbulletmd/silverbullet/commit/f5aef74a87bc92c133968a37f992fe0c2b25ccf4))
* Refactor of document editors (by [MrMugame](https://github.com/silverbulletmd/silverbullet/commit/4706be29e6a155bdd4c3aa7508a0383496d77369))
* Command to toggle markdown syntax rendering (by [aphymi](https://github.com/silverbulletmd/silverbullet/commit/6914d4bc319781b4dc2b0d657bee77db405af2bf))
* Fix transclusions not being indexed as links (by [MrMugame](https://github.com/silverbulletmd/silverbullet/pull/1539))
* Render links inside frontmatter code as clickable anchors (by [Andy Constanza](https://github.com/silverbulletmd/silverbullet/pull/1552))
* New `SB_LOG_PUSH` option asking clients to push their browser JS logs to the server so they’re visible there.
* Hot reloading plugs has been disabled because it caused some nasty race condition. To explicitly reload plugs without restarting the client, use the `Plugs: Reload` command.

## 2.0.0
* We’re now live!

For previous versions, see [the v1 CHANGELOG](https://v1.silverbullet.md/CHANGELOG)
