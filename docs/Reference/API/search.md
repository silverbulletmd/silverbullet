---
tags: api/syscall
references:
- libraries/Library/Std/APIs/Search.md
- plug-api/syscalls/search.ts
- client/plugos/syscalls/search.ts
- plug-api/lib/fuzzy.ts
- client/search/server_search.ts
- plug-api/types/search.ts
- server-search/src/types.rs
---
The `search` API searches the space with its active search backend and exposes SilverBullet’s fuzzy ranker to any [[Reference/Space Lua]] code.

<!--#lua spacelua.renderApiDocumentation("search") -->
## search.find
`search.find(query, options?)`

Searches the space with its active search backend. A newer search from the same tab cancels an older one that is still running. Queries shorter than the server’s minimum return no results.

**Parameters:**

- `query` (`string`) — What to search for.
- `options?` (`table`) — `mode` (one of `search.status().capabilities.modes`, defaults to the first), `scope` (`pages`, `library` or `all`, defaults to `all`. Only `library` includes the built-in `Library/Std` pages alongside your own Library pages. `meta` is a deprecated alias of `library`), `include`/`exclude` (exact page names, they narrow `scope` further, without `include`, pages hidden by a page decoration are left out), `limit` (maximum pages).

**Returns:**

- `table` — `{items, total, partial, notice}`. Each item is `{page, pos, line, heading, excerpt, highlights}`. `heading` is set when the backend knows it, `pos` is the match’s position in the page, `highlights` is a list of `[start, end]` pairs (UTF-16 offsets into `excerpt`, end exclusive).

**Example:**

```space-lua
local result = search.find("garden plan", {scope = "pages"})
for _, m in ipairs(result.items) do print(m.page, m.excerpt) end
```

## search.rank
`search.rank(objects, phrase, options?)`

Fuzzy-ranks objects against a phrase, best match first. The same ranker view panels use for filtering.

**Parameters:**

- `objects` (`table`) — Objects to rank.
- `phrase` (`string`) — Phrase to match against. An empty phrase returns every object, in the order given.
- `options?` (`table`) — Ranking options. `fields` maps a field name to its weight, or to `{ weight, segments = true }` to also score the parts of a `/`-separated value.

**Returns:**

- `table` — The matching objects, best match first.

## search.related
`search.related(page, options?)`

Finds pages related to a page, leaving out pages hidden by a page decoration. Raises an error while `search.status().capabilities.related` is false (no semantic search, or its index is still building) or when the page isn’t in the semantic index yet.

**Parameters:**

- `page` (`string`) — Page name.
- `options?` (`table`) — `limit` (maximum number of pages), `scope` (`pages`, `library` or `all`, defaults to `all`. Related pages exclude bundled files in every scope).

**Returns:**

- `table` — `{items, total, partial, notice}`, as `search.find` returns: the related pages best first, one item per page with its closest passage.

## search.status
`search.status()`

Reports the space’s search backend: its name, the query modes it supports (the first is the default), whether it can find related pages, and whether it is ready.

**Returns:**

- `table` — `{backend, model, capabilities = {modes, related}, ready, progress, reason}`. `backend` is nil when search is unavailable. `reason` says why. `reason` can also carry a warning while `ready` is true (for example a space with more pages than semantic search is tuned for).
<!--/lua-->

## Searching near a page
`search.explore(text, options?)` searches with the active backend and follows indexed links, backlinks, typed relations and co-mentions. It works with full-text search alone.

```lua
search.explore("estimate", {near = {"Projects/Orchard"}, depth = 2, limit = 5})
```

* `near` takes one exact page name or a list of up to ten. Omit it to start from the first three distinct visible matches. The names used are returned in `seeds`.
* `depth` is one hop by default, or two to reach pages through an intermediate note. The search follows up to 25 new pages per hop and searches up to 50 pages again in one batch. On busy pages, known text matches and typed links take priority before this cutoff. Hidden, missing and out-of-scope pages are skipped during traversal.
* `scope` is `pages` by default, or `library` or `all`. `mode` works like `search.find`. `limit` sets the maximum matching pages returned (default 10, maximum 50).

`items` contains one passage per matching page. The order combines the initial search rank (`rank`) with the rank in the neighborhood (`nearRank`). Closer links and support from distinct pages or multiple neighbors carry more weight. Relaxed and name-only matches carry less. Supplying `near` boosts matches in that neighborhood. Matches outside it can still appear, marked `outside = true`.

A match has a `sourceRef` for the passage, or the page name for a name-only hit. A starting page has `distance = 0`. Connected pages include a `path` with a separate `sourceRef` for each relation. Each step records the page visited first (`seed`) and the indexed edge (`from`, `to`, `kind`). Following a backlink goes against the direction of that edge. `parents` and `sources` count distinct preceding neighbors and source pages on the final hop.

`leads` lists up to five connected pages without a returned text match, also bounded by `limit`. Open the page before citing it. `truncated` flags a search, traversal or output limit. Check `partial` and `notice` for incomplete results, unavailable starting pages and backend warnings. On a freshly indexed space, links through aliases can take a moment to settle.

## Following connections
`search.connections(refs, options?)` follows one step through indexed [[Reference/Tag/relation|relations]]. It works without a semantic model. Pass one exact page name or object ref, or a list of them. Use `options.kind` to select a relation kind and `options.limit` to set the number of neighbors (default 10).

```lua
search.connections({"Projects/Orchard", "Water Test"}, {limit = 5, sourceRefs = true})
```

The result contains `items`, `total` and `truncated`. Each item has a neighbor `ref`, the number of distinct starting refs it connects to (`seeds`), its number of source pages (`sources`) and up to three examples in `evidence`. Shared neighbors rank first, then those supported by more pages. Incoming links lead back to the source page, including for links inside a task. Co-mentions lead to the other ref in the same item or paragraph. Each example preserves the relation kind, endpoints and source page, with a snippet and position when available. Query `index.relations()` for all edges.

Each example has a `sourceRef` pointing to the original mention. Pass `sourceRefs = true` to also list every distinct source location per returned neighbor, including repeated mentions on a single page. For example, a neighbor with `sources = 1` might have `sourceRefs = {"Minutes/May@42", "Minutes/May@110"}`. Wrap a ref in double brackets to open it. Relations without a recorded position give the page name alone. Positions are UTF-16 offsets and can move after edits.

## Field weights
`options.fields` decides what the phrase is matched against, and how much each field counts. A bare number is the weight. `{ weight, segments = true }` additionally scores the parts of a `/`-separated value, which is what makes `pro alp` find `Projects/Alpha`. Per-field scores are combined, so an object matching two weighted fields outranks one matching either alone.

```space-lua
search.rank(objects, "pro alp", {
  fields = {
    name = { weight = 1.0, segments = true },
    aliases = 0.85,
    description = 0.5,
  },
})
```
