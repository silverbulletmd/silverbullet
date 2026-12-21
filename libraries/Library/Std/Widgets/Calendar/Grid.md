---
description: Calendar grid math and span/overlap layout.
---
Month, week and day grids, multi-day span packing, timed overlap layout, and minute-range formatting for `widgets.calendar`. Internal implementation of `widgets.calendar`. Not a public API: it may change without notice.

```space-lua
-- priority: 24
-- lazy: true
calendarKit = calendarKit or {}

local labels = calendarKit.labels
local compareEntries = calendarKit.dates.compareEntries

local function monthGrid(anchorYmd, weekStart)
  weekStart = weekStart == 0 and 0 or 1
  if not date.isDate(anchorYmd) then anchorYmd = labels.today() end
  local first = date.parse(date.startOf(anchorYmd, "month"))
  local y, m = first.year, first.month
  local cursor = date.startOf(first.date, "week", weekStart)
  local numDays = date.daysInMonth(y, m)
  local numWeeks = math.ceil((date.diffDays(first.date, cursor) + numDays) / 7)

  local weeks = {}
  for w = 1, numWeeks do
    local days = {}
    for d = 1, 7 do
      local c = date.parse(cursor)
      days[d] = {
        ymd = cursor,
        day = c.day,
        inMonth = (c.year == y and c.month == m),
      }
      cursor = date.add(cursor, { days = 1 })
    end
    weeks[w] = { days = days }
  end

  return {
    year = y,
    month = m,
    label = labels.MONTH_NAMES[m] .. " " .. tostring(y),
    weeks = weeks,
  }
end

local function weekGrid(anchorYmd, weekStart)
  weekStart = weekStart == 0 and 0 or 1
  if not date.isDate(anchorYmd) then anchorYmd = labels.today() end
  local startYmd = date.startOf(anchorYmd, "week", weekStart)
  local endYmd = date.endOf(anchorYmd, "week", weekStart)

  local days = {}
  local cursor = startYmd
  for i = 1, 7 do
    local c = date.parse(cursor)
    days[i] = {
      ymd = cursor,
      day = c.day,
      weekday = labels.WEEKDAY_SHORT[c.weekday + 1],
    }
    cursor = date.add(cursor, { days = 1 })
  end

  return {
    startYmd = startYmd,
    endYmd = endYmd,
    label = labels.rangeHeading(startYmd, endYmd),
    days = days,
  }
end

local function dayGrid(anchorYmd)
  if not date.isDate(anchorYmd) then anchorYmd = labels.today() end
  local a = date.parse(anchorYmd)
  return {
    startYmd = anchorYmd,
    endYmd = anchorYmd,
    label = labels.dayHeading(anchorYmd),
    days = {
      {
        ymd = anchorYmd,
        day = a.day,
        weekday = labels.WEEKDAY_SHORT[a.weekday + 1],
      },
    },
  }
end

local function packWeekSpans(entries, weekDays)
  if not weekDays or #weekDays == 0 then
    return { tracks = {}, singleByDay = {} }
  end
  local dayIndex = {}
  local weekStartYmd, weekEndYmd
  for i, day in ipairs(weekDays) do
    local ymd = type(day) == "table" and day.ymd or day
    dayIndex[ymd] = i
    if i == 1 then weekStartYmd = ymd end
    weekEndYmd = ymd
  end

  local multiSegs = {}
  local singleByDay = {}

  for _, entry in ipairs(entries or {}) do
    if entry.endDay >= weekStartYmd and entry.startDay <= weekEndYmd then
      if entry.multiDay then
        local continuesBefore = entry.startDay < weekStartYmd
        local continuesAfter = entry.endDay > weekEndYmd
        local visStart = continuesBefore and weekStartYmd or entry.startDay
        local visEnd = continuesAfter and weekEndYmd or entry.endDay
        local startCol = dayIndex[visStart]
        local endCol = dayIndex[visEnd]
        if startCol and endCol then
          multiSegs[#multiSegs + 1] = {
            entry = entry,
            startCol = startCol,
            span = endCol - startCol + 1,
            continuesBefore = continuesBefore,
            continuesAfter = continuesAfter,
          }
        end
      else
        local list = singleByDay[entry.startDay]
        if not list then
          list = {}
          singleByDay[entry.startDay] = list
        end
        list[#list + 1] = entry
      end
    end
  end

  table.sort(multiSegs, function(a, b)
    if a.startCol ~= b.startCol then return a.startCol < b.startCol end
    if a.span ~= b.span then return a.span > b.span end
    if a.continuesBefore ~= b.continuesBefore then return a.continuesBefore end
    return a.entry.entryKey < b.entry.entryKey
  end)

  local tracks, trackLastCol = {}, {}
  for _, seg in ipairs(multiSegs) do
    local placed = false
    for t = 1, #tracks do
      if trackLastCol[t] < seg.startCol then
        tracks[t][#tracks[t] + 1] = seg
        trackLastCol[t] = seg.startCol + seg.span - 1
        placed = true
        break
      end
    end
    if not placed then
      local t = #tracks + 1
      tracks[t] = { seg }
      trackLastCol[t] = seg.startCol + seg.span - 1
    end
  end

  for _, list in pairs(singleByDay) do
    table.sort(list, compareEntries)
  end

  return {
    tracks = tracks,
    singleByDay = singleByDay,
  }
end

local function layoutDayTimed(entries, dayYmd, defaultHours)
  local minHour = (defaultHours and defaultHours[1]) or 8
  local maxHour = (defaultHours and defaultHours[2]) or 18

  local segs = {}
  for _, entry in ipairs(entries or {}) do
    if not entry.isAllDay and entry.startDay <= dayYmd and entry.endDay >= dayYmd then
      local clippedStart = entry.startDay < dayYmd
      local clippedEnd = entry.endDay > dayYmd
      local sMin = clippedStart and 0 or entry.startMin
      local eMin = clippedEnd and 1440 or entry.endMin
      if eMin <= sMin then eMin = math.min(1440, sMin + 1) end
      segs[#segs + 1] = {
        entry = entry,
        startMin = sMin,
        endMin = eMin,
        col = 1,
        colCount = 1,
        clippedStart = clippedStart,
        clippedEnd = clippedEnd,
      }
      minHour = math.min(minHour, math.floor(sMin / 60))
      maxHour = math.max(maxHour, math.ceil(eMin / 60))
    end
  end

  table.sort(segs, function(a, b)
    if a.startMin ~= b.startMin then return a.startMin < b.startMin end
    if a.endMin ~= b.endMin then return a.endMin > b.endMin end
    return a.entry.entryKey < b.entry.entryKey
  end)

  -- Partition into connected overlap clusters and greedily assign 1-based columns
  local i = 1
  while i <= #segs do
    local clusterStart = i
    local clusterMaxEnd = segs[i].endMin
    local j = i + 1
    while j <= #segs and segs[j].startMin < clusterMaxEnd do
      if segs[j].endMin > clusterMaxEnd then clusterMaxEnd = segs[j].endMin end
      j = j + 1
    end
    local clusterEnd = j - 1

    local colEnds = {}
    for k = clusterStart, clusterEnd do
      local seg = segs[k]
      local assigned
      for c = 1, #colEnds do
        if colEnds[c] <= seg.startMin then
          assigned = c
          colEnds[c] = seg.endMin
          break
        end
      end
      if not assigned then
        assigned = #colEnds + 1
        colEnds[assigned] = seg.endMin
      end
      seg.col = assigned
    end

    local totalCols = #colEnds
    for k = clusterStart, clusterEnd do
      segs[k].colCount = totalCols
    end

    i = clusterEnd + 1
  end

  return {
    segments = segs,
    minHour = minHour,
    maxHour = maxHour,
  }
end

local function formatMinuteRange(dayYmd, startMin, endMin)
  local p = date.parse(dayYmd)
  if not p or p.kind ~= "date" then return nil, nil end
  local sMin = math.max(0, math.min(1410, math.floor(startMin or 0)))
  local eMin = math.max(sMin + 1, math.min(1440, math.floor(endMin or (sMin + 60))))
  -- Minute 1440 is the next day's 00:00
  local function at(minute)
    return date.fromParts { year = p.year, month = p.month, day = p.day, hour = minute // 60, min = minute % 60 }
  end
  return at(sMin), at(eMin)
end

calendarKit.grid = {
  monthGrid = monthGrid,
  weekGrid = weekGrid,
  dayGrid = dayGrid,
  packWeekSpans = packWeekSpans,
  layoutDayTimed = layoutDayTimed,
  formatMinuteRange = formatMinuteRange,
}
```
