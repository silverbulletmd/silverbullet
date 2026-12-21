---
description: Calendar reschedule and resize write planners.
---
Write planners for `widgets.calendar`: what attribute writes a drop or resize makes, built on [[Library/Std/Widgets/Inputs/Scalar]]. Internal implementation of `widgets.calendar`. Not a public API: it may change without notice.

```space-lua
-- priority: 24
-- lazy: true
calendarKit = calendarKit or {}

local schemaAllowsDate = widgets.inputSchema.allowsDate
local schemaAllowsDateTime = calendarKit.dates.schemaAllowsDateTime

-- A parsed date or date-time moved by whole calendar days, keeping its time
local function shiftParsed(parsed, deltaDays)
  if parsed.kind == "date" then
    return date.add(parsed.date, { days = deltaDays })
  end
  return date.fromParts {
    year = parsed.year, month = parsed.month, day = parsed.day + deltaDays,
    hour = parsed.hour, min = parsed.min, sec = parsed.sec,
  }
end

local function formatEpochLocal(epoch)
  return date.fromParts(os.date("*t", epoch))
end

-- `ymd` at `hour`:`min` local time (hour 24 is the next day's 00:00)
local function at(ymd, hour, min)
  local p = date.parse(ymd)
  return p and date.fromParts { year = p.year, month = p.month, day = p.day, hour = hour, min = min or 0 }
end

-- `ymd` at `minute` minutes into the day
local function atMinute(ymd, minute)
  return at(ymd, minute // 60, minute % 60)
end


local function snap30(minutes)
  return math.floor((minutes + 15) / 30) * 30
end

-- Moves `entry` by `deltaDays`, keeping its times and length
local function shiftChanges(entry, deltaDays)
  local changes = { { entry.startAttr, shiftParsed(entry.startParsed, deltaDays) } }
  if entry.endEditable and entry.endAttr and entry.endParsed then
    changes[2] = { entry.endAttr, shiftParsed(entry.endParsed, deltaDays) }
  end
  return changes
end

local function planMonthDrop(entry, targetDay)
  if not entry or not entry.startEditable or not entry.startAttr or not entry.startParsed then
    return {}
  end
  local deltaDays = date.diffDays(targetDay, entry.startDay)
  if not deltaDays or deltaDays == 0 then return {} end
  return shiftChanges(entry, deltaDays)
end

local function planWeekAllDayDrop(entry, targetDay)
  if not entry or not entry.startEditable or not entry.startAttr or not entry.startParsed then
    return nil, "Cannot reschedule read-only start date"
  end
  local deltaDays = date.diffDays(targetDay, entry.startDay)
  if deltaDays == nil then return nil, "Invalid target date" end

  -- Already in the all-day strip (date-only, allDay flag, or >=24h timed):
  -- shift without stripping times
  if entry.isAllDay then
    if deltaDays == 0 then return {} end
    return shiftChanges(entry, deltaDays)
  end

  -- A timed entry becomes date-only, or keeps its times and sets [allDay]
  local hasEnd = entry.endEditable and entry.endAttr and entry.endParsed
  local canFlag = entry.allDayEditable and entry.allDayAttr
  local endTakesDate = schemaAllowsDate(entry.endSchema)
  if schemaAllowsDate(entry.startSchema) and not (hasEnd and canFlag and not endTakesDate) then
    local changes = { { entry.startAttr, date.add(entry.startDay, { days = deltaDays }) } }
    if hasEnd then
      changes[2] = {
        entry.endAttr,
        endTakesDate and date.add(entry.endDay, { days = deltaDays }) or shiftParsed(entry.endParsed, deltaDays),
      }
    end
    return changes
  end
  if canFlag then
    local changes = shiftChanges(entry, deltaDays)
    changes[#changes + 1] = { entry.allDayAttr, true }
    return changes
  end
  return nil, "Cannot convert strict date-time to all-day"
end

local function planWeekSlotDrop(entryOrUndated, targetDay, startMinutes)
  if not entryOrUndated or not entryOrUndated.startEditable then return {} end
  local startAttr = entryOrUndated.startAttr
  if not startAttr then return {} end
  local startSchema = entryOrUndated.startSchema
  if not date.isDate(targetDay) then return {} end

  -- Strict date-only schema cannot hold a timestamp; keep YYYY-MM-DD
  if startSchema and not schemaAllowsDateTime(startSchema) then
    if entryOrUndated.startParsed then
      return planMonthDrop(entryOrUndated, targetDay)
    end
    return { { startAttr, targetDay } }
  end

  local snapped = math.max(0, math.min(24 * 60 - 30, snap30(startMinutes or 0)))
  local newStartStr = atMinute(targetDay, snapped)
  local newStartEpoch = date.parse(newStartStr).epoch

  local changes = { { startAttr, newStartStr } }
  local isUndated = entryOrUndated.startParsed == nil

  if not isUndated and not entryOrUndated.isAllDay then
    -- Already timed: preserve duration on endDate when present and editable
    if entryOrUndated.endEditable and entryOrUndated.endAttr and entryOrUndated.endParsed then
      if entryOrUndated.endParsed.kind == "datetime" and entryOrUndated.endParsed.epoch > entryOrUndated.startParsed.epoch then
        local durSec = entryOrUndated.endParsed.epoch - entryOrUndated.startParsed.epoch
        changes[#changes + 1] = { entryOrUndated.endAttr, formatEpochLocal(newStartEpoch + durSec) }
      end
    end
    return changes
  end

  -- Undated or all-day: convert to a 1-hour timed event
  if entryOrUndated.endEditable and entryOrUndated.endAttr then
    if not entryOrUndated.endSchema or schemaAllowsDateTime(entryOrUndated.endSchema) then
      changes[#changes + 1] = { entryOrUndated.endAttr, formatEpochLocal(newStartEpoch + 3600) }
    end
  end
  if entryOrUndated.allDayEditable and entryOrUndated.allDayAttr and entryOrUndated.allDayValue == true then
    local cleared = entryOrUndated.allDayRequired and false or nil
    changes[#changes + 1] = { entryOrUndated.allDayAttr, cleared }
  end
  return changes
end

local function planUndatedDayDrop(undatedEntry, targetDay)
  if not undatedEntry or not undatedEntry.startEditable or not undatedEntry.startAttr then
    return {}
  end
  if not date.isDate(targetDay) then return nil end
  if not undatedEntry.startSchema or schemaAllowsDate(undatedEntry.startSchema) then
    return { { undatedEntry.startAttr, targetDay } }
  end
  return { { undatedEntry.startAttr, at(targetDay, 9) } }
end

-- Where a resized timed entry's start lands, in minutes of its day: snapped
-- to 30 minutes and at least 30 minutes before its end
local function resizedStart(entry, minutes)
  local startMin = entry.startMin or 0
  local endBound = (entry.endDay == entry.startDay) and (entry.endMin or math.min(1440, startMin + 60)) or 1440
  local maxStart = math.max(0, math.min(24 * 60 - 30, endBound - 30))
  return math.max(0, math.min(maxStart, snap30(minutes or startMin)))
end

-- Where a resized timed entry's end lands, in minutes of its end day: snapped
-- to 30 minutes, at least 30 minutes after its start, at most midnight
local function resizedEnd(entry, minutes)
  local sameDay = (entry.endDay or entry.startDay) == entry.startDay
  local minEnd = sameDay and ((entry.startMin or 0) + 30) or 30
  return math.max(minEnd, math.min(1440, snap30(minutes or minEnd)))
end

local function planResize(entry, newEndMinutes)
  if not entry or entry.isAllDay or not entry.endEditable or not entry.endAttr then
    return {}
  end
  if entry.endSchema and not schemaAllowsDateTime(entry.endSchema) then
    return nil
  end
  local baseDay = entry.endDay or entry.startDay
  local newEndStr = atMinute(baseDay, resizedEnd(entry, newEndMinutes))
  if not newEndStr then return {} end
  return { { entry.endAttr, newEndStr } }
end

local function planResizeStart(entry, newStartMinutes)
  if not entry or entry.isAllDay or not entry.startEditable or not entry.startAttr or not entry.startParsed then
    return {}
  end
  if entry.startSchema and not schemaAllowsDateTime(entry.startSchema) then
    return nil
  end
  local baseDay = entry.startDay
  local newStartStr = atMinute(baseDay, resizedStart(entry, newStartMinutes))
  if not newStartStr then return {} end
  local changes = { { entry.startAttr, newStartStr } }
  if entry.endParsed == nil and entry.endEditable and entry.endAttr
    and (not entry.endSchema or schemaAllowsDateTime(entry.endSchema)) then
    changes[#changes + 1] = { entry.endAttr, atMinute(baseDay, math.min(1440, (entry.startMin or 0) + 60)) }
  end
  return changes
end

local function clampDaySpanDateTimeEnd(entry, targetDay)
  local deltaDays = date.diffDays(targetDay, entry.endDay)
  local shifted = shiftParsed(entry.endParsed, deltaDays)
  if targetDay == entry.startDay and entry.startParsed.kind == "datetime" then
    local parsed = date.parse(shifted)
    if not parsed or parsed.epoch <= entry.startParsed.epoch then
      local dayEnd = at(targetDay, 23, 59)
      local dayEndEpoch = dayEnd and date.parse(dayEnd).epoch or (entry.startParsed.epoch + 3600)
      local nextEpoch = math.min(dayEndEpoch, math.max(entry.startParsed.epoch + 1800, entry.startParsed.epoch + 3600))
      if nextEpoch <= entry.startParsed.epoch then
        nextEpoch = entry.startParsed.epoch + 1800
      end
      return formatEpochLocal(nextEpoch)
    end
  end
  return shifted
end

local function clampDaySpanDateTimeStart(entry, targetDay)
  local deltaDays = date.diffDays(targetDay, entry.startDay)
  local shifted = shiftParsed(entry.startParsed, deltaDays)
  if targetDay == entry.endDay and entry.endParsed and entry.endParsed.kind == "datetime" then
    local parsed = date.parse(shifted)
    if not parsed or parsed.epoch >= entry.endParsed.epoch then
      local dayStart = date.parse(targetDay)
      local dayStartEpoch = dayStart and dayStart.epoch or (entry.endParsed.epoch - 3600)
      local prevEpoch = math.max(dayStartEpoch, math.min(entry.endParsed.epoch - 1800, entry.endParsed.epoch - 3600))
      if prevEpoch >= entry.endParsed.epoch then
        prevEpoch = entry.endParsed.epoch - 1800
      end
      return formatEpochLocal(prevEpoch)
    end
  end
  return shifted
end

local function planDaySpanResize(entry, edge, targetDay)
  if not entry or not entry.startAttr or not entry.endAttr or not entry.startParsed then
    return {}
  end
  if not date.isDate(targetDay) then return {} end

  if edge == "end" then
    if not entry.endEditable then return {} end
    if targetDay < entry.startDay then targetDay = entry.startDay end
    if entry.endParsed ~= nil then
      if targetDay == entry.endDay then return {} end
      if entry.endParsed.kind == "datetime" then
        return { { entry.endAttr, clampDaySpanDateTimeEnd(entry, targetDay) } }
      end
      return { { entry.endAttr, targetDay } }
    end

    if targetDay == entry.startDay then return {} end
    if (entry.startParsed.kind == "date" or entry.isAllDay)
      and (not entry.endSchema or schemaAllowsDate(entry.endSchema)) then
      return { { entry.endAttr, targetDay } }
    elseif entry.startParsed.kind == "datetime" then
      local deltaDays = date.diffDays(targetDay, entry.startDay)
      return { { entry.endAttr, shiftParsed(entry.startParsed, deltaDays) } }
    else
      return { { entry.endAttr, at(targetDay, 17) } }
    end
  elseif edge == "start" then
    if not entry.startEditable then return {} end
    if entry.endParsed == nil and not entry.endEditable then return {} end
    if targetDay > entry.endDay then targetDay = entry.endDay end
    if targetDay == entry.startDay then return {} end

    local newStart
    if entry.startParsed.kind == "datetime" then
      newStart = clampDaySpanDateTimeStart(entry, targetDay)
    else
      local deltaDays = date.diffDays(targetDay, entry.startDay)
      newStart = shiftParsed(entry.startParsed, deltaDays)
    end

    local changes = { { entry.startAttr, newStart } }
    if entry.endParsed == nil then
      local origEnd
      if (entry.startParsed.kind == "date" or entry.isAllDay)
        and (not entry.endSchema or schemaAllowsDate(entry.endSchema)) then
        origEnd = entry.startDay
      elseif entry.startParsed.kind == "datetime" then
        origEnd = shiftParsed(entry.startParsed, 0)
      else
        origEnd = at(entry.startDay, 17)
      end
      changes[#changes + 1] = { entry.endAttr, origEnd }
    end
    return changes
  end

  return {}
end

calendarKit.plans = {
  snap30 = snap30,
  resizedStart = resizedStart,
  resizedEnd = resizedEnd,
  planMonthDrop = planMonthDrop,
  planWeekAllDayDrop = planWeekAllDayDrop,
  planWeekSlotDrop = planWeekSlotDrop,
  planUndatedDayDrop = planUndatedDayDrop,
  planResize = planResize,
  planResizeStart = planResizeStart,
  planDaySpanResize = planDaySpanResize,
}
```
