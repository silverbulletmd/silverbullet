---
description: Kanban board widget for query results, with lanes, card editing, and drag-and-drop taken from the tag schema when there is one.
tags: meta/api
---
Render query results as an interactive Kanban board grouped into columns by a single-value attribute, with inline card editing, card actions, collapsible lanes, and 2D drag-and-drop.

When the items share a tag with a schema, `widgets.board` automatically picks the first `enum` property as `groupBy` (inheriting column order, labels, icons, colors, and tones from the schema), shows clickable titles and key-value card fields, and lets you drag cards across columns or edit fields inline.

# Example
```lua
${widgets.board(query[[from i = index.pages("issue") order by i.priorityOrder asc, i.name asc]], {
  groupBy = "status",
  columns = {
    "open",
    "in-progress",
    "blocked",
    { value = "done", collapsed = true },
    { value = "canceled", collapsed = true },
  },
  subtitle = function(i) return issues.key(i) end,
  fields = {
    { attribute = "priority", editable = true },
    { attribute = "assignee", editable = true },
    { attribute = "due", editable = true },
  },
  reorder = { attribute = "rank" },
  onAdd = function(status) issues.new(nil, { status = status }) end,
})}
```

A bare `${widgets.board(query[[from i = index.pages("issue")]])}` already renders a working status board with no extra options.

# API

## widgets.board(items, opts)
Returns a block widget (`widget.htmlBlock(...)`). Options:

