---
description: Interactive, schema-aware calendar widget with Month and Week (hourly time-grid + all-day strip) views and Undated tray.
tags: meta/api
---
Render query results as an interactive, schema-aware calendar with configurable Month and Week views, board-style event cards with direct object navigation, drag-to-reschedule with context actions (`⋮⋮`), drag-to-resize of start and end dates across Month and Week views, and multi-tag schema auto-discovery.

When `opts.start` is omitted, each item inspects its custom tag schema(s) for `date` or `date-time` properties, collapsing paired `start`+`end` or `startDate`+`endDate` into spans and plotting every other populated date property as its own entry. Objects whose tags declare no date properties are excluded, and schema-dated items without dates appear in the collapsible `Undated (N)` tray.

# Example
```lua
${widgets.calendar(query[[from e = index.pages("event")]])}
```

A bare `${widgets.calendar(query[[from p = index.pages()]])}` automatically plots every schema-dated page (`#event`, `#issue`, `#invoice`, etc.) across tags and date attributes with zero configuration.

# API

## widgets.calendar(items, opts?)
Returns a block widget (`widget.htmlBlock(...)`). Options:

| option | meaning |
|---|---|
| `tag` | tag whose schema describes `items` (must have a schema when passed). When omitted, auto-resolves the shared custom tag across `items` or falls back to each item's own tag schema |
| `start` | attribute name, candidate attribute list (`{ "start", "due", "date" }`), `{ attribute?, value?, label? }` spec, or `function(obj)` (read-only). When omitted, auto-discovers schema date properties per item |
| `endDate` | optional end attribute name, `{ attribute?, value? }` spec, or `false` to disable auto-pairing (`start` -> `end`, `startDate` -> `endDate`) |
| `allDay` | optional boolean attribute name or `function(obj)` forcing all-day display on its local date |
| `views` | ordered list of enabled views: `{ "month", "week", "day" }` (default), or any non-empty subset (e.g. `{ "month" }`, `{ "week", "day" }`). When only one view is configured, the toolbar view switcher is hidden |
| `view` | initial view: `"month"`, `"week"`, or `"day"` (defaults to `views[1]`, and must belong to `views`) |
| `fullWidth` | `true` expands the calendar to the full width of the editor pane (minus side margins) instead of matching the page text column (`false`, default) |
| `initialDate` | initial period anchor as `"YYYY-MM-DD"` (defaults to today) |
| `weekStart` | first day of week: `1` (Monday, default) or `0` (Sunday) |
| `hours` | default visible hour window `{ startHour, endHour }` (`0`–`24` integers, default `{ 8, 18 }`) in Week view; expands automatically when timed events fall outside |
| `colorBy` | enum attribute name, `function(obj)` returning a CSS color string or `{ color?, icon?, tone? }`, or `false` to disable. Defaults to the first `enum` property with `values` colors in the resolved tag schema |
| `title` | event label: attribute name, field spec, or `function(obj)` (plain string/number return values are wrapped in a clickable link to the item). Defaults to clickable `displayName` or the last path segment of `name`/`ref` (pass `title = "name"` for the full page path) |
| `actions` | per-item actions in each card's context menu (`⋮⋮` / `⋯`): `{ { label, run(obj), icon?, when(obj)?, requireMode?, destructive? }, ... }` |
| `onAdd` | optional `function(startStr, endStr?)` called by Month/Week day `+` buttons (`("YYYY-MM-DD", nil)`) and clicking or dragging across empty Week hour slots (local-offset RFC 3339 span). Hidden in read-only mode |
| `undated` | `false` hides the `Undated (N)` tray; defaults to `true` |
| `undatedLimit` | how many undated pills render when expanded before `"Show N more"` (default `50`, or `false` for no cap) |
| `empty` | message shown when `#items == 0` and `onAdd` is not set |
| `readOnly` | `true` disables dragging, resizing, schedule shifts, Unschedule, `onAdd`, and `requireMode = "rw"` actions |
| `stateKey` | persists active `view` on this device across reloads and keeps `anchorDate` and `undatedOpen` for the session |

