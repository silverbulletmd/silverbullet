---
description: Cells and column filters of the table widget: display, editing and saving.
---
The table widget's cells: what a read-only cell shows, editable cells and their overlay editor, the writers that save a value (an attribute with `object.update`, a page's `name` by renaming the page), and each filterable column's filter control. Internal implementation of `widgets.table`. Not a public API: it may change without notice.

```space-lua
-- priority: 25
tableKit = tableKit or {}

-- Helpers ---------------------------------------------------------------------

local function node(v)
  if type(v) == "table" and v._isWidget and v.html ~= nil then return v.html end
  return v
end

-- Display: a read-only cell's content -----------------------------------------

local function text(v)
  return dom.span { dom.text(tostring(v)) }
end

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
  for i, node in ipairs(nodes) do
    if i > 1 then out[#out + 1] = dom.text(" ") end
    out[#out + 1] = node
  end
  return dom.span { class = "sb-table-list", out }
end

local function invalidText(message)
  return dom.span { ["aria-invalid"] = "true", dom.text(tostring(message)) }
end

local function renderResult(rendered)
  if rendered == nil or rendered == false then return dom.span {} end
  if type(rendered) == "string" or type(rendered) == "number" or type(rendered) == "boolean" then
    return text(rendered)
  end
  return dom.span { class = "sb-table-render", node(rendered) }
end

local function cellValueText(value)
  if type(value) == "table" then
    local parts = {}
    for i, v in ipairs(value) do parts[i] = tostring(v) end
    return table.concat(parts, ", ")
  end
  return tostring(value)
end

local function display(column, obj)
  if column.render then
    local ok, node = pcall(function() return renderResult(column.render(obj)) end)
    if not ok then return invalidText(node) end
    return node
  end
  local value
  if column.value then
    local ok, computed = pcall(column.value, obj)
    if not ok then return invalidText(computed) end
    value = computed
  else
    value = obj[column.attribute]
  end
  if column.kind ~= "boolean" and tableKit.data.isEmpty(value) then return dom.span {} end
  if value ~= nil and column.schema and not column.inferred and jsonschema.validateObject(column.schema, value) then
    return dom.span { ["aria-invalid"] = "true", dom.text(cellValueText(value)) }
  end
  if column.kind == "boolean" then
    return dom.input {
      type = "checkbox",
      disabled = "disabled",
      checked = value == true and "checked" or nil,
    }
  end
  local kind = column.kind
  if tableKit.data.isPageName(column, obj) then
    return dom.a { class = "wiki-link", ["data-ref"] = tostring(value), dom.text(tostring(value)) }
  elseif kind == "enum" then
    local values = column.schema and column.schema.values
    return widgets.enumChip(value, values and values[value]).html
  elseif kind == "identities" then
    local nodes = {}
    local names = type(value) == "table" and value or identity.list(value)
    for _, id in ipairs(names or {}) do
      nodes[#nodes + 1] = dom.span { class = "sb-table-identity", dom.text(tostring(id)) }
    end
    return joined(nodes)
  elseif kind == "ref" then
    return refLink(value)
  elseif kind == "refs" then
    local nodes = {}
    for _, v in ipairs(tableKit.data.asList(value)) do nodes[#nodes + 1] = refLink(v) end
    return joined(nodes)
  end
  return text(cellValueText(value))
end

-- Editing: editable cells and saving their values -----------------------------

local function validationProblem(schema, value)
  if schema == nil then return nil end
  return jsonschema.validateObject(schema, value)
end

-- Writes the column's attribute. An empty value (nil, "" or an empty list)
-- removes it; any other value must satisfy the column's schema.
local attributeWriter = {}

function attributeWriter.plan(column, shown, value) return "save", value end

function attributeWriter.changes(column, value) return { { column.attribute, value } } end

function attributeWriter.save(column, item, value)
  local attribute = column.attribute
  if tableKit.data.isEmpty(value) then
    local ok, err = pcall(object.update, item, {}, { remove = { attribute } })
    if not ok then return { ok = false, error = tostring(err) } end
    return { ok = true }
  end
  local problem = validationProblem(column.schema, value)
  if problem then return { ok = false, error = tostring(problem) } end
  local ok, err = pcall(object.update, item, { [attribute] = value })
  if not ok then return { ok = false, error = tostring(err) } end
  return { ok = true }
end

-- Renames a page (`index.renamePageCommand`, which moves the file and
-- updates links to it, without asking) instead of writing its `name`.
local renameWriter = {}

-- The name is trimmed, an unchanged name is skipped, and an empty name or one
-- another page has is refused. A change of case only isn't checked against
-- existing pages, which may find the page itself.
function renameWriter.plan(column, shown, value)
  local name = value == nil and "" or tostring(value):match("^%s*(.-)%s*$")
  if name == shown.name then return "skip" end
  if name == "" then return "refuse", "A page needs a name" end
  local caseOnly = name:lower() == tostring(shown.name):lower()
  if not caseOnly and space.pageExists(name) then
    return "refuse", 'Page "' .. name .. '" already exists'
  end
  return "save", name
end

-- A page's `ref` is its name: the row's key (`overlay.key`) is
-- the new name as soon as the overlay shows it, as it will be once re-queried
function renameWriter.changes(column, value) return { { "name", value }, { "ref", value } } end

function renameWriter.save(column, item, value, shown)
  local ok, renamed = pcall(system.invokeFunction, "index.renamePageCommand",
    { oldPage = shown.name, page = value })
  if not ok then return { ok = false, error = tostring(renamed) } end
  if renamed == false then return { ok = false, reported = true } end
  return { ok = true }
end

local function writerFor(column, obj)
  if tableKit.data.isPageName(column, obj) then return renameWriter end
  return attributeWriter
end

local listKinds = { tags = true, identities = true, refs = true, strings = true }

local function focusWhenShown(box, cell, field, caret)
  tableKit.screen.whenShown(field, function()
    tableKit.screen.placeEditor(box, cell)
    field.focus()
    if caret ~= nil then pcall(function() field.setSelectionRange(caret, caret) end) end
  end)
end

local function newCell(state, opts, column, item)
  local attribute = column.attribute
  local view = state.view or {}
  local overlay = state.overlay
  local writer = writerFor(column, item)
  local cell = dom.div {
    class = "sb-table-cell",
    role = "cell",
    ["data-attribute"] = attribute,
  }
  local fill, openEditor
  local clickable = false
  local editorOpen = false

  local function fail(message)
    editor.flashNotification("Failed to save " .. attribute .. ": " .. message, "error")
  end

  local function commit(value)
    cell.removeAttribute("aria-invalid")
    local shown = overlay.view(item)
    local action, planned = writer.plan(column, shown, value)
    if action == "skip" then return end
    if action == "refuse" then
      fill()
      return editor.flashNotification(planned, "error")
    end
    value = planned
    local changes = writer.changes(column, value)
    local previous = {}
    for i, change in ipairs(changes) do previous[i] = overlay.set(item, change[1], change[2]) end
    fill()
    local result = writer.save(column, item, value, shown)
    if not result.ok then
      for i, change in ipairs(changes) do overlay.restore(item, change[1], previous[i]) end
      fill()
      if result.error then fail(result.error) end
    elseif state.onSaved then
      state.onSaved(item)
    end
  end

  local function commitPick(value)
    local problem = validationProblem(column.schema, value)
    if problem and not tableKit.data.isEmpty(value) then
      cell.setAttribute("aria-invalid", "true")
      fill()
      return fail(tostring(problem))
    end
    commit(value)
  end

  local function leaveEditor()
    editorOpen = false
    state.editors = state.editors - 1
    state.editing = state.editors > 0
    if not state.editing and state.onIdle then state.onIdle() end
  end

  function openEditor(record)
    if editorOpen then return end
    editorOpen = true
    state.editors = state.editors + 1
    state.editing = true
    if state.onBusy then state.onBusy() end
    local shown = overlay.view(item)
    if record then
      record.owner = cell
    else
      record = { key = overlay.key(item, shown), attribute = attribute, owner = cell }
    end
    view.editor = record
    local box, field
    local function close()
      if not editorOpen then return false end
      leaveEditor()
      cell.removeAttribute("aria-invalid")
      if view.editor == record and (record.owner == cell or not record.owner.isConnected) then
        view.editor = nil
      end
      return true
    end
    local kind = widgets.inputSchema.kindOf(column.schema)
    local listKind = listKinds[kind] and kind
    local raw = shown[attribute]
    local input = node(widgets.schemaInput(column.schema, {
      value = listKind and objectForm.listItems(raw, listKind) or raw,
      onChange = function(value)
        if not editorOpen then return end
        if listKind then value = objectForm.listValue(value or {}, raw, listKind) end
        local problem = validationProblem(column.schema, value)
        if problem and not tableKit.data.isEmpty(value) then
          cell.setAttribute("aria-invalid", "true")
          if field then field.setAttribute("aria-invalid", "true") end
          return fail(tostring(problem))
        end
        if close() then
          fill()
          commit(value)
        end
      end,
    }))
    box = dom.span {
      class = "sb-table-editor",
      oninput = function(e)
        if e.target == field and view.editor == record then
          record.draft = field.value
          local ok, caret = pcall(function() return field.selectionStart end)
          record.caret = ok and caret or nil
        end
      end,
      onkeydown = function(e)
        if e.key == "Escape" then
          e.preventDefault()
          e.stopPropagation()
          if close() then fill() end
        elseif e.key == "Enter" and not e.shiftKey and e.target.tagName == "TEXTAREA" then
          if editorOpen and cell.getAttribute("aria-invalid") ~= "true" and close() then fill() end
        end
      end,
      onfocusout = function()
        js.window.setTimeout(function()
          if not editorOpen then return end
          if box.contains(js.window.document.activeElement) then return end
          if close() then fill() end
        end, 0)
      end,
      input,
    }
    tableKit.screen.markScrolling(cell.closest(".sb-table"))
    cell.classList.add("sb-table-cell-editing")
    local editButton = cell.querySelector(".sb-table-edit")
    if editButton then editButton.remove() end
    cell.appendChild(box)
    field = box.querySelector("textarea, input, select") or box.querySelector("button")
    if not field then return end
    if record.draft ~= nil then field.value = record.draft end
    focusWhenShown(box, cell, field, record.caret)
  end

  function fill()
    local shown = overlay.view(item)
    local value = attribute and shown[attribute]
    local canEdit, hint = tableKit.data.isEditable(column, shown, opts)
    local invalid = not tableKit.data.isEmpty(value) and column.schema ~= nil
      and validationProblem(column.schema, value) ~= nil
    clickable = false
    cell.removeAttribute("tabindex")
    cell.classList.remove("sb-table-cell-editing")
    if canEdit and not invalid and column.kind == "enum" then
      local schema = widgets.inputSchema.unwrap(column.schema)
      return cell.replaceChildren(node(widgets.selectInput {
        options = schema.enum,
        values = schema.values,
        value = value,
        onChange = commitPick,
      }))
    elseif canEdit and not invalid and column.kind == "boolean" then
      return cell.replaceChildren(node(widgets.booleanInput {
        value = value,
        onChange = commitPick,
      }))
    end
    cell.replaceChildren(display(column, shown))
    if hint then
      cell.setAttribute("title", hint)
    else
      cell.removeAttribute("title")
    end
    if canEdit then
      clickable = true
      cell.setAttribute("tabindex", "0")
      if cell.querySelector("a") then
        cell.appendChild(dom.button {
          class = "sb-table-edit",
          type = "button",
          tabindex = "-1",
          ["aria-label"] = "Edit " .. attribute,
          title = "Edit",
          onclick = function() openEditor() end,
          widget.icon("pencil") or dom.text("✎"),
        })
      end
    end
  end

  cell.addEventListener("click", function(e)
    if not clickable or editorOpen then return end
    if e.target.closest("a") then return end
    openEditor()
  end)
  cell.addEventListener("keydown", function(e)
    if not clickable or editorOpen or e.key ~= "Enter" then return end
    if e.target.closest(".sb-table-editor") then return end
    e.preventDefault()
    openEditor()
  end)
  fill()
  local record = view.editor
  if clickable and record and record.key == overlay.key(item)
    and record.attribute == attribute then
    openEditor(record)
    return cell, true
  end
  return cell, false
end

-- Filters: a column's filter control ------------------------------------------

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
    for _, id in ipairs(namesOf(tableKit.data.valueOf(column, row))) do
      local key = tableKit.data.bareName(id)
      if not seen[key] then
        seen[key] = true
        names[#names + 1] = tostring(id)
      end
    end
  end
  table.sort(names, function(a, b) return tableKit.data.bareName(a) < tableKit.data.bareName(b) end)
  return names
end

local function checkboxes(options, selected, labelOf, emit)
  local picked = {}
  for _, v in ipairs(selected or {}) do picked[tableKit.data.bareName(v)] = true end
  local nodes = {}
  for _, option in ipairs(options) do
    local key = tableKit.data.bareName(option)
    nodes[#nodes + 1] = dom.label {
      class = "sb-in-option sb-table-filter-option",
      dom.input {
        type = "checkbox",
        checked = picked[key] and "checked" or nil,
        onchange = function(e)
          picked[key] = e.target.checked and true or nil
          local list = {}
          for _, o in ipairs(options) do
            if picked[tableKit.data.bareName(o)] then list[#list + 1] = o end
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
      node(input),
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
    for _, stop in ipairs(stops) do stop() end
    stops = {}
    popover.remove()
    popover = nil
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

-- What Table.md uses -----------------------------------------------------------

tableKit.cells = {
  cell = newCell,
  filterControl = filterControl,
}
```
