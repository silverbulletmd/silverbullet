---
description: Row controls of the table widget: the ⋯ menu, row actions and dragging.
---
The table widget's row controls: checking `opts.actions`, each row's leading ⋯ menu (its actions, or the move items of a reorderable table) and dragging rows by that ⋯ to reorder them. Internal implementation of `widgets.table`. Not a public API: it may change without notice.

```space-lua
-- priority: 25
tableKit = tableKit or {}

-- Drag: reordering rows by their handle ---------------------------------------

local function dragController(ctx)
  local attached = {}
  local dragged = nil

  local function clearDrop(row)
    row.classList.remove("sb-table-drop-before")
    row.classList.remove("sb-table-drop-after")
  end
  local function clearAll()
    for _, entry in ipairs(attached) do
      clearDrop(entry.row)
      entry.row.classList.remove("sb-table-dragging")
    end
    dragged = nil
  end
  local function isBefore(row, e)
    local rect = row.getBoundingClientRect()
    return e.clientY < (rect.top + rect.height / 2)
  end

  local controller = {}

  function controller.attach(item, row, handle, onDraggable)
    table.insert(attached, { item = item, row = row, handle = handle, onDraggable = onDraggable })
    local draggedHere = false
    row.addEventListener("mousedown", function(e)
      if handle.contains(e.target) then draggedHere = false end
    end, { capture = true })
    row.addEventListener("click", function(e)
      if not draggedHere or e.detail == 0 or not handle.contains(e.target) then return end
      draggedHere = false
      e.preventDefault()
      e.stopPropagation()
    end, { capture = true })
    handle.addEventListener("dragstart", function(e)
      if not ctx.enabled() then
        e.preventDefault()
        return
      end
      e.stopPropagation()
      dragged = item
      draggedHere = true
      row.classList.add("sb-table-dragging")
      if e.dataTransfer then
        e.dataTransfer.effectAllowed = "move"
        pcall(function() e.dataTransfer.setData("text/plain", "") end)
        pcall(function() e.dataTransfer.setDragImage(row, 0, 0) end)
      end
    end)
    row.addEventListener("dragover", function(e)
      if dragged == nil then return end
      e.preventDefault()
      e.stopPropagation()
      if e.dataTransfer then e.dataTransfer.dropEffect = "move" end
      if dragged == item then
        clearDrop(row)
        return
      end
      local before = isBefore(row, e)
      row.classList.toggle("sb-table-drop-before", before)
      row.classList.toggle("sb-table-drop-after", not before)
    end)
    row.addEventListener("dragleave", function() clearDrop(row) end)
    row.addEventListener("drop", function(e)
      if dragged == nil then return end
      e.preventDefault()
      e.stopPropagation()
      local from = dragged
      local before = row.classList.contains("sb-table-drop-before")
      if not before and not row.classList.contains("sb-table-drop-after") then
        before = isBefore(row, e)
      end
      clearAll()
      if from ~= item then ctx.onDrop(from, item, before) end
    end)
    row.addEventListener("dragend", function(e)
      e.stopPropagation()
      clearAll()
    end)
  end

  function controller.dragging() return dragged ~= nil end

  function controller.refresh()
    local enabled = ctx.enabled()
    for _, entry in ipairs(attached) do
      local handle = entry.handle
      if enabled then
        handle.setAttribute("draggable", "true")
      else
        handle.removeAttribute("draggable")
      end
      if entry.onDraggable then entry.onDraggable(enabled) end
    end
  end

  return controller
end

-- Actions: a row's ⋯ menu -----------------------------------------------------

local function validate(actions)
  if actions == nil then return {} end
  if type(actions) ~= "table" then return nil, "widgets.table: actions must be a list" end
  for _, action in ipairs(actions) do
    if type(action) ~= "table" or type(action.label) ~= "string" or action.label == ""
      or type(action.run) ~= "function" then
      return nil, "widgets.table: each action needs a label and a run function"
    end
    if action.when ~= nil and type(action.when) ~= "function" then
      return nil, "widgets.table: an action's when must be a function"
    end
    if action.requireMode ~= nil and action.requireMode ~= "rw" then
      return nil, 'widgets.table: an action\'s requireMode must be "rw"'
    end
  end
  return actions
end

-- Inside an open cell editor or a form control: these keep their own keys
local EDITING = ".sb-table-editor, input, textarea, select, [contenteditable], a[href]"

local function applicableActions(actions, opts, obj)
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

local function moveMenuItems(ctx, item)
  local visible = ctx.visible()
  local at
  for i, other in ipairs(visible) do
    if other == item then at = i end
  end
  local sorted = ctx.sorted()
  local function entry(label, iconName, target, before, blocked)
    local reason = sorted and "Turn off sorting to reorder" or blocked
    return {
      label = label,
      disabled = reason and true or nil,
      reason = reason,
      render = withIcon(label, iconName),
      onSelect = function() ctx.move(item, target, before) end,
    }
  end
  local top = (at == nil or at == 1) and "Already at the top" or nil
  local bottom = (at == nil or at == #visible) and "Already at the bottom" or nil
  return {
    entry("Move up", "arrow-up", at and visible[at - 1], true, top),
    entry("Move down", "arrow-down", at and visible[at + 1], false, bottom),
    entry("Move to top", "arrow-up-to-line", visible[1], true, top),
    entry("Move to bottom", "arrow-down-to-line", visible[#visible], false, bottom),
  }
end

local function focusWhenShown(handle)
  tableKit.screen.whenShown(handle, function()
    local active = js.window.document.activeElement
    if active == nil or active == js.window.document.body then handle.focus() end
  end)
end

local function row(spec)
  local actions, opts, item = spec.actions, spec.opts, spec.item
  local running = false
  local cell = dom.div { class = "sb-table-menu-cell", role = "cell" }
  local menu
  local self = { cell = cell }

  local function applicable()
    return applicableActions(actions, opts, spec.view(item))
  end

  local function actionItems()
    local list = {}
    for _, action in ipairs(applicable()) do
      local label = action.label
      list[#list + 1] = {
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
    if #list == 0 then
      list[1] = { label = "No actions for this row", disabled = true }
    end
    return list
  end

  local function moveItems()
    local list = moveMenuItems(spec.moves, item)
    for _, entry in ipairs(list) do
      local move = entry.onSelect
      entry.onSelect = function()
        move()
        if self.handle and self.handle.isConnected then self.handle.focus() end
      end
    end
    return list
  end

  local hasActions = #actions > 0
  local function items()
    if hasActions then return actionItems() end
    return moveItems()
  end

  function self.refresh()
    local any = spec.moves ~= nil or (hasActions and #applicable() > 0)
    if any and not menu then
      menu = widgets.menu {
        items = items, title = "Click for actions", trigger = "span", icon = "ellipsis-vertical",
      }
      self.handle = menu.querySelector(".sb-in-more")
      self.handle.setAttribute("aria-label", "Row actions")
      cell.replaceChildren(menu)
    elseif not any and menu then
      menu, self.handle = nil, nil
      cell.replaceChildren()
    end
  end
  self.refresh()

  local shownDraggable = false
  function self.setDraggable(on)
    if not self.handle then return end
    self.handle.setAttribute("title", on and "Drag to move, click for actions" or "Click for actions")
    if on == shownDraggable then return end
    shownDraggable = on
    local icon = widget.icon(on and "grip-vertical" or "ellipsis-vertical")
    local holder = dom.span { icon or dom.text(on and "⋮⋮" or "⋯") }
    self.handle.replaceChildren()
    while holder.firstChild do self.handle.appendChild(holder.firstChild) end
  end

  function self.focusWhenShown()
    if self.handle then focusWhenShown(self.handle) end
  end

  function self.attach(row)
    row.classList.add("sb-in-menu-owner")
    row.addEventListener("keydown", function(e)
      if not menu or spec.dragging() then return end
      if not (e.key == "ContextMenu" or (e.key == "F10" and e.shiftKey)) then return end
      local hit = e.target.closest(EDITING)
      if hit and row.contains(hit) then return end
      e.preventDefault()
      widgets.openMenu(menu)
    end)
  end
  return self
end

-- What Table.md uses -----------------------------------------------------------

tableKit.controls = {
  validate = validate,
  row = row,
  drag = dragController,
}
```