| option | meaning |
|---|---|
| `tag` | tag whose schema describes the items (must have a schema). When omitted, auto-resolves the shared tag across `items`, preferring a custom tag with a schema over generic tags (`page`, `task`, `item`, `data`) |
| `groupBy` | single-value attribute name that determines each card's column. When omitted, defaults to the first `enum` property in the resolved tag schema. Multi-value/list attributes are rejected |
| `columns` | optional list of column specs defining which columns appear and in what order: a scalar value (e.g. `"open"`) or `{ value, label?, icon?, color?, tone?, collapsed? }`. Scalar entries inherit `icon`, `color`, and `tone` from the schema enum's `values` metadata when present; table entries override them |
| `title` | how each card's title renders. Defaults to a clickable page link (`displayName` when non-empty, else `name`) for page items, or `displayName`/`name`/`title`/`ref` for non-page items. Accepts an attribute name, field spec, or `function(obj)` |
| `subtitle` | optional metadata shown in the card's top-left corner beside the drag/actions handle. Accepts an attribute name, field spec, `function(obj)`, or `false` |
| `fields` | optional list of field specs shown in the card's 2-column key-value grid (`{ attribute?, value?, label?, render?, editable?, schema?, type? }`). Defaults to schema properties (or item attributes without a schema) present in `items`, excluding `groupBy`, `name`, `displayName`, `reorder.attribute`, and internal/page metadata |
| `editable` | `true` makes every card field in `fields` editable that the schema allows; a field's own `editable` takes precedence. Cross-column drag is enabled whenever `groupBy` is editable in the schema (and not `readOnly`), regardless of `opts.editable` |
| `reorder` | `{ attribute = "rank" }` or `true` (same as `{ attribute = "rank" }`) enables positional ordering within and across columns backed by that numeric attribute |
| `actions` | per-card actions in the card's `⋯` menu: list of `{ label, run(obj), icon?, when(obj)?, requireMode?, destructive? }`, matching `widgets.table`. Destructive actions are listed after the move items, at the bottom |
| `onAdd` | optional `function(columnValue)` called when clicking `+` in a column header or `+ Add` at the bottom of a column. Hidden in read-only mode, when `opts.readOnly` is set, and on fallback lanes (`No <label>` / `Other`). When it creates the item and returns its `ref`, the new card opens its title editor as soon as it shows up, provided `title` is an editable attribute |
| `empty` | message shown when `#items == 0` (unless `onAdd` is set and columns can be resolved from `opts.columns` or `opts.tag`'s schema enum, in which case empty lanes render so the first card can be added) |
| `readOnly` | `true` disables cross-column drag, within-column reorder, inline editing, `onAdd`, and `requireMode = "rw"` actions (identical to read-only mode). Cards still display in rank order when `reorder` is set |
| `stateKey` | saves the board's view state (collapsed columns, horizontal scroll position, and any open inline editor draft), scoped to the containing page and this key. Give it when two boards on one page would otherwise share one. Collapsed columns are remembered on this device across reloads; the rest is kept for the session |
| `laneLimit` | how many cards a column shows before a "Show N more" button (default `50`); `false` shows them all. Each click shows that many more, kept for the session |

## Behavior

- **Columns and fallback lanes:** when `columns` is omitted and `groupBy` is a schema enum, all enum columns render in schema order (including empty ones); items with empty/nil values go into a dynamic `No <label>` lane (shown only when non-empty) and unknown values go into a dynamic `Other` lane (dropping into `Other` is disallowed, and dropping into `No <label>` is disallowed when `groupBy` is `required`). When `columns` is provided, items outside those columns are excluded.
- **Collapsing:** each column header has a collapse toggle that shrinks the lane into a vertical rail showing its indicator, count, and label. Clicking or pressing Enter/Space expands it, and dropping a card onto a collapsed rail prepends it to the top of that lane. Which lanes are collapsed is remembered on this device, also after a reload. A collapsed lane's cards aren't built until it is expanded, so a long `done` lane costs nothing while collapsed.
- **Long columns:** a column shows its first `laneLimit` cards and a "Show N more" button; the count in its header is always the full count. A card moved or edited here, or with an editor open, stays visible wherever it now sorts. A card dropped below the last one shown goes to the end of the column and shows just above "Show N more".
- **Cards and inline editing:** cards render an optional subtitle + `⋮⋮`/`⋯` handle, clickable title, and a 2-column field grid. Read-only empty fields are omitted; editable empty fields keep a quiet `—` placeholder so missing values can be populated inline. While an inline editor is open, dragging pauses.
- **Drag-and-drop and keyboard moves:** cards can be dragged from anywhere on the card chrome (excluding interactive controls like links, buttons, selects, and open editors) or from the `⋮⋮` handle. Cross-column ranked drops update both `groupBy` and the rank attribute in a single `object.update` call (and roll back optimistically on failure). The `⋯` menu (also opened with `Shift+F10` or `ContextMenu`) provides `actions`, `Move to <label>`, and rank moves (`Move up`, `Move down`, `Move to top`, `Move to bottom`).

# Implementation
```space-lua
-- priority: 20
-- lazy: true
widgets = widgets or {}

-- Cards built per lane before "Show more": the cost of a render grows with
-- every card
local DEFAULT_LANE_LIMIT = 50

local function makeIndicator(col)
  return dataKit.look.indicator(dataKit.look.of(col), "sb-board-lane-icon", "sb-board-lane-dot")
end

--- Renders a schema-aware Kanban board of objects grouped by an attribute.
--- @param items table the items, usually a query result
--- @param opts? table `{ tag?, groupBy?, columns?, title?, subtitle?, fields?, editable?, reorder?, actions?, onAdd?, empty?, readOnly?, stateKey?, laneLimit? }`
--- @return table a block widget
--- @see API/widgets
function widgets.board(items, opts)
  opts = opts or {}
  items = items or {}

  local function failure(message)
    return widget.htmlBlock(dom.div { class = "sb-data-error", dom.text(message) })
  end

  local checked, optionsError = dataKit.model.options("widgets.board", opts)
  if not checked then return failure(optionsError) end
  opts = checked.opts
  local ranked, rankAttribute, actions = checked.ranked, checked.rankAttribute, checked.actions

  if opts.onAdd ~= nil and type(opts.onAdd) ~= "function" then
    return failure("widgets.board: onAdd must be a function")
  end
  local laneLimit, limitError = dataKit.model.limitOption("widgets.board", "laneLimit",
    opts.laneLimit, DEFAULT_LANE_LIMIT)
  if not laneLimit then return failure(limitError) end

  local tag, groupSpec, baseColumns

  if #items == 0 then
    local resolved = false
    if opts.onAdd ~= nil and not opts.readOnly then
      tag = dataKit.model.resolveTag(items, opts.tag)
      local gSpec = boardKit.lanes.resolveGroupBy(tag, items, opts)
      if gSpec then
        local cols = boardKit.lanes.buildColumns(gSpec, items, opts.columns)
        if cols and #cols > 0 then
          groupSpec, baseColumns = gSpec, cols
          resolved = true
        end
      end
    end
    if not resolved then
      if type(opts.empty) == "string" and opts.empty ~= "" then
        return widget.htmlBlock(dom.div {
          class = "sb-data-empty",
          dom.text(opts.empty),
        })
      end
      return widget.htmlBlock(dom.div { class = "sb-board sb-breakout" })
    end
  end

  if not groupSpec then
    tag = dataKit.model.resolveTag(items, opts.tag)
    local groupErr
    groupSpec, groupErr = boardKit.lanes.resolveGroupBy(tag, items, opts)
    if not groupSpec then return failure(groupErr) end
    local colErr
    baseColumns, colErr = boardKit.lanes.buildColumns(groupSpec, items, opts.columns)
    if not baseColumns then return failure(colErr) end
  end

  local titleSpec, titleErr = boardKit.cards.resolveTitle(tag, items, opts.title)
  if not titleSpec then return failure(titleErr) end
  local subtitleSpec, subtitleErr = boardKit.cards.resolveSubtitle(tag, items, opts.subtitle)
  if subtitleErr then return failure(subtitleErr) end
  local fields, fieldsErr = boardKit.cards.resolveFields(
    tag,
    items,
    opts,
    groupSpec.attribute,
    ranked and rankAttribute or nil
  )
  if not fields then return failure(fieldsErr) end

  local root
  local function markScrolling() dataKit.screen.markScrolling(root) end
  local boardLabel = (tag and (tostring(tag) .. " board")) or (tostring(groupSpec.label) .. " board")
  root = dom.div {
    class = "sb-board sb-data-widget sb-breakout",
    role = "region",
    ["aria-label"] = boardLabel,
    onpointerdown = markScrolling,
    onfocusin = markScrolling,
  }

  local function viewKey()
    if opts.stateKey ~= nil then
      return "board\nstateKey\n" .. dataKit.screen.currentPage() .. "\n" .. tostring(opts.stateKey)
    end
    local colKeys = {}
    for i, col in ipairs(baseColumns) do
      colKeys[i] = tostring(col.key) .. "=" .. tostring(col.label or "")
    end
    return table.concat({
      "board",
      "page",
      dataKit.screen.currentPage(),
      tostring(tag or ""),
      groupSpec.attribute,
      table.concat(colKeys, ","),
    }, "\n")
  end

  local view = dataKit.screen.claimView(viewKey(), root, function()
    return { collapsed = {}, editor = nil }
  end, { "collapsed" })
  dataKit.screen.trackScroll(view, root)

  local lanes = boardKit.lanes.model {
    items = items,
    groupSpec = groupSpec,
    columns = baseColumns,
    explicitColumns = opts.columns ~= nil,
    view = view,
    ranked = ranked,
    rankAttribute = rankAttribute,
    readOnly = opts.readOnly == true,
  }
  local pager = dataKit.screen.pager(view, laneLimit, lanes.overlay.key)
  -- A card added with `+` opens its title editor on the first render that has it
  dataKit.screen.takeAdded(view, items, lanes.overlay.key)
  local state = {
    overlay = lanes.overlay,
    view = view,
    editors = 0,
    editing = false,
  }

  local cardHandles = {}
  local laneEntries = {}
  local cardLaneKey = {}
  local cardCanMove = {}
  local colDroppable = {}
  local drag
  local sync
  local cardFor

  local function runOnAdd(colVal)
    dataKit.screen.runAdd(view, opts.onAdd, colVal, titleSpec.attribute)
  end

  -- Moves `item` into lane `col` at `position` (see the lanes model's
  -- moveToLane). From the ⋯ menu (`fromMenu`), focus returns to the card's
  -- handle afterwards, also when the move re-renders the board
  local function move(item, col, position, fromMenu)
    pager.pin(item)
    if fromMenu then view.refocus = lanes.overlay.key(item) end
    local ok, err = lanes.moveToLane(item, col, position, function()
      cardHandles[item].refresh()
      sync()
    end)
    if err ~= nil then
      editor.flashNotification("Failed to move card: " .. tostring(err), "error")
    end
    if fromMenu then
      if ok then cardHandles[item].focusWhenShown() else view.refocus = nil end
    end
    return ok
  end

  drag = boardKit.drag.controller {
    enabled = function() return not opts.readOnly and not state.editing end,
    canMoveCard = function(item) return cardCanMove[item] == true end,
    canDropInLane = function(col) return col ~= nil and colDroppable[col.key] == true end,
    laneOf = function(item) return cardLaneKey[item] end,
    columnByKey = function(key)
      local entry = key and laneEntries[key] or nil
      return entry and entry.col or nil
    end,
    ranked = ranked,
    onDrop = function(item, col, position) move(item, col, position, false) end,
  }

  local function ensureLane(col)
    local existing = laneEntries[col.key]
    if existing then return existing end

    local headCountEl = dom.span { class = "sb-board-count", dom.text("0") }
    local railCountEl = dom.span { class = "sb-board-count", dom.text("0") }
    local bodyEl = dom.div { class = "sb-board-lane-body" }

    local collapseBtn, railEl
    local function collapse()
      local refocus = js.window.document.activeElement == collapseBtn
      lanes.toggleCollapsed(col)
      dataKit.screen.keep(view)
      sync()
      if refocus and railEl.isConnected then railEl.focus() end
    end
    local function expand()
      local refocus = js.window.document.activeElement == railEl
      lanes.toggleCollapsed(col)
      dataKit.screen.keep(view)
      sync()
      if refocus and collapseBtn.isConnected then collapseBtn.focus() end
    end

    collapseBtn = dom.button {
      class = "sb-board-icon-btn sb-board-collapse-btn",
      type = "button",
      ["aria-expanded"] = "true",
      ["aria-label"] = "Collapse " .. col.label,
      title = "Collapse column",
      onclick = function() collapse() end,
      widget.icon("chevron-left") or dom.text("‹"),
    }

    local canAdd = opts.onAdd ~= nil and not opts.readOnly and col.kind == "normal"
    local addHeadBtn, addFootBtn
    if canAdd then
      addHeadBtn = dom.button {
        class = "sb-board-icon-btn sb-board-add-btn",
        type = "button",
        ["aria-label"] = "Add to " .. col.label,
        title = "Add",
        onclick = function() runOnAdd(col.value) end,
        widget.icon("plus") or dom.text("+"),
      }
      local plusIcon = widget.icon("plus")
      addFootBtn = dom.button {
        class = "sb-board-add",
        type = "button",
        ["aria-label"] = "Add to " .. col.label,
        onclick = function() runOnAdd(col.value) end,
        plusIcon and { plusIcon, dom.text(" Add") } or dom.text("+ Add"),
      }
    end

    local headEl = dom.div {
      class = "sb-board-lane-head",
      makeIndicator(col),
      dom.span { class = "sb-board-lane-title", dom.text(col.label) },
      headCountEl,
      dom.span { class = "sb-board-lane-spacer" },
      collapseBtn,
      addHeadBtn,
    }

    local laneEl = dom.div {
      class = "sb-board-lane",
      ["data-column"] = col.key,
      role = "region",
      ["aria-label"] = col.label,
      headEl,
      bodyEl,
      addFootBtn,
    }

    railEl = dom.div {
      class = "sb-board-lane-collapsed",
      ["data-column"] = col.key,
      role = "button",
      tabindex = "0",
      ["aria-expanded"] = "false",
      ["aria-label"] = "Expand " .. col.label,
      title = "Expand " .. col.label,
      onclick = function() expand() end,
      onkeydown = function(e)
        if e.key == "Enter" or e.key == " " then
          e.preventDefault()
          expand()
        end
      end,
      makeIndicator(col),
      railCountEl,
      dom.span { class = "sb-board-vert-label", dom.text(col.label) },
    }

    local moreBtn = dom.button {
      class = "sb-board-more",
      type = "button",
      onclick = function()
        pager.more(col.key)
        sync()
      end,
    }

    drag.attachLane(col, laneEl, bodyEl, railEl)
    local entry = {
      col = col,
      laneEl = laneEl,
      bodyEl = bodyEl,
      railEl = railEl,
      headCountEl = headCountEl,
      railCountEl = railCountEl,
      moreBtn = moreBtn,
    }
    laneEntries[col.key] = entry
    return entry
  end

  sync = function()
    local cols = lanes.columns()
    local rootChildren = {}
    local nextDroppable = {}
    local nextCardLane = {}
    local droppableCount = 0
    for _, col in ipairs(cols) do
      local entry = ensureLane(col)
      local droppable = lanes.canDropInLane(col) == true
      nextDroppable[col.key] = droppable
      if droppable then droppableCount = droppableCount + 1 end
      local colCards = lanes.cards(col.key)
      local countText = tostring(#colCards)
      if entry.headCountEl.textContent ~= countText then
        entry.headCountEl.textContent = countText
      end
      if entry.railCountEl.textContent ~= countText then
        entry.railCountEl.textContent = countText
      end
      for _, item in ipairs(colCards) do nextCardLane[item] = col.key end
      -- A collapsed lane builds no cards until it is expanded
      local collapsed = lanes.isCollapsed(col)
      if not collapsed then
        local shown, hidden = pager.window(colCards, col.key)
        local cardNodes = {}
        for _, item in ipairs(shown) do cardNodes[#cardNodes + 1] = cardFor(item).el end
        if hidden > 0 then
          entry.moreBtn.textContent = pager.moreLabel(hidden)
          cardNodes[#cardNodes + 1] = entry.moreBtn
        end
        dataKit.screen.reconcile(entry.bodyEl, cardNodes)
      end
      rootChildren[#rootChildren + 1] = collapsed and entry.railEl or entry.laneEl
    end
    local nextCanMove = {}
    for item, key in pairs(nextCardLane) do
      if opts.readOnly then
        nextCanMove[item] = false
      elseif ranked then
        nextCanMove[item] = true
      else
        nextCanMove[item] = droppableCount >= 2 or (droppableCount == 1 and not nextDroppable[key])
      end
    end
    colDroppable = nextDroppable
    cardLaneKey = nextCardLane
    cardCanMove = nextCanMove
    dataKit.screen.reconcile(root, rootChildren)
    drag.refresh()
    markScrolling()
  end

  state.onSaved = function(item)
    pager.pin(item)
    if cardHandles[item] then cardHandles[item].refresh() end
    sync()
  end
  state.onBusy = function()
    drag.refresh()
  end
  state.onIdle = function()
    drag.refresh()
  end

  local cardCtx = {
    state = state,
    opts = opts,
    titleSpec = titleSpec,
    subtitleSpec = subtitleSpec,
    fields = fields,
    actions = actions,
    lanes = lanes,
    ranked = ranked,
    onMove = function(item, col, position) move(item, col, position, true) end,
    dragging = function() return drag.dragging() end,
  }

  local editorKept = false
  cardFor = function(item)
    local ch = cardHandles[item]
    if ch then return ch end
    ch = boardKit.cards.card(cardCtx, item)
    cardHandles[item] = ch
    if ch.editorReopened then editorKept = true end
    if view.refocus ~= nil and view.refocus == lanes.overlay.key(item) and ch.handle then
      view.refocus = nil
      ch.focusWhenShown()
    end
    drag.attachCard(item, ch.el, ch.handle, ch.setDraggable)
    return ch
  end

  sync()
  if not editorKept then view.editor = nil end
  return widget.htmlBlock(root)
end
```

Appears under *Display as* in the Data tab's query editor.

```space-lua
-- priority: 20
queryWidget.define {
  name = "board",
  label = "Board",
  icon = "square-kanban",
  call = "widgets.board",
  description = "Cards in lanes, one lane per value of a one-of attribute",
  category = "Interactive",
  docs = "Library/Std/Widgets/Board",
  options = {
    { key = "groupBy", label = "Lanes by", schema = queryWidget.attribute { types = { "enum", "text" } }, auto = "First one-of attribute in the schema" },
    { key = "columns", label = "Lanes", schema = queryWidget.values { of = "groupBy", extra = { label = schema.string(), collapsed = schema.boolean() } }, auto = "All values, in schema order" },
    { key = "title", label = "Card title", schema = queryWidget.attribute { types = { "text" } }, auto = "The page name" },
    { key = "fields", label = "Card fields", schema = queryWidget.fields { extra = { label = schema.string(), editable = schema.boolean() } }, auto = "Fields from the schema" },
    { key = "editable", label = "Editable cards", schema = schema.boolean(), auto = "On when the schema allows it" },
    { key = "reorder", label = "Order cards by", schema = queryWidget.attribute { types = { "number" }, wrap = "attribute" }, auto = "No reordering" },
    { key = "laneLimit", label = "Cards per lane before \"Show more\"", schema = schema.number(), auto = "50", advanced = true, off = "Show all" },
    { key = "stateKey", label = "State key", schema = schema.string(), auto = "Derived from the query", advanced = true },
  },
}
```
