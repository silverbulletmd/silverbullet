---
description: HTML5 drag-to-reschedule and pointer duration-resize controller for the calendar widget.
---
HTML5 drag-and-drop reschedule controller (Month day cells, Week all-day strip, Week hourly slot columns, and Undated tray) and rAF-coalesced Week vertical duration resize controller for `widgets.calendar`, built on [[Library/Std/Widgets/DataKit/Drag]], [[Library/Std/Widgets/DataKit/Overlay]], [[Library/Std/Widgets/Calendar/Plans]], and [[Library/Std/Widgets/Calendar/Grid]]. Internal implementation of `widgets.calendar`. Not a public API: it may change without notice.

```space-lua
-- priority: 25
-- lazy: true
calendarKit = calendarKit or {}

local dragKit = dataKit.drag

-- A `commit(item, changes)` for the controller and the views: shows
-- `changes` at once through `overlay`, saves them, and reports a failure.
-- `changed` runs after showing and after taking back
local function committer(overlay, changed)
  return function(item, changes)
    if not changes or #changes == 0 then return true end
    local ok, err = overlay.commit({ { item = item, changes = changes } }, changed)
    if not ok and err ~= nil then
      editor.flashNotification("Failed to update event: " .. tostring(err), "error")
    end
    return ok, err
  end
end

-- `ctx` is `{ commit(item, changes), enabled()? }`
local function controller(ctx)
  local marker = dragKit.newMarker()
  local dragged = nil
  local resizing = false
  local justResized = false
  local draggables = {}
  local dropShadowEl = nil
  local dropShadowTimeEl = nil
  local dropShadowTitleEl = nil

  local function hideShadow()
    if dropShadowEl and dropShadowEl.remove then
      dropShadowEl.remove()
    end
  end

  local function formatMinOfDay(mins)
    local total = math.max(0, math.min(1440, math.floor(mins or 0)))
    return string.format("%02d:%02d", math.floor(total / 60), total % 60)
  end

  -- Built with createElement instead of dom.div because dom.* uses pairs(),
  -- which yields in Space Lua and would defer shadow creation past dragover.
  local function ensureShadow()
    if dropShadowEl then return dropShadowEl end
    local doc = js.window.document
    dropShadowTimeEl = doc.createElement("div")
    dropShadowTimeEl.className = "sb-cal-drop-shadow-time"
    dropShadowTitleEl = doc.createElement("div")
    dropShadowTitleEl.className = "sb-cal-drop-shadow-title"
    dropShadowEl = doc.createElement("div")
    dropShadowEl.className = "sb-cal-drop-shadow"
    dropShadowEl.setAttribute("aria-hidden", "true")
    dropShadowEl.appendChild(dropShadowTimeEl)
    dropShadowEl.appendChild(dropShadowTitleEl)
    return dropShadowEl
  end

  local function showWeekShadow(colEl, d, snappedMin, durMin, topPx, heightPx)
    local shadow = ensureShadow()
    shadow.className = "sb-cal-drop-shadow" .. (d.toneClass and (" " .. d.toneClass) or "")
    if d.eventColor and shadow.style.setProperty then
      shadow.style.setProperty("--sb-cal-event-color", d.eventColor)
    elseif shadow.style.removeProperty then
      shadow.style.removeProperty("--sb-cal-event-color")
    end
    shadow.style.top = tostring(math.floor(topPx + 0.5)) .. "px"
    shadow.style.height = tostring(math.floor(heightPx + 0.5)) .. "px"
    dropShadowTimeEl.textContent = formatMinOfDay(snappedMin)
      .. " – "
      .. formatMinOfDay(math.min(1440, snappedMin + durMin))
    dropShadowTitleEl.textContent = d.title or ""
    if shadow.parentElement ~= colEl then
      colEl.appendChild(shadow)
    end
  end

  local function showCreateShadow(colEl, startMin, endMin, minMin, pxPerHour)
    local shadow = ensureShadow()
    shadow.className = "sb-cal-drop-shadow sb-cal-create-shadow"
    if shadow.style.removeProperty then
      shadow.style.removeProperty("--sb-cal-event-color")
    end
    shadow.style.top = tostring(math.floor(((startMin - minMin) / 60) * pxPerHour + 0.5)) .. "px"
    shadow.style.height = tostring(math.max(18, math.floor(((endMin - startMin) / 60) * pxPerHour + 0.5))) .. "px"
    dropShadowTimeEl.textContent = formatMinOfDay(startMin) .. " – " .. formatMinOfDay(endMin)
    dropShadowTitleEl.textContent = "New event"
    if shadow.parentElement ~= colEl then
      colEl.appendChild(shadow)
    end
  end

  local function isEnabled()
    return not ctx.enabled or ctx.enabled() == true
  end

  local function canDragEntry(entry)
    return entry ~= nil and entry.startEditable == true and entry.startAttr ~= nil
  end

  local function clearDrag()
    marker.clear()
    hideShadow()
    if dragged and dragged.el then
      dragged.el.classList.remove("sb-cal-dragging")
    end
    dragged = nil
  end

  -- Resize handles and open menus keep their own presses; the title link
  -- (draggable="false") drags its card
  local function isBlockedTarget(target, rootEl)
    if target and not target.closest and target.parentElement then
      target = target.parentElement
    end
    if target and target.closest then
      local handle = target.closest(".sb-cal-resize-handle, .sb-cal-hresize-handle")
      if handle and rootEl.contains(handle) then return true end
      local menuRoot = target.closest(".sb-in-menu-root")
      if menuRoot and rootEl.contains(menuRoot) then return true end
      local link = target.closest("a[data-ref]")
      if link and rootEl.contains(link) and link.getAttribute("draggable") == "false" then
        return false
      end
    end
    return dragKit.isInteractive(target, rootEl)
  end

  local function attachDraggable(entry, el, handleEl, onDraggable)
    if not el then return end
    local allowed = canDragEntry(entry)
    local allowWeekAllDay = allowed and (entry.startParsed == nil or entry.isAllDay
      or calendarKit.plans.planWeekAllDayDrop(entry, entry.startDay) ~= nil)
    draggables[#draggables + 1] = {
      entry = entry,
      el = el,
      handleEl = handleEl,
      onDraggable = onDraggable,
      allowWeekAllDay = allowWeekAllDay,
      wasConnected = el.isConnected == true,
    }
    local canDragNow = isEnabled() and allowed
    if canDragNow then
      el.setAttribute("draggable", "true")
    else
      el.removeAttribute("draggable")
    end
    if onDraggable then
      onDraggable(canDragNow)
    end

    local guard = dragKit.pressGuard(handleEl, function(target)
      return isBlockedTarget(target, el)
    end)
    el.addEventListener("pointerdown", guard.press, { capture = true })
    el.addEventListener("mousedown", guard.press, { capture = true })
    el.addEventListener("pointerup", guard.release, { capture = true })
    el.addEventListener("mouseup", guard.release, { capture = true })

    el.addEventListener("click", guard.click, { capture = true })

    el.addEventListener("dragstart", function(e)
      local pressAllowed = guard.allows(e)
      if resizing or not isEnabled() or not allowed or not pressAllowed then
        e.preventDefault()
        return
      end
      e.stopPropagation()
      guard.started()
      local grabOffsetY = 0
      if entry.startParsed ~= nil and not entry.isAllDay then
        local rect = el.getBoundingClientRect and el.getBoundingClientRect() or nil
        if rect and rect.height and rect.height > 0 and e.clientY and e.clientY > 0 then
          grabOffsetY = math.max(0, math.min(rect.height, e.clientY - rect.top))
        end
      end
      local title = el.getAttribute("aria-label") or ""
      if title == "" and el.querySelector then
        local tEl = el.querySelector(".sb-cal-pill-title")
        if tEl and tEl.textContent then title = tEl.textContent end
      end
      local toneClass = nil
      if el.classList then
        for i = 0, el.classList.length - 1 do
          local cls = el.classList.item(i)
          if cls and cls:sub(1, 13) == "sb-data-tone-" then
            toneClass = cls
            break
          end
        end
      end
      local eventColor = nil
      if el.style and el.style.getPropertyValue then
        local val = el.style.getPropertyValue("--sb-cal-event-color")
        if val and val ~= "" then eventColor = val end
      end
      dragged = {
        entry = entry,
        el = el,
        allowed = allowed,
        allowWeekAllDay = allowWeekAllDay,
        grabOffsetY = grabOffsetY,
        title = title,
        toneClass = toneClass,
        eventColor = eventColor,
      }
      el.classList.add("sb-cal-dragging")
      dragKit.setMoveTransfer(e, el)
    end)

    el.addEventListener("dragend", function(e)
      e.stopPropagation()
      clearDrag()
    end)
  end

  local function attachDropTarget(el, dropClass, canDrop, computeChanges, onOver, onLeave)
    if not el then return end

    el.addEventListener("dragover", function(e)
      if dragged == nil or not isEnabled() or not canDrop(dragged, e) then
        marker.clear()
        hideShadow()
        return
      end
      e.preventDefault()
      e.stopPropagation()
      if e.dataTransfer then e.dataTransfer.dropEffect = "move" end
      marker.show(el, dropClass)
      if onOver then
        onOver(dragged, e)
      else
        hideShadow()
      end
    end)

    el.addEventListener("dragleave", function(e)
      if not e.relatedTarget or not el.contains(e.relatedTarget) then
        marker.unmark(el)
        if onLeave then onLeave(el) end
      end
    end)

    el.addEventListener("drop", function(e)
      if dragged == nil or not isEnabled() or not canDrop(dragged, e) then return end
      e.preventDefault()
      e.stopPropagation()
      local current = dragged
      clearDrag()
      local changes = computeChanges(current, e)
      if changes and #changes > 0 then
        ctx.commit(current.entry.item, changes)
      end
    end)
  end

  local self = {}

  self.attachEvent = attachDraggable

  function self.attachMonthDay(dayYmd, cellEl)
    attachDropTarget(cellEl, "sb-cal-drop-target", function(d)
      return d.allowed and dayYmd ~= d.entry.startDay
    end, function(d)
      if d.entry.startParsed == nil then
        return calendarKit.plans.planUndatedDayDrop(d.entry, dayYmd)
      end
      return calendarKit.plans.planMonthDrop(d.entry, dayYmd)
    end)
  end

  function self.attachWeekAllDay(dayYmd, cellEl)
    attachDropTarget(cellEl, "sb-cal-drop-target", function(d)
      if not d.allowed or not d.allowWeekAllDay then return false end
      return not d.entry.isAllDay or dayYmd ~= d.entry.startDay
    end, function(d)
      if d.entry.startParsed == nil then
        return calendarKit.plans.planUndatedDayDrop(d.entry, dayYmd)
      end
      local changes = calendarKit.plans.planWeekAllDayDrop(d.entry, dayYmd)
      return changes
    end)
  end

  local function weekDropMetrics(d, colEl, e, startHour, hourHeight)
    local rect = colEl.getBoundingClientRect and colEl.getBoundingClientRect() or nil
    local pxPerHour = (hourHeight and hourHeight > 0) and hourHeight or 48
    local grabY = (d and d.grabOffsetY) or 0
    local relY = math.max(0, (e.clientY or 0) - (rect and rect.top or 0) - grabY)
    local rawMinutes = (startHour or 0) * 60 + (relY / pxPerHour) * 60
    local snappedMin = math.max(0, math.min(24 * 60 - 30, calendarKit.plans.snap30(rawMinutes)))
    local durMin = 60
    if d and d.entry and not d.entry.isAllDay then
      if d.entry.startMin ~= nil and d.entry.endMin ~= nil then
        durMin = math.max(30, d.entry.endMin - d.entry.startMin)
      elseif d.entry.endParsed and d.entry.startParsed and d.entry.endParsed.epoch > d.entry.startParsed.epoch then
        durMin = math.max(30, math.floor((d.entry.endParsed.epoch - d.entry.startParsed.epoch) / 60 + 0.5))
      end
    end
    local startMinBound = (startHour or 0) * 60
    local topPx = math.max(0, ((snappedMin - startMinBound) / 60) * pxPerHour)
    local heightPx = math.max(pxPerHour * 0.5, (durMin / 60) * pxPerHour)
    local colHeightPx = (rect and rect.height and rect.height > 0) and rect.height
      or tonumber((colEl.style and colEl.style.height or ""):match("^([%d%.]+)px$"))
    if colHeightPx and colHeightPx > 0 then
      local minSlice = math.min(colHeightPx, pxPerHour * 0.5)
      topPx = math.min(math.max(0, colHeightPx - minSlice), topPx)
      heightPx = math.min(heightPx, math.max(minSlice, colHeightPx - topPx))
    end
    return rawMinutes, snappedMin, durMin, topPx, heightPx
  end

  function self.attachWeekSlotColumn(dayYmd, colEl, startHour, hourHeight)
    attachDropTarget(colEl, "sb-cal-slot-drop", function(d)
      return d.allowed == true
    end, function(d, e)
      local rawMinutes = weekDropMetrics(d, colEl, e, startHour, hourHeight)
      return calendarKit.plans.planWeekSlotDrop(d.entry, dayYmd, rawMinutes)
    end, function(d, e)
      local _, snappedMin, durMin, topPx, heightPx = weekDropMetrics(d, colEl, e, startHour, hourHeight)
      showWeekShadow(colEl, d, snappedMin, durMin, topPx, heightPx)
    end, function(leftEl)
      if dropShadowEl and dropShadowEl.parentElement == leftEl then
        hideShadow()
      end
    end)
  end

  function self.attachWeekCreate(dayYmd, colEl, startHour, endHour, hourHeight, onAdd)
    if not colEl or type(onAdd) ~= "function" then return end
    local pxPerHour = (hourHeight and hourHeight > 0) and hourHeight or 48
    local minMin = (startHour or 8) * 60
    local maxMin = (endHour or 18) * 60
    local justCreated = false

    colEl.addEventListener("click", function(e)
      if not justCreated then return end
      justCreated = false
      e.preventDefault()
      e.stopPropagation()
      if e.stopImmediatePropagation then e.stopImmediatePropagation() end
    end, { capture = true })

    colEl.addEventListener("pointerdown", function(e)
      if resizing or dragged ~= nil or not isEnabled() then return end
      if e.button ~= nil and e.button ~= 0 then return end
      local t = (e.target and not e.target.closest) and e.target.parentElement or e.target
      if t and t.closest and t.closest(".sb-cal-time-block, .sb-cal-card, a, button") then
        return
      end

      local startRect = colEl.getBoundingClientRect and colEl.getBoundingClientRect() or nil
      local relStartY = (e.clientY or 0) - (startRect and startRect.top or 0)
      local anchorMin = math.max(
        minMin,
        math.min(maxMin - 30, math.floor((minMin + (relStartY / pxPerHour) * 60) / 30) * 30)
      )
      local slotEl = t and t.closest and t.closest(".sb-cal-hour-slot")
      local clickedHour = tonumber(slotEl and slotEl.getAttribute("data-hour"))
        or math.max(startHour or 8, math.min((endHour or 18) - 1, math.floor(anchorMin / 60)))

      local function rangeForClientY(clientY)
        local rect = (colEl.getBoundingClientRect and colEl.getBoundingClientRect()) or startRect
        local relY = (clientY or 0) - (rect and rect.top or 0)
        local curSnapped = math.max(
          minMin,
          math.min(maxMin, calendarKit.plans.snap30(minMin + (relY / pxPerHour) * 60))
        )
        if curSnapped < anchorMin then
          return curSnapped, math.max(curSnapped + 30, anchorMin)
        end
        return anchorMin, math.max(anchorMin + 30, curSnapped)
      end

      local didDrag = false
      dom.trackPointer(e, {
        whileConnected = colEl,
        onMove = function(info)
          if not didDrag and math.abs(info.dy or 0) < 4 then return end
          if not didDrag then
            didDrag = true
            resizing = true
            colEl.classList.add("sb-cal-creating")
          end
          local sMin, eMin = rangeForClientY(info.clientY)
          showCreateShadow(colEl, sMin, eMin, minMin, pxPerHour)
        end,
        onEnd = function(info)
          resizing = false
          colEl.classList.remove("sb-cal-creating")
          hideShadow()
          justCreated = true
          js.window.setTimeout(function() justCreated = false end, 0)
          if didDrag or math.abs(info.dy or 0) >= 4 then
            local sMin, eMin = rangeForClientY(info.clientY)
            local sIso, eIso = calendarKit.grid.formatMinuteRange(dayYmd, sMin, eMin)
            if sIso then onAdd(sIso, eIso) end
          else
            local sIso, eIso = calendarKit.grid.formatMinuteRange(dayYmd, clickedHour * 60, (clickedHour + 1) * 60)
            if sIso then onAdd(sIso, eIso) end
          end
        end,
        onCancel = function()
          resizing = false
          colEl.classList.remove("sb-cal-creating")
          hideShadow()
          if didDrag then
            justCreated = true
            js.window.setTimeout(function() justCreated = false end, 0)
          end
        end,
      })
    end)
  end

  function self.attachResizeHandle(entry, blockEl, handleEl, hourHeight, edge)
    edge = edge or "end"
    if not entry or entry.isAllDay then return end
    if not blockEl or not handleEl then return end

    local pxPerHour = (hourHeight and hourHeight > 0) and hourHeight or 48

    blockEl.addEventListener("click", function(e)
      if not justResized then return end
      justResized = false
      e.preventDefault()
      e.stopPropagation()
      if e.stopImmediatePropagation then e.stopImmediatePropagation() end
    end, { capture = true })

    if edge == "start" then
      if not entry.startEditable or not entry.startAttr then return end
      if entry.startSchema and not calendarKit.dates.schemaAllowsDateTime(entry.startSchema) then return end

      local baseStartMin = entry.startMin or 0
      local endBoundMin = (entry.endDay == entry.startDay)
        and (entry.endMin or math.min(1440, baseStartMin + 60))
        or 1440

      handleEl.addEventListener("pointerdown", function(e)
        if resizing or not isEnabled() then return end
        e.stopPropagation()

        local origTopStyle = blockEl.style.top or ""
        local origHeightStyle = blockEl.style.height or ""
        local rect = blockEl.getBoundingClientRect()
        local origTopPx = tonumber(origTopStyle:match("^([%d%.]+)px$")) or 0
        local origHeightPx = tonumber(origHeightStyle:match("^([%d%.]+)px$"))
          or (rect and rect.height and rect.height > 0 and rect.height)
          or (((endBoundMin - baseStartMin) / 60) * pxPerHour)
        local minHeightPx = pxPerHour * 0.5

        resizing = true
        blockEl.classList.add("sb-cal-resizing")

        dom.trackPointer(e, {
          cursor = "ns-resize",
          whileConnected = blockEl,
          onMove = function(info)
            local targetStartMin = calendarKit.plans.resizedStart(entry, baseStartMin + ((info.dy or 0) / pxPerHour) * 60)
            local deltaPx = ((targetStartMin - baseStartMin) / 60) * pxPerHour
            blockEl.style.top = tostring(math.max(0, origTopPx + deltaPx)) .. "px"
            blockEl.style.height = tostring(math.max(minHeightPx, origHeightPx - deltaPx)) .. "px"
          end,
          onEnd = function(info)
            resizing = false
            blockEl.classList.remove("sb-cal-resizing")
            local moved = math.abs(info.dy or 0) >= 2
            if not moved then
              blockEl.style.top = origTopStyle
              blockEl.style.height = origHeightStyle
              return
            end
            justResized = true
            js.window.setTimeout(function() justResized = false end, 0)
            local rawStart = baseStartMin + ((info.dy or 0) / pxPerHour) * 60
            local changes = calendarKit.plans.planResizeStart(entry, rawStart)
            if not changes or #changes == 0 then
              blockEl.style.top = origTopStyle
              blockEl.style.height = origHeightStyle
              return
            end
            local ok = ctx.commit(entry.item, changes)
            if not ok then
              blockEl.style.top = origTopStyle
              blockEl.style.height = origHeightStyle
            end
          end,
          onCancel = function()
            resizing = false
            blockEl.classList.remove("sb-cal-resizing")
            blockEl.style.top = origTopStyle
            blockEl.style.height = origHeightStyle
          end,
        })
      end)
      return
    end

    if not entry.endEditable or not entry.endAttr then return end
    if entry.endSchema and not calendarKit.dates.schemaAllowsDateTime(entry.endSchema) then return end

    local baseDay = entry.endDay or entry.startDay
    local baseEndMin = entry.endMin or math.min(1440, (entry.startMin or 0) + 60)
    local startBaseMin = (baseDay == entry.startDay) and (entry.startMin or 0) or 0
    local minEnd = calendarKit.plans.resizedEnd(entry, 0)

    handleEl.addEventListener("pointerdown", function(e)
      if resizing or not isEnabled() then return end
      e.stopPropagation()

      local origHeightStyle = blockEl.style.height or ""
      local rect = blockEl.getBoundingClientRect()
      local parsedStylePx = tonumber(origHeightStyle:match("^([%d%.]+)px$"))
      local origHeightPx = (rect and rect.height and rect.height > 0) and rect.height
        or parsedStylePx
        or (((baseEndMin - startBaseMin) / 60) * pxPerHour)
      local minHeightPx = ((minEnd - startBaseMin) / 60) * pxPerHour

      resizing = true
      blockEl.classList.add("sb-cal-resizing")

      dom.trackPointer(e, {
        cursor = "ns-resize",
        whileConnected = blockEl,
        onMove = function(info)
          local targetEndMin = calendarKit.plans.resizedEnd(entry, baseEndMin + ((info.dy or 0) / pxPerHour) * 60)
          local appliedDeltaMin = targetEndMin - baseEndMin
          local nextPx = math.max(minHeightPx, origHeightPx + (appliedDeltaMin / 60) * pxPerHour)
          blockEl.style.height = tostring(nextPx) .. "px"
        end,
        onEnd = function(info)
          resizing = false
          blockEl.classList.remove("sb-cal-resizing")
          local moved = math.abs(info.dy or 0) >= 2
          if not moved then
            blockEl.style.height = origHeightStyle
            return
          end
          justResized = true
          js.window.setTimeout(function() justResized = false end, 0)
          local rawEnd = baseEndMin + ((info.dy or 0) / pxPerHour) * 60
          local changes = calendarKit.plans.planResize(entry, rawEnd)
          if not changes or #changes == 0 then
            blockEl.style.height = origHeightStyle
            return
          end
          local ok = ctx.commit(entry.item, changes)
          if not ok then
            blockEl.style.height = origHeightStyle
          end
        end,
        onCancel = function()
          resizing = false
          blockEl.classList.remove("sb-cal-resizing")
          blockEl.style.height = origHeightStyle
        end,
      })
    end)
  end

  function self.attachDaySpanResize(entry, cardEl, handleEl, edge)
    edge = edge or "end"
    if not entry or not entry.startAttr or not entry.endAttr or not cardEl or not handleEl then return end
    if edge == "end" then
      if not entry.endEditable then return end
    elseif edge == "start" then
      if not entry.startEditable then return end
      if entry.endParsed == nil and not entry.endEditable then return end
    else
      return
    end

    cardEl.addEventListener("click", function(e)
      if not justResized then return end
      justResized = false
      e.preventDefault()
      e.stopPropagation()
      if e.stopImmediatePropagation then e.stopImmediatePropagation() end
    end, { capture = true })

    local function collectCells()
      local scope = (cardEl.closest and (cardEl.closest(".sb-cal-month") or cardEl.closest(".sb-cal-week") or cardEl.closest(".sb-calendar")))
        or js.window.document
      local nodes = scope.querySelectorAll(".sb-cal-day[data-date], .sb-cal-week-col-compact[data-date], .sb-cal-week-allday-cell[data-date]")
      local list = {}
      for i = 0, nodes.length - 1 do
        local cell = nodes.item(i)
        local ymd = cell and cell.getAttribute("data-date")
        local rect = cell and cell.getBoundingClientRect and cell.getBoundingClientRect() or nil
        if ymd and rect then
          list[#list + 1] = { el = cell, ymd = ymd, rect = rect }
        end
      end
      return list
    end

    local function dayAtPoint(cells, x, y)
      local bestYmd, bestDist
      for i = 1, #cells do
        local c = cells[i]
        local r = c.rect
        if x >= r.left and x <= r.right and y >= r.top and y <= r.bottom then
          return c.ymd
        end
        local dy = 0
        if y < r.top then dy = r.top - y
        elseif y > r.bottom then dy = y - r.bottom end
        local dx = 0
        if x < r.left then dx = r.left - x
        elseif x > r.right then dx = x - r.right end
        local dist = dy * 10 + dx
        if bestDist == nil or dist < bestDist then
          bestDist = dist
          bestYmd = c.ymd
        end
      end
      return bestYmd
    end

    local previewed = {}
    local function clearPreview()
      for i = 1, #previewed do
        previewed[i].classList.remove("sb-cal-resize-preview")
      end
      previewed = {}
    end

    local function markPreview(cells, startYmd, endYmd)
      clearPreview()
      for i = 1, #cells do
        local c = cells[i]
        if c.ymd >= startYmd and c.ymd <= endYmd then
          c.el.classList.add("sb-cal-resize-preview")
          previewed[#previewed + 1] = c.el
        end
      end
    end

    handleEl.addEventListener("pointerdown", function(e)
      if resizing or not isEnabled() then return end
      e.stopPropagation()
      e.preventDefault()

      local cells = collectCells()
      local lastTargetDay = (edge == "end") and entry.endDay or entry.startDay
      resizing = true
      cardEl.classList.add("sb-cal-resizing")

      dom.trackPointer(e, {
        cursor = "ew-resize",
        whileConnected = cardEl,
        onMove = function(info)
          local day = dayAtPoint(cells, info.clientX or 0, info.clientY or 0)
          if not day then return end
          lastTargetDay = day
          if edge == "end" then
            local pEnd = day < entry.startDay and entry.startDay or day
            markPreview(cells, entry.startDay, pEnd)
          else
            local pStart = day > entry.endDay and entry.endDay or day
            markPreview(cells, pStart, entry.endDay)
          end
        end,
        onEnd = function(info)
          resizing = false
          cardEl.classList.remove("sb-cal-resizing")
          clearPreview()
          if math.abs(info.dx or 0) < 2 and math.abs(info.dy or 0) < 2 then
            return
          end
          justResized = true
          js.window.setTimeout(function() justResized = false end, 0)
          local targetDay = dayAtPoint(cells, info.clientX or 0, info.clientY or 0) or lastTargetDay
          if not targetDay then return end
          local changes = calendarKit.plans.planDaySpanResize(entry, edge, targetDay)
          if changes and #changes > 0 then
            ctx.commit(entry.item, changes)
          end
        end,
        onCancel = function()
          resizing = false
          cardEl.classList.remove("sb-cal-resizing")
          clearPreview()
        end,
      })
    end)
  end

  function self.dragging()
    return dragged ~= nil or resizing or justResized
  end

  function self.refresh()
    local enabled = isEnabled()
    local kept = {}
    for i = 1, #draggables do
      local d = draggables[i]
      if d.el.isConnected then
        d.wasConnected = true
      end
      if not d.wasConnected or d.el.isConnected then
        kept[#kept + 1] = d
        local canDragNow = enabled and canDragEntry(d.entry)
        if canDragNow then
          d.el.setAttribute("draggable", "true")
        else
          d.el.removeAttribute("draggable")
        end
        if d.onDraggable then
          d.onDraggable(canDragNow)
        end
      end
    end
    draggables = kept
  end

  return self
end

calendarKit.drag = {
  committer = committer,
  controller = controller,
}
```
