---
description: Scalar controls and shared text editing behavior.
---
Scalar controls and shared text editing behavior. Internal implementation of [[Library/Std/Widgets/Inputs]].

```space-lua
-- priority: 40
-- lazy: true
widgets = widgets or {}
local linkSegments = widgets.inputCompletion.linkSegments
local hasLinks = widgets.inputCompletion.hasLinks
local linkPrefix = widgets.inputCompletion.linkPrefix
local insertLink = widgets.inputCompletion.insertLink
local filterOptions = widgets.inputCompletion.filterOptions
local linkOptionsFetcher = widgets.inputCompletion.linkOptionsFetcher

local dropdown = widgets.inputMenus.dropdown
local onOutsideClick = widgets.inputMenus.onOutsideClick

local function plain(text)
  return dom.span { class = "sb-in-plain", dom.text(text or "") }
end

local function preventDefault(e) e.preventDefault() end

local function autogrow(ta)
  ta.style.height = "auto"
  local h = ta.scrollHeight
  -- Detached (not yet rendered) nodes measure 0; CSS field-sizing covers them
  if h and h > 0 then
    ta.style.height = tostring(h + ta.offsetHeight - ta.clientHeight) .. "px"
  else
    ta.style.height = ""
  end
end

local function placeCaretAtEnd(ta)
  -- Clamped to the text's length
  ta.setSelectionRange(1000000, 1000000)
end

-- Text with its wikilinks as links that navigate
local function linkedText(text)
  local nodes = {}
  for _, segment in ipairs(linkSegments(text)) do
    if segment.link then
      table.insert(nodes, dom.a {
        class = "sb-wiki-link sb-in-link",
        href = "#",
        title = segment.target,
        -- Keeps a click from switching the field to editing
        onmousedown = preventDefault,
        onclick = function(e)
          e.preventDefault()
          e.stopPropagation()
          editor.navigate(segment.target)
        end,
        dom.text(segment.label),
      })
    else
      table.insert(nodes, dom.text(segment.text))
    end
  end
  return nodes
end

-- What Enter does in a text field: "commit", or "newline" with Shift (the
-- textarea's own behavior, so the caret and autogrow just work)
local function enterAction(e)
  if e.key ~= "Enter" or e.isComposing then return nil end
  return e.shiftKey and "newline" or "commit"
end

-- A wrapping, auto-growing textarea. `onCommit(text)` runs on Enter and on
-- change, once per distinct value; `onKey(e)` may handle a key first. With
-- `links`, typing `[[` completes pages and anchors, and the result of
-- `linkField` shows links when not editing
local function textArea(opts)
  local last = opts.value or ""
  local ta, list
  local allLinkOptions = linkOptionsFetcher()
  local function commit()
    local text = ta.value
    if text == last then return end
    last = text
    ta.setAttribute("data-sb-committed", text)
    opts.onCommit(text)
  end
  local function prefix()
    return linkPrefix(ta.value, ta.selectionStart)
  end
  local generation = 0
  local function suggest()
    generation = generation + 1
    local mine = generation
    if not prefix() then return list.hide() end
    local options = allLinkOptions()
    -- Fetching the first time takes a while; a newer keystroke wins
    if mine ~= generation then return end
    local p = prefix()
    if not p then return list.hide() end
    list.show(filterOptions(options, p.typed, nil, nil), 1)
  end
  local function accept(item)
    local p = prefix()
    list.hide()
    if not p then return end
    local text, caret = insertLink(ta.value, ta.selectionStart, p, item.value)
    ta.value = text
    ta.setSelectionRange(caret, caret)
    autogrow(ta)
  end
  ta = dom.textarea {
    class = "sb-in-text",
    rows = "1",
    placeholder = opts.placeholder,
    oninput = function()
      autogrow(ta)
      if list then suggest() end
    end,
    onfocus = function() autogrow(ta) end,
    onblur = function()
      if list then list.hide() end
      -- WebKit may not emit change after a completion assigns the value.
      commit()
    end,
    -- The caret left the `[[…` (arrows, Home/End, a click): no completion
    onkeyup = function() if list and list.open and not prefix() then list.hide() end end,
    onclick = function() if list and list.open and not prefix() then list.hide() end end,
    onchange = commit,
    onkeydown = function(e)
      if list and list.open and not e.isComposing then
        local key = e.key
        if key == "ArrowDown" or key == "ArrowUp" then
          e.preventDefault()
          return list.move(key == "ArrowDown" and 1 or -1)
        elseif key == "Enter" or key == "Tab" then
          local item = list.selected()
          if item then
            e.preventDefault()
            return accept(item)
          end
        elseif key == "Escape" then
          -- Only this closes; Esc with no list open goes on to the page
          e.preventDefault()
          return list.hide()
        end
      end
      if opts.onKey and opts.onKey(e) then return end
      if enterAction(e) == "commit" then
        e.preventDefault()
        commit()
      end
    end,
  }
  if opts.links then list = dropdown(accept) end
  ta.value = last
  -- What the page has; while the text differs, undo is the field's own
  ta.setAttribute("data-sb-committed", last)
  js.window.requestAnimationFrame(function() autogrow(ta) end)
  return ta, list
end

-- Shows the links in `ta`'s text as links while it isn't being edited (only
-- when there are any); a click elsewhere in it edits the text
local function linkField(ta, list)
  local display
  local wrapper
  local function showLinks()
    if not hasLinks(ta.value) then
      wrapper.classList.remove("sb-in-show-links")
      return
    end
    display.replaceChildren(table.unpack(linkedText(ta.value)))
    wrapper.classList.add("sb-in-show-links")
  end
  local function edit()
    if not wrapper.classList.contains("sb-in-show-links") then return end
    wrapper.classList.remove("sb-in-show-links")
    ta.focus()
    ta.setSelectionRange(#ta.value, #ta.value)
    autogrow(ta)
  end
  display = dom.span {
    class = "sb-in-linktext",
    tabindex = "0",
    onfocus = edit,
    onmousedown = function(e)
      -- A link navigates instead
      if e.target.closest("a") then return end
      e.preventDefault()
      edit()
    end,
  }
  wrapper = dom.span { class = "sb-in-linkfield", display, ta, list and list.node }
  ta.addEventListener("blur", function()
    -- After the blur settles: a pick from the list keeps focus here
    js.window.setTimeout(function()
      if js.window.document.activeElement ~= ta then showLinks() end
    end, 0)
  end)
  showLinks()
  return wrapper
end

-- Shows a field that may be in link display mode as its textarea
local function editField(ta)
  local wrapper = ta.parentElement
  if wrapper and wrapper.classList.contains("sb-in-show-links") then
    wrapper.classList.remove("sb-in-show-links")
  end
end

-- Widgets

-- Read-only text, with its links as links unless `links` is off
local function plainText(text, links)
  if links == false then return plain(text) end
  return dom.span { class = "sb-in-plain", linkedText(text or "") }
end

--- A text field that wraps long values and grows to fit them, with `[[links]]` shown as links and `[[` completion. Enter commits; Shift-Enter inserts a newline.
--- @param opts table { value?: string, onChange: function(text), readOnly?: boolean, placeholder?: string, links?: boolean (default true) }
--- @return table an inline widget
--- @see API/widgets
function widgets.textInput(opts)
  local text = opts.value ~= nil and tostring(opts.value) or ""
  if opts.readOnly then return plainText(text, opts.links) end
  local links = opts.links ~= false
  local ta, list = textArea {
    value = text,
    placeholder = opts.placeholder,
    links = links,
    onCommit = opts.onChange,
  }
  if not links then return ta end
  return linkField(ta, list)
end

--- A number field; `onChange` receives a number, or nil when cleared.
--- @param opts table { value?: number, onChange: function(number), readOnly?: boolean, placeholder?: string }
--- @return table an inline widget
--- @see API/widgets
function widgets.numberInput(opts)
  local text = opts.value ~= nil and tostring(opts.value) or ""
  if opts.readOnly then return plain(text) end
  return dom.input {
    type = "number",
    step = "any",
    class = "sb-in-number",
    value = text,
    ["data-sb-committed"] = text,
    placeholder = opts.placeholder,
    onchange = function(e)
      local typed = e.target.value
      e.target.setAttribute("data-sb-committed", typed)
      if typed == "" then
        -- An unparseable entry reads as "", which must not clear the value
        if e.target.validity.badInput then return end
        opts.onChange(nil)
      else
        opts.onChange(tonumber(typed))
      end
    end,
  }
end

--- A checkbox; `onChange` receives true or false.
--- @param opts table { value?: boolean, onChange: function(checked), readOnly?: boolean }
--- @return table an inline widget
--- @see API/widgets
function widgets.booleanInput(opts)
  if opts.readOnly then
    return plain(opts.value ~= nil and tostring(opts.value) or "")
  end
  return dom.input {
    type = "checkbox",
    class = "sb-in-boolean",
    checked = opts.value == true and "checked" or nil,
    onchange = function(e) opts.onChange(e.target.checked) end,
  }
end

-- Why `text` isn't a YYYY-MM-DD calendar date, or nil when it is
local function isoDateProblem(text)
  text = tostring(text or "")
  local y, m, d = text:match("^(%d%d%d%d)%-(%d%d)%-(%d%d)$")
  if not y then return "Use YYYY-MM-DD" end
  y, m, d = tonumber(y), tonumber(m), tonumber(d)
  if m < 1 or m > 12 then return "There is no month " .. m end
  if d < 1 or d > date.daysInMonth(y, m) then
    return "There is no day " .. d .. " in " .. text:sub(1, 7)
  end
  return nil
end

local function timeProblem(text)
  text = tostring(text or "")
  local hStr, mStr = text:match("^(%d%d):(%d%d)$")
  if not hStr then return "Use HH:MM", nil, nil end
  local h, m = tonumber(hStr), tonumber(mStr)
  if h > 23 then return "There is no hour " .. h, nil, nil end
  if m > 59 then return "There is no minute " .. m, nil, nil end
  return nil, h, m
end

-- Shared text input + invisible native picker over a trigger icon (iOS/desktop)
local function pickerPair(cfg)
  local text, picker
  local pickerDirty = false
  local function normalizePicked(raw)
    if type(raw) ~= "string" or raw == "" then return "" end
    if cfg.pickerType == "time" and #raw > 5 then
      return raw:sub(1, 5)
    end
    return raw
  end
  text = dom.input {
    type = "text",
    class = cfg.textClass,
    value = cfg.value,
    ["data-sb-committed"] = cfg.value,
    placeholder = cfg.placeholder,
    spellcheck = "false",
    autocomplete = "off",
    autocapitalize = "off",
    autocorrect = "off",
    onchange = function(e) cfg.onCommit(e.target.value) end,
    onkeydown = function(e)
      if e.key == "Enter" then
        e.preventDefault()
        cfg.onCommit(text.value)
      end
    end,
  }
  -- A real, transparent native input over the icon: a tap lands on it, so iOS
  -- opens its wheel itself; elsewhere a click asks for the picker (a direct
  -- user gesture, as showPicker needs)
  picker = dom.input {
    type = cfg.pickerType,
    class = cfg.pickerClass,
    tabindex = "-1",
    title = cfg.label,
    ["aria-label"] = cfg.label,
    value = cfg.pickerValue,
    onclick = function(e)
      if not picker.showPicker then return end
      pcall(function()
        picker.showPicker()
        -- In Firefox the same click would toggle the open picker closed.
        if picker.matches(":open") then e.preventDefault() end
      end)
    end,
    oninput = function(e)
      local picked = normalizePicked(e.target.value)
      if picked == "" then return end
      text.value = picked
      pickerDirty = true
    end,
    onchange = function(e)
      local picked = normalizePicked(e.target.value)
      if picked == "" then return end
      pickerDirty = false
      text.value = picked
      cfg.onCommit(picked)
    end,
    onblur = function()
      if not pickerDirty then return end
      pickerDirty = false
      if text.value ~= "" then
        cfg.onCommit(text.value)
      end
    end,
  }
  local button = dom.span {
    class = cfg.buttonClass,
    widget.icon(cfg.icon),
    picker,
  }
  return text, picker, button
end

-- A text field holding the ISO date, so dates never show in the browser's
-- locale format, plus a button opening the native picker
--- A date field holding `YYYY-MM-DD`, with a calendar button; `onChange` receives the date string, or nil when cleared.
--- @param opts table { value?: string, onChange: function(date), readOnly?: boolean, placeholder?: string }
--- @return table an inline widget
--- @see API/widgets
function widgets.dateInput(opts)
  local value = opts.value
  if type(value) == "userdata" and value.toISOString then
    value = value.toISOString()
  end
  value = type(value) == "string" and value:sub(1, 10) or ""
  if opts.readOnly then return plain(value) end
  local last = value
  local text, picker, button
  local function commit(typed)
    typed = typed:match("^%s*(.-)%s*$")
    local problem = typed ~= "" and isoDateProblem(typed) or nil
    text.classList.toggle("sb-in-invalid", problem ~= nil)
    text.title = problem or ""
    -- Picking the date it last held must still fire a change
    if problem or typed == "" then picker.value = "" else picker.value = typed end
    if problem or typed == last then return end
    last = typed
    text.setAttribute("data-sb-committed", typed)
    if typed == "" then return opts.onChange(nil) end
    opts.onChange(typed)
  end
  text, picker, button = pickerPair {
    textClass = "sb-in-date",
    pickerType = "date",
    pickerClass = "sb-in-date-picker",
    buttonClass = "sb-in-date-button",
    icon = "calendar",
    label = "Pick a date",
    value = value,
    pickerValue = isoDateProblem(value) == nil and value or "",
    placeholder = opts.placeholder,
    onCommit = commit,
  }
  return dom.span { class = "sb-in-date-field", text, button }
end

--- A date-time field holding local `YYYY-MM-DD` and `HH:MM` with calendar and clock pickers; `onChange` receives an RFC 3339 string with the target date's local offset (or `YYYY-MM-DD` when `allowDate = true` and time is empty), or nil when cleared.
--- @param opts table { value?: string, onChange: function(value), readOnly?: boolean, allowDate?: boolean, placeholder?: string }
--- @return table an inline widget
--- @see API/widgets
function widgets.dateTimeInput(opts)
  if opts.readOnly then return plain(date.format(opts.value)) end
  local allowDate = opts.allowDate == true
  local parsed = date.parse(opts.value)
  local initDate, initTime, preservedSec = "", "", 0
  if parsed then
    initDate = parsed.date
    if parsed.kind == "datetime" then
      initTime = string.format("%02d:%02d", parsed.hour, parsed.min)
      preservedSec = parsed.sec
    end
  elseif type(opts.value) == "string" then
    initDate = opts.value:match("^%s*(.-)%s*$")
  end

  local lastDate, lastTime = initDate, initTime
  local dateText, datePicker, dateButton
  local timeText, timePicker, timeButton

  local function setInvalid(el, problem)
    el.classList.toggle("sb-in-invalid", problem ~= nil)
    el.title = problem or ""
  end

  local function commit()
    local dTyped = dateText.value:match("^%s*(.-)%s*$")
    local tTyped = timeText.value:match("^%s*(.-)%s*$")

    local dProblem = dTyped ~= "" and isoDateProblem(dTyped) or nil
    local tProblem, hour, min = nil, nil, nil
    if tTyped ~= "" then
      tProblem, hour, min = timeProblem(tTyped)
    end

    if dTyped == "" and tTyped ~= "" then
      dProblem = "Use YYYY-MM-DD"
    elseif dTyped ~= "" and tTyped == "" and not allowDate then
      tProblem = "Use HH:MM"
    end

    setInvalid(dateText, dProblem)
    setInvalid(timeText, tProblem)
    datePicker.value = (not dProblem and dTyped ~= "") and dTyped or ""
    timePicker.value = (not tProblem and tTyped ~= "") and tTyped or ""

    if dProblem or tProblem then return end
    if dTyped == lastDate and tTyped == lastTime then return end

    -- Keep original seconds when only the date changes; minute edits reset seconds to 0
    if tTyped ~= lastTime then preservedSec = 0 end
    lastDate, lastTime = dTyped, tTyped
    dateText.setAttribute("data-sb-committed", dTyped)
    timeText.setAttribute("data-sb-committed", tTyped)

    if dTyped == "" and tTyped == "" then
      return opts.onChange(nil)
    elseif tTyped == "" then
      return opts.onChange(dTyped)
    end
    local p = date.parse(dTyped)
    opts.onChange(date.fromParts { year = p.year, month = p.month, day = p.day, hour = hour, min = min, sec = preservedSec })
  end

  dateText, datePicker, dateButton = pickerPair {
    textClass = "sb-in-date",
    pickerType = "date",
    pickerClass = "sb-in-date-picker",
    buttonClass = "sb-in-date-button",
    icon = "calendar",
    label = "Pick a date",
    value = initDate,
    pickerValue = isoDateProblem(initDate) == nil and initDate or "",
    placeholder = opts.placeholder,
    onCommit = function() commit() end,
  }
  timeText, timePicker, timeButton = pickerPair {
    textClass = "sb-in-time",
    pickerType = "time",
    pickerClass = "sb-in-time-picker",
    buttonClass = "sb-in-time-button",
    icon = "clock",
    label = "Pick a time",
    value = initTime,
    pickerValue = initTime,
    placeholder = "HH:MM",
    onCommit = function() commit() end,
  }

  return dom.span {
    class = "sb-in-datetime-field",
    dateText, dateButton,
    timeText, timeButton,
  }
end

-- Keep these rules in step with the Workbench's chip (client/workbench/data/schema/enum_values.ts);
-- both are checked against the same cases
local function validCssColor(value)
  if type(value) ~= "string" then return nil end
  value = value:match("^%s*(.-)%s*$")
  if value == "" or value:find("[;{}<>]") or value:find("\\", 1, true) then
    return nil
  end
  local css = js.window and js.window.CSS
  if not css or not css.supports then return nil end
  local ok, supported = pcall(function() return css.supports("color", value) end)
  if ok and supported == true then return value end
  return nil
end

local function appendSafeClasses(classes, cssClass)
  local items = type(cssClass) == "string" and { cssClass }
    or type(cssClass) == "table" and cssClass
    or {}
  for _, item in ipairs(items) do
    if type(item) == "string" then
      for tok in item:gmatch("[^%s,]+") do
        if tok:match("^[A-Za-z0-9_%-]+$") then table.insert(classes, tok) end
      end
    end
  end
end

local function enumChipNode(value, meta, opts)
  local raw = value ~= nil and tostring(value) or ""
  meta = type(meta) == "table" and meta or {}
  opts = type(opts) == "table" and opts or {}

  local classes = { "sb-in-enum-chip" }
  local style
  local color = validCssColor(meta.color)
  if color then
    style = {
      ["--sb-enum-color"] = color,
      ["--sb-enum-color-soft"] = "color-mix(in srgb, " .. color .. " 16%, transparent)",
    }
  end
  appendSafeClasses(classes, meta.cssClass)

  local iconContent = (type(opts.iconSvg) == "string" and opts.iconSvg ~= "")
    and widget.html(opts.iconSvg)
    or widget.icon(meta.icon)
  local iconNode = iconContent and dom.span {
    class = "sb-in-enum-icon",
    ["aria-hidden"] = "true",
    iconContent,
  } or nil

  local onClick = type(opts.onClick) == "function" and opts.onClick or nil
  local label = (type(meta.label) == "string" and meta.label:find("%S")) and meta.label or raw

  return dom.span {
    class = classes,
    style = style,
    ["data-enum-value"] = raw,
    title = opts.title,
    role = onClick and "button" or nil,
    tabindex = onClick and "0" or nil,
    onclick = onClick and function(e)
      e.stopPropagation()
      onClick(e)
    end or nil,
    onkeydown = onClick and function(e)
      if e.key == "Enter" or e.key == " " then
        e.preventDefault()
        e.stopPropagation()
        onClick(e)
      end
    end or nil,
    iconNode,
    dom.span { class = "sb-in-enum-label", dom.text(label) },
  }
end

--- Renders an enum value as an inline chip with optional icon, color, label, CSS classes, and click handler.
--- @param value string|nil the raw enum value
--- @param meta? table optional presentation metadata `{ icon?, color?, cssClass?, label? }`
--- @param opts? table optional `{ onClick?: function(event), title?: string, iconSvg?: string }`
--- @return table an inline widget
--- @see API/widgets
function widgets.enumChip(value, meta, opts)
  return widget.html(enumChipNode(value, meta, opts))
end

local function hasPresentationMeta(meta)
  if type(meta) ~= "table" then return false end
  if type(meta.icon) == "string" and meta.icon ~= "" then return true end
  if type(meta.color) == "string" and meta.color ~= "" then return true end
  if type(meta.label) == "string" and meta.label ~= "" then return true end
  if type(meta.cssClass) == "string" and meta.cssClass ~= "" then return true end
  if type(meta.cssClass) == "table" and #meta.cssClass > 0 then return true end
  return false
end

local function metaFor(valueMeta, v)
  if type(valueMeta) ~= "table" or v == nil then return nil end
  return valueMeta[v] or valueMeta[tostring(v)]
end

local function isStyledEnum(options, value, valueMeta)
  if type(valueMeta) ~= "table" then return false end
  for _, v in ipairs(options) do
    if hasPresentationMeta(metaFor(valueMeta, v)) then return true end
  end
  if value ~= nil and value ~= "" and hasPresentationMeta(metaFor(valueMeta, value)) then
    return true
  end
  return false
end

--- A dropdown over a list of values; `onChange` receives the picked value, or nil for the empty choice. Uses styled chips when `opts.values` carries presentation metadata.
--- @param opts table { options: table, values?: table, value?: any, onChange: function(value), readOnly?: boolean }
--- @return table an inline widget
--- @see API/widgets
function widgets.selectInput(opts)
  local values = opts.options or {}
  local valueMeta = opts.values
  if not isStyledEnum(values, opts.value, valueMeta) then
    if opts.readOnly then
      return plain(opts.value ~= nil and tostring(opts.value) or "")
    end
    local options = { dom.option { value = "", dom.text("—") } }
    for _, v in ipairs(values) do
      table.insert(options, dom.option {
        value = tostring(v),
        selected = (opts.value ~= nil and tostring(v) == tostring(opts.value)) and "selected" or nil,
        dom.text(tostring(v)),
      })
    end
    return dom.select {
      class = "sb-in-select",
      onchange = function(e)
        local text = e.target.value
        for _, v in ipairs(values) do
          if tostring(v) == text then return opts.onChange(v) end
        end
        opts.onChange(nil)
      end,
      options,
    }
  end

  if opts.readOnly then
    if opts.value == nil or opts.value == "" then return plain("") end
    return enumChipNode(opts.value, metaFor(valueMeta, opts.value))
  end

  local current = opts.value
  local wrapper, trigger, list
  local stopOutside = nil
  -- Rendering the options can wait on icon lookups; a close() meanwhile
  -- (another click on the trigger) clears this, and the list stays shut
  local opening = false
  local valueSlot = dom.span { class = "sb-in-select-value" }

  local function renderCurrent()
    if current ~= nil and current ~= "" then
      valueSlot.replaceChildren(enumChipNode(current, metaFor(valueMeta, current)))
    else
      valueSlot.replaceChildren(dom.span { class = "sb-in-select-empty", dom.text("—") })
    end
  end

  local function close()
    opening = false
    if stopOutside then
      stopOutside()
      stopOutside = nil
    end
    if list.open then list.hide() end
    trigger.setAttribute("aria-expanded", "false")
    -- Lets the block widget show the list past its edge (see editor.scss)
    wrapper.classList.remove("sb-in-menu-open")
  end

  local function pick(item)
    local nextVal = nil
    if not item.clear then nextVal = item.value end
    current = nextVal
    renderCurrent()
    close()
    if opts.onChange then opts.onChange(nextVal) end
  end

  local function open()
    if list.open or opening then return end
    opening = true
    local items = {
      {
        clear = true,
        render = function()
          return dom.span { class = "sb-in-select-empty", dom.text("—") }
        end,
      },
    }
    local hasCurrent = current ~= nil and current ~= ""
    local selectedIndex = hasCurrent and 0 or 1
    for i, v in ipairs(values) do
      if hasCurrent and tostring(v) == tostring(current) then
        selectedIndex = i + 1
      end
      table.insert(items, {
        value = v,
        render = function()
          return enumChipNode(v, metaFor(valueMeta, v))
        end,
      })
    end
    list.show(items, selectedIndex)
    if not opening then
      list.hide()
      return
    end
    opening = false
    trigger.setAttribute("aria-expanded", "true")
    wrapper.classList.add("sb-in-menu-open")
    stopOutside = onOutsideClick(wrapper, close)
  end

  list = dropdown(pick)
  trigger = dom.button {
    type = "button",
    class = "sb-in-select-trigger",
    ["aria-haspopup"] = "listbox",
    ["aria-expanded"] = "false",
    onclick = function(e)
      e.preventDefault()
      if list.open or opening then close() else open() end
    end,
    onkeydown = function(e)
      local key = e.key
      if list.open then
        if key == "ArrowDown" or key == "ArrowUp" then
          e.preventDefault()
          list.move(key == "ArrowDown" and 1 or -1)
        elseif key == "Enter" or key == " " then
          e.preventDefault()
          local item = list.selected()
          if item then pick(item) end
        elseif key == "Escape" then
          e.preventDefault()
          e.stopPropagation()
          close()
        elseif key == "Tab" then
          close()
        end
      elseif key == "ArrowDown" or key == "Enter" or key == " " then
        e.preventDefault()
        open()
      end
    end,
    valueSlot,
    dom.span {
      class = "sb-in-select-chevron",
      ["aria-hidden"] = "true",
      widget.icon("chevron-down"),
    },
  }
  renderCurrent()
  wrapper = dom.span { class = "sb-in-select-styled", trigger, list.node }
  return wrapper
end


widgets.inputText = {
  plainText = plainText,
  textArea = textArea,
  linkField = linkField,
  editField = editField,
  placeCaretAtEnd = placeCaretAtEnd,
  autogrow = autogrow,
  enterAction = enterAction,
}

widgets.inputDate = {
  isoDateProblem = isoDateProblem,
}
```
