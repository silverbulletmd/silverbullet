---
description: Lane grouping, columns, fallback lanes, collapse state, and rank-aware moves for the board widget.
---
Lane model for `widgets.board`: grouping attribute resolution, column construction, dynamic `No <label>` and `Other` fallback lanes, collapse state, and optimistic rank-preserving card moves built on [[Library/Std/Widgets/DataKit/Model]] and [[Library/Std/Widgets/DataKit/Overlay]]. Internal implementation of `widgets.board`. Not a public API: it may change without notice.

```space-lua
-- priority: 25
boardKit = boardKit or {}

local MULTI_VALUE_KINDS = {
  tags = true,
  identities = true,
  refs = true,
  strings = true,
}

local UNSET_KEY = "__unset__"
local OTHER_KEY = "__other__"

local function colKeyOf(value)
  return type(value) .. ":" .. tostring(value)
end

local function isValidScalar(v)
  local t = type(v)
  return (t == "string" and v ~= "") or t == "number" or t == "boolean"
end

local function makeColumn(val, meta, entryMeta)
  return {
    key = colKeyOf(val),
    value = val,
    label = (entryMeta and entryMeta.label) or (meta and meta.label) or tostring(val),
    icon = (entryMeta and entryMeta.icon) or (meta and meta.icon) or nil,
    color = (entryMeta and entryMeta.color) or (meta and meta.color) or nil,
    tone = (entryMeta and entryMeta.tone) or (meta and meta.tone) or nil,
    collapsed = entryMeta ~= nil and entryMeta.collapsed == true,
    kind = "normal",
  }
end

local function resolveGroupBy(tag, items, opts)
  local tagSchema = tag and index.tagSchema(tag) or nil
  local props = tagSchema and tagSchema.properties or nil

  local attr = opts.groupBy
  if attr ~= nil then
    if type(attr) ~= "string" or attr == "" then
      return nil, "widgets.board: groupBy must be an attribute name"
    end
  else
    if props then
      for name, prop in pairs(props) do
        if widgets.inputSchema.kindOf(schema.unwrap(prop)) == "enum" then
          attr = name
          break
        end
      end
    end
    if not attr then
      if tag ~= nil then
        return nil, "widgets.board: specify groupBy (tag " .. tostring(tag) .. " has no enum property)"
      end
      return nil, "widgets.board: specify groupBy"
    end
  end

  local rawProp = props and props[attr] or nil
  local propSchema = rawProp and schema.unwrap(rawProp) or nil
  if propSchema then
    local propKind = widgets.inputSchema.kindOf(propSchema)
    if propSchema.type == "array" or MULTI_VALUE_KINDS[propKind] then
      return nil, 'widgets.board: groupBy attribute "' .. attr .. '" must be single-valued'
    end
  end

  for _, item in ipairs(items) do
    if type(item[attr]) == "table" then
      return nil, 'widgets.board: groupBy attribute "' .. attr .. '" must be single-valued'
    end
  end

  local inferred = false
  if not propSchema then
    if not dataKit.model.hasAttribute(items, attr) and opts.columns == nil then
      if tag ~= nil then
        return nil, 'widgets.board: the ' .. tostring(tag) .. ' schema has no property "' .. attr .. '"'
      end
      return nil, 'widgets.board: no item has attribute "' .. attr .. '"'
    end
    propSchema = dataKit.model.inferSchema(function(item) return item[attr] end, items)
    inferred = true
  end

  local kind = widgets.inputSchema.kindOf(propSchema)
  local label = (propSchema and propSchema.title) or attr
  local editable = (not opts.readOnly)
    and (not inferred)
    and (propSchema ~= nil)
    and (not propSchema.readOnly)
    and (kind ~= "unknown")
  local required = dataKit.model.propertyRequired(tagSchema, attr)

  return {
    attribute = attr,
    label = label,
    schema = propSchema,
    kind = kind,
    inferred = inferred,
    editable = editable,
    required = required,
  }
end

local function buildColumns(groupSpec, items, explicitColumns)
  local columns = {}
  local schemaValues = groupSpec.schema and groupSpec.schema.values or nil
  local seen = {}

  if explicitColumns ~= nil then
    if type(explicitColumns) ~= "table" or #explicitColumns == 0 then
      return nil, "widgets.board: columns must be a non-empty list"
    end
    for _, entry in ipairs(explicitColumns) do
      local val, entryMeta
      if type(entry) == "table" then
        val = entry.value
        entryMeta = entry
      else
        val = entry
      end
      if not isValidScalar(val) then
        return nil, "widgets.board: column value must be a non-empty string, number, or boolean"
      end
      local key = colKeyOf(val)
      if seen[key] then
        return nil, 'widgets.board: duplicate column "' .. tostring(val) .. '"'
      end
      seen[key] = true
      columns[#columns + 1] = makeColumn(val, schemaValues and schemaValues[val] or nil, entryMeta)
    end
    return columns
  end

  if groupSpec.kind == "enum" then
    local enumVals = groupSpec.schema and groupSpec.schema.enum or {}
    for _, val in ipairs(enumVals) do
      local key = colKeyOf(val)
      if not seen[key] then
        seen[key] = true
        columns[#columns + 1] = makeColumn(val, schemaValues and schemaValues[val] or nil, nil)
      end
    end
    return columns
  end

  local attr = groupSpec.attribute
  for _, item in ipairs(items) do
    local val = item[attr]
    if not dataKit.model.isEmpty(val) then
      local key = colKeyOf(val)
      if not seen[key] then
        seen[key] = true
        columns[#columns + 1] = makeColumn(val, schemaValues and schemaValues[val] or nil, nil)
      end
    end
  end
  return columns
end

local function newModel(spec)
  local items = spec.items or {}
  local groupSpec = spec.groupSpec
  local baseColumns = spec.columns or {}
  local explicitColumns = spec.explicitColumns == true
  local view = spec.view or {}
  view.collapsed = view.collapsed or {}
  local ranked = spec.ranked == true
  local rankAttribute = spec.rankAttribute or "rank"
  local readOnly = spec.readOnly == true
  local attr = groupSpec.attribute

  local overlay = dataKit.overlay.new()
  local self = { overlay = overlay }

  local unsetLane = {
    key = UNSET_KEY,
    value = nil,
    label = "No " .. groupSpec.label,
    kind = "unset",
    collapsed = false,
  }
  local otherLane = {
    key = OTHER_KEY,
    value = nil,
    label = "Other",
    kind = "other",
    collapsed = false,
  }

  local baseByKey = {}
  for _, col in ipairs(baseColumns) do
    baseByKey[col.key] = col
  end

  local function rankOf(item)
    return dataKit.overlay.numRank(overlay.view(item), rankAttribute)
  end

  local function bucketKey(item)
    local shown = overlay.view(item)
    local v = shown[attr]
    if dataKit.model.isEmpty(v) then
      return UNSET_KEY
    end
    local key = colKeyOf(v)
    if baseByKey[key] then
      return key
    end
    if not explicitColumns then
      return OTHER_KEY
    end
    return nil
  end

  function self.columns()
    local hasUnset, hasOther = false, false
    for _, item in ipairs(items) do
      local k = bucketKey(item)
      if k == UNSET_KEY then
        hasUnset = true
      elseif k == OTHER_KEY then
        hasOther = true
      end
      if hasUnset and hasOther then break end
    end
    local list = {}
    for _, col in ipairs(baseColumns) do
      list[#list + 1] = col
    end
    if hasUnset then list[#list + 1] = unsetLane end
    if hasOther then list[#list + 1] = otherLane end
    return list
  end

  function self.columnByKey(key)
    if baseByKey[key] then return baseByKey[key] end
    for _, col in ipairs(self.columns()) do
      if col.key == key then return col end
    end
    return nil
  end

  function self.laneOf(item)
    return bucketKey(item)
  end

  function self.cards(colKey)
    local list = {}
    for _, item in ipairs(items) do
      if bucketKey(item) == colKey then
        list[#list + 1] = item
      end
    end
    if ranked then
      return dataKit.overlay.sortByRank(list, rankOf)
    end
    return list
  end

  function self.canDropInLane(col)
    return groupSpec.editable
      and not readOnly
      and col ~= nil
      and col.kind ~= "other"
      and not (col.kind == "unset" and groupSpec.required)
  end

  function self.isCollapsed(col)
    if not col then return false end
    if view.collapsed[col.key] ~= nil then
      return view.collapsed[col.key] == true
    end
    return col.collapsed == true
  end

  function self.toggleCollapsed(col)
    if not col then return false end
    local nextState = not self.isCollapsed(col)
    view.collapsed[col.key] = nextState
    return nextState
  end

  local function indexOf(list, item)
    for i, other in ipairs(list) do
      if other == item then return i end
    end
    return nil
  end

  -- Moves `item` into lane `col` (its own lane or another one) at `position`:
  -- `{ mode = "prepend" | "append" | "before" | "after", targetItem? }`.
  -- Another lane sets the groupBy attribute (removes it for `No <label>`);
  -- with `ranked`, the item is inserted into that lane's rank order, in the
  -- same write. Appending below unranked cards leaves the item unranked.
  function self.moveToLane(item, col, position, changed)
    if overlay.busy or readOnly or not item or not col then return false end
    position = position or {}
    local mode = position.mode or "append"
    local sameLane = bucketKey(item) == col.key
    if sameLane and not ranked then return false end
    if not sameLane and not self.canDropInLane(col) then return false end
    local laneChanges = {}
    if not sameLane then laneChanges[1] = { attr, col.value } end
    if not ranked then
      return overlay.commit({ { item = item, changes = laneChanges } }, changed)
    end

    local laneCards = self.cards(col.key)
    local others = {}
    for _, card in ipairs(laneCards) do
      if card ~= item then others[#others + 1] = card end
    end
    local toIndex
    if mode == "prepend" then
      toIndex = 1
    elseif mode == "append" then
      toIndex = #others + 1
    elseif mode == "before" or mode == "after" then
      local at = indexOf(others, position.targetItem)
      if not at then return false end
      toIndex = mode == "before" and at or at + 1
    else
      return false
    end
    if sameLane and indexOf(laneCards, item) == toIndex then return false end

    local itemRanked = rankOf(item) ~= nil
    if mode == "append" and #others > 0 and rankOf(others[#others]) == nil
      and (itemRanked or not sameLane) then
      local changes = laneChanges
      if itemRanked then changes[#changes + 1] = { rankAttribute, nil } end
      return overlay.commit({ { item = item, changes = changes } }, changed)
    end

    local plan = dataKit.overlay.planInsert(others, item, toIndex, rankOf)
    if #plan.updates == 0 then return false end
    local writes = {}
    for i, u in ipairs(plan.updates) do
      local changes = { { rankAttribute, u.rank } }
      if u.item == item then
        for _, change in ipairs(laneChanges) do table.insert(changes, 1, change) end
      end
      writes[i] = { item = u.item, changes = changes }
    end
    return overlay.commit(writes, changed)
  end

  return self
end

boardKit.lanes = {
  resolveGroupBy = resolveGroupBy,
  buildColumns = buildColumns,
  model = newModel,
}
```
