---
description: The table widget's dealings with the screen: layout and view state kept across re-renders.
---
The table widget's dealings with the screen: whether a table scrolls sideways, where a cell editor overlay hangs, running code once a rebuilt table is on screen, and the view state (sort, filters, edited rows, an open editor and its draft, the scroll position) kept for the session so a live re-render picks it up. Internal implementation of `widgets.table`. Not a public API: it may change without notice.

```space-lua
-- priority: 25
tableKit = tableKit or {}

-- Layout: measuring and placing -----------------------------------------------

local function anchorsEnd(cellLeft, editorWidth, visibleRight)
  return cellLeft + editorWidth > visibleRight + 0.5
end

local function markScrolling(tableEl)
  if not tableEl or not tableEl.isConnected then return end
  local area = tableEl.closest(".content") or tableEl.parentElement
  if area and tableEl.getBoundingClientRect().width > area.clientWidth + 1 then
    tableEl.classList.add("sb-table-scrolls")
  else
    tableEl.classList.remove("sb-table-scrolls")
  end
end

local function placeEditor(box, cell)
  local tableEl = cell.closest(".sb-table")
  if not tableEl then return end
  markScrolling(tableEl)
  local area = tableEl.closest(".content") or tableEl.parentElement or tableEl
  box.classList.remove("sb-table-editor-end")
  pcall(function() cell.scrollIntoView({ block = "nearest", inline = "nearest" }) end)
  local right = math.min(area.getBoundingClientRect().right, tableEl.getBoundingClientRect().right)
  local wide = anchorsEnd(cell.getBoundingClientRect().left,
    box.getBoundingClientRect().width, right)
  if wide then box.classList.add("sb-table-editor-end") end
end

local function whenShown(node, fn)
  local tries = 40
  local function attempt()
    if node.isConnected then return fn() end
    tries = tries - 1
    if tries > 0 then js.window.setTimeout(attempt, 25) end
  end
  if node.isConnected then attempt() else js.window.setTimeout(attempt, 0) end
end

-- Views: view state kept across live re-renders -------------------------------

-- The views by key live in `tableKit.screen.views`, kept for the session;
-- the test harness replaces it to forget them all

local function currentPage()
  local ok, name = pcall(function() return editor.getCurrentPage() end)
  if ok and type(name) == "string" then return name end
  return ""
end

local function viewKey(opts, tag, columns)
  if opts.stateKey ~= nil then return "stateKey\n" .. tostring(opts.stateKey) end
  local parts = { "page", currentPage(), tag or "" }
  for _, column in ipairs(columns) do
    parts[#parts + 1] = tostring(tableKit.data.stateKey(column)) .. "=" .. tostring(column.label or "")
  end
  return table.concat(parts, "\n")
end

local function fresh()
  return { roots = {}, sort = nil, filters = {}, edited = {}, editor = nil }
end

local function claimView(key, root)
  local view = tableKit.screen.views[key]
  if not view then
    view = fresh()
    tableKit.screen.views[key] = view
  end
  local shown = {}
  for _, el in ipairs(view.roots) do
    if el.isConnected then shown[#shown + 1] = el end
  end
  table.insert(shown, 1, root)
  view.roots = shown
  return view
end

local function trackScroll(view, root)
  whenShown(root, function()
    local area = root.closest(".content") or root.parentElement
    if not area then return end
    local target = view.scrollLeft
    local restoring = target ~= nil and target > 0
    local tries = 0
    local function restore()
      if not restoring then return end
      if not root.isConnected then
        restoring = false
        return
      end
      if area.scrollLeft ~= target then area.scrollLeft = target end
      tries = tries + 1
      if math.abs(area.scrollLeft - target) <= 1 or tries >= 20 then
        restoring = false
        view.scrollLeft = area.scrollLeft
        return
      end
      js.window.setTimeout(restore, 50)
    end
    area.addEventListener("scroll", function()
      if restoring then return end
      if root.isConnected and area.contains(root) then view.scrollLeft = area.scrollLeft end
    end)
    markScrolling(root)
    restore()
  end)
end

-- What the other table pages use ----------------------------------------------

tableKit.screen = {
  -- The view state for a table (sort, filters, edited rows, an open editor),
  -- found by `opts.stateKey`, else by the current page, the tag and the
  -- columns. `root` is the new table's element: it counts as one of the
  -- view's copies, and the sideways scroll position is put back on it once
  -- it is on screen. Call it before the cells are built, so that runs before
  -- a reopened editor is placed. (Table.md)
  claim = function(opts, tag, columns, root)
    local view = claimView(viewKey(opts, tag, columns), root)
    trackScroll(view, root)
    return view
  end,
  markScrolling = markScrolling, -- Table.md, Table/Cells
  placeEditor = placeEditor, -- Table/Cells
  whenShown = whenShown, -- Table/Cells, Table/Controls
  views = {},
}
```
