---
tags: api/syscall
references:
- plug-api/syscalls/index.ts
- client/plugos/syscalls/index.ts
- client/data/object_index.ts
---
Query and manage the [[Object Index]], inspect schemas and index Markdown.

The main query API is `index.objects`. The other collection functions are mostly convenient filters over the same index.

<!--#lua spacelua.renderApiDocumentation("index") -->
## index.aggregates
`index.aggregates()`

Returns stored aggregate records as a query collection.

## index.ambiguousLinks
`index.ambiguousLinks()`

Returns links whose page name matches more than one page as a query collection.

## index.aspiringPages
`index.aspiringPages()`

Returns linked but not yet created pages as a query collection.

## index.clearFileIndex
`index.clearFileIndex(path)`

Drops every indexed object belonging to a file, so a re-index replaces them rather than merging on top.

## index.contentPages
`index.contentPages(tagName?)`

Returns non-Library pages, optionally filtered by a user tag, as a query collection.

## index.data
`index.data(tagName?)`

Returns objects from fenced data blocks (` ```data ` and ` ```#name `), optionally filtered by a tag, as a query collection. See [[Tag/data]].

## index.defineTag
`index.defineTag(tagDefinition)`

Defines or updates a tag and its Lua metatable.

## index.deleteObject
`index.deleteObject(page, tag, ref)`

Removes an object from the index without changing its page. It comes back the next time the page is indexed. To delete an object from its page, use [[API/object|object.delete]].

## index.describeSchema
`index.describeSchema()`

Returns raw JSON Schemas for every configured tag that declares one.

## index.documents
`index.documents()`

Returns all indexed documents as a query collection.

## index.awaitPendingChanges

`index.awaitPendingChanges()`

Detects files changed outside this client, such as through the HTTP API, and waits until they are indexed. Use it before querying pages you just wrote another way.

Example:
```space-lua
index.awaitPendingChanges()
return query[[from p = index.pages() where p.name == "Inbox" select p.name]]
```

## index.ensureFullIndex
`index.ensureFullIndex()`

Ensures the complete object index is available and current.

## index.explainQuery
`index.explainQuery(queryText, bindings?)`

Explains how a `query[[...]]` would be planned, without running it: which parts the index engine runs (`engine_part`) and which run in Space Lua (`lua_part`), with a reason in `notes` for each part kept in Lua. `bindings` gives values for names the query refers to. Besides `index.<name>(...)` sources, it evaluates `limit`/`offset` and comparison values that don't depend on the object (as in `where t.due < today()`), as a run does, so those functions are called. For a source other than `index.<name>(...)` (such as `tags.task`), `kind` is `unknown`: write the source as an index call to see its plan. A query can still fall back to Lua at run time when the data holds values the engine can't compare.

## index.extractFrontmatter
`index.extractFrontmatter(text, options?)`

Extracts and optionally transforms frontmatter and top-level tags in Markdown text.

**Parameters:**

- `text` (`string`) — Markdown text to inspect.
- `options?` (`table`) — Optional frontmatter and tag removal settings.

**Returns:**

- `table` — Parsed frontmatter and the optionally transformed text.

## index.getObjectByRef
`index.getObjectByRef(page, tag, ref)`

Returns an indexed object identified by page, tag, and reference.

## index.headers
`index.headers(tagName?)`

Returns all headers, optionally filtered by a user tag, as a query collection.

## index.indexObjects
`index.indexObjects(page, objects)`

Indexes a collection of objects for a page.

## index.isAvailable
`index.isAvailable()`

Whether a full indexing pass has ever completed for this space. False on a fresh client, and for as long as the first index takes on a large one: every object query answers with whatever has been indexed so far, which is nothing to begin with. Code that must work in that window reads the space directly instead.

**Returns:**

- `boolean` — Whether the index can be trusted.

## index.items
`index.items(tagName?)`

Returns all list items, optionally filtered by a user tag, as a query collection.

## index.links
`index.links()`

