---
description: Calendar entry discovery, with date/time schema auto-discovery, spans, and entry ordering.
---
Entry discovery for `widgets.calendar`, built on [[Library/Std/Widgets/Inputs/Scalar]], [[Library/Std/Widgets/DataKit/Model]], and [[Library/Std/Widgets/DataKit/Overlay]]. Internal implementation of `widgets.calendar`. Not a public API: it may change without notice.

```space-lua
-- priority: 25
-- lazy: true
calendarKit = calendarKit or {}

local model = dataKit.model
local kindOf = widgets.inputSchema.kindOf
local rowKey = dataKit.overlay.rowKey

local GENERIC_TAGS = { page = true, task = true, item = true, data = true }
local DATE_KINDS = { date = true, datetime = true }
local PAIRED_END = { start = "end", startDate = "endDate" }
-- Without schema dates, these attributes are read (not written) as the start
local FALLBACK_CANDIDATES = {
  { attr = "start", readOnly = true },
  { attr = "date", readOnly = true },
  { attr = "due", readOnly = true },
}
local PRIMARY_PRIORITY = { start = 1, startDate = 2, date = 3, due = 4 }

local function schemaAllowsDateTime(s)
  return s ~= nil and kindOf(s) == "datetime"
end

local function customTagsOf(row)
  local list, seen = {}, {}
  local function add(t)
    if type(t) == "string" and t ~= "" and not GENERIC_TAGS[t] and not seen[t] then
      seen[t] = true
      list[#list + 1] = t
    end
  end
  add(row.tag)
  if type(row.tags) == "table" then
    for _, t in ipairs(row.tags) do add(t) end
  end
  return list
end

-- Date properties declared by `tagName`'s schema, each an entry candidate
-- `{ tag, attr, endAttr?, endFn? }`. A paired or explicit end property is the
-- end of its start, not a candidate of its own
local function collectTagDateEntries(tagName, endSpec)
  local tagSchema = tagName and index.tagSchema(tagName) or nil
  local props = tagSchema and tagSchema.properties or nil
  if not props then return nil end

  local byName, order = {}, {}
  for name, prop in pairs(props) do
    if DATE_KINDS[kindOf(schema.unwrap(prop))] then
      byName[name] = { tag = tagName, attr = name }
      order[#order + 1] = name
    end
  end
  if #order == 0 then return nil end

  local consumed = {}
  if endSpec.auto then
    for startAttr, endAttr in pairs(PAIRED_END) do
      if byName[startAttr] and byName[endAttr] then
        byName[startAttr].endAttr = endAttr
        consumed[endAttr] = true
      end
    end
  elseif endSpec.attr and byName[endSpec.attr] then
    consumed[endSpec.attr] = true
  end

  local independent = {}
  for _, name in ipairs(order) do
    if not consumed[name] then
      local desc = byName[name]
      if endSpec.fn then
        desc.endAttr, desc.endFn = endSpec.attr, endSpec.fn
      elseif endSpec.attr and endSpec.attr ~= name then
        desc.endAttr = endSpec.attr
      end
      independent[#independent + 1] = desc
    end
  end
  return independent
end

local function choosePrimaryDescriptor(descriptors)
  local best, bestRank = descriptors[1], math.huge
  for i, desc in ipairs(descriptors) do
    local rank = PRIMARY_PRIORITY[desc.attr] or (100 + i)
    if rank < bestRank then
      best, bestRank = desc, rank
    end
  end
  return best
end

local function computeSpan(startParsed, endParsed, allDayForced)
  if startParsed.kind == "date" or allDayForced == true then
    local startDay = startParsed.date
    local endDay = startDay
    if endParsed then
      if startParsed.kind == "date" then
        if endParsed.date > startDay then endDay = endParsed.date end
      elseif endParsed.kind == "date" then
        if endParsed.date > startDay then endDay = endParsed.date end
      elseif endParsed.epoch > startParsed.epoch then
        if endParsed.hour == 0 and endParsed.min == 0 and endParsed.sec == 0 then
          local prev = date.add(endParsed.date, { days = -1 })
          if prev > startDay then endDay = prev end
        elseif endParsed.date > startDay then
          endDay = endParsed.date
        end
      end
    end
    return {
      isAllDay = true,
      startDay = startDay,
      endDay = endDay,
      startMin = nil,
      endMin = nil,
      multiDay = endDay > startDay,
    }
  end

  local startDay = startParsed.date
  local startMin = startParsed.hour * 60 + startParsed.min
  if not endParsed then
    return {
      isAllDay = false,
      startDay = startDay,
      endDay = startDay,
      startMin = startMin,
      endMin = math.min(1440, startMin + 60),
      multiDay = false,
    }
  end
  if endParsed.kind == "date" then
    if endParsed.date < startDay then
      return {
        isAllDay = false,
        startDay = startDay,
        endDay = startDay,
        startMin = startMin,
        endMin = math.min(1440, startMin + 60),
        multiDay = false,
      }
    elseif endParsed.date == startDay then
      return {
        isAllDay = false,
        startDay = startDay,
        endDay = startDay,
        startMin = startMin,
        endMin = 1440,
        multiDay = false,
      }
    end
    return {
      isAllDay = true,
      startDay = startDay,
      endDay = endParsed.date,
      startMin = nil,
      endMin = nil,
      multiDay = true,
    }
  end

  if endParsed.epoch <= startParsed.epoch then
    return {
      isAllDay = false,
      startDay = startDay,
      endDay = startDay,
      startMin = startMin,
      endMin = math.min(1440, startMin + 60),
      multiDay = false,
    }
  end

  local durSec = endParsed.epoch - startParsed.epoch
  local isOver24h = durSec >= 86400
  local endDay = endParsed.date
  local endMin = endParsed.hour * 60 + endParsed.min
  -- Timed end is exclusive; 00:00:00 does not spill onto the next calendar day
  if endParsed.hour == 0 and endParsed.min == 0 and endParsed.sec == 0 then
    endDay = date.add(endDay, { days = -1 })
    endMin = 1440
  end
  if endDay < startDay then
    endDay = startDay
    endMin = 1440
  end
  return {
    isAllDay = isOver24h,
    startDay = startDay,
    endDay = endDay,
    startMin = isOver24h and nil or startMin,
    endMin = isOver24h and nil or endMin,
    multiDay = endDay > startDay,
  }
end

local function compareEntries(a, b)
  if a.startDay ~= b.startDay then return a.startDay < b.startDay end
  if a.isAllDay ~= b.isAllDay then return a.isAllDay end
  if not a.isAllDay and not b.isAllDay then
    if a.startParsed.epoch ~= b.startParsed.epoch then
      return a.startParsed.epoch < b.startParsed.epoch
    end
    local aEnd = a.endParsed and a.endParsed.epoch or a.startParsed.epoch
    local bEnd = b.endParsed and b.endParsed.epoch or b.startParsed.epoch
    if aEnd ~= bEnd then return aEnd < bEnd end
  elseif a.endDay ~= b.endDay then
    return a.endDay > b.endDay
  end
  return a.entryKey < b.entryKey
end

local function tagHasDateTimeProperty(tagName, startOpt)
  local tagSchema = tagName and index.tagSchema(tagName) or nil
  local props = tagSchema and tagSchema.properties or nil
  if not props then return false end
  local function isDateTime(p)
    return p ~= nil and kindOf(p) == "datetime"
  end
  if type(startOpt) == "string" then return isDateTime(props[startOpt]) end
  for _, p in pairs(props) do
    if isDateTime(p) then return true end
  end
  return false
end

-- `opts.endDate` as `{ auto = true }` (pair `start` -> `end`, `startDate` ->
-- `endDate`), `{}` (no end), or `{ attr?, fn? }`
local function endSpecOf(endOpt)
  if endOpt == nil then return { auto = true } end
  if endOpt == false then return {} end
  if type(endOpt) == "string" then return { attr = endOpt } end
  return { attr = endOpt.attribute, fn = endOpt.value }
end

-- Where `opts.start` reads each item's start: candidates `{ attr?, fn?, label? }`
local function startCandidates(startOpt)
  if type(startOpt) == "string" then return { { attr = startOpt } } end
  if type(startOpt) == "function" then return { { fn = startOpt } } end
  if startOpt[1] ~= nil then
    local list = {}
    for i, attr in ipairs(startOpt) do list[i] = { attr = attr } end
    return list
  end
  return { { attr = startOpt.attribute, fn = startOpt.value, label = startOpt.label } }
end

-- The entries of `items` (validated `opts`, see widgets.calendar), sorted, and
-- the undated items, both shaped alike (an undated one has no `startParsed`).
-- Returns `{ entries, undated, allDateOnly }`, or nil and an error when
-- nothing in `items` has a date to show
local function resolveEntries(items, sharedTag, opts, overlayView)
  items = items or {}
  opts = opts or {}
  local viewOf = overlayView or function(x) return x end
  local pageRows = model.isPageRows(opts.tag or sharedTag, items)
  local sharedCustomTag = opts.tag
    or (sharedTag ~= nil and not GENERIC_TAGS[sharedTag] and sharedTag)
    or nil
  local endSpec = endSpecOf(opts.endDate)

  local tableKeyIds, nextTableId = {}, 0
  local function uniqueItemId(iKey)
    if type(iKey) == "string" or type(iKey) == "number" then return tostring(iKey) end
    local id = tableKeyIds[iKey]
    if not id then
      nextTableId = nextTableId + 1
      id = "#" .. nextTableId
      tableKeyIds[iKey] = id
    end
    return id
  end

  local function itemTagFor(shown, attr)
    if sharedCustomTag then return sharedCustomTag end
    local ctags = customTagsOf(shown)
    if attr then
      for _, t in ipairs(ctags) do
        local s = index.tagSchema(t)
        if s and s.properties and s.properties[attr] then return t end
      end
    end
    for _, t in ipairs(ctags) do
      if index.tagSchema(t) then return t end
    end
    return model.resolveTag({ shown })
  end

  local function editableAttr(tagSchema, attr, shown)
    local field = model.buildField(tagSchema, { attribute = attr, editable = true }, items, pageRows, 1)
    return model.isEditable(field, shown, { readOnly = opts.readOnly }) == true, field.schema
  end

  local function allDayOf(tagSchema, shown)
    local allDayOpt = opts.allDay
    if type(allDayOpt) == "function" then
      local ok, v = pcall(allDayOpt, shown)
      return { value = ok and v == true }
    end
    if type(allDayOpt) == "string" then
      local field = model.buildField(tagSchema, { attribute = allDayOpt, editable = true }, items, pageRows, 1)
      return {
        attr = allDayOpt,
        value = shown[allDayOpt] == true,
        editable = field.kind == "boolean"
          and model.isEditable(field, shown, { readOnly = opts.readOnly }) == true,
        required = model.propertyRequired(tagSchema, allDayOpt),
      }
    end
    return {}
  end

  local function endFor(startAttr, tagSchema)
    if not endSpec.auto then return endSpec.attr, endSpec.fn end
    local paired = startAttr and PAIRED_END[startAttr]
    if paired and tagSchema and tagSchema.properties and tagSchema.properties[paired] then
      return paired
    end
    return nil
  end

  -- The entry `cand` makes of `item` with start value `raw`: without a
  -- parsable `raw`, an undated one
  local function entryFor(item, shown, itemKey, cand, raw, badge)
    local tag = cand.tag or itemTagFor(shown, cand.attr)
    local tagSchema = tag and index.tagSchema(tag) or nil
    local startEditable, startSchema = false, nil
    if cand.attr and not cand.fn and not cand.readOnly then
      startEditable, startSchema = editableAttr(tagSchema, cand.attr, shown)
    end
    -- Schema-discovered candidates carry their own end
    local endAttr, endFn = cand.endAttr, cand.endFn
    if not cand.tag then endAttr, endFn = endFor(cand.attr, tagSchema) end
    local rawEnd, endEditable, endSchema = nil, false, nil
    if endFn then
      local ok, v = pcall(endFn, shown)
      rawEnd = ok and v or nil
    elseif endAttr then
      rawEnd = shown[endAttr]
      endEditable, endSchema = editableAttr(tagSchema, endAttr, shown)
    end

    local entry = {
      entryKey = uniqueItemId(itemKey) .. "\n" .. tostring(cand.attr or ""),
      item = item,
      itemKey = itemKey,
      itemTag = tag,
      startAttr = cand.attr,
      endAttr = endAttr,
      startSchema = startSchema,
      endSchema = endSchema,
      startEditable = startEditable,
      endEditable = endEditable,
      attrLabel = cand.label or (startSchema and startSchema.title) or cand.attr or "",
    }
    if model.isEmpty(raw) then return entry end
    local startParsed = date.parse(raw)
    if not startParsed then
      entry.invalidRaw = tostring(raw)
      return entry
    end
    local endParsed = rawEnd ~= nil and date.parse(rawEnd) or nil
    local allDay = allDayOf(tagSchema, shown)
    local span = computeSpan(startParsed, endParsed, allDay.value == true)
    entry.startParsed = startParsed
    entry.showAttrBadge = badge
    entry.endParsed = endParsed
    entry.allDayAttr = allDay.attr
    entry.allDayValue = allDay.value
    entry.allDayRequired = allDay.required == true
    entry.allDayEditable = allDay.editable == true
    entry.isAllDay = span.isAllDay
    entry.startDay = span.startDay
    entry.endDay = span.endDay
    entry.startMin = span.startMin
    entry.endMin = span.endMin
    entry.multiDay = span.multiDay
    return entry
  end

  local tagDescriptors = {}
  local function descriptorsForTag(tagName)
    if tagDescriptors[tagName] == nil then
      tagDescriptors[tagName] = collectTagDateEntries(tagName, endSpec) or false
    end
    return tagDescriptors[tagName] or nil
  end

  local function schemaCandidates(shown)
    local merged, seenAttr = {}, {}
    for _, t in ipairs(sharedCustomTag and { sharedCustomTag } or customTagsOf(shown)) do
      for _, desc in ipairs(descriptorsForTag(t) or {}) do
        if not seenAttr[desc.attr] then
          seenAttr[desc.attr] = true
          merged[#merged + 1] = desc
        end
      end
    end
    return #merged > 0 and merged or nil
  end

  -- `candidatesOf(shown)` lists where an item's start may be (nil leaves the
  -- item out). With `each`, every candidate present makes an entry (schema
  -- auto-discovery); otherwise only the first present one does. Without
  -- `keepMissing`, an item without any start is left out instead of undated
  local candidatesOf, each, keepMissing = nil, false, true
  if opts.start ~= nil then
    local fixed = startCandidates(opts.start)
    candidatesOf = function() return fixed end
  else
    local anySchemaDated = false
    for _, item in ipairs(items) do
      if schemaCandidates(viewOf(item)) then
        anySchemaDated = true
        break
      end
    end
    if anySchemaDated then
      candidatesOf, each = schemaCandidates, true
    else
      candidatesOf, keepMissing = function() return FALLBACK_CANDIDATES end, false
    end
  end

  -- Without a start, an item is undated by the candidate its schema declares
  local function primaryOf(cands, shown)
    if each then return choosePrimaryDescriptor(cands) end
    for _, cand in ipairs(cands) do
      local tag = cand.attr and itemTagFor(shown, cand.attr)
      local s = tag and index.tagSchema(tag)
      if s and s.properties and s.properties[cand.attr] then return cand end
    end
    return cands[1]
  end

  local entries, undated = {}, {}
  local anyStart = false
  for _, item in ipairs(items) do
    local shown = viewOf(item)
    local cands = candidatesOf(shown)
    if cands then
      local itemKey = rowKey(item, shown)
      local badge = each and #cands > 1
      local dated, invalid = false, nil
      for _, cand in ipairs(cands) do
        local raw
        if cand.fn then
          local ok, v = pcall(cand.fn, shown)
          raw = ok and v or nil
        else
          raw = shown[cand.attr]
        end
        if not model.isEmpty(raw) then
          anyStart = true
          local entry = entryFor(item, shown, itemKey, cand, raw, badge)
          if entry.startParsed then
            entries[#entries + 1] = entry
            dated = true
          else
            invalid = invalid or entry
          end
          if not each then break end
        end
      end
      if not dated and (invalid or keepMissing) then
        undated[#undated + 1] = invalid or entryFor(item, shown, itemKey, primaryOf(cands, shown), nil, false)
      end
    end
  end

  if not keepMissing and not anyStart and #items > 0 then
    return nil, 'widgets.calendar: could not detect a date property (pass start = "lastModified" or another date attribute)'
  end

  table.sort(entries, compareEntries)

  local allDateOnly = not (#items == 0 and tagHasDateTimeProperty(opts.tag or sharedTag, opts.start))
  for _, list in ipairs({ entries, undated }) do
    for _, e in ipairs(list) do
      if (e.startParsed and e.startParsed.kind == "datetime" and not e.allDayValue)
        or schemaAllowsDateTime(e.startSchema) then
        allDateOnly = false
      end
    end
  end

  return { entries = entries, undated = undated, allDateOnly = allDateOnly }
end

calendarKit.dates = {
  schemaAllowsDateTime = schemaAllowsDateTime,
  compareEntries = compareEntries,
  resolveEntries = resolveEntries,
}
```
