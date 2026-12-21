---
description: The table widget's dealings with the screen, layout and view state kept across re-renders.
---
The table widget's view state: what it holds and the key it is kept under, in the session's views of [[Library/Std/Widgets/DataKit/Screen]]. Internal implementation of `widgets.table`. Not a public API: it may change without notice.

```space-lua
-- priority: 25
-- lazy: true
tableKit = tableKit or {}

local function viewKey(opts, tag, columns)
  local page = dataKit.screen.currentPage()
  if opts.stateKey ~= nil then return "stateKey\n" .. page .. "\n" .. tostring(opts.stateKey) end
  local parts = { "page", page, tag or "" }
  for _, column in ipairs(columns) do
    parts[#parts + 1] = tostring(dataKit.model.stateKey(column)) .. "=" .. tostring(column.label or "")
  end
  return table.concat(parts, "\n")
end

local function fresh()
  return { sort = nil, filters = {}, edited = {}, editor = nil }
end

tableKit.screen = {
  -- The view state for a table (sort, filters, edited rows, an open editor),
  -- found by the current page and `opts.stateKey`, else the tag and the
  -- columns, and kept for the session; the sort and filters are also kept on
  -- this device across reloads. Its scroll position is restored once
  -- it is on screen. Call it before the cells are built, so that runs before
  -- a reopened editor is placed. (Table.md)
  claim = function(opts, tag, columns, root)
    local view = dataKit.screen.claimView(viewKey(opts, tag, columns), root, fresh, { "sort", "filters" })
    dataKit.screen.trackScroll(view, root)
    return view
  end,
}
```