**Deprecated:** returns all indexed links, a view over relations, as a query collection. Use [[#index.relations]] instead (see [[Tag/relation#Deprecated: the `link` view]]).

## index.markdown
`index.markdown(text, pageMeta?)`

Indexes Markdown text in memory and returns the objects extracted from it.

**Parameters:**

- `text` (`string`) — Markdown text to index.
- `pageMeta?` (`table`) — Optional page metadata used during indexing.

**Returns:**

- `table` — Objects extracted from the Markdown text.

## index.metaPages
`index.metaPages(tagName?)`

Deprecated alias of index.libraryPages

## index.objects
`index.objects(tagName)`

Returns objects carrying a tag as a query collection.

## index.pages
`index.pages(tagName?)`

Returns all pages, optionally filtered by a user tag, as a query collection.

## index.paragraphs
`index.paragraphs(tagName?)`

Returns indexed paragraphs, optionally filtered by a user tag, as a query collection.

## index.patchFrontmatter
`index.patchFrontmatter(text, patch)`

Applies a table of updates to the frontmatter in Markdown text.

**Parameters:**

- `text` (`string`) — Markdown text to update.
- `patch` (`table`) — Frontmatter keys and values to merge.

**Returns:**

- `string` — Markdown text with updated frontmatter.

## index.previewProcessedObjects
`index.previewProcessedObjects(page, objects)`

Runs the indexing pipeline without writing and returns processed tag/object pairs.

## index.queryLuaObjects
`index.queryLuaObjects(tag, query, scopedVariables?)`

Executes a structured Lua collection query against indexed objects.

## index.reindexSpace
`index.reindexSpace()`

Rebuilds the object index for the entire space.

## index.relations
`index.relations(kind?)`

Returns all indexed relations, optionally filtered by kind, as a query collection.

## index.resolveAnchor
`index.resolveAnchor(name, page?)`

Resolves a named anchor to its host page, tag, and source range.

**Parameters:**

- `name` (`string`) — Anchor name without the leading dollar sign.
- `page?` (`string`) — Optional page to restrict the lookup to.

**Returns:**

- `table` — Resolution result including success or missing/duplicate reason.

## index.subPages
`index.subPages(pageName)`

Returns pages nested below a page name as a query collection.

## index.tables
`index.tables(tagName?)`

Returns indexed table rows, optionally filtered by a user tag, as a query collection.

## index.tag
`index.tag(tagName)`

Returns objects carrying a tag as a query collection.

## index.tagSchema
`index.tagSchema(tagName)`

Returns the raw JSON Schema for a tag, or nil when none is declared.

## index.tags
`index.tags()`

Returns all indexed tag objects as a query collection.

## index.tasks
`index.tasks(tagName?)`

Returns all tasks, optionally filtered by a user tag, as a query collection.

## index.libraryPages
`index.libraryPages(tagName?)`

Returns Library pages (everything under Library/), optionally filtered by a user tag, as a query collection.

## index.validateObjects
`index.validateObjects(page, objects)`

Validates objects for a page and returns the first validation error, if any.
<!--/lua-->

## Integrated Query examples
Query one page:

${query[[from index.pages() limit 1]]}

Query three sub-pages below the API page:

<!--#lua query[[from p = index.subPages("Reference/API") limit 3 select p.name]] -->
Reference/API/asset
Reference/API/capture
Reference/API/clientStore
<!--/lua-->

Render three incomplete tasks by putting this expression on a page in your own space. The results depend on the tasks in that space. In a writable space, toggling a result writes back to its source task.

```markdown
${query[[from t = index.tasks() where not t.done limit 3 select templates.taskItem(t)]]}
```

Ad-hoc index a Markdown fragment and select its list items:

${query[[
  from index.markdown("* Item 1\n* [ ] Task 1")
  where _.tag == "item"
]]}

`index.extractFrontmatter` can inspect and optionally transform frontmatter and top-level tags. For example, this returns the frontmatter of the current page:

${(index.extractFrontmatter(editor.getText())).frontmatter}

