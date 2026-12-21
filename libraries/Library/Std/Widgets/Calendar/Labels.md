---
description: Date and item labels shared by the calendar widget's pages.
---
Month and weekday names, today's date, and the default label and link target of a calendar item for `widgets.calendar`. Internal implementation of `widgets.calendar`. Not a public API: it may change without notice.

```space-lua
-- priority: 26
-- lazy: true
calendarKit = calendarKit or {}

local MONTH_NAMES = {
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
}
local MONTH_SHORT = {
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
}
local WEEKDAY_SHORT = { "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat" }

local function today()
  return os.date("%Y-%m-%d")
end

-- "Wed, Dec 2, 2026"
local function dayHeading(ymd)
  local p = date.parse(ymd)
  if not p then return tostring(ymd or "") end
  return string.format("%s, %s %d, %04d", WEEKDAY_SHORT[p.weekday + 1], MONTH_SHORT[p.month], p.day, p.year)
end

-- "Dec 1 – 7, 2026", across months and years as needed
local function rangeHeading(startYmd, endYmd)
  local s, e = date.parse(startYmd), date.parse(endYmd)
  if not s or not e then return tostring(startYmd) .. " – " .. tostring(endYmd) end
  if s.year == e.year and s.month == e.month then
    return string.format("%s %d – %d, %04d", MONTH_SHORT[s.month], s.day, e.day, s.year)
  elseif s.year == e.year then
    return string.format("%s %d – %s %d, %04d", MONTH_SHORT[s.month], s.day, MONTH_SHORT[e.month], e.day, s.year)
  end
  return string.format("%s %d, %04d – %s %d, %04d", MONTH_SHORT[s.month], s.day, s.year, MONTH_SHORT[e.month], e.day, e.year)
end

-- The page or object an item links to
local function itemRef(shown)
  if type(shown) ~= "table" then return nil end
  if shown.tag == "page" and shown.name ~= nil and tostring(shown.name) ~= "" then
    return tostring(shown.name)
  end
  if type(shown.ref) == "string" and shown.ref ~= "" then return shown.ref end
  return nil
end

local function lastSegment(s)
  if type(s) ~= "string" then return "" end
  return s:match("[^/]+$") or s
end

-- An item's default label: its displayName, else the last segment of its name
local function itemLabel(shown)
  if type(shown) ~= "table" then return "" end
  local pickText = dataKit.look.pickText
  local dn = pickText(shown, "displayName")
  if dn then return dn end
  if shown.tag == "page" then
    return lastSegment(pickText(shown, "name", "ref") or "")
  end
  local nm = pickText(shown, "name")
  if nm then return lastSegment(nm) end
  return pickText(shown, "title") or lastSegment(pickText(shown, "ref") or "")
end

calendarKit.labels = {
  MONTH_NAMES = MONTH_NAMES,
  WEEKDAY_SHORT = WEEKDAY_SHORT,
  today = today,
  dayHeading = dayHeading,
  rangeHeading = rangeHeading,
  itemRef = itemRef,
  itemLabel = itemLabel,
}
```
