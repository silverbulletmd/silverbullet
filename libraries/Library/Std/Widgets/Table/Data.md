---
description: The table widget's data, columns, sorting, filtering, ranks and its rows' model.
---
The table widget's rows and columns apart from the DOM: sorting and filtering, and `tableKit.data.rows`, one table's row model (order, visibility, moves), built on [[Library/Std/Widgets/DataKit/Model]] and [[Library/Std/Widgets/DataKit/Overlay]]. Internal implementation of `widgets.table`. Not a public API: it may change without notice.

```space-lua
-- priority: 25
tableKit = tableKit or {}

local function normalize(v, column)
  if dataKit.model.isEmpty(v) then return nil end
  if type(v) == "table" then
    v = v[1]
    if dataKit.model.isEmpty(v) then return nil end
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
    entries[i] = { item = item, key = normalize(dataKit.model.valueOf(column, row), column), index = i }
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
    for _, v in ipairs(dataKit.model.asList(value)) do
      for _, wanted in ipairs(filter.values) do
        if v == wanted then return true end
      end
    end
    return false
  elseif filter.people ~= nil then
    if dataKit.model.isEmpty(value) then return false end
    local names = {}
    for _, id in ipairs(identity.list(value) or {}) do names[dataKit.model.bareName(id)] = true end
    for _, wanted in ipairs(filter.people) do
      if names[dataKit.model.bareName(wanted)] then return true end
    end
    return false
  elseif filter.value ~= nil then
    return (value == true) == filter.value
  elseif filter.from ~= nil or filter.to ~= nil then
    if dataKit.model.isEmpty(value) then return false end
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
    for _, v in ipairs(dataKit.model.asList(value)) do
      if string.find(string.lower(tostring(v)), needle, 1, true) then return true end
    end
    return false
  end
end

local function matches(item, columns, filters)
  for _, column in ipairs(columns) do
    local key = dataKit.model.stateKey(column)
    local filter = key and filters[key]
    if isFilterActive(filter) and not matchesFilter(dataKit.model.valueOf(column, item), column, filter) then
      return false
    end
  end
  return true
end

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
  local overlay = dataKit.overlay.new()
  local filters = view.filters
  local self = { overlay = overlay }

  local function rankOf(item)
    return dataKit.overlay.numRank(overlay.view(item), rankAttribute)
  end

  local sort = { column = nil, direction = nil }
  if view.sort then
    local column = columns[view.sort.index]
    if column and column.sortable and dataKit.model.stateKey(column) == view.sort.key then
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
        view.sort = { index = index, key = dataKit.model.stateKey(c), direction = sort.direction }
      end
    end
  end

  function self.ordered()
    if not sort.column then
      if spec.ranked then return dataKit.overlay.sortByRank(items, rankOf) end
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

  function self.move(fromItem, targetItem, before, changed)
    if overlay.busy then return false end
    local ordered = dataKit.overlay.sortByRank(items, rankOf)
    local from, to = toIndex(ordered, fromItem, targetItem, before)
    if not from then return false end
    local plan = dataKit.overlay.planMove(ordered, from, to, rankOf)
    if #plan.updates == 0 then return false end
    local writes = {}
    for i, u in ipairs(plan.updates) do
      writes[i] = { item = u.item, changes = { { rankAttribute, u.rank } } }
    end
    return overlay.commit(writes, changed)
  end

  return self
end

tableKit.data = {
  rows = newRows, -- Table.md
  isFilterActive = isFilterActive, -- Table/Cells
}
```
