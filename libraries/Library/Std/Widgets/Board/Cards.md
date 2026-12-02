---
description: |
  Cards of the board widget: title, subtitle and field grid, inline field editing, empty-field visibility, and card action menus.
---
Card rendering and controls for `widgets.board`: title/subtitle resolution, default field selection with empty-field visibility, inline editing via [[Library/Std/Widgets/DataKit/Fields]], and dynamic card `⋯` menus built on [[Library/Std/Widgets/DataKit/Actions]] and [[Library/Std/Widgets/Board/Lanes]]. Internal implementation of `widgets.board`. Not a public API: it may change without notice.

```space-lua
-- priority: 25
boardKit = boardKit or {}

-- Card cells have no table role; an empty editable one shows a quiet dash
local CELL_LOOK = { placeholder = "—" }

local function pickText(obj, ...)
  for i = 1, select("#", ...) do
    local v = obj[select(i, ...)]
    if type(v) == "string" and v ~= "" then return v end
    if type(v) == "number" then return tostring(v) end
  end
  return nil
end

local function defaultTitleSpec(pageRows)
  return {
    isDefault = true,
    render = function(obj)
      if type(obj) ~= "table" then return dom.span {} end
      if obj.tag == "page" or pageRows then
        local target = obj.name ~= nil and tostring(obj.name) or (type(obj.ref) == "string" and obj.ref or nil)
        local label = pickText(obj, "displayName", "name") or ""
        if target and target ~= "" then
          return dom.a { class = "wiki-link", ["data-ref"] = target, dom.text(label) }
        end
        return dom.span { dom.text(label) }
      end
      local label = pickText(obj, "displayName", "name", "title", "ref") or ""
      if type(obj.ref) == "string" and obj.ref ~= "" then
        return dom.a { class = "wiki-link", ["data-ref"] = obj.ref, dom.text(label) }
      end
      return dom.span { dom.text(label) }
    end,
  }
end

local function resolveSingleSpec(tag, items, opt, optionName, allowFalse, defaultFn)
  local pageRows = dataKit.model.isPageRows(tag, items)
  if opt == nil then
    return defaultFn and defaultFn(pageRows) or nil
  end
  if allowFalse and opt == false then
    return nil
  end
  local invalidMsg = "widgets.board: " .. optionName .. " must be an attribute name, field spec, or function"
  local t = type(opt)
  local tagSchema = tag and index.tagSchema(tag) or {}
  if t == "string" then
    if opt == "" then return nil, invalidMsg end
    return dataKit.model.buildField(tagSchema, { attribute = opt }, items, pageRows, 1)
  elseif t == "function" then
    return dataKit.model.buildField(tagSchema, { render = opt }, items, pageRows, 1)
  elseif t == "table" then
    local list, err = dataKit.model.fields("widgets.board", tag, items, { opt }, {
      allowSortFilter = false,
    })
    if not list then return nil, err end
    return list[1]
  end
  return nil, invalidMsg
end

local function resolveTitle(tag, items, titleOpt)
  return resolveSingleSpec(tag, items, titleOpt, "title", false, defaultTitleSpec)
end

local function resolveSubtitle(tag, items, subtitleOpt)
  return resolveSingleSpec(tag, items, subtitleOpt, "subtitle", true, nil)
end

local function resolveFields(tag, items, opts, groupAttr, rankAttr)
  if opts.fields ~= nil and type(opts.fields) ~= "table" then
    return nil, "widgets.board: fields must be a list"
  end
  local exclude
  if opts.fields == nil then
    exclude = { name = true, displayName = true }
    if groupAttr then exclude[groupAttr] = true end
    if rankAttr then exclude[rankAttr] = true end
  end
  return dataKit.model.fields("widgets.board", tag, items, opts.fields, {
    allowSortFilter = false,
    includeName = false,
    exclude = exclude,
  })
end

local function isFieldEmpty(field, shown)
  if field.kind == "boolean" then return false end
  if field.render and not field.attribute and not field.value then
    local ok, rendered = pcall(field.render, shown)
    return ok and (rendered == nil or rendered == false or rendered == "")
  end
  return dataKit.model.isEmpty(dataKit.model.valueOf(field, shown))
end

local function canUseCell(spec)
  return spec ~= nil
    and not spec.isDefault
    and spec.attribute ~= nil
    and spec.schema ~= nil
    and not spec.value
end

-- One card. `ctx` is `{ state, opts, titleSpec, subtitleSpec?, fields,
-- actions, lanes, ranked, onMove(item, col, position), dragging() }`
local function card(ctx, item)
  local lanes, state, opts = ctx.lanes, ctx.state, ctx.opts
  local titleSpec, subtitleSpec, fields = ctx.titleSpec, ctx.subtitleSpec, ctx.fields
  local actions, ranked = ctx.actions, ctx.ranked

  local runner = dataKit.actions.runner(actions, opts)
  local cardEl = dom.div { class = "sb-board-card sb-in-menu-owner" }
  local self = { el = cardEl, handle = nil, editorReopened = false }

  local function crossLaneTargets()
    if opts.readOnly then return {} end
    local currentKey = lanes.laneOf(item)
    local targets = {}
    for _, col in ipairs(lanes.columns()) do
      if col.key ~= currentKey and lanes.canDropInLane(col) then
        targets[#targets + 1] = col
      end
    end
    return targets
  end

  local function menuItems()
    -- Destructive actions go after the moves, at the bottom
    local list, last = {}, {}
    for _, entry in ipairs(runner.entries(item, lanes.overlay.view(item))) do
      local into = entry.destructive and last or list
      into[#into + 1] = entry
    end
    if not opts.readOnly then
      for _, col in ipairs(crossLaneTargets()) do
        local moveLabel = "Move to " .. col.label
        list[#list + 1] = {
          label = moveLabel,
          render = dataKit.actions.withIcon(moveLabel, col.icon or "arrow-right"),
          onSelect = function() ctx.onMove(item, col, { mode = "prepend" }) end,
        }
      end
      local laneKey = lanes.laneOf(item)
      if ranked and laneKey then
        local col = lanes.columnByKey(laneKey)
        local moves = dataKit.actions.moveEntries(lanes.cards(laneKey), item, function(target, before)
          ctx.onMove(item, col, { mode = before and "before" or "after", targetItem = target })
        end)
        for _, entry in ipairs(moves) do list[#list + 1] = entry end
      end
    end
    for _, entry in ipairs(last) do list[#list + 1] = entry end
    if #list == 0 then
      list[1] = { label = "No actions for this card", disabled = true }
    end
    return list
  end

  local isDraggable = false
  local menuEl, menuWrapEl, topEl, subtitleEl

  function self.setDraggable(on)
    isDraggable = on and true or false
    if self.handle then dataKit.actions.showDraggable(self.handle, isDraggable) end
  end

  function self.focusWhenShown()
    if self.handle then dataKit.actions.focusWhenShown(self.handle) end
  end

  -- Shows `field` in `parentEl`, building its cell afresh unless the one there
  -- is being edited or has focus (that one catches up on a later refresh)
  local function placeCell(parentEl, field)
    local current = parentEl.firstElementChild
    local active = js.window.document.activeElement
    if current and (current.classList.contains("sb-data-cell-editing")
      or (active ~= nil and current.contains(active))) then
      return
    end
    local cellEl, reopened = dataKit.fields.cell(state, opts, field, item, CELL_LOOK)
    if reopened then self.editorReopened = true end
    parentEl.replaceChildren(cellEl)
  end

  local subtitleUsesCell = canUseCell(subtitleSpec)
    and (not subtitleSpec.inferred or subtitleSpec.editable ~= nil)
  if subtitleSpec ~= nil then
    subtitleEl = dom.div { class = "sb-board-card-subtitle" }
  end

  local titleEl = dom.div { class = "sb-board-card-title" }
  local titleUsesCell = canUseCell(titleSpec)
  cardEl.appendChild(titleEl)

  local kvEl
  local kvRows = {}

  local function syncTopBar(shown)
    local anyMenu = #dataKit.actions.applicable(actions, opts, shown) > 0
      or (ranked and not opts.readOnly)
      or #crossLaneTargets() > 0

    if anyMenu and not menuEl then
      menuEl, self.handle = dataKit.actions.menu(menuItems, "Card actions")
      dataKit.actions.showDraggable(self.handle, isDraggable)
      menuWrapEl = dom.div { class = "sb-board-card-menu", menuEl }
    elseif not anyMenu and menuEl then
      menuEl, menuWrapEl, self.handle = nil, nil, nil
    end

    if subtitleEl then
      if subtitleUsesCell then
        placeCell(subtitleEl, subtitleSpec)
      else
        subtitleEl.replaceChildren(dataKit.fields.display(subtitleSpec, shown))
      end
    end

    if subtitleEl or menuWrapEl then
      topEl = topEl or dom.div { class = "sb-board-card-top" }
      local desired = {}
      if subtitleEl then desired[#desired + 1] = subtitleEl end
      if menuWrapEl then desired[#desired + 1] = menuWrapEl end
      dataKit.screen.reconcile(topEl, desired)
      if topEl.parentElement ~= cardEl then
        cardEl.insertBefore(topEl, cardEl.firstChild)
      end
    elseif topEl then
      topEl.remove()
    end
  end

  local function syncTitle(shown)
    if titleUsesCell then
      placeCell(titleEl, titleSpec)
    elseif titleSpec.isDefault then
      titleEl.replaceChildren(titleSpec.render(shown))
    else
      titleEl.replaceChildren(dataKit.fields.display(titleSpec, shown))
    end
  end

  -- A field shows while it is being edited, can be edited, or has a value
  local function syncKv(shown)
    local desired = {}
    for i, field in ipairs(fields) do
      local row = kvRows[i]
      local editing = row ~= nil and row.valueEl.querySelector(".sb-data-cell-editing") ~= nil
      if editing or dataKit.model.isEditable(field, shown, opts) or not isFieldEmpty(field, shown) then
        if not row then
          row = {
            labelEl = dom.div { class = "sb-board-kv-label", dom.text(field.label or "") },
            valueEl = dom.div { class = "sb-board-kv-value" },
          }
          kvRows[i] = row
        end
        placeCell(row.valueEl, field)
        desired[#desired + 1] = row.labelEl
        desired[#desired + 1] = row.valueEl
      else
        kvRows[i] = nil
      end
    end

    if #desired == 0 then
      if kvEl then kvEl.remove() end
      return
    end
    kvEl = kvEl or dom.div { class = "sb-board-kv" }
    dataKit.screen.reconcile(kvEl, desired)
    if kvEl.parentElement ~= cardEl then
      cardEl.appendChild(kvEl)
    end
  end

  function self.refresh()
    local shown = lanes.overlay.view(item)
    if type(shown.ref) == "string" and shown.ref ~= "" then
      cardEl.setAttribute("data-ref", shown.ref)
    else
      cardEl.removeAttribute("data-ref")
    end
    syncTopBar(shown)
    syncTitle(shown)
    syncKv(shown)
  end

  self.refresh()
  dataKit.actions.openOnMenuKey(cardEl, function() return menuEl end, ctx.dragging)

  return self
end

boardKit.cards = {
  resolveTitle = resolveTitle,
  resolveSubtitle = resolveSubtitle,
  resolveFields = resolveFields,
  card = card,
}
```