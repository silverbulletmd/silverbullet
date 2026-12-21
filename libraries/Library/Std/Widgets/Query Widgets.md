---
description: Register widgets so they appear in the Workbench query editor's "Display as" picker
tags: meta/api
---

`queryWidget.define` registers a widget in the Workbench query editor's "Display as" picker. The editor builds a form from the definition and writes a query that calls your function.

# Definition

Fields of a definition:

* `name` (required): unique registry id
* `label` (required): name shown in the picker
* `call` (required): the Lua name the generated query calls, any global or dotted path such as `widgets.board` or `myTimeline`. The function must take `(items, opts)` and honor `opts.readOnly`, which the preview sets
* `icon`: icon name
* `description`: one line shown in the picker
* `category`: heading the widget is listed under in the picker's Widget menu, such as `"Charts"`; widgets without one are listed under "Other"
* `docs`: the page that documents the widget, such as `"Library/Std/Widgets/Board"`: what it shows, what data it needs and examples
* `options`: list of options, shown as form controls

Fields of an option:

* `key` (required): the key in `opts`
* `schema` (required): a JSON Schema (see [[^Library/Std/APIs/Schema]]) describing the value. Its `default`, when given, is what the form shows while the option is unset; a list option's checkboxes start from it
* `label`: control label
* `auto`: text shown while the option is unset, describing its default ("Default: …")
* `advanced`: put the control under "More options"
* `off`: adds a choice with this label that writes `false`, for example `endDate = false` for "Off"

# Listing widgets

`queryWidget.list()` returns every registered definition, sorted by label: Std's and those of installed libraries. Each has the fields above, so its `call`, `description` and `options` say how to call it from a page, and its `docs` page says more.

# Schema formats

Besides plain `string`, `number`, `boolean`, enums and dates, the form understands these formats:

| format | helper | control |
|---|---|---|
| `sb-attribute` | `queryWidget.attribute { types?, wrap? }` | dropdown of the query's attributes, filtered by `types`; `wrap = "attribute"` writes `{ attribute = "rank" }` |
| `sb-attribute-values` | `queryWidget.values { of, extra? }` | chips of the values of the attribute picked in option `of` |
| `sb-fields` | `queryWidget.fields { item?, extra? }` | ordered rows of attribute pickers, called `item` (default "field"); a Label box when `extra` has a string `label`, one checkbox per boolean in `extra` |
| `sb-hour-range` | (write the schema by hand) | two hour inputs |

# Example

```lua
queryWidget.define {
  name = "timeline",
  label = "Timeline",
  icon = "chart-gantt",
  call = "myTimeline",
  options = {
    { key = "start", label = "Start", schema = queryWidget.attribute { types = { "date" } } },
    { key = "groupBy", label = "Group by", schema = queryWidget.attribute { types = { "enum" } } },
    {
      key = "lanes",
      label = "Lanes",
      schema = queryWidget.values { of = "groupBy", extra = { collapsed = schema.boolean() } },
    },
    { key = "fields", label = "Fields", schema = queryWidget.fields { extra = { editable = schema.boolean() } } },
    { key = "limit", label = "Limit", schema = schema.number(), advanced = true, off = "Show all" },
  },
}
```

# Implementation

```space-lua
-- priority: 30
queryWidget = queryWidget or {}

local queryWidgetSchema = {
  type = "object",
  required = { "name", "label", "call" },
  properties = {
    name = { type = "string" },
    label = { type = "string" },
    call = { type = "string" },
    icon = { type = "string" },
    description = { type = "string" },
    category = { type = "string" },
    docs = { type = "string" },
    options = {
      type = "array",
      items = {
        type = "object",
        required = { "key", "schema" },
        properties = {
          key = { type = "string" },
          schema = { type = "object" },
          label = { type = "string" },
          auto = { type = "string" },
          advanced = { type = "boolean" },
          off = { type = "string" },
        },
      },
    },
  },
}

--- Schema for an option holding the name of one of the query's attributes.
--- @param opts table? { types?: string[], wrap?: string }
--- @return table an `sb-attribute` schema
function queryWidget.attribute(opts)
  opts = opts or {}
  return { type = "string", format = "sb-attribute", types = opts.types, wrap = opts.wrap }
end

--- Schema for a list of values of the attribute picked in option `of`.
--- @param opts table { of: string, extra?: table } `extra` maps per-entry properties to schemas
--- @return table an `sb-attribute-values` schema
function queryWidget.values(opts)
  return {
    type = "array",
    format = "sb-attribute-values",
    of = opts.of,
    items = { type = "object", properties = opts.extra or {} },
  }
end

--- Schema for an ordered list of attributes with optional per-entry properties.
--- @param opts table? { item?: string, extra?: table } `item` names one entry ("column"); `extra` maps per-entry properties to schemas
--- @return table an `sb-fields` schema
function queryWidget.fields(opts)
  opts = opts or {}
  return {
    type = "array",
    format = "sb-fields",
    items = { type = "object", title = opts.item or "field", properties = opts.extra or {} },
  }
end

--- Every widget registered with `queryWidget.define`, from Std and from installed libraries, sorted by label.
--- @return table[] the definitions: name, label, call, icon, description, category, docs and options
function queryWidget.list()
  local defs = {}
  for _, def in pairs(config.get("queryWidgets", {})) do
    defs[#defs + 1] = def
  end
  table.sort(defs, function(a, b) return a.label < b.label end)
  return defs
end

--- Registers a widget in the query editor's "Display as" picker.
--- @param def table { name: string, label: string, call: string, icon?: string, description?: string, category?: string, docs?: string, options?: table[] }
function queryWidget.define(def)
  local checked = def
  if type(def.options) == "table" and next(def.options) == nil then
    -- An empty Lua table reaches the validator as an object, not an array
    checked = {}
    for k, v in pairs(def) do
      if k ~= "options" then checked[k] = v end
    end
  end
  local err = jsonschema.validateObject(queryWidgetSchema, checked)
  if err then
    error("queryWidget.define: " .. err)
  end
  config.setLuaValue({ "queryWidgets", def.name }, def)
end
```
