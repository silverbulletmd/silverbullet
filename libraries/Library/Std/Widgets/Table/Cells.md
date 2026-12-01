---
description: |
  Cells and column filters of the table widget: display, editing and saving.
---
Each filterable column's filter control in the table widget (its cells are [[Library/Std/Widgets/DataKit/Fields]]). Internal implementation of `widgets.table`. Not a public API: it may change without notice.

```space-lua
-- priority: 25
tableKit = tableKit or {}

local function filterKind(column)
  local kind = column.kind
  if kind == "enum" then return "values" end
  if kind == "identities" then return "people" end
  if kind == "boolean" then return "boolean" end
  if kind == "number" or kind == "date" then return "range" end
  return "contains"
end

local function namesOf(value)
  if value == nil then return {} end
  if type(value) == "table" then return value end
  return identity.list(value) or {}
end

local function distinctPeople(rows, column)
  local seen, names = {}, {}
  for _, row in ipairs(rows) do
    for _, id in ipairs(namesOf(dataKit.model.valueOf(column, row))) do
      local key = dataKit.model.bareName(id)
      if not seen[key] then
        seen[key] = true
        names[#names + 1] = tostring(id)
      end
    end
  end
  table.sort(names, function(a, b) return dataKit.model.bareName(a) < dataKit.model.bareName(b) end)
  return names
end

local function checkboxes(options, selected, labelOf, emit)
  local picked = {}
  for _, v in ipairs(selected or {}) do picked[dataKit.model.bareName(v)] = true end
  local nodes = {}
  for _, option in ipairs(options) do
    local key = dataKit.model.bareName(option)
    nodes[#nodes + 1] = dom.label {
      class = "sb-in-option sb-table-filter-option",
      dom.input {
        type = "checkbox",
        checked = picked[key] and "checked" or nil,
        onchange = function(e)
          picked[key] = e.target.checked and true or nil
          local list = {}
          for _, o in ipairs(options) do
            if picked[dataKit.model.bareName(o)] then list[#list + 1] = o end
          end
          emit(list)
        end,
      },
      labelOf(option),
    }
  end
  return dom.div { class = "sb-table-filter-options", nodes }
end

local function booleanBody(current, change)
  local choices = { { "Any", nil }, { "Yes", true }, { "No", false } }
  local buttons = {}
  local function mark()
    for i, choice in ipairs(choices) do
      local on = choice[2] == (current and current.value)
      buttons[i].setAttribute("aria-pressed", on and "true" or "false")
    end
  end
  for i, choice in ipairs(choices) do
    buttons[i] = dom.button {
      type = "button",
      class = "sb-in-option sb-table-filter-choice",
      onclick = function()
        current = choice[2] ~= nil and { value = choice[2] } or nil
        mark()
        change(current)
      end,
      dom.text(choice[1]),
    }
  end
  mark()
  return dom.div { class = "sb-table-filter-options", buttons }
end

local function rangeBody(column, current, change)
  current = current or {}
  local range = { from = current.from, to = current.to }
  local function emit(key, value)
    range[key] = value
    if range.from == nil and range.to == nil then return change(nil) end
    change({ from = range.from, to = range.to })
  end
  local function field(label, key)
    local input
    if column.kind == "date" then
      input = widgets.dateInput { value = range[key], onChange = function(v) emit(key, v) end }
    else
      input = widgets.numberInput { value = range[key], onChange = function(v) emit(key, v) end }
    end
    return dom.label {
      class = "sb-table-filter-field",
      dom.span { dom.text(label) },
      dataKit.fields.node(input),
    }
  end
  return dom.div { class = "sb-table-filter-options", field("From", "from"), field("To", "to") }
end

local function containsBody(current, change)
  return dom.input {
    type = "text",
    class = "sb-table-filter-text",
    placeholder = "Contains…",
    value = current and current.text or "",
    oninput = function(e) change({ text = e.target.value }) end,
  }
end

local function filterControl(column, rows, current, onChange)
  local kind = filterKind(column)
  local label = column.label or column.attribute or ""
  local root, button, popover
  local stops = {}

  local function change(filter)
    if filter ~= nil and not tableKit.data.isFilterActive(filter) then filter = nil end
    current = filter
    button.setAttribute("aria-pressed", filter ~= nil and "true" or "false")
    onChange(filter)
  end

  local function close(refocus)
    if not popover then return end
    -- Claim it before anything that can yield, so that Escape and an outside
    -- click closing it together don't both remove it
    local closing, stopping = popover, stops
    popover, stops = nil, {}
    for _, stop in ipairs(stopping) do stop() end
    closing.remove()
    root.classList.remove("sb-in-menu-open")
    button.setAttribute("aria-expanded", "false")
    if refocus then button.focus() end
  end

  local function body()
    if kind == "values" then
      local meta = column.schema and column.schema.values
      return checkboxes(column.schema and column.schema.enum or {},
        current and current.values, function(v)
          return widgets.enumChip(v, meta and meta[v]).html
        end, function(list) change({ values = list }) end)
    elseif kind == "people" then
      return checkboxes(distinctPeople(rows, column),
        current and current.people, function(name)
          return dom.span { dom.text(name) }
        end, function(list) change({ people = list }) end)
    elseif kind == "boolean" then
      return booleanBody(current, change)
    elseif kind == "range" then
      return rangeBody(column, current, change)
    end
    return containsBody(current, change)
  end

  local function open()
    popover = dom.div {
      class = "sb-in-dropdown sb-table-filter-popover",
      role = "dialog",
      ["aria-label"] = "Filter " .. label,
      body(),
    }
    root.appendChild(popover)
    root.classList.add("sb-in-menu-open")
    button.setAttribute("aria-expanded", "true")
    local controller = js.new(js.window.AbortController)
    js.window.document.addEventListener("keydown", function(e)
      if not root.isConnected then return close(false) end
      if e.key == "Escape" then
        e.preventDefault()
        e.stopPropagation()
        close(root.contains(js.window.document.activeElement))
      end
    end, { capture = true, signal = controller.signal })
    stops[#stops + 1] = function() controller.abort() end
    stops[#stops + 1] = widgets.inputMenus.onOutsideClick(root, function() close(false) end)
    local field = popover.querySelector("input[type=text]")
    if field then field.focus() end
  end

  button = dom.button {
    type = "button",
    class = "sb-table-filter",
    title = "Filter by " .. label,
    ["aria-label"] = "Filter by " .. label,
    ["aria-haspopup"] = "dialog",
    ["aria-expanded"] = "false",
    ["aria-pressed"] = tableKit.data.isFilterActive(current) and "true" or "false",
    onclick = function(e)
      e.preventDefault()
      if popover then return close(false) end
      open()
    end,
  }
  root = dom.span { class = "sb-in-menu-root sb-table-filter-root", button }
  return root, function() close(false) end
end

tableKit.cells = {
  filterControl = filterControl, -- Table.md
}
```
