---
description: Reusable drag-and-drop reorderable list widget persisted via a numeric rank attribute.
tags: meta/api
---
Renders a list of objects that users can reorder by dragging rows. Moving an item updates a numeric frontmatter attribute, `rank` unless you set `rankField`, via `object.update`, touching only the moved object whenever room exists between its neighbors.

# Example
```lua
${widgets.orderableList {
  items = query[[
    from i = index.pages("issue")
    where not i.done
  ]],
  render = function(i)
    return dom.span { dom.text(i.displayName or i.name) }
  end,
}}
```

# API

## widgets.orderableList(opts)
Returns a block widget (`widget.htmlBlock(...)`) rendering an orderable list. Options:

| option | meaning |
|---|---|
| `items` | list of objects, the list sorts them by rank, unranked last, keeping their given order between equal ranks |
| `render(item)` | returns a DOM node, a `widget.html(...)` widget, or a string for the row body |
| `rankField` | numeric attribute storing the rank (default `"rank"`) |
| `empty` | optional message shown when `items` is empty |
| `readOnly` | when `true`, hides drag handles and disables dragging |

# Implementation
```space-lua
-- priority: 20
widgets = widgets or {}

-- Gap between ranks when seeding a list or extending past either end
local STEP = 1000

local function numRank(item, field)
  local v = type(item) == "table" and item[field] or nil
  return type(v) == "number" and v or nil
end

local function itemLabel(item)
  if type(item) == "table" then
    if type(item.displayName) == "string" and item.displayName:match("^%s*(.-)%s*$") ~= "" then
      return item.displayName:match("^%s*(.-)%s*$")
    end
    if type(item.name) == "string" and item.name ~= "" then return item.name end
    if type(item.ref) == "string" and item.ref ~= "" then return item.ref end
  end
  return tostring(item)
end

local function toDomContent(rendered)
  if rendered == nil then return dom.text("") end
  if type(rendered) == "string" or type(rendered) == "number" or type(rendered) == "boolean" then
    return dom.text(tostring(rendered))
  end
  if type(rendered) == "table" and rendered._isWidget and rendered.html ~= nil then
    return rendered.html
  end
  return rendered
end

local function planMove(items, fromIndex, toIndex, rankOf)
  local n = #items
  local nextItems = {}
  for i = 1, n do nextItems[i] = items[i] end
  if fromIndex == toIndex or fromIndex < 1 or fromIndex > n or toIndex < 1 or toIndex > n then
    return { nextItems = nextItems, updates = {} }
  end
  table.insert(nextItems, toIndex, table.remove(nextItems, fromIndex))

  local function rankAt(i)
    return i >= 1 and i <= n and rankOf(nextItems[i]) or nil
  end

  local lo, hi = toIndex, toIndex
  while true do
    local below, above = rankAt(lo - 1), rankAt(hi + 1)
    local count = hi - lo + 1
    -- An unranked item above can't anchor: it sorts after every rank
    if below ~= nil or lo == 1 then
      below = below or (above and above - (count + 1) * STEP) or 0
      above = above or below + (count + 1) * STEP
      if above - below > count then
        local updates = {}
        for i = lo, hi do
          local rank = math.floor(below + (above - below) * (i - lo + 1) / (count + 1))
          table.insert(updates, { item = nextItems[i], rank = rank })
        end
        return { nextItems = nextItems, updates = updates }
      end
    end
    if lo > 1 then lo = lo - 1 end
    if rankAt(hi + 1) ~= nil then hi = hi + 1 end
  end
end

local function persist(updates, rankField)
  for i, u in ipairs(updates) do
    local ok, err = pcall(object.update, u.item, { [rankField] = u.rank })
    if not ok then return i - 1, err end
  end
  return #updates, nil
end

--- Renders a drag-and-drop reorderable list of objects.
--- @param opts table `{ items, render, rankField?, empty?, readOnly? }`
--- @return table a block widget
--- @see API/widgets
function widgets.orderableList(opts)
  opts = opts or {}
  local rankField = opts.rankField or "rank"
  local readOnly = opts.readOnly == true
  local currentItems = {}
  for i, item in ipairs(opts.items or {}) do
    currentItems[i] = item
  end

  if #currentItems == 0 then
    if type(opts.empty) == "string" and opts.empty ~= "" then
      return widget.htmlBlock(dom.div {
        class = "sb-orderable-empty",
        dom.text(opts.empty),
      })
    end
    return widget.htmlBlock(dom.div { class = "sb-orderable-list" })
  end

  local container = dom.div {
    class = "sb-orderable-list",
    role = "list",
  }

  -- Ranks written since the items were queried. The items themselves stay as
  -- queried: object.update checks them against the index.
  local written = {}
  local function rankOf(item)
    local rank = written[item]
    if rank ~= nil then return rank end
    return numRank(item, rankField)
  end

  local dragIndex = nil
  local busy = false
  local renderRows

  local function clearDragClasses()
    local children = container.children
    for i = 0, children.length - 1 do
      local el = children.item(i)
      el.classList.remove("sb-orderable-dragging")
      el.classList.remove("sb-orderable-drop-before")
      el.classList.remove("sb-orderable-drop-after")
    end
  end

  -- The items by rank: rank ascending, unranked last, ties kept in their
  -- current order (so a query's own order breaks ties)
  local function sortedByRank(items)
    local position = {}
    for i, item in ipairs(items) do position[item] = i end
    local sorted = {}
    for i, item in ipairs(items) do sorted[i] = item end
    table.sort(sorted, function(a, b)
      local ra, rb = rankOf(a), rankOf(b)
      if ra ~= rb then
        if ra == nil then return false end
        if rb == nil then return true end
        return ra < rb
      end
      return position[a] < position[b]
    end)
    return sorted
  end

  local function applyMove(fromIndex, toIndex)
    if busy then return end
    local plan = planMove(currentItems, fromIndex, toIndex, rankOf)
    if #plan.updates == 0 then return end

    -- Show the move right away, so rapid consecutive moves build on it
    local before, previous = currentItems, {}
    for i, u in ipairs(plan.updates) do
      previous[i] = written[u.item]
      written[u.item] = u.rank
    end
    currentItems = plan.nextItems
    renderRows()

    busy = true
    local count, err = persist(plan.updates, rankField)
    busy = false
    if err == nil then return end

    -- Keep what was written, take back the rest, and show the result
    for i = count + 1, #plan.updates do
      written[plan.updates[i].item] = previous[i]
    end
    currentItems = sortedByRank(before)
    renderRows()
    editor.flashNotification("Failed to reorder: " .. tostring(err), "error")
  end

  renderRows = function()
    local rows = {}
    for idx, item in ipairs(currentItems) do
      local bodyNode = dom.div {
        class = "sb-orderable-body",
        toDomContent(opts.render and opts.render(item) or itemLabel(item)),
      }
      local handle = not readOnly and dom.span {
        class = "sb-orderable-handle",
        title = "Drag to reorder",
        ["aria-hidden"] = "true",
        widget.icon("grip-vertical") or dom.text("⋮⋮"),
      } or nil

      local row
      row = dom.div {
        class = "sb-orderable-row",
        role = "listitem",
        draggable = not readOnly and "true" or nil,
        ["data-order-index"] = tostring(idx),
        ondragstart = not readOnly and function(e)
          e.stopPropagation()
          dragIndex = idx
          row.classList.add("sb-orderable-dragging")
          if e.dataTransfer then
            e.dataTransfer.effectAllowed = "move"
            pcall(function() e.dataTransfer.setData("text/plain", tostring(idx)) end)
          end
        end or nil,
        ondragover = not readOnly and function(e)
          if dragIndex == nil then return end
          e.preventDefault()
          e.stopPropagation()
          if e.dataTransfer then e.dataTransfer.dropEffect = "move" end
          if dragIndex == idx then
            row.classList.remove("sb-orderable-drop-before")
            row.classList.remove("sb-orderable-drop-after")
            return
          end
          local rect = row.getBoundingClientRect()
          local before = e.clientY < (rect.top + rect.height / 2)
          row.classList.toggle("sb-orderable-drop-before", before)
          row.classList.toggle("sb-orderable-drop-after", not before)
        end or nil,
        ondragleave = not readOnly and function()
          row.classList.remove("sb-orderable-drop-before")
          row.classList.remove("sb-orderable-drop-after")
        end or nil,
        ondrop = not readOnly and function(e)
          if dragIndex == nil then return end
          e.preventDefault()
          e.stopPropagation()
          local from = dragIndex
          local before = row.classList.contains("sb-orderable-drop-before")
          if not before and not row.classList.contains("sb-orderable-drop-after") then
            local rect = row.getBoundingClientRect()
            before = e.clientY < (rect.top + rect.height / 2)
          end
          clearDragClasses()
          dragIndex = nil
          if from == idx then return end
          local toIndex
          if before then
            toIndex = from < idx and (idx - 1) or idx
          else
            toIndex = from < idx and idx or (idx + 1)
          end
          applyMove(from, toIndex)
        end or nil,
        ondragend = not readOnly and function(e)
          e.stopPropagation()
          clearDragClasses()
          dragIndex = nil
        end or nil,
        handle,
        bodyNode,
      }
      rows[idx] = row
    end
    container.replaceChildren(table.unpack(rows))
  end

  currentItems = sortedByRank(currentItems)
  renderRows()
  return widget.htmlBlock(container)
end
```
