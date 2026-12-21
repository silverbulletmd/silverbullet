---
description: Search the space with its active search backend
tags: meta/api
---
Defines the **Space: Search** command (`Ctrl-Shift-f`, `Cmd-Shift-f` on macOS), which searches every page with the space's search backend. Reopening it brings back the last search in this browser tab (selected, so typing replaces it); text selected in the editor (on a single line) becomes the search phrase instead. The modes in the dropdown come from the backend: with full text search that is "All words" and "Exact phrase", and spaces with semantic search add "Semantic".

The **Related Pages** view (`std.relatedPages`, command **Navigate: Related Pages**) suggests pages mentioned alongside the current page or linked to the same pages. Semantic search adds pages with similar content when available. The view opens at the bottom of the page and shows up to 5 suggestions. Change that with `config.set("std.search.relatedPages", { limit = 8 })`. See [Search](https://docs.silverbullet.md/Features/Search) for setup, and [search API](https://docs.silverbullet.md/Reference/API/search) for the underlying API.

# Implementation
```space-lua
-- priority: 10
local modeLabels = {
  words = "All words",
  natural = "Semantic",
  phrase = "Exact phrase",
}

local function trim(s)
  return (s or ""):match("^%s*(.-)%s*$")
end

-- The backend's modes (the first is the default), or nil without a backend.
local function readModes()
  local ok, status = pcall(search.status)
  if ok and status and status.backend then
    return status.capabilities.modes
  end
end

-- Read when Search opens, not at load: a status request here would make
-- every boot wait for the server. Nil until a backend has answered; the view
-- is defined without a mode dropdown until then, so a docked panel restores.
local modes

local function listed(mode)
  for _, m in ipairs(modes or {}) do
    if m == mode then return true end
  end
  return false
end

-- `mode` when the backend lists it, otherwise the default (nil: the
-- backend's own, while its modes are unknown).
local function resolve(mode)
  return listed(mode) and mode or (modes and modes[1])
end

local function sameModes(a, b)
  if #a ~= #b then return false end
  for i = 1, #a do
    if a[i] ~= b[i] then return false end
  end
  return true
end

-- The backend scope (`search.find`'s `scope`) each picker segment searches
local segmentScopes = {
  ["Content"] = "pages",
  ["Library"] = "library",
  ["All"] = "all",
}

local function find(q, mode, scope)
  return search.find(q, { mode = mode, scope = scope })
end

local defineView

-- Re-reads the backend's modes and (re)defines the view when they changed,
-- so the dropdown follows the backend. Keeps the last known modes when the
-- backend can't answer.
local function refreshModes()
  local fresh = readModes()
  if fresh and not (modes and sameModes(fresh, modes)) then
    modes = fresh
    defineView()
  end
end

defineView = function()
  local dropdown
  if modes then
    local options = {}
    for i = 2, #modes do
      table.insert(options, {
        label = modeLabels[modes[i]] or modes[i],
        value = modes[i]
      })
    end
    dropdown = {
      placeholder = "Search mode",
      allLabel = modeLabels[modes[1]] or modes[1],
      options = options,
    }
  end

  view.define {
    name = "std.search",
    title = "Search",
    search = "source",
    dock = "modal",
    supportedDocks = { "modal", "lhs", "rhs", "bhs" },
    placeholder = "Content",
    refreshOnOpen = true,
    rememberPhrase = true,
    segments = {
      { label = "Content", default = true, placeholder = "Content" },
      { label = "Library", placeholder = "Library" },
      { label = "All", placeholder = "All Pages" },
    },
    dropdown = dropdown,
    presentation = {
      limit = 150,
      row = {
        primary = function(m) return m.notice or m.page end,
        description = function(m)
          if m.notice then return nil end
          return {
            text = m.excerpt,
            highlights = m.highlights
          }
        end,
      },
    },
    source = function(ctx)
      local q = trim(ctx.phrase)
      if q == "" then return {} end
      -- The backend's scope for each segment, by its label
      local scope = ctx.segment and segmentScopes[ctx.segment]
      -- A remembered mode the backend no longer lists runs as the default.
      local mode = resolve(ctx.dropdown)
      local ok, result = pcall(find, q, mode, scope)
      if not ok then
        -- The mode may have stopped being available (Semantic, for public
        -- visitors, while the index can't answer): re-read the modes and
        -- retry once with the default.
        refreshModes()
        local retry = resolve(mode)
        if retry == mode then error(result) end
        result = find(q, retry, scope)
      end
      local rows = {}
      if result.notice then
        table.insert(rows, { notice = result.notice })
      end
      -- One row per page: its first match is its best.
      local seen = {}
      for _, m in ipairs(result.items) do
        if not seen[m.page] then
          seen[m.page] = true
          table.insert(rows, m)
        end
      end
      return rows
    end,
    onSelect = function(m)
      if not m.page then return false end
      editor.navigate({
        path = m.page .. ".md",
        details = { type = "position", pos = m.pos }
      })
    end,
  }
end

defineView()

-- A single-line selection in the editor becomes the search phrase; without
-- one, the view reopens with the last search (rememberPhrase). The modes
-- are read again on every opening.
command.define {
  name = "Space: Search",
  opensInput = true,
  menu = { location = "edit", group = "3_find", order = 2, label = "Search Space…" },
  key = "Ctrl-Shift-f",
  mac = "Cmd-Shift-f",
  run = function()
    refreshModes()
    if not modes then
      editor.flashNotification("Search is unavailable: no search backend answered.", "error")
      return
    end
    local okSel, sel = pcall(editor.getSelection)
    local text = okSel and sel and trim(sel.text) or ""
    if text ~= "" and not text:find("\n") then
      view.open("std.search", { phrase = text })
    else
      view.open("std.search")
    end
    -- Returning false keeps the key binding from refocusing the editor over the panel.
    return false
  end,
}
```

## Related Pages
```space-lua
-- priority: 10
config.define("std.search.relatedPages", {
  type = "object",
  properties = {
    limit = { type = "number", default = 5, description = "How many related pages to show." },
  },
})

-- A status request on every navigation would make a local graph wait for the server.
local ok, status = pcall(search.status)
local semantic = ok and status and status.backend == "semantic"
view.define {
  name = "std.relatedPages",
  title = "Related Pages",
  command = "Navigate: Related Pages",
  menu = { location = "view", group = "1_views", order = 4, label = "Related Pages" },
  dock = "page-bottom",
  supportedDocks = { "page-top", "page-bottom", "lhs", "rhs", "bhs", "modal" },
  defaultOpen = true,
  priority = -1,
  refreshOnOpen = true,
  content = function(ctx)
    local limit = config.get("std.search.relatedPages", {}).limit or 5
    local content, notice = widgets.relatedPages(editor.getCurrentPage(), limit, semantic)
    if content then return content end
    if ctx and (ctx.dock == "page-top" or ctx.dock == "page-bottom") then return "" end
    return widget.markdown("_" .. notice .. "_")
  end,
}
```

```space-style
:is(#sb-main, .sb-nav-root) .sb-related-pages {
  container-type: inline-size;
  font: 15px/1.48 var(--ui-font);
  overflow-wrap: anywhere;
}

:is(#sb-main, .sb-nav-root) .sb-related-pages > .wrapper > br {
  display: none;
}

:is(#sb-main, .sb-nav-root) .sb-related-pages > .wrapper > .p {
  display: block;
  margin: 0;
  color: color-mix(in srgb, var(--root-color) 76%, var(--subtle-color));

  &:has(> strong) {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 1px 14px;
    margin-bottom: 3px;
    /* Firefox wraps a flex item sized to max-content when it ends in a link
       with a negative right margin, so the item takes that -5px instead. */
    > :is(strong, em) {
      margin-right: -5px;

      a.wiki-link {
        margin-right: 0;
      }
    }

    &:not(:first-child) {
      margin-top: 13px;
      padding-top: 12px;
      border-top: 1px solid var(--ui-surface-border-color);
    }
  }

  > strong a.wiki-link {
    font-size: 16px;
    font-weight: 600;
    color: var(--ui-accent-text-color);
  }

  > em {
    font-size: 13px;
    font-style: normal;
    color: var(--subtle-color);

    @container (max-width: 440px) {
      flex-basis: 100%;
    }
  }
}
```

## Connections
`search.connections("Projects/Orchard")` follows the space’s indexed relations. Pass several refs to find what connects them, for example `search.connections({"Projects/Orchard", "Water"}, {limit = 5})`. A page that mentions both ranks ahead of one that mentions the orchard many times. A co-mention means the refs appeared in the same item or paragraph. Read the source before drawing conclusions.

Use `search.explore("estimate", {near = "Projects/Orchard"})` to rank matching passages near a page. Omit `near` to start from the best text matches. Each match has a `sourceRef`. Follow the separate `leads` by reading the suggested pages.

```space-lua
-- lazy: true
local function connections(refs, options, graph)
  if type(refs) == "string" then refs = {refs} end
  assert(type(refs) == "table" and #refs > 0, "pass a ref or list of refs")
  options = options or {}
  local limit = options.limit or 10
  assert(type(limit) == "number" and limit >= 1 and limit % 1 == 0, "limit must be a positive integer")
  local wanted, neighbors, ranked = {}, {}, {}
  for _, ref in ipairs(refs) do
    assert(type(ref) == "string" and ref ~= "", "expected a nonempty ref")
    wanted[ref] = true
  end

  local function add(seed, ref, r)
    if not ref or ref == seed then return end
    if graph and (not graph.visible[r.page] or not graph.visible[ref] or graph.paths[ref]) then return end
    local n = neighbors[ref]
    if not n then
      n = {ref = ref, seeds = 0, sources = 0, seen = {}, pages = {}, evidence = {}}
      neighbors[ref] = n
      table.insert(ranked, n)
    end
    if not n.pages[r.page] then
      n.pages[r.page] = true
      n.sources = n.sources + 1
    end
    local pos = r.range and r.range[1]
    local sourceRef = pos and (r.page .. "@" .. pos) or r.page
    if graph then
      local priority = r.kind == "co-mention" and 0 or r.kind == "mention" and 1 or 2
      if not n.step or priority > n.priority then
        n.priority = priority
        n.step = {seed = seed, from = r.from, to = r.to, kind = r.kind, via = r.via, sourceRef = sourceRef}
      end
    elseif options.sourceRefs then
      n.locations = n.locations or {}
      n.locations[sourceRef] = true
    end
    if n.seen[seed] then return end
    n.seen[seed] = true
    n.seeds = n.seeds + 1
    if not graph and #n.evidence < 3 then
      table.insert(n.evidence, {
        seed = seed, kind = r.kind, from = r.from, to = r.to, via = r.via,
        page = r.page, pos = pos, sourceRef = sourceRef,
        snippet = r.snippet and r.snippet:sub(1, 320)
      })
    end
  end

  local rows = query[[
    from r = index.relations(options.kind)
    where r.toTag ~= "url" and (wanted[r.from] or wanted[r.to] or wanted[r.page])
    order by r.pageLastModified desc, r.page, r.range and r.range[1], r.ref
  ]]
  for _, r in ipairs(rows) do
    -- Co-mentions are already emitted both ways. Their page is evidence, not an endpoint.
    if r.kind == "co-mention" then
      if wanted[r.from] then add(r.from, r.to, r) end
    else
      if wanted[r.page] then add(r.page, r.to, r) end
      if wanted[r.from] and r.from ~= r.page then add(r.from, r.to, r) end
      if wanted[r.to] then add(r.to, r.page, r) end
    end
  end
  table.sort(ranked, function(a, b)
    if graph then
      -- A popular page can have thousands of co-mentions. Keep known hits
      -- and explicit relationships in the frontier before cutting it off.
      local left, right = graph.matches[a.ref], graph.matches[b.ref]
      if left or right then return (left and left.rank or math.huge) < (right and right.rank or math.huge) end
      if a.priority ~= b.priority then return a.priority > b.priority end
    end
    if a.seeds ~= b.seeds then return a.seeds > b.seeds end
    if a.sources ~= b.sources then return a.sources > b.sources end
    return a.ref < b.ref
  end)
  local items = {}
  for i = 1, math.min(limit, #ranked) do
    local n = ranked[i]
    if n.locations then
      n.sourceRefs = table.keys(n.locations)
      n.locations = nil
    end
    n.pages, n.seen = nil, nil
    table.insert(items, n)
  end
  return {items = items, total = #ranked, truncated = #ranked > limit}
end

--- Find neighbors of one or more refs through links, typed attributes and co-mentions.
--- @param refs string|table Exact ref or list of refs
--- @param options? table {kind?: string, limit?: number, sourceRefs?: boolean} Relation kind, maximum neighbors (default 10) and whether to list all distinct source locations per neighbor
--- @return table {items, total, truncated} Each neighbor has a ref, distinct seed count and up to three examples with source pages.
function search.connections(refs, options)
  return connections(refs, options)
end

local function visiblePages(scope)
  -- A search with an explicit include list bypasses the normal hidden-page filter.
  local collections = {pages = index.contentPages, library = index.libraryPages, all = index.pages}
  local pages = query[[
    from p = collections[scope]()
    where not (p.pageDecoration and p.pageDecoration.hide)
    select p.name
  ]]
  local visible = {}
  for _, name in ipairs(pages) do visible[name] = true end
  return visible
end

-- One relation query per hop. Reserve room for all visited pages in a single
-- follow-up search, whose backend accepts at most 50 results.
local function expand(frontier, depth, graph)
  local paths, candidates = graph.paths, graph.candidates
  local truncated = false
  for hop = 1, depth do
    if #frontier == 0 then break end
    local limit = math.min(25, 50 - #candidates)
    local neighbors = connections(frontier, {limit = limit}, graph)
    truncated = truncated or neighbors.truncated
    frontier = {}
    for _, n in ipairs(neighbors.items) do
      local edge = n.step
      local path = {}
      for _, step in ipairs(paths[edge.seed].path or {}) do table.insert(path, step) end
      table.insert(path, edge)
      local node = {page = n.ref, distance = hop, path = path, sources = n.sources, parents = n.seeds}
      paths[n.ref] = node
      table.insert(graph.connected, node)
      table.insert(frontier, n.ref)
      table.insert(candidates, n.ref)
    end
  end
  return truncated
end

-- Backend scores are unavailable. Fuse the two ranks, discounting inferred
-- starting pages and capping support so a hub cannot dominate by volume.
local function passageScore(hit, explicit)
  local score = hit.rank and 1 / (10 + hit.rank) or 0
  if hit.nearRank then
    local support = math.min(2, (hit.sources or 1) + (hit.parents or 1) - 2)
    local weight = (explicit and 1 or 0.5) * (1 + support * 0.2)
    score = score + weight / ((10 + hit.nearRank) * math.max(1, hit.distance))
  end
  if hit.relaxed or hit.nameOnly then score = score * 0.5 end
  return score
end

--- Rank matching passages by text and proximity to linked pages.
--- @param text string Query for the active search backend
--- @param options? table {near?: string|string[], depth?: number, limit?: number, mode?: string, scope?: string} Defaults to the top three pages, one hop, ten matches and scope "pages".
--- @return table {items, leads, seeds, truncated, partial, notice} One passage per matching page and separate graph-only leads.
function search.explore(text, options)
  options = options or {}
  local depth, limit = options.depth or 1, options.limit or 10
  local scope, near = options.scope or "pages", options.near
  assert(type(text) == "string" and text:find("%S"), "pass nonempty search text")
  assert(depth == 1 or depth == 2, "depth must be 1 or 2")
  assert(type(limit) == "number" and limit >= 1 and limit <= 50 and limit % 1 == 0, "limit must be an integer from 1 to 50")
  assert(scope == "pages" or scope == "library" or scope == "all", "expected pages, library or all")
  if type(near) == "string" then near = {near} end
  if near then
    assert(type(near) == "table" and #near >= 1 and #near <= 10, "pass 1 to 10 page names")
    for _, name in ipairs(near) do
      assert(type(name) == "string" and name:find("%S"), "expected a page name")
    end
  end

  local ranked, matches, seeds, notes = {}, {}, {}, {}
  local partial, truncated = false, false
  local function find(include)
    local result = search.find(text, {
      mode = options.mode, scope = scope, include = include,
      limit = include and 50 or math.min(50, math.max(10, limit * 2))
    })
    partial = partial or result.partial
    if result.notice and result.notice ~= notes[1] then table.insert(notes, result.notice) end
    local rank, seen = 0, {}
    for _, hit in ipairs(result.items) do
      local page = hit.page
      if not seen[page] then
        seen[page] = true
        rank = rank + 1
        if not matches[page] then
          hit.sourceRef = hit.nameOnly and page or (page .. "@" .. hit.pos)
          matches[page] = hit
          table.insert(ranked, hit)
        end
        matches[page][include and "nearRank" or "rank"] = rank
      end
    end
    if result.total > rank then truncated = true end
  end

  find()
  local paths, candidates, connected = {}, {}, {}
  if near or #ranked > 0 then
    local visible = visiblePages(scope)
    local missing = false
    for _, value in ipairs(near or ranked) do
      local page = near and value or value.page
      if not visible[page] then
        missing = true
      elseif not paths[page] then
        table.insert(seeds, page)
        paths[page] = {distance = 0}
        if near then table.insert(candidates, page) end
        if not near and #seeds == 3 then break end
      end
    end
    if missing then
      partial = true
      table.insert(notes, "One or more starting pages are missing, hidden or outside the selected scope.")
    end
    local graph = {
      visible = visible, paths = paths, candidates = candidates, connected = connected, matches = matches
    }
    if expand(seeds, depth, graph) then truncated = true end
    if #candidates > 0 then find(candidates) end
  end

  local leads = {}
  for _, node in ipairs(connected) do
    if not matches[node.page] then
      if #leads == math.min(5, limit) then truncated = true break end
      table.insert(leads, node)
    end
  end

  local scores, hasMatch = {}, false
  for _, hit in ipairs(ranked) do
    local node = paths[hit.page]
    if node then
      if not hit.nameOnly then hasMatch = true end
      hit.distance, hit.path = node.distance, node.path
      hit.sources, hit.parents = node.sources, node.parents
    elseif near then
      hit.outside = true
    end
    scores[hit.page] = passageScore(hit, near)
  end
  if near and #seeds > 0 and not hasMatch then
    table.insert(notes, "No matching passage found in the explored neighborhood.")
  end
  table.sort(ranked, function(a, b)
    if scores[a.page] ~= scores[b.page] then return scores[a.page] > scores[b.page] end
    return a.page < b.page
  end)
  local items = {}
  for i = 1, math.min(limit, #ranked) do table.insert(items, ranked[i]) end
  return {
    items = items, leads = leads, seeds = seeds, partial = partial,
    truncated = truncated or #ranked > limit, notice = #notes > 0 and table.concat(notes, " ") or nil
  }
end

widgets = widgets or {}

-- An ordinary backlink is already visible in Linked Mentions. Look for
-- a third page that mentions both notes or a target both notes link to.
local function relatedByLink(page, visible)
  local targets, byPage, ranked = {}, {}, {}
  local function add(name, source, together)
    if name == page or not visible[name] then return end
    local hit = byPage[name]
    if not hit then
      hit = {page = name, seen = {}, support = 0}
      byPage[name] = hit
      table.insert(ranked, hit)
    end
    local key = together and source.page or source.to
    if not hit.seen[key] then
      hit.seen[key] = true
      hit.support = hit.support + 1
    end
    local modified = source.pageLastModified or ""
    if not hit.reason or (together == hit.together and modified > hit.modified) then
      hit.together = together
      hit.reason = key
      hit.pos = together and source.range and source.range[1] or nil
      hit.modified = modified
    end
  end

  local direct = query[[
    from r = index.relations()
    where ((r.page == page and r.kind ~= "co-mention") or (r.from == page and r.kind == "co-mention"))
      and not r.inComment
      and (not r.toTag or r.toTag == "page")
  ]]
  for _, r in ipairs(direct) do
    if r.kind == "co-mention" then
      if visible[r.page] then add(r.to, r, true) end
    elseif r.to ~= page and visible[r.to] then
      targets[r.to] = true
    end
  end
  if next(targets) then
    local shared = query[[
      from r = index.relations()
      where targets[r.to] and r.page ~= page and r.page ~= r.to
        and r.kind ~= "co-mention" and not r.inComment and (not r.toTag or r.toTag == "page")
    ]]
    for _, r in ipairs(shared) do add(r.page, r, false) end
  end
  table.sort(ranked, function(a, b)
    if a.together ~= b.together then return a.together end
    if a.support ~= b.support then return a.support > b.support end
    if a.modified ~= b.modified then return a.modified > b.modified end
    return a.page < b.page
  end)
  return ranked, byPage
end

local function relatedMatches(page, limit, visible, semantic)
  local ranked, byPage = relatedByLink(page, visible)
  if not semantic then return ranked end
  local ok, status = pcall(search.status)
  if not ok or not status then return ranked end
  if not status.capabilities.related then
    local progress = status.progress
    local count = progress and (" (" .. progress.done .. " of " .. progress.total .. " pages)") or ""
    return ranked, "Semantic search is not ready" .. count .. "."
  end

  -- A freshly written page may not have an embedding yet.
  local found, result = pcall(search.related, page, {limit = limit, scope = "pages"})
  if not found then return ranked end
  -- The backend exposes rank, not similarity scores. Give each list equal
  -- weight and keep the concrete explanation when both suggest a page.
  for i, hit in ipairs(ranked) do hit.score = 1 / (5 + i) end
  for i, match in ipairs(result.items) do
    if match.page ~= page and visible[match.page] then
      local hit = byPage[match.page]
      if not hit then
        hit = {page = match.page, score = 0}
        byPage[match.page] = hit
        table.insert(ranked, hit)
      end
      if not hit.match then
        hit.match = match
        hit.score = hit.score + 1 / (5 + i)
      end
    end
  end
  table.sort(ranked, function(a, b)
    if a.score ~= b.score then return a.score > b.score end
    return a.page < b.page
  end)
  return ranked
end

local function openingParagraph(page)
  local text = space.readPage(page)
  for _, node in ipairs(markdown.parseMarkdown(text:sub(1, 2048)).children) do
    if node.type == "Paragraph" then return markdown.renderParseTree(node), node.from end
  end
end

local function sourceLink(name, pos)
  local ref = pos and (name .. "@" .. pos) or name
  return widget.markdown(markdown.link(ref), {evaluate = false})
end

function widgets.relatedPages(page, limit, semantic)
  limit = math.min(50, math.floor(limit or 5))
  if limit < 1 or not page then return nil, "No related pages." end
  local visible = visiblePages("pages")
  if not visible[page] then return nil, "No related pages." end
  local ranked, notice = relatedMatches(page, limit, visible, semantic)
  if #ranked == 0 then return nil, notice or "No related pages." end
  local lines = {}
  for i = 1, math.min(limit, #ranked) do
    local hit = ranked[i]
    local reason = "Similar topic"
    if hit.together then
      reason = "Mentioned together in " .. sourceLink(hit.reason, hit.pos)
    elseif hit.reason then
      reason = "Also links to " .. sourceLink(hit.reason)
    end
    local excerpt, pos
    if hit.match then
      excerpt, pos = hit.match.excerpt, hit.match.pos
    else
      -- Read only displayed pages. An offline cache miss still leaves the evidence link.
      local ok, text, start = pcall(openingParagraph, hit.page)
      if ok then excerpt, pos = text, start end
    end
    table.insert(lines, "**" .. sourceLink(hit.page, pos) .. "** *" .. reason .. "*")
    if excerpt then
      table.insert(lines, widget.markdownSummary(excerpt, {sourcePage = hit.page}))
    end
  end
  return widget.new {markdown = table.concat(lines, "\n\n"), cssClasses = {"sb-related-pages"}}
end
```
