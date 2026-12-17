---
description: How data widgets show, edit, sort and filter each field kind.
---
How `widgets.table` and `widgets.board` treat each field kind (as `widgets.inputSchema.kindOf` names it): its column width, how a value is shown, the control that edits it in place, how it sorts and how it's filtered. Adding a kind is one entry here. Internal implementation of data widgets. Not a public API: it may change without notice.

An entry may set:

| Key | Meaning | When missing |
|---|---|---|
| `width` | grid track size of its column | `minmax(8rem, 1fr)` |
| `display(value, field)` | node showing a (non-empty) value | the value as text |
| `control(value, schema, onChange)` | input edited right in the cell, instead of an editor | an editor opens |
| `neverEmpty` | every value, `false` too, counts as set | `nil`, `""` and `{}` are empty |
| `sortKey(value, field)` | value to sort by | lowercased text |
| `filter` | filter control: `values`, `people`, `boolean` or `range` | `contains` |
| `rangeInput` | widget picking a `range` filter's bounds | |
| `rangeValue(value)` | value compared with a `range` filter's bounds | the value |

```space-lua
-- priority: 35
-- lazy: true
dataKit = dataKit or {}

local function parseRef(v)
  local s = tostring(v)
  local inner = s:match("^%[%[(.*)%]%]$") or s
  local target, alias = inner:match("^(.-)|(.*)$")
  target = target or inner
  return target, (alias and alias ~= "") and alias or target
end

local function refLink(v)
  local target, label = parseRef(v)
  return dom.a { class = "wiki-link", ["data-ref"] = target, dom.text(label) }
end

local function joined(nodes)
  local out = {}
  for i, n in ipairs(nodes) do
    if i > 1 then out[#out + 1] = dom.text(" ") end
    out[#out + 1] = n
  end
  return dom.span { class = "sb-data-list", out }
end

local KINDS = {
  number = {
    width = "minmax(4rem, auto)",
    sortKey = function(v) return tonumber(v) or math.huge end,
    filter = "range",
    rangeInput = "numberInput",
    rangeValue = tonumber,
  },
  boolean = {
    width = "minmax(max-content, auto)",
    neverEmpty = true,
    display = function(value)
      return dom.input { type = "checkbox", disabled = "disabled", checked = value == true and "checked" or nil }
    end,
    control = function(value, _, onChange)
      return widgets.booleanInput { value = value, onChange = onChange }
    end,
    sortKey = function(v) return v and 1 or 0 end,
    filter = "boolean",
  },
  date = {
    width = "minmax(7rem, auto)",
    filter = "range",
    rangeInput = "dateInput",
  },
  datetime = {
    width = "minmax(10rem, auto)",
    display = function(value)
      return dom.span { title = tostring(value), dom.text(date.format(value)) }
    end,
    sortKey = function(v)
      local p = date.parse(v)
      return p and p.epoch or math.huge
    end,
    filter = "range",
    rangeInput = "dateInput",
    -- Bounds are local dates
    rangeValue = function(v)
      local p = date.parse(v)
      return p and p.date or nil
    end,
  },
  enum = {
    width = "minmax(max-content, auto)",
    display = function(value, field)
      local values = field.schema and field.schema.values
      return widgets.enumChip(value, values and values[value]).html
    end,
    control = function(value, propSchema, onChange)
      local s = widgets.inputSchema.unwrap(propSchema)
      return widgets.selectInput { options = s.enum, values = s.values, value = value, onChange = onChange }
    end,
    -- In the order the schema lists the values, unknown ones last
    sortKey = function(v, field)
      local values = field.schema and field.schema.enum or {}
      for i, e in ipairs(values) do
        if e == v then return i end
      end
      return #values + 1
    end,
    filter = "values",
  },
  identities = {
    width = "minmax(6rem, auto)",
    display = function(value)
      local nodes = {}
      local names = type(value) == "table" and value or identity.list(value)
      for _, id in ipairs(names or {}) do
        nodes[#nodes + 1] = dom.span { class = "sb-data-identity", dom.text(tostring(id)) }
      end
      return joined(nodes)
    end,
    filter = "people",
  },
  tags = {
    width = "minmax(6rem, auto)",
  },
  ref = {
    display = refLink,
  },
  refs = {
    display = function(value)
      local nodes = {}
      for _, v in ipairs(dataKit.model.asList(value)) do nodes[#nodes + 1] = refLink(v) end
      return joined(nodes)
    end,
  },
}

local NONE = {}

dataKit.kinds = {
  --- The entry for `kind`; an empty one for a kind with no special treatment
  of = function(kind)
    return KINDS[kind] or NONE
  end,
  refLink = refLink,
}
```
