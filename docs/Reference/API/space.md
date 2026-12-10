---
tags: api/syscall
references:
- plug-api/syscalls/space.ts
- client/plugos/syscalls/space.ts
- client/plugos/syscalls/page_vars.ts
- client/spaces/space_primitives.ts
---
Read and manage pages, documents and files in a space.

<!--#lua spacelua.renderApiDocumentation("space") -->
## space.collidingBasenames
`space.collidingBasenames()`

Returns every basename carried by more than one file, with the files carrying it.

## space.createRevisionSnapshot
`space.createRevisionSnapshot()`

Commits everything outstanding as a revision now, rather than waiting for the automatic commit. False if there was nothing to commit.

## space.deleteDocument
`space.deleteDocument(name)`

Deletes a document from the space.

## space.deleteFile
`space.deleteFile(name)`

Deletes an arbitrary file from the space.

## space.deletePage
`space.deletePage(name)`

Deletes a page from the space.

## space.fileExists
`space.fileExists(name)`

Checks whether an arbitrary file exists in the space.

## space.getAttachmentMeta
`space.getAttachmentMeta(name)`

> **Deprecated:** Use space.getDocumentMeta instead.

Deprecated alias for space.getDocumentMeta.

## space.getDocumentMeta
`space.getDocumentMeta(name)`

Returns metadata for a document.

## space.getFileMeta
`space.getFileMeta(name)`

Returns metadata for an arbitrary space file.

## space.getGitConflictVersion
`space.getGitConflictVersion(id, generation, side)`

Downloads one original side of an unresolved Git conflict.

## space.getGitConflicts
`space.getGitConflicts()`

Lists unresolved Git conflicts with saved content versions.

## space.getGitSyncStatus
`space.getGitSyncStatus()`

Reads Git sync status and its last successful check.

## space.getPageMeta
`space.getPageMeta(name)`

Returns metadata for a page.

## space.getRevision
`space.getRevision(path, rev, parent?)`

Reads the text of a file as it was at a given revision, or at that revision’s parent.

## space.getRevisionDiff
`space.getRevisionDiff(path, rev?)`

Reads a unified diff of a revision’s own change (vs its parent), or of the uncommitted change when no revision is given.

## space.getSpaceLog
`space.getSpaceLog(before?, q?)`

Lists the space-wide commit log. Each commit’s `files` — and the `uncommitted` list — are tables of `{path, status}`, where `status` is `added`, `modified`, `deleted` or `renamed`. When `more` is true, pass the result’s `cursor` as `before` to load older commits. On a space that mounts folders of others, the log includes their commits to those folders too, each with its `space` name.

## space.getRecentChanges
`space.getRecentChanges(cursor?)`

Lists recent page changes across the space, newest first. Edits to one page less than an hour apart fold into a single entry. Returns `{entries, cursor?, more}`; when `more` is true, pass the `cursor` to load older changes. Each entry has a `kind` (`edit`, `delete` or `rename`), the page `path` (and `from` for a rename), `fromRev` and `toRev`, `timestamp` and `firstTimestamp` (unix seconds), the number of `saves`, the `people` involved (most recent first, leaving out edits made without an account), `added` and `removed` line counts, `isNew`, the touched `headings` (with `moreHeadings` counting the rest) and an `excerpt` of the first added lines. An edit whose first commit renamed the page also has `renamedFrom`, its old path. On a space that mounts folders of others, the feed includes changes to those folders too, each with its `space` name. A rename or delete has no line counts, headings or excerpt. Only pages are listed, not other files or anything under `Library/`. Fails if revisions are not enabled for the space.

## space.getRangeDiff
`space.getRangeDiff(path, from, to, renamedFrom?)`

Reads a unified diff of a file between two revisions, `from` (older) and `to` (newer). If the file was renamed in between, pass its old path as `renamedFrom` to see only what changed in its content, rather than the whole file as added.

## space.getActivity
`space.getActivity(since?, filesSince?, top?)`

Summarizes revision activity. Returns `{commits, topFiles, authors}`: `commits` is a list of commit timestamps (unix seconds) since `since`, `topFiles` lists the most frequently changed files since `filesSince` as `{path, count}`, and `authors` lists the commit count per author name since `filesSince` as `{name, count}`, most active first. All arguments are optional unix times in seconds (and `top` a count). Omitted ones use the server defaults. Fails if revisions are not enabled for the space.

Example:

```space-lua
local activity = space.getActivity(os.time() - 7 * 86400, nil, 5)
for _, f in ipairs(activity.topFiles) do
  print(f.path .. ": " .. f.count)
end
```

## space.lint
`space.lint()`
`space.lint(page)`
`space.lint(pages)`

