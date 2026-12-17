---
description: Shared schema resolution, field metadata, value reading and editability for data widgets.
---
Shared field model for `widgets.table`, `widgets.board` and `widgets.calendar`: tag schema resolution, field definitions and type inference, value lookup, and editability checks. Internal implementation of data widgets. Not a public API: it may change without notice.

```space-lua
-- priority: 30
-- lazy: true
dataKit = dataKit or {}

local GENERIC_TAGS = { page = true, task = true, item = true, data = true }
local SKIPPED_ATTRIBUTES = { name = true, ref = true, tag = true, page = true }
-- Index bookkeeping that is no use as a default field when there is no schema
local INTERNAL_ATTRIBUTES = {
  ref = true, tag = true, page = true, pos = true, range = true, itag = true, itags = true,
}
-- File metadata of pages, bookkeeping like the index's own keys
local PAGE_METADATA = {
  perm = true, contentType = true, size = true, created = true, lastModified = true,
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

local function hasAttribute(items, attr)
  for _, row in ipairs(items) do
    if row[attr] ~= nil then return true end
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

local function isNameColumn(col)
  return col.attribute == "name" and col.value == nil
end

local function isPageName(col, obj)
  return isNameColumn(col) and type(obj) == "table" and obj.tag == "page"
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

local function inferSchema(readFn, items)
  local found, kind
  for _, row in ipairs(items) do
    local v = readFn(row)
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

local function valueOf(col, obj)
  if col.value then
    local ok, v = pcall(col.value, obj)
    if ok then return v end
    return nil
  end
  if col.attribute then return obj[col.attribute] end
  return nil
end

local function stateKey(col)
  return col.key or col.attribute
end

local function typeSchema(name)
  if name == "number" then return schema.number() end
  if name == "boolean" then return schema.boolean() end
  if name == "date" then return schema.date() end
  if name == "datetime" then return schema.dateTime() end
  if name == "ref" then return schema.ref() end
  if name == "text" or name == "markdown" then return schema.string() end
  if name == "url" then return { type = "string", format = "uri" } end
  return nil
end

local function buildField(tagSchema, spec, items, pageRows, position)
  tagSchema = tagSchema or {}
  local computed = spec.value ~= nil
  local field = {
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
    propSchema = inferSchema(function(row) return valueOf(field, row) end, items)
    field.inferred = true
  end
  field.schema = propSchema
  if propSchema then
    field.kind = widgets.inputSchema.kindOf(propSchema)
  else
    field.kind = "render"
  end
  field.label = spec.label
    or (propSchema and propSchema.title)
    or spec.attribute
  field.width = spec.width or dataKit.kinds.of(field.kind).width or DEFAULT_WIDTH
  return field
end

-- The fields for `specs` (or, without specs, for the attributes the items
-- have). `prefix` starts the errors; `opts` is `{ allowSortFilter?, exclude?,
-- includeName? }`
local function fields(prefix, tag, items, specs, opts)
  opts = opts or {}
  local allowSortFilter = opts.allowSortFilter ~= false
  local exclude = opts.exclude or {}
  local includeName = opts.includeName ~= false
  local tagSchema = tag and index.tagSchema(tag) or {}
  local pageRows = isPageRows(tag, items)
  if not specs then
    specs = {}
    local custom = tag ~= nil and not GENERIC_TAGS[tag]
    if pageRows and includeName and not exclude.name then
      specs[#specs + 1] = { attribute = "name" }
    end
    local skip = { name = true, tags = true }
    for attr in pairs(PAGE_METADATA) do skip[attr] = true end
    for attr in pairs(INTERNAL_ATTRIBUTES) do skip[attr] = true end
    for attr in pairs(exclude) do
      if exclude[attr] then skip[attr] = true end
    end
    local function skipProperties(tagName)
      local s = tagName and index.tagSchema(tagName)
      for attr in pairs(s and s.properties or {}) do skip[attr] = true end
    end
    for _, row in ipairs(items) do skipProperties(row.tag) end
    skipProperties(tag)
    if custom then
      for attr, _ in pairs(tagSchema.properties or {}) do
        if not SKIPPED_ATTRIBUTES[attr] and not exclude[attr] and hasAttribute(items, attr) then
          specs[#specs + 1] = { attribute = attr }
        end
      end
    end
    if not pageRows and includeName and not exclude.name and hasAttribute(items, "name") then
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
  local result = {}
  for position, spec in ipairs(specs) do
    if spec.type ~= nil and typeSchema(spec.type) == nil then
      return nil, prefix .. ": unknown column type " .. tostring(spec.type)
    end
    if allowSortFilter then
      if spec.sortable ~= nil and type(spec.sortable) ~= "boolean" then
        return nil, prefix .. ": sortable takes true or false; use value(obj) for computed sorting"
      end
      if spec.filter ~= nil and type(spec.filter) ~= "boolean" then
        return nil, prefix .. ": filter takes true or false"
      end
      if (spec.sortable == true or spec.filter == true) and spec.attribute == nil and spec.value == nil then
        return nil, prefix .. ": column " .. tostring(spec.label or position)
          .. " needs attribute or value to sort or filter"
      end
    else
      if spec.sortable ~= nil then
        return nil, prefix .. ": sortable is not supported"
      end
      if spec.filter ~= nil then
        return nil, prefix .. ": filter is not supported"
      end
    end
    local hasProperty = tagSchema.properties and tagSchema.properties[spec.attribute]
    if spec.attribute and not spec.value and not spec.schema and spec.type == nil
      and not spec.render and not hasProperty
      and not (pageRows and isNameColumn(spec))
      and not hasAttribute(items, spec.attribute) then
      if tag then
        return nil, prefix .. ": the " .. tag .. " schema has no property " .. spec.attribute
      end
      return nil, prefix .. ": no row has the attribute " .. spec.attribute
    end
    result[#result + 1] = buildField(tagSchema, spec, items, pageRows, position)
  end
  return result
end

-- The one field option `name` (an attribute name, field spec, or
-- `function(obj)`, such as a card's title) describes for `items` of `tag`;
-- `prefix` starts the errors
local function singleField(prefix, name, tag, items, opt)
  local invalid = prefix .. ": " .. name .. " must be an attribute name, field spec, or function"
  local pageRows = isPageRows(tag, items)
  local tagSchema = tag and index.tagSchema(tag) or {}
  if type(opt) == "string" then
    if opt == "" then return nil, invalid end
    return buildField(tagSchema, { attribute = opt }, items, pageRows, 1)
  elseif type(opt) == "function" then
    return buildField(tagSchema, { render = opt }, items, pageRows, 1)
  elseif type(opt) == "table" then
    local list, err = fields(prefix, tag, items, { opt }, { allowSortFilter = false })
    if not list then return nil, err end
    return list[1]
  end
  return nil, invalid
end

-- The first enum property of `tagSchema` that `accept` (when given) takes:
-- its name and unwrapped schema
local function firstEnum(tagSchema, accept)
  for name, prop in pairs(tagSchema and tagSchema.properties or {}) do
    local propSchema = schema.unwrap(prop)
    if widgets.inputSchema.kindOf(propSchema) == "enum" and (accept == nil or accept(propSchema)) then
      return name, propSchema
    end
  end
  return nil
end

local function editRequested(field, obj, opts)
  local e = field.editable
  if type(e) == "function" then return e(obj) and true or false end
  if e ~= nil then return e and true or false end
  if isPageName(field, obj) then return false end
  return opts.editable == true
end

local function isEditable(field, obj, opts)
  opts = opts or {}
  if opts.readOnly then return false end
  if not field.attribute or field.value then return false end
  if field.schema and field.schema.readOnly then return false end
  if field.inferred then
    if editRequested(field, obj, opts) then
      return false, "Define a schema for " .. field.attribute .. " to edit it"
    end
    return false
  end
  if field.kind == "unknown" then return false end
  return editRequested(field, obj, opts)
end

local function propertyRequired(tagSchema, attr)
  if type(tagSchema) ~= "table" or type(tagSchema.required) ~= "table" or attr == nil then
    return false
  end
  for _, name in ipairs(tagSchema.required) do
    if name == attr then return true end
  end
  return false
end

-- Checks the options `widgets.table` and `widgets.board` share (`tag`,
-- `reorder`, `actions`; `name` prefixes the errors) and turns on `readOnly`
-- in read-only mode. Returns `{ opts, ranked, rankAttribute, actions }`, or
-- nil and an error
local function options(name, opts)
  if not opts.readOnly and system.getMode() ~= "rw" then
    local copy = {}
    for k, v in pairs(opts) do copy[k] = v end
    copy.readOnly = true
    opts = copy
  end
  if opts.tag and not index.tagSchema(opts.tag) then
    return nil, name .. ": the tag " .. tostring(opts.tag) .. " has no schema"
  end
  local reorder = opts.reorder
  if reorder ~= nil and reorder ~= false and reorder ~= true then
    local valid = type(reorder) == "table" and next(reorder) == "attribute"
      and next(reorder, "attribute") == nil
      and type(reorder.attribute) == "string" and reorder.attribute ~= ""
    if not valid then
      return nil, name .. ': reorder takes true or { attribute = "…" }'
    end
  end
  local actions, actionsError = dataKit.actions.validate(opts.actions, name)
  if not actions then return nil, actionsError end
  return {
    opts = opts,
    ranked = reorder and true or false,
    rankAttribute = type(reorder) == "table" and reorder.attribute or "rank",
    actions = actions,
  }
end

local function limitOption(name, key, value, default)
  if value == nil then return default end
  if value == false then return math.huge end
  if type(value) ~= "number" or value < 1 or value ~= math.floor(value) then
    return nil, name .. ": " .. key .. " takes a positive whole number or false"
  end
  return value
end

dataKit.model = {
  options = options,
  limitOption = limitOption,
  resolveTag = resolveTag,
  isPageRows = isPageRows,
  hasAttribute = hasAttribute,
  isEmpty = isEmpty,
  asList = asList,
  bareName = bareName,
  isNameColumn = isNameColumn,
  isPageName = isPageName,
  valueOf = valueOf,
  stateKey = stateKey,
  typeSchema = typeSchema,
  inferSchema = inferSchema,
  buildField = buildField,
  fields = fields,
  singleField = singleField,
  firstEnum = firstEnum,
  isEditable = isEditable,
  propertyRequired = propertyRequired,
}
```
