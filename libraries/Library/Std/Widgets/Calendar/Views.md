---
description: Month, Week, and Undated tray DOM builders for the calendar widget.
---
View renderers for `widgets.calendar` (Month grid with multi-day spanning tracks, Week auto-collapsed date-only columns or hourly time-grid with overlapping blocks and resize handles, and lazy/capped Undated tray) with Board-style cards, direct click navigation, and grip/context menus, built on [[Library/Std/Widgets/Calendar/Dates]], [[Library/Std/Widgets/Calendar/Grid]], [[Library/Std/Widgets/Calendar/Plans]], [[Library/Std/Widgets/Calendar/Drag]], and [[Library/Std/Widgets/DataKit/Actions]]. Internal implementation of `widgets.calendar`. Not a public API: it may change without notice.

```space-lua
-- priority: 25
-- lazy: true
calendarKit = calendarKit or {}

local HOUR_HEIGHT = 48
local labels = calendarKit.labels

local function isInnerInteractiveClick(target, rootEl)
  if not target then return false end
  local node = target.closest and target or target.parentElement
  if not node or not node.closest then return false end
  local hit = node.closest('a[href], a[data-ref], button, [role="menuitem"], .sb-in-menu, .sb-in-menu-root, .sb-data-card-menu, .sb-cal-resize-handle, .sb-cal-hresize-handle')
  return hit ~= nil and hit ~= rootEl and (rootEl.contains(hit) or not hit.isConnected)
end

local function buildCardMenu(ctx, entry)
  local opts = ctx.opts
  local actions = ctx.actions
  local shown = ctx.overlay.view(entry.item)
  local applicable = dataKit.actions.applicable(actions, opts, shown)
  local hasSchedule = not opts.readOnly and entry.startEditable == true and entry.startAttr ~= nil
  if not hasSchedule and #applicable == 0 then
    return nil, nil, nil
  end

  local runner = dataKit.actions.runner(actions, opts)
  local item = entry.item
  local itemTag = entry.itemTag or ctx.sharedTag
  local tagSchema = itemTag and index.tagSchema(itemTag) or nil

  local function menuItems()
    local curShown = ctx.overlay.view(item)
    local list, last = {}, {}
    for _, act in ipairs(runner.entries(item, curShown)) do
      local into = act.destructive and last or list
      into[#into + 1] = act
    end

    if hasSchedule and entry.startParsed == nil then
      local schedLabel = "Schedule today"
      list[#list + 1] = {
        label = schedLabel,
        render = dataKit.actions.withIcon(schedLabel, "calendar-plus"),
        onSelect = function()
          ctx.commit(item, calendarKit.plans.planUndatedDayDrop(entry, labels.today()))
        end,
      }
    elseif hasSchedule then
      local startParsed = date.parse(curShown[entry.startAttr]) or entry.startParsed
      local endParsed = entry.endAttr and curShown[entry.endAttr] ~= nil and date.parse(curShown[entry.endAttr])
        or (entry.endAttr == nil and entry.endParsed or nil)
      local snap = startParsed and {
        startAttr = entry.startAttr,
        endAttr = entry.endAttr,
        startParsed = startParsed,
        endParsed = endParsed,
        startDay = startParsed.date,
        startEditable = entry.startEditable,
        endEditable = entry.endEditable,
      } or nil
      if snap then
        local function addShift(label, days)
          list[#list + 1] = {
            label = label,
            render = dataKit.actions.withIcon(label, "calendar-arrow-up"),
            onSelect = function()
              local targetDay = date.add(snap.startDay, { days = days })
              ctx.commit(item, calendarKit.plans.planMonthDrop(snap, targetDay))
            end,
          }
        end
        addShift("Move +1 day", 1)
        addShift("Move +1 week", 7)
      end

      if not dataKit.model.isEmpty(curShown[entry.startAttr])
        and not dataKit.model.propertyRequired(tagSchema, entry.startAttr) then
        table.insert(last, 1, {
          label = "Unschedule",
          danger = true,
          destructive = true,
          render = dataKit.actions.withIcon("Unschedule", "calendar-off"),
          onSelect = function()
            local latestShown = ctx.overlay.view(item)
            local changes = { { entry.startAttr, nil } }
            if entry.endAttr and entry.endEditable
              and not dataKit.model.propertyRequired(tagSchema, entry.endAttr)
              and not dataKit.model.isEmpty(latestShown[entry.endAttr]) then
              changes[#changes + 1] = { entry.endAttr, nil }
            end
            ctx.commit(item, changes)
          end,
        })
      end
    end

    for _, act in ipairs(last) do list[#list + 1] = act end
    if #list == 0 then
      list[1] = { label = "No actions for this event", disabled = true }
    end
    return list
  end

  local menuEl, handleEl = dataKit.actions.menu(menuItems, "Event actions")
  dataKit.actions.showDraggable(handleEl, hasSchedule)
  local menuWrapEl = dom.div { class = "sb-data-card-menu", menuEl }
  return menuWrapEl, menuEl, handleEl
end

local function bindEventInteractions(ctx, entry, el, shown, menuEl)
  local label = labels.itemLabel(shown)
  local ref = labels.itemRef(shown)
  el.setAttribute("tabindex", "0")
  el.setAttribute("data-entry-key", tostring(entry.entryKey))
  if ref then
    el.setAttribute("data-ref", ref)
  end
  if label ~= "" then
    el.setAttribute("aria-label", label)
  end

  local function open(e)
    e.preventDefault()
    e.stopPropagation()
    editor.navigate(ref)
  end

  el.addEventListener("mousedown", function(e)
    if e.button == 1 and ref then
      e.preventDefault()
    end
  end)

  el.addEventListener("click", function(e)
    if ctx.dragging() or isInnerInteractiveClick(e.target, el) then return end
    if ref then open(e) end
  end)

  el.addEventListener("auxclick", function(e)
    if e.button ~= 1 or isInnerInteractiveClick(e.target, el) then return end
    if ref then open(e) end
  end)

  el.addEventListener("keydown", function(e)
    if isInnerInteractiveClick(e.target, el) then return end
    if e.key == "Enter" and ref then open(e) end
  end)

  if menuEl then
    dataKit.actions.openOnMenuKey(el, function() return menuEl end, ctx.dragging)
  end
end

-- Start and end handles that drag a card's dates across days
local function dayResizeHandles(ctx, entry, continuesBefore, continuesAfter)
  if ctx.opts.readOnly or not entry.startAttr or not entry.endAttr then
    return nil, nil
  end
  local startHandle, endHandle
  if not continuesBefore and entry.startEditable and (entry.endParsed ~= nil or entry.endEditable) then
    startHandle = dom.div {
      class = "sb-cal-hresize-handle sb-cal-hresize-start",
      ["aria-hidden"] = "true",
    }
  end
  if not continuesAfter and entry.endEditable then
    endHandle = dom.div {
      class = "sb-cal-hresize-handle sb-cal-hresize-end",
      ["aria-hidden"] = "true",
    }
  end
  return startHandle, endHandle
end

-- Top and bottom handles that drag a timed block's start and end
local function timeResizeHandles(ctx, entry, clippedStart, clippedEnd)
  if ctx.opts.readOnly then return nil, nil end
  local allowsDateTime = calendarKit.dates.schemaAllowsDateTime
  local startHandle, endHandle
  if not clippedStart and entry.startEditable and entry.startAttr and entry.endAttr
    and (entry.endParsed ~= nil or entry.endEditable)
    and (not entry.startSchema or allowsDateTime(entry.startSchema)) then
    startHandle = dom.div {
      class = "sb-cal-resize-handle sb-cal-resize-handle-top",
      ["aria-hidden"] = "true",
    }
  end
  if not clippedEnd and entry.endEditable and entry.endAttr
    and (not entry.endSchema or allowsDateTime(entry.endSchema)) then
    endHandle = dom.div {
      class = "sb-cal-resize-handle",
      ["aria-hidden"] = "true",
    }
  end
  return startHandle, endHandle
end

local function timeTooltip(entry, shown)
  if entry.isAllDay or not entry.startParsed then return nil end
  local timeTxt = string.format("%02d:%02d", entry.startParsed.hour, entry.startParsed.min)
  if entry.endParsed and entry.endParsed.kind ~= "date" and entry.endParsed.epoch > entry.startParsed.epoch then
    timeTxt = timeTxt .. "–" .. string.format("%02d:%02d", entry.endParsed.hour, entry.endParsed.min)
  end
  local label = labels.itemLabel(shown)
  return (label ~= "") and (timeTxt .. " · " .. label) or timeTxt
end

-- One event card. `shape` is `{ class = { ... }, style?, timeTip?, resize?, seg? }`:
-- `resize = "day"` adds day handles (pills and span bars, `seg` saying where
-- a bar continues), `"time"` the handles and head of a Week time block
local function card(ctx, entry, shape)
  local shown = ctx.overlay.view(entry.item)
  local seg = shape.seg or {}
  local look = ctx.colorFor(entry)
  local color, toneClass = look and look.color, dataKit.look.toneClass(look)
  local menuWrapEl, menuEl, handleEl = buildCardMenu(ctx, entry)

  local startHandle, endHandle
  if shape.resize == "day" then
    startHandle, endHandle = dayResizeHandles(ctx, entry, seg.continuesBefore == true, seg.continuesAfter == true)
  elseif shape.resize == "time" then
    startHandle, endHandle = timeResizeHandles(ctx, entry, seg.clippedStart, seg.clippedEnd)
  end

  local indicator = dataKit.look.indicator(look, "sb-cal-event-icon")
  local titleNode = ctx.renderTitle(entry, shown)
  local badge
  if entry.showAttrBadge and entry.attrLabel ~= "" then
    badge = dom.span { class = "sb-cal-pill-attr", dom.text(entry.attrLabel) }
  end
  local body
  if shape.resize == "time" then
    body = dom.div {
      class = "sb-cal-time-block-head",
      indicator,
      dom.div { class = "sb-cal-block-title", titleNode },
      badge,
      menuWrapEl,
    }
  else
    -- false, not nil: a nil would end the list
    body = { indicator or false, titleNode, badge or false, menuWrapEl or false }
  end

  local style = shape.style or {}
  style["--sb-cal-event-color"] = color
  local tooltip = entry.invalidRaw and ("Invalid date: " .. tostring(entry.invalidRaw))
    or (shape.timeTip and timeTooltip(entry, shown))
    or nil
  local classes = {
    "sb-cal-card",
    "sb-in-menu-owner",
    (color or toneClass) and "sb-cal-card-colored" or false,
    (shape.resize == "day" and (startHandle or endHandle)) and "sb-cal-has-hresize" or false,
    toneClass or false,
  }
  for _, c in ipairs(shape.class) do classes[#classes + 1] = c end
  local el = dom.div {
    class = classes,
    title = tooltip,
    style = style,
    startHandle,
    body,
    endHandle,
  }
  bindEventInteractions(ctx, entry, el, shown, menuEl)
  ctx.dragCtrl.attachEvent(entry, el, handleEl, handleEl and function(on)
    dataKit.actions.showDraggable(handleEl, on)
  end or nil)
  if shape.resize == "day" then
    if startHandle then ctx.dragCtrl.attachDaySpanResize(entry, el, startHandle, "start") end
    if endHandle then ctx.dragCtrl.attachDaySpanResize(entry, el, endHandle, "end") end
  elseif shape.resize == "time" then
    if startHandle then ctx.dragCtrl.attachResizeHandle(entry, el, startHandle, HOUR_HEIGHT, "start") end
    if endHandle then ctx.dragCtrl.attachResizeHandle(entry, el, endHandle, HOUR_HEIGHT, "end") end
  end
  return el
end

local function pill(ctx, entry)
  return card(ctx, entry, {
    class = { "sb-cal-pill", (not entry.isAllDay) and "sb-cal-pill-timed" or false },
    timeTip = true,
    resize = "day",
  })
end

-- The single-day pills of `ymd` in `packed` (see packWeekSpans)
local function dayPills(ctx, packed, ymd)
  local pills = {}
  for _, entry in ipairs(packed.singleByDay[ymd] or {}) do
    pills[#pills + 1] = pill(ctx, entry)
  end
  return pills
end

-- The multi-day bars of `packed`, one grid row per track, in a layer of
-- class `layerClass`; nil without any
local function spanLayer(ctx, packed, layerClass)
  if #packed.tracks == 0 then return nil end
  local bars = {}
  for t, track in ipairs(packed.tracks) do
    for _, seg in ipairs(track) do
      bars[#bars + 1] = card(ctx, seg.entry, {
        class = {
          "sb-cal-span-bar",
          seg.continuesBefore and "sb-cal-span-continues-before" or false,
          seg.continuesAfter and "sb-cal-span-continues-after" or false,
        },
        style = {
          ["grid-column"] = tostring(seg.startCol) .. " / span " .. tostring(seg.span),
          ["grid-row"] = tostring(t),
        },
        resize = "day",
        seg = seg,
      })
    end
  end
  return dom.div { class = layerClass, bars }
end

local function buildDayAddButton(ctx, dayYmd)
  if not ctx.canAdd then return nil end
  return dom.button {
    type = "button",
    class = "sb-button-icon sb-cal-day-add",
    ["aria-label"] = "Add event on " .. dayYmd,
    title = "Add",
    onclick = function(e)
      e.stopPropagation()
      ctx.opts.onAdd(dayYmd, nil)
    end,
    widget.icon("plus") or dom.text("+"),
  }
end

local function weekdayHeaderRow(weekStart)
  local headers = {}
  local order = weekStart == 0 and { 1, 2, 3, 4, 5, 6, 7 } or { 2, 3, 4, 5, 6, 7, 1 }
  for i = 1, 7 do
    headers[i] = dom.div {
      class = "sb-cal-weekday",
      role = "columnheader",
      dom.text(labels.WEEKDAY_SHORT[order[i]]),
    }
  end
  return dom.div { class = "sb-cal-weekdays", role = "row", headers }
end

local function renderMonth(ctx, resolved, grid)
  local today = labels.today()
  local weekNodes = {}

  for w = 1, #grid.weeks do
    local weekDays = grid.weeks[w].days
    local packed = calendarKit.grid.packWeekSpans(resolved.entries, weekDays)

    -- Spacers keep a day's pills below the bars crossing it
    local highestTrackOnDay = { 0, 0, 0, 0, 0, 0, 0 }
    for t, track in ipairs(packed.tracks) do
      for _, seg in ipairs(track) do
        for d = seg.startCol, seg.startCol + seg.span - 1 do
          if t > highestTrackOnDay[d] then highestTrackOnDay[d] = t end
        end
      end
    end

    local dayCells = {}
    for d = 1, 7 do
      local day = weekDays[d]
      local eventsChildren = {}
      for _ = 1, highestTrackOnDay[d] do
        eventsChildren[#eventsChildren + 1] = dom.div { class = "sb-cal-track-spacer", ["aria-hidden"] = "true" }
      end
      eventsChildren[#eventsChildren + 1] = dayPills(ctx, packed, day.ymd)

      local dayCell = dom.div {
        class = {
          "sb-cal-day",
          not day.inMonth and "sb-cal-day-outside" or false,
          day.ymd == today and "sb-cal-day-today" or false,
        },
        role = "gridcell",
        ["data-date"] = day.ymd,
        ["aria-label"] = labels.dayHeading(day.ymd),
        dom.div {
          class = "sb-cal-day-head",
          dom.span { class = "sb-cal-day-num", dom.text(tostring(day.day)) },
          buildDayAddButton(ctx, day.ymd),
        },
        dom.div { class = "sb-cal-day-events", eventsChildren },
      }
      ctx.dragCtrl.attachMonthDay(day.ymd, dayCell)
      dayCells[d] = dayCell
    end

    weekNodes[w] = dom.div {
      class = "sb-cal-week-row",
      role = "row",
      dayCells,
      spanLayer(ctx, packed, "sb-cal-month-tracks"),
    }
  end

  return dom.div {
    class = "sb-cal-month",
    role = "grid",
    ["aria-label"] = grid.label,
    weekdayHeaderRow(ctx.opts.weekStart),
    weekNodes,
  }
end

local function formatPct(n)
  if n == math.floor(n) then return tostring(math.floor(n)) .. "%" end
  return string.format("%.2f%%", n)
end

local function formatPx(n)
  if n == math.floor(n) then return tostring(math.floor(n)) .. "px" end
  return string.format("%.1fpx", n)
end

local function timeBlock(ctx, seg, minHour, maxHour)
  local visStart = math.max(minHour * 60, seg.startMin)
  local visEnd = math.min(maxHour * 60, seg.endMin)
  local widthPct = 100 / (seg.colCount or 1)
  return card(ctx, seg.entry, {
    class = { "sb-cal-time-block" },
    style = {
      top = formatPx(((visStart - minHour * 60) / 60) * HOUR_HEIGHT),
      height = formatPx(math.max(18, ((visEnd - visStart) / 60) * HOUR_HEIGHT)),
      left = formatPct(((seg.col or 1) - 1) * widthPct),
      width = formatPct(widthPct),
    },
    timeTip = true,
    resize = "time",
    seg = seg,
  })
end

local function hourSlot(ctx, dayYmd, hour)
  local slotProps = {
    class = { "sb-cal-hour-slot", ctx.canAdd and "sb-cal-hour-slot-add" or false },
    style = { height = tostring(HOUR_HEIGHT) .. "px" },
    ["data-day"] = dayYmd,
    ["data-hour"] = tostring(hour),
  }
  if ctx.canAdd then
    local function add()
      local sIso, eIso = calendarKit.grid.formatMinuteRange(dayYmd, hour * 60, (hour + 1) * 60)
      if sIso then ctx.opts.onAdd(sIso, eIso) end
    end
    slotProps.role = "button"
    slotProps.tabindex = "0"
    slotProps["aria-label"] = "Add event on " .. dayYmd .. " at " .. string.format("%02d:00", hour)
    slotProps.onclick = function(e)
      e.stopPropagation()
      add()
    end
    slotProps.onkeydown = function(e)
      if e.key == "Enter" or e.key == " " then
        e.preventDefault()
        e.stopPropagation()
        add()
      end
    end
  end
  return dom.div(slotProps)
end

local function renderWeek(ctx, resolved, grid)
  local gridKit = calendarKit.grid
  local today = labels.today()
  local numDays = #grid.days
  local isDayView = numDays == 1

  local dayHeads = {}
  for i = 1, numDays do
    local day = grid.days[i]
    dayHeads[i] = dom.div {
      class = {
        "sb-cal-week-day-head",
        day.ymd == today and "sb-cal-day-today" or false,
      },
      role = "columnheader",
      ["data-date"] = day.ymd,
      dom.span { class = "sb-cal-week-day-name", dom.text(day.weekday) },
      dom.span { class = "sb-cal-week-day-num", dom.text(tostring(day.day)) },
      buildDayAddButton(ctx, day.ymd),
    }
  end

  if resolved.allDateOnly then
    local packed = gridKit.packWeekSpans(resolved.entries, grid.days)
    local cols = {}
    for i = 1, numDays do
      local day = grid.days[i]
      local colEl = dom.div {
        class = {
          "sb-cal-week-col-compact",
          day.ymd == today and "sb-cal-day-today" or false,
        },
        role = "gridcell",
        ["data-date"] = day.ymd,
        dayPills(ctx, packed, day.ymd),
      }
      ctx.dragCtrl.attachWeekAllDay(day.ymd, colEl)
      cols[i] = colEl
    end

    return dom.div {
      class = { "sb-cal-week", "sb-cal-week-compact", isDayView and "sb-cal-day-view" or false },
      role = "grid",
      ["aria-label"] = grid.label,
      dom.div { class = "sb-cal-week-header", role = "row", dayHeads },
      spanLayer(ctx, packed, "sb-cal-week-tracks"),
      dom.div { class = "sb-cal-week-cols", role = "row", cols },
    }
  end

  -- Timed + all-day layout
  local allDayEntries = {}
  for _, entry in ipairs(resolved.entries) do
    if entry.isAllDay then
      allDayEntries[#allDayEntries + 1] = entry
    end
  end
  local packedAllDay = gridKit.packWeekSpans(allDayEntries, grid.days)

  local allDayCells = {}
  for i = 1, numDays do
    local day = grid.days[i]
    local cellEl = dom.div {
      class = {
        "sb-cal-week-allday-cell",
        day.ymd == today and "sb-cal-day-today" or false,
      },
      ["data-date"] = day.ymd,
      dayPills(ctx, packedAllDay, day.ymd),
    }
    ctx.dragCtrl.attachWeekAllDay(day.ymd, cellEl)
    allDayCells[i] = cellEl
  end

  local hours = ctx.opts.hours
  local minHour = hours[1]
  local maxHour = hours[2]
  local dayLayouts = {}
  for i = 1, numDays do
    local layout = gridKit.layoutDayTimed(resolved.entries, grid.days[i].ymd, hours)
    dayLayouts[i] = layout
    if layout.minHour < minHour then minHour = layout.minHour end
    if layout.maxHour > maxHour then maxHour = layout.maxHour end
  end
  minHour = math.max(0, minHour)
  maxHour = math.min(24, maxHour)

  local totalPx = (maxHour - minHour) * HOUR_HEIGHT
  local gutterLabels = {}
  for h = minHour, maxHour - 1 do
    gutterLabels[#gutterLabels + 1] = dom.div {
      class = "sb-cal-time-gutter-label",
      style = { height = tostring(HOUR_HEIGHT) .. "px" },
      dom.text(string.format("%02d:00", h)),
    }
  end

  local now = os.date("*t")
  local nowMin = now.hour * 60 + now.min
  local timeCols = {}
  for i = 1, numDays do
    local day = grid.days[i]
    local slots = {}
    for h = minHour, maxHour - 1 do
      slots[#slots + 1] = hourSlot(ctx, day.ymd, h)
    end

    local blocks = {}
    for _, seg in ipairs(dayLayouts[i].segments) do
      blocks[#blocks + 1] = timeBlock(ctx, seg, minHour, maxHour)
    end

    local nowLine
    if day.ymd == today and nowMin >= minHour * 60 and nowMin <= maxHour * 60 then
      local nowTopPx = ((nowMin - minHour * 60) / 60) * HOUR_HEIGHT
      nowLine = dom.div {
        class = "sb-cal-now-line",
        style = { top = tostring(nowTopPx) .. "px" },
        ["aria-hidden"] = "true",
      }
    end

    local colEl = dom.div {
      class = {
        "sb-cal-week-col",
        day.ymd == today and "sb-cal-day-today" or false,
      },
      style = { height = tostring(totalPx) .. "px" },
      ["data-date"] = day.ymd,
      slots,
      blocks,
      nowLine,
    }
    ctx.dragCtrl.attachWeekSlotColumn(day.ymd, colEl, minHour, HOUR_HEIGHT)
    if ctx.canAdd then
      ctx.dragCtrl.attachWeekCreate(day.ymd, colEl, minHour, maxHour, HOUR_HEIGHT, ctx.opts.onAdd)
    end
    timeCols[i] = colEl
  end

  return dom.div {
    class = { "sb-cal-week", "sb-cal-week-timed", isDayView and "sb-cal-day-view" or false },
    role = "grid",
    ["aria-label"] = grid.label,
    dom.div {
      class = "sb-cal-week-header",
      role = "row",
      dom.div { class = "sb-cal-time-gutter-head", ["aria-hidden"] = "true" },
      dayHeads,
    },
    dom.div {
      class = "sb-cal-week-allday",
      dom.div { class = "sb-cal-allday-label", dom.text("All day") },
      dom.div {
        class = "sb-cal-week-allday-grid",
        spanLayer(ctx, packedAllDay, "sb-cal-week-allday-tracks"),
        dom.div { class = "sb-cal-week-allday-cells", allDayCells },
      },
    },
    dom.div {
      class = "sb-cal-time-grid",
      dom.div { class = "sb-cal-time-gutter", gutterLabels },
      dom.div { class = "sb-cal-time-cols", timeCols },
    },
  }
end

local function renderUndated(ctx, resolved, view, undatedLimit)
  if ctx.opts.undated == false or #resolved.undated == 0 or view.undatedOpen ~= true then
    return nil
  end
  local pager = dataKit.screen.pager(view, undatedLimit, function(u) return u.itemKey end)
  local shownList, hidden = pager.window(resolved.undated, "undated")

  local nodes = {}
  for _, u in ipairs(shownList) do
    nodes[#nodes + 1] = card(ctx, u, { class = { "sb-cal-pill", "sb-cal-undated-pill" } })
  end

  if hidden > 0 then
    nodes[#nodes + 1] = dom.button {
      type = "button",
      class = "sb-cal-undated-more",
      onclick = function()
        pager.more("undated")
        ctx.refreshUndated()
      end,
      dom.text(pager.moreLabel(hidden)),
    }
  end

  return dom.div {
    class = "sb-cal-undated",
    role = "region",
    ["aria-label"] = "Undated items",
    dom.div { class = "sb-cal-undated-list", nodes },
  }
end

calendarKit.views = {
  renderMonth = renderMonth,
  renderWeek = renderWeek,
  renderUndated = renderUndated,
}
```
