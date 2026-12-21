---
description: Shared drag-and-drop helpers for data widgets.
---
Shared interactive-target guard, press guard, single-active drop indicator marker, and HTML5 move transfer helper for `widgets.board` and `widgets.calendar`. Internal implementation of data widgets. Not a public API: it may change without notice.

```space-lua
-- priority: 30
-- lazy: true
dataKit = dataKit or {}

local INTERACTIVE = "a[href], a[data-ref], button, input, textarea, select, [contenteditable], .sb-data-editor, .sb-in-select, .sb-in-select-styled, .sb-in-dropdown, .sb-in-menu"

-- Rejects drags originating from interactive controls inside `rootEl`, while
-- ignoring outer `[contenteditable]` ancestors such as the page editor
local function isInteractive(target, rootEl)
  if not target or not rootEl then return false end
  local el = target.closest and target or target.parentElement
  if not el or not el.closest then return false end
  local hit = el.closest(INTERACTIVE)
  return hit ~= nil and rootEl.contains(hit)
end

-- Tracks at most one active drop indicator class without touching unrelated classes
local function newMarker()
  local marked = {}

  -- Numeric loops: ipairs yields in Space Lua, deferring the rest of a drag
  -- handler until after the DOM event has finished dispatching
  local function unmark(el)
    local kept = {}
    for i = 1, #marked do
      if el == nil or marked[i][1] == el then
        marked[i][1].classList.remove(marked[i][2])
      else
        kept[#kept + 1] = marked[i]
      end
    end
    marked = kept
  end

  local function clear()
    unmark(nil)
  end

  local function show(el, cls)
    if not el or not cls or cls == "" then
      clear()
      return
    end
    if #marked == 1 and marked[1][1] == el and marked[1][2] == cls then return end
    clear()
    marked[1] = { el, cls }
    el.classList.add(cls)
  end

  return {
    show = show,
    unmark = unmark,
    clear = clear,
  }
end

local function setMoveTransfer(e, dragImageEl)
  if not e or not e.dataTransfer then return end
  local dt = e.dataTransfer
  dt.effectAllowed = "move"
  if dt.setData then dt.setData("text/plain", "") end
  if dragImageEl and dt.setDragImage then
    dt.setDragImage(dragImageEl, 0, 0)
  end
end

-- Where a press on a draggable card `el` started, to decide whether it may
-- start a drag: anywhere but an interactive control (`isBlocked(target)`), or
-- on `handleEl` (the drag grip that is also the ⋯ menu). Feed it the card's
-- pointerdown/mousedown (`press`), pointerup/mouseup (`release`) and
-- capturing click (`click`); ask `allows(e)` on dragstart and call
-- `started()` once the drag goes ahead
local function pressGuard(handleEl, isBlocked)
  local blocked, fromHandle, handleDrag, draggedHere = false, false, false, false
  local function inHandle(target)
    return handleEl ~= nil and target ~= nil and handleEl.contains(target)
  end
  local self = {}

  function self.press(e)
    fromHandle = inHandle(e.target)
    if fromHandle then
      blocked, draggedHere = false, false
    else
      blocked = isBlocked(e.target)
    end
  end

  function self.release()
    blocked, fromHandle = false, false
  end

  -- The click ending a drag from the handle would open its menu
  function self.click(e)
    if not draggedHere or e.detail == 0 or not inHandle(e.target) then return end
    draggedHere = false
    e.preventDefault()
    e.stopPropagation()
  end

  function self.allows(e)
    local targetInHandle = inHandle(e.target)
    local ok = (fromHandle or not blocked) and (targetInHandle or not isBlocked(e.target))
    handleDrag = fromHandle or targetInHandle
    self.release()
    return ok
  end

  function self.started()
    if handleDrag then draggedHere = true end
  end

  return self
end

dataKit.drag = {
  pressGuard = pressGuard,
  INTERACTIVE = INTERACTIVE,
  isInteractive = isInteractive,
  newMarker = newMarker,
  setMoveTransfer = setMoveTransfer,
}
```