# Implementation
```space-lua
-- priority: 20
-- lazy: true
widgets = widgets or {}

local DEFAULT_UNDATED_LIMIT = 50
local DEFAULT_VIEWS = { "month", "week", "day" }
local GENERIC_TAGS = { page = true, task = true, item = true, data = true }

local function stepAnchor(anchorYmd, viewMode, delta)
  if viewMode == "day" then
    return date.add(anchorYmd, { days = delta })
  end
  if viewMode == "week" then
    return date.add(anchorYmd, { weeks = delta })
  end
  return date.add(anchorYmd, { months = delta }) or calendarKit.labels.today()
end

local function validateViews(viewsOpt)
  if viewsOpt == nil then
    return { DEFAULT_VIEWS[1], DEFAULT_VIEWS[2], DEFAULT_VIEWS[3] }
  end
  local err = 'widgets.calendar: views must be a non-empty list of "month", "week", and/or "day"'
  if type(viewsOpt) ~= "table" or #viewsOpt == 0 then
    return nil, err
  end
  for k in pairs(viewsOpt) do
    if type(k) ~= "number" or k < 1 or k > #viewsOpt or k ~= math.floor(k) then
      return nil, err
    end
  end
  local out, seen = {}, {}
  for i = 1, #viewsOpt do
    local v = viewsOpt[i]
    if v ~= "month" and v ~= "week" and v ~= "day" then
      return nil, err
    end
    if not seen[v] then
      seen[v] = true
      out[#out + 1] = v
    end
  end
  return out
end

local function hasView(views, mode)
  for i = 1, #views do
    if views[i] == mode then return true end
  end
  return false
end

local function validateHours(hoursOpt)
  if hoursOpt == nil then return { 8, 18 } end
  if type(hoursOpt) ~= "table" or hoursOpt[1] == nil or hoursOpt[2] == nil or hoursOpt[3] ~= nil then
    return nil, "widgets.calendar: hours must be { startHour, endHour } with integers 0..24 and startHour < endHour"
  end
  local s, e = hoursOpt[1], hoursOpt[2]
  if type(s) ~= "number" or type(e) ~= "number" or s ~= math.floor(s) or e ~= math.floor(e)
    or s < 0 or s > 23 or e < 1 or e > 24 or s >= e then
    return nil, "widgets.calendar: hours must be { startHour, endHour } with integers 0..24 and startHour < endHour"
  end
  return { s, e }
end

local function isName(v)
  return type(v) == "string" and v ~= ""
end

local function validateStart(startOpt)
  if startOpt == nil or isName(startOpt) or type(startOpt) == "function" then return true end
  if type(startOpt) == "table" and startOpt[1] ~= nil then
    for _, v in ipairs(startOpt) do
      if not isName(v) then
        return nil, "widgets.calendar: start attribute list must contain non-empty strings"
      end
    end
    return true
  end
  if type(startOpt) == "table" and (startOpt.attribute ~= nil or startOpt.value ~= nil) then
    if startOpt.attribute ~= nil and not isName(startOpt.attribute) then
      return nil, "widgets.calendar: start.attribute must be a non-empty string"
    end
    if startOpt.value ~= nil and type(startOpt.value) ~= "function" then
      return nil, "widgets.calendar: start.value must be a function"
    end
    return true
  end
  return nil, "widgets.calendar: start must be an attribute name, list of names, { attribute?, value? } spec, or function"
end

local function validateEnd(endOpt)
  if endOpt == nil or endOpt == false or isName(endOpt) then return true end
  if type(endOpt) == "table" and (endOpt.attribute ~= nil or endOpt.value ~= nil) then
    if endOpt.attribute ~= nil and not isName(endOpt.attribute) then
      return nil, "widgets.calendar: endDate.attribute must be a non-empty string"
    end
    if endOpt.value ~= nil and type(endOpt.value) ~= "function" then
      return nil, "widgets.calendar: endDate.value must be a function"
    end
    return true
  end
  return nil, "widgets.calendar: endDate must be an attribute name, { attribute?, value? } spec, or false"
end

local function serializeStartKey(startOpt)
  if type(startOpt) == "string" then return startOpt end
  if type(startOpt) == "table" then
    if startOpt[1] ~= nil then
      local parts = {}
      for i = 1, #startOpt do parts[i] = tostring(startOpt[i]) end
      return table.concat(parts, ",")
    end
    if type(startOpt.attribute) == "string" then return startOpt.attribute end
  end
  return ""
end

-- Checks `opts` (all of them, see API above) for `items`. Returns
-- `{ opts, actions, sharedTag, initialView, initialAnchor, undatedLimit }`,
-- `opts` with the defaults filled in, or nil and an error
local function checkOptions(opts, items)
  local function fail(message) return nil, "widgets.calendar: " .. message end

  if opts.tag ~= nil and not isName(opts.tag) then return fail("tag must be a non-empty string") end
  for _, key in ipairs({ "readOnly", "undated", "fullWidth" }) do
    if opts[key] ~= nil and type(opts[key]) ~= "boolean" then return fail(key .. " must be true or false") end
  end

  local checked, optionsError = dataKit.model.options("widgets.calendar", opts)
  if not checked then return nil, optionsError end
  opts = checked.opts

  local views, viewsErr = validateViews(opts.views)
  if not views then return nil, viewsErr end
  local initialView = opts.view or views[1]
  if initialView ~= "month" and initialView ~= "week" and initialView ~= "day" then
    return fail('view must be "month", "week", or "day"')
  end
  if not hasView(views, initialView) then return fail("view must be one of the configured views") end

  local initialAnchor = opts.initialDate or calendarKit.labels.today()
  if not date.isDate(initialAnchor) then return fail('initialDate must be a valid "YYYY-MM-DD" date') end

  local weekStart = opts.weekStart == nil and 1 or opts.weekStart
  if weekStart ~= 0 and weekStart ~= 1 then return fail("weekStart must be 0 (Sunday) or 1 (Monday)") end

  local hours, hoursErr = validateHours(opts.hours)
  if not hours then return nil, hoursErr end

  local undatedLimit, limitErr = dataKit.model.limitOption("widgets.calendar", "undatedLimit",
    opts.undatedLimit, DEFAULT_UNDATED_LIMIT)
  if not undatedLimit then return nil, limitErr end

  if opts.onAdd ~= nil and type(opts.onAdd) ~= "function" then return fail("onAdd must be a function") end
  if opts.colorBy ~= nil and opts.colorBy ~= false and type(opts.colorBy) ~= "function"
    and not isName(opts.colorBy) then
    return fail("colorBy must be an attribute name, function, or false")
  end
  local startOk, startErr = validateStart(opts.start)
  if not startOk then return nil, startErr end
  local endOk, endErr = validateEnd(opts.endDate)
  if not endOk then return nil, endErr end
  if opts.allDay ~= nil and opts.allDay ~= false and not isName(opts.allDay)
    and type(opts.allDay) ~= "function" then
    return fail("allDay must be an attribute name or function")
  end

  local sharedTag = dataKit.model.resolveTag(items, opts.tag)
  if opts.title ~= nil then
    local validationTag = opts.tag or (sharedTag and not GENERIC_TAGS[sharedTag] and sharedTag) or nil
    local _, titleErr = dataKit.model.singleField("widgets.calendar", "title", validationTag, items, opts.title)
    if titleErr then return nil, titleErr end
  end

  local normalized = {}
  for k, v in pairs(opts) do normalized[k] = v end
  normalized.views = views
  normalized.weekStart = weekStart
  normalized.hours = hours
  return {
    opts = normalized,
    actions = checked.actions,
    sharedTag = sharedTag,
    initialView = initialView,
    initialAnchor = initialAnchor,
    undatedLimit = undatedLimit,
  }
end

local function hasColoredValues(propSchema)
  for _, meta in pairs(propSchema.values or {}) do
    if type(meta) == "table" and (isName(meta.color) or isName(meta.tone)) then return true end
  end
  return false
end

-- `colorFor(entry)`: the look `{ color?, tone?, icon? }` of an entry, by
-- `opts.colorBy`, else by the first enum whose values have colors
local function colorizer(opts, sharedTag, viewOf)
  local coloredEnums = {}
  local function coloredEnum(tagName)
    if not tagName then return nil end
    if coloredEnums[tagName] == nil then
      local attr, enumSchema = dataKit.model.firstEnum(index.tagSchema(tagName), hasColoredValues)
      coloredEnums[tagName] = attr and { attr, enumSchema } or false
    end
    local found = coloredEnums[tagName]
    if not found then return nil end
    return found[1], found[2]
  end

  return function(entry)
    if opts.colorBy == false then return nil end
    local shown = viewOf(entry.item)
    if type(opts.colorBy) == "function" then
      local ok, res = pcall(opts.colorBy, shown)
      return ok and dataKit.look.of(res) or nil
    end
    local tagName = entry.itemTag or sharedTag
    local attr, enumSchema
    if type(opts.colorBy) == "string" then
      local tagSchema = tagName and index.tagSchema(tagName) or nil
      local prop = tagSchema and tagSchema.properties and tagSchema.properties[opts.colorBy] or nil
      attr, enumSchema = opts.colorBy, prop and schema.unwrap(prop) or nil
    else
      attr, enumSchema = coloredEnum(tagName)
    end
    local values = enumSchema and enumSchema.values
    local meta = values and shown[attr] ~= nil and values[shown[attr]] or nil
    return type(meta) == "table" and dataKit.look.of(meta) or nil
  end
end

local function titleLink(label, ref)
  if not ref then return dom.text(label) end
  return dom.a {
    class = "wiki-link",
    ["data-ref"] = ref,
    title = (label ~= ref) and ref or nil,
    draggable = "false",
    dom.text(label),
  }
end

-- `renderTitle(entry, shown)`: an entry's title by `opts.title`, as a field
-- of the entry's tag. A function's plain text links to the item, like the
-- default title does
local function titler(opts, sharedTag, items)
  local labels = calendarKit.labels
  local titleOpt = opts.title
  if type(titleOpt) == "function" then
    local fn = titleOpt
    titleOpt = function(shown)
      local rendered = fn(shown)
      if type(rendered) == "string" or type(rendered) == "number" then
        return titleLink(tostring(rendered), labels.itemRef(shown))
      end
      return rendered
    end
  end
  local specs = {}
  local function specFor(tagName)
    local key = tagName or false
    if specs[key] == nil then
      specs[key] = dataKit.model.singleField("widgets.calendar", "title", tagName, items, titleOpt) or false
    end
    return specs[key] or nil
  end

  return function(entry, shown)
    local spec = titleOpt ~= nil and specFor(entry.itemTag or sharedTag) or nil
    local node
    if not spec then
      node = titleLink(labels.itemLabel(shown), labels.itemRef(shown))
    elseif spec.attribute == "name" and dataKit.model.isPageName(spec, shown) then
      node = titleLink(dataKit.look.pickText(shown, "displayName", "name") or "", labels.itemRef(shown))
    else
      node = dataKit.fields.display(spec, shown)
    end
    return dom.span { class = "sb-cal-pill-title", node }
  end
end

--- Renders a schema-aware, interactive calendar widget supporting configurable Month, Week, and Day views.
--- @param items table list of objects/pages, usually a query result
--- @param opts? table `{ tag?, start?, endDate?, allDay?, views?, view?, fullWidth?, initialDate?, weekStart?, hours?, colorBy?, title?, actions?, onAdd?, undated?, undatedLimit?, empty?, readOnly?, stateKey? }`
--- @return table a block widget
--- @see API/widgets
function widgets.calendar(items, opts)
  items = items or {}
  local checked, optionsErr = checkOptions(opts or {}, items)
  if not checked then
    return widget.htmlBlock(dom.div { class = "sb-data-error", dom.text(optionsErr) })
  end
  opts = checked.opts
  local actions, sharedTag, views = checked.actions, checked.sharedTag, opts.views
  local initialView, initialAnchor = checked.initialView, checked.initialAnchor

  local overlay = dataKit.overlay.new()
  local resolved, resolveErr = calendarKit.dates.resolveEntries(items, sharedTag, opts, overlay.view)
  if not resolved then
    return widget.htmlBlock(dom.div { class = "sb-data-error", dom.text(resolveErr) })
  end

  local canAdd = opts.onAdd ~= nil and not opts.readOnly

  if #items == 0 and not canAdd then
    if type(opts.empty) == "string" and opts.empty ~= "" then
      return widget.htmlBlock(dom.div { class = "sb-data-empty", dom.text(opts.empty) })
    end
    return widget.htmlBlock(dom.div {
      class = { "sb-calendar", opts.fullWidth and "sb-breakout-full" or false },
    })
  end

  local root
  local function markScrolling()
    dataKit.screen.markScrolling(root)
  end

  local calLabel = (sharedTag and (tostring(sharedTag) .. " calendar")) or "Calendar"
  root = dom.div {
    class = {
      "sb-calendar",
      "sb-data-widget",
      opts.fullWidth and "sb-breakout-full" or false,
    },
    role = "region",
    ["aria-label"] = calLabel,
    onpointerdown = markScrolling,
    onfocusin = markScrolling,
  }

  local function viewKey()
    if opts.stateKey ~= nil then
      return "calendar\nstateKey\n" .. dataKit.screen.currentPage() .. "\n" .. tostring(opts.stateKey)
    end
    return table.concat({
      "calendar",
      "page",
      dataKit.screen.currentPage(),
      tostring(opts.tag or sharedTag or ""),
      serializeStartKey(opts.start),
      type(opts.endDate) == "string" and opts.endDate or "",
      table.concat(views, ","),
      initialView,
      tostring(opts.initialDate or ""),
    }, "\n")
  end

  local view = dataKit.screen.claimView(viewKey(), root, function()
    return {
      view = initialView,
      anchorDate = initialAnchor,
      undatedOpen = false,
      editor = nil,
    }
  end, { "view" })
  if not hasView(views, view.view) then
    view.view = initialView
  end
  if not date.isDate(view.anchorDate) then
    view.anchorDate = initialAnchor
  end
  dataKit.screen.trackScroll(view, root)

  local colorFor = colorizer(opts, sharedTag, overlay.view)
  local renderTitle = titler(opts, sharedTag, items)

  local refreshAll

  local commit = calendarKit.drag.committer(overlay, function() refreshAll() end)
  local dragCtrl = calendarKit.drag.controller({
    enabled = function() return not opts.readOnly end,
    commit = commit,
  })

  local periodEl = dom.span { class = "sb-cal-period" }
  local periodPicker
  local renderActiveView
  periodPicker = dom.input {
    type = "date",
    class = "sb-cal-period-picker",
    value = view.anchorDate,
    title = "Jump to date",
    ["aria-label"] = "Jump to date",
    onclick = function()
      if periodPicker.showPicker then pcall(function() periodPicker.showPicker() end) end
    end,
    onchange = function(e)
      local picked = e.target.value
      if date.isDate(picked) then
        view.anchorDate = picked
        renderActiveView()
      end
    end,
  }
  local periodWrap = dom.span {
    class = "sb-cal-period-wrap",
    periodEl,
    periodPicker,
  }
  local undatedSlot = dom.span { class = "sb-cal-undated-slot" }
  local undatedBtn
  local undatedWrap = dom.div { class = "sb-cal-undated-wrap" }
  local bodyWrap = dom.div { class = "sb-cal-body" }

  local viewCtx
  viewCtx = {
    opts = opts,
    actions = actions,
    sharedTag = sharedTag,
    overlay = overlay,
    canAdd = canAdd,
    dragCtrl = dragCtrl,
    colorFor = colorFor,
    renderTitle = renderTitle,
    commit = commit,
    dragging = function() return dragCtrl.dragging() end,
    refreshUndated = function()
      local tray = calendarKit.views.renderUndated(viewCtx, resolved, view, checked.undatedLimit)
      if tray then
        undatedWrap.replaceChildren(tray)
      else
        undatedWrap.replaceChildren()
      end
      dragCtrl.refresh()
    end,
  }

  local viewButtons = {}
  local function syncViewButtons()
    for mode, btn in pairs(viewButtons) do
      local active = view.view == mode
      btn.classList.toggle("sb-segment-active", active)
      btn.classList.toggle("sb-cal-view-active", active)
      btn.setAttribute("aria-pressed", active and "true" or "false")
    end
  end

  local function syncUndatedControls()
    local count = #resolved.undated
    if opts.undated == false or count == 0 then
      undatedSlot.replaceChildren()
      undatedWrap.replaceChildren()
      undatedBtn = nil
      return
    end
    if not undatedBtn then
      undatedBtn = dom.button {
        type = "button",
        class = "sb-button sb-cal-undated-btn",
        onclick = function()
          view.undatedOpen = not view.undatedOpen
          syncUndatedControls()
        end,
      }
    end
    undatedBtn.textContent = "Undated (" .. tostring(count) .. ")"
    undatedBtn.setAttribute("aria-expanded", view.undatedOpen and "true" or "false")
    if undatedBtn.parentElement ~= undatedSlot then
      undatedSlot.replaceChildren(undatedBtn)
    end
    viewCtx.refreshUndated()
  end

  renderActiveView = function()
    local mode = view.view
    local content
    if mode == "day" then
      local grid = calendarKit.grid.dayGrid(view.anchorDate)
      periodEl.textContent = grid.label
      content = calendarKit.views.renderWeek(viewCtx, resolved, grid)
    elseif mode == "week" then
      local grid = calendarKit.grid.weekGrid(view.anchorDate, opts.weekStart)
      periodEl.textContent = grid.label
      content = calendarKit.views.renderWeek(viewCtx, resolved, grid)
    else
      local grid = calendarKit.grid.monthGrid(view.anchorDate, opts.weekStart)
      periodEl.textContent = grid.label
      content = calendarKit.views.renderMonth(viewCtx, resolved, grid)
    end
    periodPicker.value = view.anchorDate
    bodyWrap.replaceChildren(content)
    syncViewButtons()
    syncUndatedControls()
    dragCtrl.refresh()
    markScrolling()
  end

  refreshAll = function()
    resolved = calendarKit.dates.resolveEntries(items, sharedTag, opts, overlay.view) or resolved
    renderActiveView()
  end

  local function makeViewButton(mode, label)
    local btn = dom.button {
      type = "button",
      class = "sb-segment sb-cal-view-btn",
      onclick = function()
        if view.view == mode then return end
        view.view = mode
        dataKit.screen.keep(view)
        renderActiveView()
      end,
      dom.text(label),
    }
    viewButtons[mode] = btn
    return btn
  end

  local viewSwitch
  if #views > 1 then
    local switchButtons = {}
    for i = 1, #views do
      local mode = views[i]
      local label = mode == "day" and "Day" or (mode == "week" and "Week" or "Month")
      switchButtons[i] = makeViewButton(mode, label)
    end
    viewSwitch = dom.div {
      class = "sb-segments sb-cal-view-switch",
      role = "group",
      ["aria-label"] = "Calendar view",
      switchButtons,
    }
  end

  local toolbar = dom.div {
    class = "sb-cal-toolbar",
    dom.div {
      class = "sb-cal-nav",
      dom.button {
        type = "button",
        class = "sb-button-icon sb-cal-nav-btn sb-cal-prev",
        ["aria-label"] = "Previous",
        title = "Previous",
        onclick = function()
          view.anchorDate = stepAnchor(view.anchorDate, view.view, -1)
          renderActiveView()
        end,
        widget.icon("chevron-left") or dom.text("‹"),
      },
      dom.button {
        type = "button",
        class = "sb-button sb-cal-today-btn",
        onclick = function()
          view.anchorDate = calendarKit.labels.today()
          renderActiveView()
        end,
        dom.text("Today"),
      },
      dom.button {
        type = "button",
        class = "sb-button-icon sb-cal-nav-btn sb-cal-next",
        ["aria-label"] = "Next",
        title = "Next",
        onclick = function()
          view.anchorDate = stepAnchor(view.anchorDate, view.view, 1)
          renderActiveView()
        end,
        widget.icon("chevron-right") or dom.text("›"),
      },
      periodWrap,
    },
    dom.div {
      class = "sb-cal-controls",
      undatedSlot,
      viewSwitch,
    },
  }

  root.appendChild(toolbar)
  root.appendChild(undatedWrap)
  root.appendChild(bodyWrap)

  renderActiveView()

  dataKit.screen.whenShown(root, function()
    dragCtrl.refresh()
  end)

  return widget.htmlBlock(root)
end
```

