---
description: Shared display and inline cell editing for data widgets.
---
Shared field rendering, inline editor overlay, and value persistence (attribute updates via `object.update` and page renames via `index.renamePageCommand`) for `widgets.table` and `widgets.board`. Internal implementation of data widgets. Not a public API: it may change without notice.

```space-lua
-- priority: 30
dataKit = dataKit or {}

local function node(v)
  if type(v) == "table" and v._isWidget and v.html ~= nil then return v.html end
  return v
end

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
  for i, n in ipairs(nodes) do
    if i > 1 then out[#out + 1] = dom.text(" ") end
    out[#out + 1] = n
  end
  return dom.span { class = "sb-data-list", out }
end

local function invalidText(message)
  return dom.span { ["aria-invalid"] = "true", dom.text(tostring(message)) }
end

local function renderResult(rendered)
  if rendered == nil or rendered == false then return dom.span {} end
  if type(rendered) == "string" or type(rendered) == "number" or type(rendered) == "boolean" then
    return text(rendered)
  end
  return dom.span { class = "sb-data-render", node(rendered) }
end

local function cellValueText(value)
  if type(value) == "table" then
    local parts = {}
    for i, v in ipairs(value) do parts[i] = tostring(v) end
    return table.concat(parts, ", ")
  end
  return tostring(value)
end

local function display(field, obj)
  if field.render then
    local ok, rendered = pcall(function() return renderResult(field.render(obj)) end)
    if not ok then return invalidText(rendered) end
    return rendered
  end
  local value
  if field.value then
    local ok, computed = pcall(field.value, obj)
    if not ok then return invalidText(computed) end
    value = computed
  else
    value = obj[field.attribute]
  end
  if field.kind ~= "boolean" and dataKit.model.isEmpty(value) then return dom.span {} end
  if value ~= nil and field.schema and not field.inferred and jsonschema.validateObject(field.schema, value) then
    return dom.span { ["aria-invalid"] = "true", dom.text(cellValueText(value)) }
  end
  if field.kind == "boolean" then
    return dom.input {
      type = "checkbox",
      disabled = "disabled",
      checked = value == true and "checked" or nil,
    }
  end
  local kind = field.kind
  if dataKit.model.isPageName(field, obj) then
    return dom.a { class = "wiki-link", ["data-ref"] = tostring(value), dom.text(tostring(value)) }
  elseif kind == "enum" then
    local values = field.schema and field.schema.values
    return widgets.enumChip(value, values and values[value]).html
  elseif kind == "identities" then
    local nodes = {}
    local names = type(value) == "table" and value or identity.list(value)
    for _, id in ipairs(names or {}) do
      nodes[#nodes + 1] = dom.span { class = "sb-data-identity", dom.text(tostring(id)) }
    end
    return joined(nodes)
  elseif kind == "ref" then
    return refLink(value)
  elseif kind == "refs" then
    local nodes = {}
    for _, v in ipairs(dataKit.model.asList(value)) do nodes[#nodes + 1] = refLink(v) end
    return joined(nodes)
  end
  return text(cellValueText(value))
end

-- True from Tab in a cell editor until focus has moved: the cell it moves
-- to opens its editor, so Tab goes from field to field as in a form
local tabbing = false

local function validationProblem(propSchema, value)
  if propSchema == nil then return nil end
  return jsonschema.validateObject(propSchema, value)
end

-- Writes the field's attribute through `object.update` (the overlay's
-- default save). An empty value (nil, "" or an empty list) removes it.
local attributeWriter = {}

function attributeWriter.plan(field, shown, value) return "save", value end

function attributeWriter.changes(field, value) return { { field.attribute, value } } end

-- Renames a page (`index.renamePageCommand`, which moves the file and
-- updates links to it, without asking) instead of writing its `name`.
local renameWriter = {}

-- The name is trimmed, an unchanged name is skipped, and an empty name or one
-- another page has is refused. A change of case only isn't checked against
-- existing pages, which may find the page itself.
function renameWriter.plan(field, shown, value)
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
function renameWriter.changes(field, value) return { { "name", value }, { "ref", value } } end

-- Returns false without an error when the rename command reported it itself
function renameWriter.save(oldName, newName)
  local ok, renamed = pcall(system.invokeFunction, "index.renamePageCommand",
    { oldPage = oldName, page = newName })
  if not ok then return false, renamed end
  return renamed ~= false
end

local function writerFor(field, obj)
  if dataKit.model.isPageName(field, obj) then return renameWriter end
  return attributeWriter
end

local listKinds = { tags = true, identities = true, refs = true, strings = true }

local function focusWhenShown(box, cell, inputEl, caret)
  dataKit.screen.whenShown(inputEl, function()
    dataKit.screen.placeEditor(box, cell)
    inputEl.focus()
    if caret ~= nil then pcall(function() inputEl.setSelectionRange(caret, caret) end) end
  end)
end

-- One field of one item, shown and edited in place. `state` is the widget's
-- `{ overlay, view, editors, editing, onSaved?, onBusy?, onIdle? }`; `look`
-- is `{ role?, placeholder? }`: the cell's ARIA role, and the text an empty
-- editable cell shows
local function newCell(state, opts, field, item, look)
  look = look or {}
  local emptyPlaceholder = look.placeholder
  local attribute = field.attribute
  local view = state.view
  local overlay = state.overlay
  local writer = writerFor(field, item)
  local cell = dom.div {
    class = "sb-data-cell",
    role = look.role,
    ["data-attribute"] = attribute,
  }
  local fill, build, openEditor
  -- Set while a pick commits: the control it came from keeps focus, also
  -- when its list sat outside the cell (fill)
  local picking = false
  local clickable = false
  local editorOpen = false
  local fieldLabel = field.label or attribute

  -- What a screen reader says for the cell: its controls are named after the
  -- field, and a cell that opens an editor says so. In a table the column
  -- header names a cell; elsewhere (a card) the cell names itself
  local function nameCell()
    widgets.inputSchema.nameControls(cell, fieldLabel)
    if clickable and not editorOpen then
      cell.setAttribute("aria-description", "Press Enter to edit")
      -- Outside a table it acts as a button: Enter or a click opens its editor
      if look.role == nil and fieldLabel then
        cell.setAttribute("role", "button")
        -- An empty value shows a placeholder; it's read as "empty"
        local shown = cell.querySelector(".sb-data-placeholder") and "empty" or cell.textContent
        cell.setAttribute("aria-label", fieldLabel .. ": " .. shown)
      end
    else
      cell.removeAttribute("aria-description")
      if look.role == nil then
        cell.removeAttribute("role")
        cell.removeAttribute("aria-label")
      end
    end
  end

  local function fail(message)
    editor.flashNotification("Failed to save " .. attribute .. ": " .. message, "error")
  end

  local function commit(value)
    cell.removeAttribute("aria-invalid")
    local shown = overlay.view(item)
    local action, planned = writer.plan(field, shown, value)
    if action == "skip" then return end
    if action == "refuse" then
      fill()
      return editor.flashNotification(planned, "error")
    end
    local save = writer.save and function() return writer.save(shown.name, planned) end
    local ok, err = overlay.commit({ { item = item, changes = writer.changes(field, planned) } }, fill, save)
    if not ok then
      if err ~= nil then fail(tostring(err)) end
      return
    end
    if state.onSaved then state.onSaved(item) end
  end

  local function commitPick(value)
    local problem = validationProblem(field.schema, value)
    if problem and not dataKit.model.isEmpty(value) then
      cell.setAttribute("aria-invalid", "true")
      fill()
      return fail(tostring(problem))
    end
    picking = true
    commit(value)
    picking = false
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
    -- While its editor is open, the cell isn't a Tab stop of its own: Shift+Tab
    -- leaves for the field before it (fill makes it one again). Nor is it a
    -- button: it holds a text field now
    cell.removeAttribute("tabindex")
    nameCell()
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
    local box, inputEl
    local function close()
      if not editorOpen then return false end
      leaveEditor()
      cell.removeAttribute("aria-invalid")
      if view.editor == record and (record.owner == cell or not record.owner.isConnected) then
        view.editor = nil
      end
      return true
    end
    local kind = widgets.inputSchema.kindOf(field.schema)
    local listKind = listKinds[kind] and kind
    local raw = shown[attribute]
    local input = node(widgets.schemaInput(field.schema, {
      value = listKind and objectForm.listItems(raw, listKind) or raw,
      onChange = function(value)
        if not editorOpen then return end
        if listKind then value = objectForm.listValue(value or {}, raw, listKind) end
        local problem = validationProblem(field.schema, value)
        if problem and not dataKit.model.isEmpty(value) then
          cell.setAttribute("aria-invalid", "true")
          if inputEl then inputEl.setAttribute("aria-invalid", "true") end
          return fail(tostring(problem))
        end
        if close() then
          fill()
          commit(value)
        end
      end,
    }))
    box = dom.span {
      class = "sb-data-editor",
      oninput = function(e)
        if e.target == inputEl and view.editor == record then
          record.draft = inputEl.value
          local ok, caret = pcall(function() return inputEl.selectionStart end)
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
        elseif e.key == "Tab" then
          tabbing = true
          js.window.setTimeout(function() tabbing = false end, 0)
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
    dataKit.screen.markScrolling(cell.closest(".sb-data-widget"))
    cell.classList.add("sb-data-cell-editing")
    local editButton = cell.querySelector(".sb-data-edit")
    if editButton then editButton.remove() end
    cell.appendChild(box)
    widgets.inputSchema.nameControls(box, fieldLabel)
    inputEl = box.querySelector("textarea, input, select") or box.querySelector("button")
    if not inputEl then return end
    if record.draft ~= nil then inputEl.value = record.draft end
    focusWhenShown(box, cell, inputEl, record.caret)
  end

  -- Builds the cell's content for the item as now shown. A cell that had focus
  -- (its checkbox just clicked, a pick, Enter or Escape in its editor) keeps
  -- it: its new control has it, or the cell itself
  function fill()
    local active = js.window.document.activeElement
    local hadFocus = picking or (active ~= nil and cell.contains(active))
    picking = false
    build()
    nameCell()
    if hadFocus and not cell.contains(js.window.document.activeElement) then
      local control = cell.querySelector("input, textarea, select, button:not(.sb-data-edit)")
      if control then control.focus() elseif clickable then cell.focus() end
    end
  end

  function build()
    local shown = overlay.view(item)
    local value = attribute and shown[attribute]
    local canEdit, hint = dataKit.model.isEditable(field, shown, opts)
    local invalid = not dataKit.model.isEmpty(value) and field.schema ~= nil
      and validationProblem(field.schema, value) ~= nil
    clickable = false
    cell.removeAttribute("tabindex")
    cell.classList.remove("sb-data-cell-editing")
    if canEdit and not invalid and field.kind == "enum" then
      local propSchema = widgets.inputSchema.unwrap(field.schema)
      return cell.replaceChildren(node(widgets.selectInput {
        options = propSchema.enum,
        values = propSchema.values,
        value = value,
        onChange = commitPick,
      }))
    elseif canEdit and not invalid and field.kind == "boolean" then
      return cell.replaceChildren(node(widgets.booleanInput {
        value = value,
        onChange = commitPick,
      }))
    end
    if emptyPlaceholder and canEdit
      and field.kind ~= "enum" and field.kind ~= "boolean"
      and not field.render and dataKit.model.isEmpty(value) then
      cell.replaceChildren(dom.span { class = "sb-data-placeholder", dom.text(emptyPlaceholder) })
    else
      cell.replaceChildren(display(field, shown))
    end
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
          class = "sb-data-edit",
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
  cell.addEventListener("focus", function()
    if not tabbing then return end
    tabbing = false
    if clickable and not editorOpen then openEditor() end
  end)
  cell.addEventListener("keydown", function(e)
    if not clickable or editorOpen or e.key ~= "Enter" then return end
    if e.target.closest(".sb-data-editor") then return end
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

dataKit.fields = {
  node = node,
  display = display,
  cell = newCell,
}
```
