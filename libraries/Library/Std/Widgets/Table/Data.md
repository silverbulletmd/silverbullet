---
description: The table widget's data: columns, sorting, filtering, ranks and its rows' model.
---
The table widget's rows and columns apart from the DOM: which tag describes the rows and the columns built from it, sorting and filtering, whether a cell can be edited, rank planning for reordering, the overlay of values saved but not yet re-queried, and `tableKit.data.rows`, one table's row model (order, visibility, moves). Internal implementation of `widgets.table`. Not a public API: it may change without notice.

```space-lua
-- priority: 25
tableKit = tableKit or {}

-- Model: tag resolution, columns, sorting, filtering, editability -------------

local GENERIC_TAGS = { page = true, task = true, item = true, data = true }
local SKIPPED_ATTRIBUTES = { name = true, ref = true, tag = true, page = true }
-- Index bookkeeping that is no use as a default column when there is no schema
local INTERNAL_ATTRIBUTES = {
  ref = true, tag = true, page = true, pos = true, range = true, itag = true, itags = true,
}
-- File metadata of pages, bookkeeping like the index's own keys
local PAGE_METADATA = {
  perm = true, contentType = true, size = true, created = true, lastModified = true,
}
-- Grid track sizes by kind: a floor wide enough to read a value, so many
-- columns scroll sideways instead of squeezing text to a letter per line
local DEFAULT_WIDTHS = {
  number = "minmax(4rem, auto)",
  date = "minmax(7rem, auto)",
  enum = "minmax(max-content, auto)",
  tags = "minmax(6rem, auto)",
  identities = "minmax(6rem, auto)",
  boolean = "minmax(max-content, auto)",
}
local DEFAULT_WIDTH = "minmax(8rem, 1fr)"

local function tagsOf(row)
  local list = {}
  if row.tag then list[#list + 1] = row.tag end
  for _, t in ipairs(row.tags or {}) do
    if t ~= row.tag then list[#list + 1] = t end
  end
  return list
end

local function resolveTag(items, tag)
  if tag then
    return index.tagSchema(tag) and tag or nil
  end
  local first = items[1]
  if not first then return nil end
  local fallback
  for _, candidate in ipairs(tagsOf(first)) do
    local shared = index.tagSchema(candidate) ~= nil
    for i = 2, #items do
      if not shared then break end
      local has = false
      for _, t in ipairs(tagsOf(items[i])) do
        if t == candidate then has = true break end
      end
      shared = has
    end
    if shared then
      if not GENERIC_TAGS[candidate] then return candidate end
      fallback = fallback or candidate
    end
  end
  return fallback
end

local function isPageRows(tag, items)
  if tag == "page" then return true end
  for _, row in ipairs(items) do
    if row.tag == "page" then return true end
  end
  return false
end

local function isEmpty(v)
  return v == nil or v == "" or (type(v) == "table" and next(v) == nil)
end

local function asList(v)
  if v == nil then return {} end
  if type(v) == "table" then return v end
  return { v }
end

local function bareName(s)
  return string.lower((tostring(s):gsub("^@", "")))
end

local function isNameColumn(column)
  return column.attribute == "name" and column.value == nil
end

local function isPageName(column, obj)
  return isNameColumn(column) and type(obj) == "table" and obj.tag == "page"
end

local function yamlTypeOf(v)
  if v == nil then return "null" end
  local t = type(v)
  if t == "table" then
    if v[1] ~= nil then return "array" end
    return "object"
  end
  return t
end

local function inferSchema(read, items)
  local found, kind
  for _, row in ipairs(items) do
    local v = read(row)
    if not isEmpty(v) then
      local s = objectForm.infer(v, yamlTypeOf(v))
      local k = widgets.inputSchema.kindOf(s)
      if found == nil then
        found, kind = s, k
      elseif k ~= kind then
        return schema.string()
      end
    end
  end
  return found or schema.string()
end

local function valueOf(column, obj)
  if column.value then
    local ok, v = pcall(column.value, obj)
    if ok then return v end
    return nil
  end
  if column.attribute then return obj[column.attribute] end
  return nil
end

local function stateKey(column)
  return column.key or column.attribute
end

local function typeSchema(name)
  if name == "number" then return schema.number() end
  if name == "boolean" then return schema.boolean() end
  if name == "ref" then return schema.ref() end
  if name == "text" or name == "markdown" then return schema.string() end
  if name == "url" then return { type = "string", format = "uri" } end
  return nil
end

local function buildColumn(tagSchema, spec, items, pageRows, position)
  local computed = spec.value ~= nil
  local column = {
    attribute = spec.attribute,
    value = spec.value,
    render = spec.render,
    editable = spec.editable,
    sortable = spec.sortable == true and (spec.attribute ~= nil or computed),
    filter = spec.filter,
    key = spec.attribute or ("#" .. position),
  }
  local propSchema
  if spec.schema then
    propSchema = schema.unwrap(spec.schema)
  elseif spec.type ~= nil then
    propSchema = typeSchema(spec.type)
  elseif spec.attribute and not computed and tagSchema.properties then
    local prop = tagSchema.properties[spec.attribute]
    if prop then propSchema = schema.unwrap(prop) end
  end
  if not propSchema and pageRows and isNameColumn(spec) and not spec.render then
    propSchema = { type = "string" }
  end
  if not propSchema and (computed or (spec.attribute and not spec.render)) then
    propSchema = inferSchema(function(row) return valueOf(column, row) end, items)
    column.inferred = true
  end
  column.schema = propSchema
  if propSchema then
    column.kind = widgets.inputSchema.kindOf(propSchema)
  else
    column.kind = "render"
  end
  column.label = spec.label
    or (propSchema and propSchema.title)
    or spec.attribute
  column.width = spec.width or DEFAULT_WIDTHS[column.kind] or DEFAULT_WIDTH
  return column
end

local function hasAttribute(items, attribute)
  for _, row in ipairs(items) do
    if row[attribute] ~= nil then return true end
  end
  return false
end

local function columns(tag, items, specs)
  local tagSchema = tag and index.tagSchema(tag) or {}
  local pageRows = isPageRows(tag, items)
  if not specs then
    specs = {}
    local custom = tag ~= nil and not GENERIC_TAGS[tag]
    if pageRows then
      specs[#specs + 1] = { attribute = "name" }
    end
    local skip = { name = true, tags = true }
    for attr in pairs(PAGE_METADATA) do skip[attr] = true end
    for attr in pairs(INTERNAL_ATTRIBUTES) do skip[attr] = true end
    local function skipProperties(tagName)
      local s = tagName and index.tagSchema(tagName)
      for attr in pairs(s and s.properties or {}) do skip[attr] = true end
    end
    for _, row in ipairs(items) do skipProperties(row.tag) end
    skipProperties(tag)
    if custom then
      for attr, _ in pairs(tagSchema.properties or {}) do
        if not SKIPPED_ATTRIBUTES[attr] and hasAttribute(items, attr) then
          specs[#specs + 1] = { attribute = attr }
        end
      end
    end
    if not pageRows and hasAttribute(items, "name") then
      table.insert(specs, 1, { attribute = "name" })
    end
    local seen = {}
    for _, row in ipairs(items) do
      for attr, _ in pairs(row) do
        if not seen[attr] and not skip[attr]
          and not (type(attr) == "string" and attr:sub(1, 1) == "$") then
          seen[attr] = true
          specs[#specs + 1] = { attribute = attr }
        end
      end
    end
  end
  local columns = {}
  for position, spec in ipairs(specs) do
    if spec.type ~= nil and typeSchema(spec.type) == nil then
      return nil, "widgets.table: unknown column type " .. tostring(spec.type)
    end
    if spec.sortable ~= nil and type(spec.sortable) ~= "boolean" then
      return nil, "widgets.table: sortable takes true or false; use value(obj) for computed sorting"
    end
    if spec.filter ~= nil and type(spec.filter) ~= "boolean" then
      return nil, "widgets.table: filter takes true or false"
    end
    if (spec.sortable == true or spec.filter == true) and spec.attribute == nil and spec.value == nil then
      return nil, "widgets.table: column " .. tostring(spec.label or position)
        .. " needs attribute or value to sort or filter"
    end
    local hasProperty = tagSchema.properties and tagSchema.properties[spec.attribute]
    if spec.attribute and not spec.value and not spec.schema and spec.type == nil
      and not spec.render and not hasProperty
      and not (pageRows and isNameColumn(spec))
      and not hasAttribute(items, spec.attribute) then
      if tag then
        return nil, "widgets.table: the " .. tag .. " schema has no property " .. spec.attribute
      end
      return nil, "widgets.table: no row has the attribute " .. spec.attribute
    end
    columns[#columns + 1] = buildColumn(tagSchema, spec, items, pageRows, position)
  end
  return columns
end

local function normalize(v, column)
  if isEmpty(v) then return nil end
  if type(v) == "table" then
    v = v[1]
    if isEmpty(v) then return nil end
  end
  local kind = column.kind
  if kind == "number" then
    return tonumber(v) or math.huge
  elseif kind == "boolean" then
    return v and 1 or 0
  elseif kind == "enum" then
    local values = column.schema and column.schema.enum or {}
    for i, e in ipairs(values) do
      if e == v then return i end
    end
    return #values + 1
  end
  return string.lower(tostring(v))
end

local function sortRows(items, column, direction, project)
  local desc = direction == "desc"
  local entries = {}
  for i, item in ipairs(items) do
    local row = project and project(item) or item
    entries[i] = { item = item, key = normalize(valueOf(column, row), column), index = i }
  end
  table.sort(entries, function(a, b)
    if a.key == nil or b.key == nil then
      if a.key == nil and b.key == nil then return a.index < b.index end
      return b.key == nil
    end
    if a.key == b.key then return a.index < b.index end
    if desc then return a.key > b.key end
    return a.key < b.key
  end)
  local result = {}
  for i, e in ipairs(entries) do result[i] = e.item end
  return result
end

local function isFilterActive(filter)
  if filter == nil then return false end
  if filter.values ~= nil then return #filter.values > 0 end
  if filter.people ~= nil then return #filter.people > 0 end
  if filter.value ~= nil then return true end
  if filter.from ~= nil or filter.to ~= nil then return true end
  if filter.text ~= nil then return filter.text ~= "" end
  return false
end

local function matchesFilter(value, column, filter)
  if filter.values ~= nil then
    for _, v in ipairs(asList(value)) do
      for _, wanted in ipairs(filter.values) do
        if v == wanted then return true end
      end
    end
    return false
  elseif filter.people ~= nil then
    if isEmpty(value) then return false end
    local names = {}
    for _, id in ipairs(identity.list(value) or {}) do names[bareName(id)] = true end
    for _, wanted in ipairs(filter.people) do
      if names[bareName(wanted)] then return true end
    end
    return false
  elseif filter.value ~= nil then
    return (value == true) == filter.value
  elseif filter.from ~= nil or filter.to ~= nil then
    if isEmpty(value) then return false end
    if column.kind == "number" then value = tonumber(value) end
    if value == nil then return false end
    if filter.from ~= nil and (type(value) ~= type(filter.from) or value < filter.from) then
      return false
    end
    if filter.to ~= nil and (type(value) ~= type(filter.to) or value > filter.to) then
      return false
    end
    return true
  else
    local needle = string.lower(filter.text)
    for _, v in ipairs(asList(value)) do
      if string.find(string.lower(tostring(v)), needle, 1, true) then return true end
    end
    return false
  end
end

local function matches(item, columns, filters)
  for _, column in ipairs(columns) do
    local key = stateKey(column)
    local filter = key and filters[key]
    if isFilterActive(filter) and not matchesFilter(valueOf(column, item), column, filter) then
      return false
    end
  end
  return true
end

local function editRequested(column, obj, opts)
  local e = column.editable
  if type(e) == "function" then return e(obj) and true or false end
  if e ~= nil then return e and true or false end
  if isPageName(column, obj) then return false end
  return opts.editable == true
end

local function isEditable(column, obj, opts)
  opts = opts or {}
  if opts.readOnly then return false end
  if not column.attribute or column.value then return false end
  if column.schema and column.schema.readOnly then return false end
  if column.inferred then
    if editRequested(column, obj, opts) then
      return false, "Define a schema for " .. column.attribute .. " to edit it"
    end
    return false
  end
  if column.kind == "unknown" then return false end
  return editRequested(column, obj, opts)
end

-- Ranks: planning and saving a row order --------------------------------------

-- Gap between ranks when seeding a list or extending past either end
local STEP = 1000

local function numRank(item, field)
  local v = type(item) == "table" and item[field] or nil
  return type(v) == "number" and v or nil
end

local function planMove(items, fromIndex, toIndex, rankOf)
  local n = #items
  local nextItems = {}
  for i = 1, n do nextItems[i] = items[i] end
  if fromIndex == toIndex or fromIndex < 1 or fromIndex > n or toIndex < 1 or toIndex > n then
    return { nextItems = nextItems, updates = {} }
  end
  table.insert(nextItems, toIndex, table.remove(nextItems, fromIndex))

  local function rankAt(i)
    return i >= 1 and i <= n and rankOf(nextItems[i]) or nil
  end

  local lo, hi = toIndex, toIndex
  while true do
    local below, above = rankAt(lo - 1), rankAt(hi + 1)
    local count = hi - lo + 1
    if below ~= nil or lo == 1 then
      below = below or (above and above - (count + 1) * STEP) or 0
      above = above or below + (count + 1) * STEP
      if above - below > count then
        local updates = {}
        for i = lo, hi do
          local rank = math.floor(below + (above - below) * (i - lo + 1) / (count + 1))
          table.insert(updates, { item = nextItems[i], rank = rank })
        end
        return { nextItems = nextItems, updates = updates }
      end
    end
    if lo > 1 then lo = lo - 1 end
    if rankAt(hi + 1) ~= nil then hi = hi + 1 end
  end
end

local function persist(updates, rankAttribute)
  for i, u in ipairs(updates) do
    local ok, err = pcall(object.update, u.item, { [rankAttribute] = u.rank })
    if not ok then return i - 1, err end
  end
  return #updates, nil
end

local function sortByRank(items, rankOf)
  local position, rank = {}, {}
  for i, item in ipairs(items) do
    position[item] = i
    rank[item] = rankOf(item)
  end
  local sorted = {}
  for i, item in ipairs(items) do sorted[i] = item end
  table.sort(sorted, function(a, b)
    local ra, rb = rank[a], rank[b]
    if ra ~= rb then
      if ra == nil then return false end
      if rb == nil then return true end
      return ra < rb
    end
    return position[a] < position[b]
  end)
  return sorted
end

-- Overlay: values saved but not yet re-queried --------------------------------

local function rowKey(item, shown)
  shown = shown or item
  if type(shown) == "table" and shown.ref ~= nil then return shown.ref end
  return item
end

local function newOverlay()
  local pending = {}
  local self = {}

  function self.set(item, attribute, value)
    local slot = pending[item]
    if not slot then
      slot = {}
      pending[item] = slot
    end
    local previous = slot[attribute]
    slot[attribute] = { value = value }
    return previous
  end

  function self.restore(item, attribute, entry)
    local slot = pending[item]
    if not slot and entry == nil then return end
    if not slot then
      slot = {}
      pending[item] = slot
    end
    slot[attribute] = entry
  end

  function self.view(item)
    local shown = {}
    for k, v in pairs(item) do shown[k] = v end
    for attribute, entry in pairs(pending[item] or {}) do shown[attribute] = entry.value end
    return shown
  end

  function self.key(item, shown)
    return rowKey(item, shown or self.view(item))
  end

  return self
end

-- Rows: one table's rows apart from their DOM ---------------------------------

local function toIndex(ordered, fromItem, targetItem, before)
  local from, target
  for i, item in ipairs(ordered) do
    if item == fromItem then from = i end
    if item == targetItem then target = i end
  end
  if not from or not target or from == target then return nil end
  if before then
    return from, from < target and (target - 1) or target
  end
  return from, from < target and target or (target + 1)
end

local function newRows(spec)
  local items, columns, view = spec.items, spec.columns, spec.view
  local rankAttribute = spec.rankAttribute or "rank"
  local overlay = newOverlay()
  local filters = view.filters
  local self = { overlay = overlay }

  local function rankOf(item)
    return numRank(overlay.view(item), rankAttribute)
  end

  local sort = { column = nil, direction = nil }
  if view.sort then
    local column = columns[view.sort.index]
    if column and column.sortable and stateKey(column) == view.sort.key then
      sort.column, sort.direction = column, view.sort.direction
    end
  end

  function self.sorting() return sort.column, sort.direction end

  function self.cycle(column)
    if sort.column ~= column then
      sort.column, sort.direction = column, "asc"
    elseif sort.direction == "asc" then
      sort.direction = "desc"
    else
      sort.column, sort.direction = nil, nil
    end
    view.sort = nil
    for index, c in ipairs(columns) do
      if c == sort.column then
        view.sort = { index = index, key = stateKey(c), direction = sort.direction }
      end
    end
  end

  function self.ordered()
    if not sort.column then
      if spec.ranked then return sortByRank(items, rankOf) end
      return items
    end
    return sortRows(items, sort.column, sort.direction, overlay.view)
  end

  function self.filter(key) return filters[key] end

  function self.setFilter(key, filter)
    filters[key] = filter
    view.edited = {}
  end

  function self.clearFilters()
    for key in pairs(filters) do filters[key] = nil end
    view.edited = {}
  end

  function self.filtering()
    for _, filter in pairs(filters) do
      if isFilterActive(filter) then return true end
    end
    return false
  end

  function self.shows(item, active)
    if active == nil then active = self.filtering() end
    if not active then return true, false end
    local shown = overlay.view(item)
    if matches(shown, columns, filters) then return true, false end
    local stale = view.edited[overlay.key(item, shown)] == true
    return stale, stale
  end

  function self.visible()
    local active = self.filtering()
    local list = {}
    for _, item in ipairs(self.ordered()) do
      if self.shows(item, active) then list[#list + 1] = item end
    end
    return list
  end

  function self.markEdited(item) view.edited[overlay.key(item)] = true end

  local busy = false
  function self.move(fromItem, targetItem, before, changed)
    if busy then return false end
    local ordered = sortByRank(items, rankOf)
    local from, to = toIndex(ordered, fromItem, targetItem, before)
    if not from then return false end
    local plan = planMove(ordered, from, to, rankOf)
    if #plan.updates == 0 then return false end

    local previous = {}
    for i, u in ipairs(plan.updates) do
      previous[i] = overlay.set(u.item, rankAttribute, u.rank)
    end
    changed()

    busy = true
    local count, err = persist(plan.updates, rankAttribute)
    busy = false
    if err == nil then return true end

    for i = count + 1, #plan.updates do
      overlay.restore(plan.updates[i].item, rankAttribute, previous[i])
    end
    changed()
    return false, err
  end

  return self
end

-- What the other table pages use ----------------------------------------------

tableKit.data = {
  resolveTag = resolveTag, -- Table.md
  columns = columns, -- Table.md
  rows = newRows, -- Table.md
  stateKey = stateKey, -- Table.md, Table/Screen
  isEditable = isEditable, -- Table/Cells
  isPageName = isPageName, -- Table/Cells
  valueOf = valueOf, -- Table/Cells (filters)
  isFilterActive = isFilterActive, -- Table/Cells (filters)
  isEmpty = isEmpty, -- Table/Cells
  asList = asList, -- Table/Cells
  bareName = bareName, -- Table/Cells (filters)
}
```