Appears under *Display as* in the Data tab's query editor.

```space-lua
-- priority: 20
queryWidget.define {
  name = "calendar",
  label = "Calendar",
  icon = "calendar",
  call = "widgets.calendar",
  description = "Items on a month, week or day calendar by their dates",
  category = "Interactive",
  docs = "Library/Std/Widgets/Calendar",
  options = {
    { key = "start", label = "Start date", schema = queryWidget.attribute { types = { "date", "datetime" } }, auto = "Date properties from the schema" },
    { key = "endDate", label = "End date", schema = queryWidget.attribute { types = { "date", "datetime" } }, auto = "Paired from the schema", off = "Off" },
    { key = "allDay", label = "All-day flag", schema = queryWidget.attribute { types = { "boolean" } }, auto = "Derived from the dates" },
    { key = "colorBy", label = "Color by", schema = queryWidget.attribute { types = { "enum" } }, auto = "Colors from the schema", off = "No colors" },
    { key = "title", label = "Event title", schema = queryWidget.attribute { types = { "text" } }, auto = "The page name" },
    { key = "views", label = "Available views", schema = { type = "array", items = schema.enum { "month", "week", "day" }, default = { "month", "week", "day" } }, auto = "Month, week and day" },
    { key = "view", label = "Initial view", schema = schema.enum { "month", "week", "day" }, auto = "Month" },
    { key = "weekStart", label = "Week starts on", schema = { type = "number", enum = { 1, 0 }, labels = { "Monday", "Sunday" } }, auto = "Monday" },
    { key = "fullWidth", label = "Full width", schema = schema.boolean(), auto = "Off" },
    { key = "undated", label = "Undated tray", schema = schema.boolean(), auto = "On" },
    { key = "hours", label = "Visible hours", schema = { type = "array", format = "sb-hour-range" }, auto = "8 to 18", advanced = true },
    { key = "initialDate", label = "Initial date", schema = schema.date(), auto = "Today", advanced = true },
    { key = "undatedLimit", label = "Undated items before \"Show more\"", schema = schema.number(), auto = "50", advanced = true, off = "Show all" },
    { key = "stateKey", label = "State key", schema = schema.string(), auto = "Derived from the query", advanced = true },
  },
}
```
