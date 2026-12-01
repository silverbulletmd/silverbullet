---
description: 2D drag-and-drop controller for cards, lane bodies, and collapsed lane rails in the board widget.
---
2D HTML5 drag-and-drop controller for `widgets.board`: card chrome and handle drag initiation (ignoring interactive descendants), ranked card insertion indicators, expanded lane drops, and collapsed rail drops. Internal implementation of `widgets.board`. Not a public API: it may change without notice.

```space-lua
-- priority: 25
boardKit = boardKit or {}

local INTERACTIVE = "a[href], a[data-ref], button, input, textarea, select, [contenteditable], .sb-data-editor, .sb-in-select, .sb-in-select-styled, .sb-in-dropdown, .sb-in-menu"

local function controller(ctx)
  local cards = {}
  local lanes = {}
  local lanesByKey = {}
  local dragged = nil

  local function clearCardDrop(cardEl)
    cardEl.classList.remove("sb-board-drop-before")
    cardEl.classList.remove("sb-board-drop-after")
  end

  local function clearDropIndicators()
    for i = 1, #cards do
      clearCardDrop(cards[i].cardEl)
    end
    for i = 1, #lanes do
      lanes[i].laneEl.classList.remove("sb-board-lane-drop")
      lanes[i].railEl.classList.remove("sb-board-rail-drop")
    end
  end

  local function clearAll()
    clearDropIndicators()
    for i = 1, #cards do
      cards[i].cardEl.classList.remove("sb-board-dragging")
    end
    dragged = nil
  end

  local function isBefore(cardEl, e)
    local rect = cardEl.getBoundingClientRect()
    return e.clientY < (rect.top + rect.height / 2)
  end

  local function laneForCard(item)
    local key = ctx.laneOf(item)
    if not key then return nil, nil, nil end
    local entry = lanesByKey[key]
    if entry then return entry.col, entry.laneEl, entry.bodyEl end
    return ctx.columnByKey(key), nil, nil
  end

  local function validCardDrop(targetItem)
    if dragged == nil then return false, nil, nil end
    local fromKey = ctx.laneOf(dragged)
    local targetCol, targetLaneEl = laneForCard(targetItem)
    if not targetCol then return false, nil, nil end
    if fromKey == targetCol.key then
      return ctx.ranked == true, targetCol, targetLaneEl
    end
    return ctx.canDropInLane(targetCol) == true, targetCol, targetLaneEl
  end

  local function validBodyDrop(col)
    if dragged == nil or col == nil then return false end
    local fromKey = ctx.laneOf(dragged)
    if fromKey == col.key then return ctx.ranked == true end
    return ctx.canDropInLane(col) == true
  end

  local function validRailDrop(col)
    if dragged == nil or col == nil then return false end
    return ctx.laneOf(dragged) ~= col.key and ctx.canDropInLane(col) == true
  end

  local self = {}

  function self.attachCard(item, cardEl, handleEl, onDraggable)
    table.insert(cards, {
      item = item,
      cardEl = cardEl,
      handleEl = handleEl,
      onDraggable = onDraggable,
    })

    local blocked = false
    local fromHandle = false
    local draggedHere = false

    local function isInsideHandle(target)
      return handleEl ~= nil and target ~= nil and handleEl.contains(target)
    end

    local function notePointerDown(e)
      local target = e.target
      if isInsideHandle(target) then
        fromHandle = true
        blocked = false
        draggedHere = false
      else
        fromHandle = false
        local hit = target and target.closest and target.closest(INTERACTIVE)
        -- Guard against outer [contenteditable] editor ancestors
        blocked = hit ~= nil and cardEl.contains(hit)
      end
    end

    local function clearPress()
      blocked = false
      fromHandle = false
    end

    cardEl.addEventListener("pointerdown", notePointerDown, { capture = true })
    cardEl.addEventListener("mousedown", notePointerDown, { capture = true })
    cardEl.addEventListener("pointerup", clearPress, { capture = true })
    cardEl.addEventListener("mouseup", clearPress, { capture = true })

    cardEl.addEventListener("click", function(e)
      if not draggedHere or e.detail == 0 or not isInsideHandle(e.target) then return end
      draggedHere = false
      e.preventDefault()
      e.stopPropagation()
    end, { capture = true })

    cardEl.addEventListener("dragstart", function(e)
      local target = e.target
      local targetInHandle = isInsideHandle(target)
      local targetHit = target and target.closest and target.closest(INTERACTIVE)
      local targetBlocked = targetHit ~= nil and cardEl.contains(targetHit) and not targetInHandle
      local pressBlocked = blocked and not fromHandle
      local startedInHandle = fromHandle or targetInHandle
      clearPress()

      if not ctx.enabled() or not ctx.canMoveCard(item) or pressBlocked or targetBlocked then
        e.preventDefault()
        return
      end

      e.stopPropagation()
      dragged = item
      if startedInHandle then draggedHere = true end
      cardEl.classList.add("sb-board-dragging")
      if e.dataTransfer then
        e.dataTransfer.effectAllowed = "move"
        if e.dataTransfer.setData then e.dataTransfer.setData("text/plain", "") end
        if e.dataTransfer.setDragImage then e.dataTransfer.setDragImage(cardEl, 0, 0) end
      end
    end)

    cardEl.addEventListener("dragover", function(e)
      if dragged == nil then return end
      local valid, _, targetLaneEl = validCardDrop(item)
      if not valid then
        clearDropIndicators()
        return
      end
      e.preventDefault()
      e.stopPropagation()
      if e.dataTransfer then e.dataTransfer.dropEffect = "move" end
      clearDropIndicators()
      if dragged == item then return end
      if ctx.ranked then
        local before = isBefore(cardEl, e)
        cardEl.classList.toggle("sb-board-drop-before", before)
        cardEl.classList.toggle("sb-board-drop-after", not before)
      elseif targetLaneEl then
        targetLaneEl.classList.add("sb-board-lane-drop")
      end
    end)

    cardEl.addEventListener("dragleave", function(e)
      if e.relatedTarget and cardEl.contains(e.relatedTarget) then return end
      clearCardDrop(cardEl)
      if not ctx.ranked then
        local _, targetLaneEl, targetBodyEl = laneForCard(item)
        if targetLaneEl and targetBodyEl and (not e.relatedTarget or not targetBodyEl.contains(e.relatedTarget)) then
          targetLaneEl.classList.remove("sb-board-lane-drop")
        end
      end
    end)

    cardEl.addEventListener("drop", function(e)
      if dragged == nil then return end
      local valid, targetCol = validCardDrop(item)
      if not valid then return end
      e.preventDefault()
      e.stopPropagation()
      local from = dragged
      local before = cardEl.classList.contains("sb-board-drop-before")
      if not before and not cardEl.classList.contains("sb-board-drop-after") then
        before = isBefore(cardEl, e)
      end
      clearAll()
      if from == item then return end
      if ctx.ranked then
        ctx.onDrop(from, targetCol, { mode = before and "before" or "after", targetItem = item })
      else
        ctx.onDrop(from, targetCol, { mode = "append" })
      end
    end)

    cardEl.addEventListener("dragend", function(e)
      e.stopPropagation()
      clearAll()
    end)
  end

  function self.attachLane(col, laneEl, bodyEl, railEl)
    local entry = { col = col, laneEl = laneEl, bodyEl = bodyEl, railEl = railEl }
    table.insert(lanes, entry)
    lanesByKey[col.key] = entry

    bodyEl.addEventListener("dragover", function(e)
      if dragged == nil then return end
      if not validBodyDrop(col) then
        clearDropIndicators()
        return
      end
      e.preventDefault()
      e.stopPropagation()
      if e.dataTransfer then e.dataTransfer.dropEffect = "move" end
      clearDropIndicators()
      laneEl.classList.add("sb-board-lane-drop")
    end)

    bodyEl.addEventListener("dragleave", function(e)
      if not e.relatedTarget or not bodyEl.contains(e.relatedTarget) then
        laneEl.classList.remove("sb-board-lane-drop")
      end
    end)

    bodyEl.addEventListener("drop", function(e)
      if dragged == nil then return end
      if not validBodyDrop(col) then return end
      e.preventDefault()
      e.stopPropagation()
      local from = dragged
      clearAll()
      ctx.onDrop(from, col, { mode = "append" })
    end)

    railEl.addEventListener("dragover", function(e)
      if dragged == nil then return end
      if not validRailDrop(col) then
        clearDropIndicators()
        return
      end
      e.preventDefault()
      e.stopPropagation()
      if e.dataTransfer then e.dataTransfer.dropEffect = "move" end
      clearDropIndicators()
      railEl.classList.add("sb-board-rail-drop")
    end)

    railEl.addEventListener("dragleave", function(e)
      if not e.relatedTarget or not railEl.contains(e.relatedTarget) then
        railEl.classList.remove("sb-board-rail-drop")
      end
    end)

    railEl.addEventListener("drop", function(e)
      if dragged == nil then return end
      if not validRailDrop(col) then return end
      e.preventDefault()
      e.stopPropagation()
      local from = dragged
      clearAll()
      ctx.onDrop(from, col, { mode = "prepend" })
    end)
  end

  function self.dragging()
    return dragged ~= nil
  end

  function self.refresh()
    local enabled = ctx.enabled()
    for i = 1, #cards do
      local entry = cards[i]
      local canDrag = enabled and (ctx.canMoveCard(entry.item) == true)
      if canDrag then
        entry.cardEl.setAttribute("draggable", "true")
      else
        entry.cardEl.removeAttribute("draggable")
      end
      if entry.onDraggable then entry.onDraggable(canDrag) end
    end
  end

  return self
end

boardKit.drag = {
  controller = controller,
}
```