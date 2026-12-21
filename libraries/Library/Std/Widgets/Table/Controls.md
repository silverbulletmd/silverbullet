---
description: |
  Row controls of the table widget: the ⋯ menu, row actions and dragging.
---
The table widget's row controls: each row's leading ⋯ menu (its actions, via [[Library/Std/Widgets/DataKit/Actions]], or the move items of a reorderable table) and dragging rows by that ⋯ to reorder them. Internal implementation of `widgets.table`. Not a public API: it may change without notice.

```space-lua
-- priority: 25
-- lazy: true
tableKit = tableKit or {}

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

local function row(spec)
  local actions, item = spec.actions, spec.item
  local runner = dataKit.actions.runner(actions, spec.opts)
  local cell = dom.div { class = "sb-table-menu-cell", role = "cell" }
  local menu
  local self = { cell = cell }

  local function actionItems()
    local list = runner.entries(item, spec.view(item))
    if #list == 0 then
      list[1] = { label = "No actions for this row", disabled = true }
    end
    return list
  end

  local function moveItems()
    local moves = spec.moves
    return dataKit.actions.moveEntries(moves.visible(), item, function(target, before)
      moves.move(item, target, before)
      if self.handle and self.handle.isConnected then self.handle.focus() end
    end, moves.sorted() and "Turn off sorting to reorder" or nil)
  end

  local hasActions = #actions > 0
  local function items()
    if hasActions then return actionItems() end
    return moveItems()
  end

  function self.refresh()
    local any = spec.moves ~= nil
      or (hasActions and #dataKit.actions.applicable(actions, spec.opts, spec.view(item)) > 0)
    if any and not menu then
      menu, self.handle = dataKit.actions.menu(items, "Row actions")
      cell.replaceChildren(menu)
    elseif not any and menu then
      menu, self.handle = nil, nil
      cell.replaceChildren()
    end
  end
  self.refresh()

  function self.setDraggable(on)
    if self.handle then dataKit.actions.showDraggable(self.handle, on) end
  end

  function self.focusWhenShown()
    if self.handle then dataKit.actions.focusWhenShown(self.handle) end
  end

  function self.attach(rowEl)
    rowEl.classList.add("sb-in-menu-owner")
    dataKit.actions.openOnMenuKey(rowEl, function() return menu end, spec.dragging)
  end
  return self
end

tableKit.controls = {
  row = row,
  drag = dragController,
}
```