Lints pages the way the editor does — frontmatter and data block YAML, `space-lua` syntax, object validation against tag schemas, anchors — and also renders each `${...}` directive and Lua code widget, reporting those that fail. Without an argument, lints every page.

**Parameters:**

- `pages?` — A page name or a list of page names. Omit to lint all pages.

**Returns:**

- `table` — A list of `{page, line, column, severity, message, source}`, ordered by page then position. `line` and `column` are 1-based. `severity` is `error`, `warning`, `info` or `hint`. `source` names what reported it: the linter’s own name (`yaml`, `lua`, `objects` and `anchors` for the built-in ones) or else its `editor:lint` listener, `widget` (a failing directive or code widget), or `page` (the page could not be read). `hint` diagnostics, such as the X-Ray lens, are left out.

**Examples:**

```space-lua
space.lint("Projects/Launch")
```

```space-lua
for _, d in ipairs(space.lint()) do
  print(d.page .. ":" .. d.line .. ": " .. d.message)
end
```

## space.listAttachments
`space.listAttachments()`

> **Deprecated:** Use space.listDocuments instead.

Deprecated alias for space.listDocuments.

## space.listDocuments
`space.listDocuments()`

Lists all non-page documents in the space.

## space.listFiles
`space.listFiles()`

Lists every file in the space.

## space.listPages
`space.listPages()`

Lists all pages in the space.

## space.listPlugs
`space.listPlugs()`

Lists all plug files in the space.

## space.listRevisions
`space.listRevisions(path, before?)`

Lists the revision history of a file.

## space.lookupPaths
`space.lookupPaths(paths)`

Looks up, for each path, whether it exists exactly and which files share its basename.

## space.mergeText
`space.mergeText(base, local, remote)`

Three-way merges `local` and `remote` against their common `base` on the server, without writing anything. Overlapping changes are kept as conflict markers. Returns nil when the texts can’t be merged (one already contains conflict markers, or is too large).

**Parameters:**

- `base` (`string`) — Common ancestor of both versions.
- `local` (`string`) — Local version.
- `remote` (`string`) — Remote version.

**Returns:**

- Value — Table with `status` (“clean” or “conflicted”) and the merged `text`, or nil when not mergeable.

**Example:**

```space-lua
local merged = space.mergeText("a\nb\n", "A\nb\n", "a\nB\n")
if merged then
  print(merged.status, merged.text)
end
```

## space.nextNumberedPageName
`space.nextNumberedPageName(prefix, options?)`

Suggests the next numbered page name with the given prefix (highest existing numeric suffix + 1, or `start`, default 1). Pass `{ pad = N }` to zero-pad the number to at least N digits. The name is computed from the current page list and is not reserved: if you create a page with it, handle a collision (e.g. re-check `space.pageExists` before writing).

**Parameters:**

- `prefix` (`string`) — Page-name prefix, e.g. `"ADR/ADR-"`.
- `options?` (`table`) — Optional `{ pad?: number, start?: number }`: non-negative integers (defaults: no padding, start at 1). Other values raise an error.

**Returns:**

- `string` — Suggested page name; not reserved.

**Example:**

```lua
space.nextNumberedPageName("ADR/ADR-", { pad = 4 })
```

## space.pageExists
`space.pageExists(name)`

Checks whether a page exists in the space.

## space.readAttachment
`space.readAttachment(name)`

> **Deprecated:** Use space.readDocument instead.

Deprecated alias for space.readDocument.

## space.readDocument
`space.readDocument(name)`

Reads a document as binary data.

## space.readFile
`space.readFile(name)`

Reads an arbitrary space file as binary data.

## space.readFileWithMeta
`space.readFileWithMeta(name)`

Reads an arbitrary space file together with its metadata.

## space.readPage
`space.readPage(name)`

Reads a page and returns its Markdown text.

## space.readPageWithMeta
`space.readPageWithMeta(name)`

Reads a page and returns both its Markdown text and metadata.

## space.readRef
`space.readRef(ref)`

Reads the text addressed by a page, header, or position reference.

## space.resolveGitConflict
`space.resolveGitConflict(id, generation, contentRevision, action)`

Resolves a Git conflict if the merge and saved content still match.

## space.syncGitNow
`space.syncGitNow()`

Requests sync on the existing Git connection.

## space.writeDocument
`space.writeDocument(name, data)`

Writes binary document data and returns its metadata.

## space.writeFile
`space.writeFile(name, data)`

Writes an arbitrary binary file and returns its metadata.

## space.writePage
`space.writePage(name, text)`

Writes Markdown text to a page and returns its metadata.
<!--/lua-->

