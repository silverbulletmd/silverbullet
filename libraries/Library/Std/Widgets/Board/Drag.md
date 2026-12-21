---
description: 2D drag-and-drop controller for cards, lane bodies, and collapsed lane rails in the board widget.
---
2D HTML5 drag-and-drop controller for `widgets.board`: card chrome and handle drag initiation (ignoring interactive descendants), ranked card insertion indicators, expanded lane drops, and collapsed rail drops. Internal implementation of `widgets.board`. Not a public API: it may change without notice.

```space-lua
-- priority: 25
-- lazy: true
boardKit = boardKit or {}

local dragKit = dataKit.drag

local function controller(ctx)
  local cards = {}
  local lanes = {}
  local lanesByKey = {}
  local dragged = nil
  local draggedEl = nil
  -- dragover fires many times a second: the marker keeps clearing an
  -- indicator from walking every card
  local marker = dragKit.newMarker()
  local unmark, show, clearDropIndicators = marker.unmark, marker.show, marker.clear

  local function clearAll()
    clearDropIndicators()
    if draggedEl then draggedEl.classList.remove("sb-board-dragging") end
    draggedEl = nil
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

    local guard = dragKit.pressGuard(handleEl, function(target)
      return dragKit.isInteractive(target, cardEl)
    end)
    cardEl.addEventListener("pointerdown", guard.press, { capture = true })
    cardEl.addEventListener("mousedown", guard.press, { capture = true })
    cardEl.addEventListener("pointerup", guard.release, { capture = true })
    cardEl.addEventListener("mouseup", guard.release, { capture = true })
    cardEl.addEventListener("click", guard.click, { capture = true })

    cardEl.addEventListener("dragstart", function(e)
      local allowed = guard.allows(e)
      if not ctx.enabled() or not ctx.canMoveCard(item) or not allowed then
        e.preventDefault()
        return
      end

      e.stopPropagation()
      dragged = item
      draggedEl = cardEl
      guard.started()
      cardEl.classList.add("sb-board-dragging")
      dragKit.setMoveTransfer(e, cardEl)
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
      if dragged == item then
        clearDropIndicators()
      elseif ctx.ranked then
        show(cardEl, isBefore(cardEl, e) and "sb-board-drop-before" or "sb-board-drop-after")
      elseif targetLaneEl then
        show(targetLaneEl, "sb-board-lane-drop")
      else
        clearDropIndicators()
      end
    end)

    cardEl.addEventListener("dragleave", function(e)
      if e.relatedTarget and cardEl.contains(e.relatedTarget) then return end
      unmark(cardEl)
      if not ctx.ranked then
        local _, targetLaneEl, targetBodyEl = laneForCard(item)
        if targetLaneEl and targetBodyEl and (not e.relatedTarget or not targetBodyEl.contains(e.relatedTarget)) then
          unmark(targetLaneEl)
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
      show(laneEl, "sb-board-lane-drop")
    end)

    bodyEl.addEventListener("dragleave", function(e)
      if not e.relatedTarget or not bodyEl.contains(e.relatedTarget) then
        unmark(laneEl)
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
      show(railEl, "sb-board-rail-drop")
    end)

    railEl.addEventListener("dragleave", function(e)
      if not e.relatedTarget or not railEl.contains(e.relatedTarget) then
        unmark(railEl)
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