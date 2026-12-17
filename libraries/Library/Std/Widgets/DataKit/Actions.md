---
description: |
  Shared row and card menus for data widgets: actions, move items and the menu key.
---
Shared menu pieces for `widgets.table` and `widgets.board`: checking `opts.actions`, an action runner that filters by `when`/`requireMode` and runs one action at a time, the Move up / down / to top / to bottom items, and opening a menu from the keyboard. Internal implementation of data widgets. Not a public API: it may change without notice.

```space-lua
-- priority: 30
-- lazy: true
dataKit = dataKit or {}

-- Inside an open cell editor, a form control or a link: these keep their own keys
local EDITING = ".sb-data-editor, input, textarea, select, [contenteditable], a[href], a[data-ref]"

local function validate(actions, prefix)
  if actions == nil then return {} end
  if type(actions) ~= "table" then return nil, prefix .. ": actions must be a list" end
  for _, action in ipairs(actions) do
    if type(action) ~= "table" or type(action.label) ~= "string" or action.label == ""
      or type(action.run) ~= "function" then
      return nil, prefix .. ": each action needs a label and a run function"
    end
    if action.when ~= nil and type(action.when) ~= "function" then
      return nil, prefix .. ": an action's when must be a function"
    end
    if action.requireMode ~= nil and action.requireMode ~= "rw" then
      return nil, prefix .. ': an action\'s requireMode must be "rw"'
    end
    if action.destructive ~= nil and type(action.destructive) ~= "boolean" then
      return nil, prefix .. ": an action's destructive must be true or false"
    end
  end
  return actions
end

local function applicable(actions, opts, obj)
  local writable = not opts.readOnly
  local result = {}
  for _, action in ipairs(actions) do
    if (action.requireMode ~= "rw" or writable)
      and (action.when == nil or action.when(obj)) then
      result[#result + 1] = action
    end
  end
  return result
end

local function withIcon(label, iconName)
  local icon = iconName and widget.icon(iconName)
  if not icon then return nil end
  return function()
    return dom.span { class = "sb-table-action", icon, dom.span { class = "sb-in-option-label", dom.text(label) } }
  end
end

-- Runs one of `actions` at a time (for one row or card): while one runs,
-- the others show as disabled
local function runner(actions, opts)
  local running = false
  local self = {}

  -- The menu items of the actions that apply to `shown` (the item as it is
  -- shown); `item` is what each action's `run` gets. Destructive ones come
  -- last and are marked `destructive`, so a menu can list them after its own
  -- items too
  function self.entries(item, shown)
    local list, last = {}, {}
    for _, action in ipairs(applicable(actions, opts, shown)) do
      local label = action.label
      local into = action.destructive and last or list
      into[#into + 1] = {
        destructive = action.destructive or nil,
        label = label,
        disabled = running or nil,
        reason = running and "Running…" or nil,
        render = withIcon(label, action.icon),
        onSelect = function()
          if running then return end
          running = true
          local ok, err = pcall(action.run, item)
          running = false
          if not ok then
            editor.flashNotification('Action "' .. label .. '" failed: ' .. tostring(err), "error")
          end
        end,
      }
    end
    for _, entry in ipairs(last) do list[#list + 1] = entry end
    return list
  end

  return self
end

-- Move up / down / to top / to bottom for `item` in `list` (as shown);
-- `move(target, before)` puts it before or after `target`. `blocked`, a
-- reason, disables them all
local function moveEntries(list, item, move, blocked)
  local at
  for i, other in ipairs(list) do
    if other == item then at = i end
  end
  local top = blocked or ((at == nil or at == 1) and "Already at the top" or nil)
  local bottom = blocked or ((at == nil or at == #list) and "Already at the bottom" or nil)
  local function entry(label, iconName, target, before, reason)
    return {
      label = label,
      disabled = reason and true or nil,
      reason = reason,
      render = withIcon(label, iconName),
      onSelect = function() move(target, before) end,
    }
  end
  return {
    entry("Move up", "arrow-up", at and list[at - 1], true, top),
    entry("Move down", "arrow-down", at and list[at + 1], false, bottom),
    entry("Move to top", "arrow-up-to-line", list[1], true, top),
    entry("Move to bottom", "arrow-down-to-line", list[#list], false, bottom),
  }
end

-- Opens `menu()` (nil when there is none) on Shift+F10 or the ContextMenu
-- key inside `owner`, unless `paused()` or the key comes from an editor,
-- form control or link
local function openOnMenuKey(owner, menu, paused)
  owner.addEventListener("keydown", function(e)
    if not (e.key == "ContextMenu" or (e.key == "F10" and e.shiftKey)) then return end
    local node = menu()
    if not node or paused() then return end
    local hit = e.target.closest(EDITING)
    if hit and owner.contains(hit) then return end
    e.preventDefault()
    widgets.openMenu(node)
  end)
end

-- A row's or card's ⋯ menu: `widgets.menu` with a span trigger, the handle,
-- labelled `label` (e.g. "Row actions")
local function menu(items, label)
  local node = widgets.menu {
    items = items, title = "Click for actions", trigger = "span", icon = "ellipsis-vertical",
  }
  local handle = node.querySelector(".sb-in-more")
  handle.setAttribute("aria-label", label)
  return node, handle
end

-- Shows a menu handle as a drag grip (`on`) or as a plain ⋯
local function showDraggable(handle, on)
  handle.setAttribute("title", on and "Drag to move, click for actions" or "Click for actions")
  local shown = handle.getAttribute("data-grip") == "true"
  if on == shown then return end
  handle.setAttribute("data-grip", on and "true" or "false")
  local icon = widget.icon(on and "grip-vertical" or "ellipsis-vertical")
  local holder = dom.span { icon or dom.text(on and "⋮⋮" or "⋯") }
  handle.replaceChildren()
  while holder.firstChild do handle.appendChild(holder.firstChild) end
end

-- Focuses a menu handle once it is on screen, unless something else has focus
local function focusWhenShown(handle)
  dataKit.screen.whenShown(handle, function()
    local active = js.window.document.activeElement
    if active == nil or active == js.window.document.body then handle.focus() end
  end)
end

dataKit.actions = {
  menu = menu,
  showDraggable = showDraggable,
  focusWhenShown = focusWhenShown,
  validate = validate,
  applicable = applicable,
  withIcon = withIcon,
  runner = runner,
  moveEntries = moveEntries,
  openOnMenuKey = openOnMenuKey,
}
```
