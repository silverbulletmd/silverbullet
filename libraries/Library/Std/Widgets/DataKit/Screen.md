---
description: Shared layout measurement, editor placement and view state for data widgets.
---
Shared DOM placement for widgets marked `.sb-data-widget`, horizontal scroll detection, deferred mount callbacks, and session view registry for `widgets.table` and `widgets.board`. Internal implementation of data widgets. Not a public API: it may change without notice.

```space-lua
-- priority: 30
dataKit = dataKit or {}

local function anchorsEnd(cellLeft, editorWidth, visibleRight)
  return cellLeft + editorWidth > visibleRight + 0.5
end

-- Marks a widget (`.sb-data-widget`) wider than its area as scrolling sideways
local function markScrolling(widgetEl)
  if not widgetEl or not widgetEl.isConnected then return end
  local area = widgetEl.closest(".content") or widgetEl.parentElement
  if area and widgetEl.getBoundingClientRect().width > area.clientWidth + 1 then
    widgetEl.classList.add("sb-data-scrolls")
  else
    widgetEl.classList.remove("sb-data-scrolls")
  end
end

local function placeEditor(box, cell)
  local widgetEl = cell.closest(".sb-data-widget")
  if not widgetEl then return end
  markScrolling(widgetEl)
  local area = widgetEl.closest(".content") or widgetEl.parentElement or widgetEl
  box.classList.remove("sb-data-editor-end")
  pcall(function() cell.scrollIntoView({ block = "nearest", inline = "nearest" }) end)
  local right = math.min(area.getBoundingClientRect().right, widgetEl.getBoundingClientRect().right)
  local wide = anchorsEnd(cell.getBoundingClientRect().left,
    box.getBoundingClientRect().width, right)
  if wide then box.classList.add("sb-data-editor-end") end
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

local function currentPage()
  local ok, name = pcall(function() return editor.getCurrentPage() end)
  if ok and type(name) == "string" then return name end
  return ""
end

local function storeKey(key) return "dataWidgetView\n" .. key end

-- The view state kept under `key` for the session, made by `fresh()` the
-- first time; `roots` lists the widgets on screen showing it, `root` first.
-- Its `kept` fields (names) also outlive a reload: they come from this
-- device's client store when the view is made, and `keep(view)` saves them
local function claimView(key, root, fresh, kept)
  local view = dataKit.screen.views[key]
  if not view then
    view = fresh()
    view.roots = {}
    if kept then
      view.kept = { key = storeKey(key), fields = kept }
      local ok, saved = pcall(clientStore.get, view.kept.key)
      if ok and type(saved) == "table" then
        for _, field in ipairs(kept) do
          if saved[field] ~= nil then view[field] = saved[field] end
        end
      end
    end
    dataKit.screen.views[key] = view
  end
  local shown = { root }
  for _, el in ipairs(view.roots) do
    if el.isConnected then shown[#shown + 1] = el end
  end
  view.roots = shown
  return view
end

-- Saves `view`'s kept fields on this device, for after a reload
local function keep(view)
  if not view.kept then return end
  local saved = {}
  for _, field in ipairs(view.kept.fields) do saved[field] = view[field] end
  -- A store that can't save leaves the view as it is, kept for the session
  pcall(clientStore.set, view.kept.key, saved)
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

-- Makes `parent`'s children exactly `desired`, in order, moving the nodes
-- that stay instead of re-creating them (so focus and open editors survive)
local function reconcile(parent, desired)
  local keep = {}
  for _, node in ipairs(desired) do keep[node] = true end
  local i = 0
  while i < parent.children.length do
    local child = parent.children.item(i)
    if keep[child] then i = i + 1 else child.remove() end
  end
  for idx, node in ipairs(desired) do
    local current = parent.children.item(idx - 1)
    if current ~= node then parent.insertBefore(node, current) end
  end
end

local function pager(view, limit, keyOf)
  view.shown = view.shown or {}
  view.pinned = view.pinned or {}
  local p = {}
  local function cap(group) return math.max(view.shown[group] or limit, limit) end
  function p.more(group) view.shown[group] = cap(group) + limit end
  function p.all(group) view.shown[group] = math.huge end
  function p.pin(item) view.pinned[keyOf(item)] = true end
  function p.moreLabel(hidden) return "Show " .. tostring(math.min(limit, hidden)) .. " more" end
  function p.window(list, group, passes)
    local max, editing = cap(group), view.editor and view.editor.key
    local shown, passing = {}, 0
    for i = 1, #list do
      local item = list[i]
      if passes == nil or passes(item) then
        passing = passing + 1
        local key = passing > max and keyOf(item)
        if not key or view.pinned[key] or key == editing then
          shown[#shown + 1] = item
        end
      end
    end
    return shown, passing - #shown, passing
  end
  return p
end

local function runAdd(view, onAdd, arg, attribute)
  local ok, result = pcall(onAdd, arg)
  if not ok then
    editor.flashNotification("Failed to add item: " .. tostring(result), "error")
  elseif result ~= nil and attribute ~= nil then
    view.adding = { key = result, attribute = attribute, expires = os.time() + 30 }
  end
end

local function takeAdded(view, items, keyOf)
  local adding = view.adding
  if not adding then return nil end
  if os.time() > adding.expires then
    view.adding = nil
    return nil
  end
  for i = 1, #items do
    if keyOf(items[i]) == adding.key then
      view.editor = { key = adding.key, attribute = adding.attribute }
      view.adding = nil
      return items[i]
    end
  end
  return nil
end

dataKit.screen = {
  pager = pager,
  runAdd = runAdd,
  takeAdded = takeAdded,
  reconcile = reconcile,
  whenShown = whenShown,
  markScrolling = markScrolling,
  placeEditor = placeEditor,
  currentPage = currentPage,
  claimView = claimView,
  keep = keep,
  trackScroll = trackScroll,
  views = {},
}
```
