---
description: Table widget for query results, with columns and cell types taken from the tag schema when there is one.
tags: meta/api
---
A fancy way to render query results as a table in your page: features filtering, sorting, inline editing and reodering.

When the rows share a tag with a schema, the columns are derived from it: enums as chips, identities as `@names`, refs as links, booleans as checkboxes. Pass `columns` to choose, order and label them yourself.

A schema is optional. Without one, the columns are the attributes the rows have (in the order first seen) and each column's type is inferred from its values, for showing, sorting and filtering. **Editing** does require a schema.

# Example
```lua
${widgets.table(query[[from i = index.pages("issue") where not i.done]], {
  columns = {
    { attribute = "status", editable = true, sortable = true, filter = true },
    { attribute = "displayName", label = "Title", editable = true, sortable = true },
    { attribute = "assignee", editable = true, filter = true },
    { attribute = "due", editable = function(obj) return not obj.done end, sortable = true },
    { label = "Key", value = function(obj) return issues.key(obj) end, sortable = true },
  },
  reorder = { attribute = "rank" },
})}
```

A bare `${widgets.table(query[[from p = index.pages("issue")]])}` already gives a useful table.

# API

## widgets.table(items, opts)
Returns a block widget (`widget.htmlBlock(...)`). Options:

| option | meaning |
|---|---|
| `tag` | the tag whose schema describes the rows, it must have a schema. By default the table picks a tag every row has (in `tag` or `tags`) that has a schema. |
| `columns` | a list of column specs (below). By default: `name` as a link first when the rows are pages, then, for a custom tag with a schema, its properties that appear in at least one row (schema order) followed by the rows' other attributes. |
| `editable` | `true` makes every column editable that has a declared schema property. Columns with only an inferred type stay read-only |
| `reorder` | `{ attribute = "rank" }` turns on reordering, saving the order in that numeric attribute; `true` means `{ attribute = "rank" }`.  |
| `header` | `false` hides the header row |
| `empty` | message shown when there are no rows |
| `readOnly` | `true` turns off editing and reordering whatever the columns say; with `reorder` the rows still show in rank order. Read-only mode has the same effect |
| `actions` | per-row actions, opt-in: a list of `{ label, run(obj), icon?, when(obj)?, requireMode?, destructive? }` (below). Each row gets a ⋯ menu at its start listing them; with `reorder` they replace the move items, and the ⋯ is still dragged to move the row |
| `onAdd` | optional `function()` called by the "Add" row at the end of the table. When it creates the object and returns its `ref`, the new row shows (also past `limit` or a filter) with the editor of its first editable text column open. With `onAdd`, an empty table still shows its header and the Add row (given `tag` and `columns`). Hidden in read-only mode |
| `limit` | how many rows the table shows before "Show N more" and "Show all" (default `200`); `false` shows them all. Sorting and filters work on every row, shown or not |
| `stateKey` | saves the table's view state (sort, filters, edited rows, an open editor and the sideways scroll position), scoped to the containing page and this key. Give it when two tables on one page would otherwise share one: same tag, same columns. The sort and filters are remembered on this device across reloads; the rest is kept for the session |

### Row actions

Like the `actions` of navigator views. Each entry:

| key | meaning |
|---|---|
| `label` | the menu entry's text (required) |
| `run(obj)` | what the action does (required). It gets the row's object as queried, the one `object.update` accepts. Changed data re-renders the table, so there is nothing to refresh |
| `icon` | a Lucide icon name shown before the label |
| `when(obj)` | shows the action only for rows where it returns true, `obj` includes values saved by editing but not yet re-queried |
| `requireMode` | `"rw"` hides the action in read-only mode, and when `readOnly` is set |
| `destructive` | `true` lists the action last in the menu (in a board card's menu, after the move items), for an action such as Delete |

A row where no action applies shows no ⋯ (the cell stays, so columns line up); in a reorderable table it keeps its ⋯ to drag, and its menu says "No actions for this row". The menu opens from the ⋯, or with Shift+F10 or the ContextMenu key on a focused cell (not in a link, an input, a select or an open cell editor). A right-click keeps the browser's own menu. The menu doesn't open from the keyboard while a row is dragged.

### Column specs

| key | meaning |
|---|---|
| `attribute` | the attribute the column shows and edits. With a schema property it uses that; otherwise its type is inferred from the rows' values and the column can't be edited. An attribute no row has and the schema doesn't define is an error unless the column has `value`, `render`, `schema` or `type` |
| `value(obj)` | computes the column's value from the object, as in views. That value is what the cell shows (through the column's type), what sorting compares and what filters match. A column needs `attribute` or `value` (or `render`). A `value` column has no attribute, so it can't be edited; its type is inferred from the computed values like an attribute column's, or comes from `schema`/`type`. With both `attribute` and `value`, `value` supplies the value and the column is read-only |
| `label` | header text; defaults to the schema property's `title`, then the attribute name |
| `render(obj)` | custom cell content (DOM node, widget or string); it only changes how a cell looks. With `attribute` or `value`, sorting and filtering still use that attribute or value, and an `attribute` column can still be `editable`. A column with only `render` is display-only and can't sort or filter |
| `editable` | `true`, or `function(obj)` deciding per row; needs `attribute` and a declared schema property (or the column's own `schema` or `type`). On an inferred column the cells stay read-only with the hint "Define a schema for <attribute> to edit it". On page rows, an editable `name` column renames the page (links to it are updated); only the column's own `editable` does this, not the table's, and an empty name or one another page has is refused |
| `sortable` | `true` or `false`: sorts by the column's attribute or value |
| `filter` | `true` adds a filter suited to the column's type; needs `attribute` or `value` |
| `schema` | overrides the property schema for this column; a column with one counts as declared, so it can be edited |
| `type` | a view-style shorthand for `schema`: `"text"`, `"markdown"` (shown as text, not rendered), `"number"`, `"boolean"`, `"ref"` or `"url"` (shown as text, not a link). A column with a `type` counts as declared, like one with a `schema`. If both are given, `schema` wins. Any other value is the error `widgets.table: unknown column type <type>` |
| `width` | a CSS grid track size such as `"8rem"`, `"1fr"` or `"minmax(10rem, 2fr)"`; it replaces the default, minimum included (`"1fr"` may shrink to nothing). Defaults by type, each with a minimum: `minmax(8rem, 1fr)` for text, links, lists and the page name; `minmax(4rem, auto)` numbers; `minmax(7rem, auto)` dates; `minmax(6rem, auto)` identities and tags; enums and booleans as wide as their widest value or header |

A value that doesn't satisfy a declared schema is shown as plain text and marked `aria-invalid`.

## Behavior

- **Inferred columns:** a column without a declared property takes its type from its non-empty values: numbers, booleans, `YYYY-MM-DD` dates, links and lists of text or links. If the values disagree the column is text. The type decides how cells show, how the column sorts (numbers numerically) and which filter it gets (from–to for numbers and dates, contains for text). It is never used for writing.
- **Width:** columns share the widget's width but don't shrink below their minimums (see `width`); when those don't fit, the table scrolls horizontally inside the widget. Its dropdowns then show up to 18em, scrolling beyond that.
- **Editing:** enum and boolean cells are a dropdown or checkbox that saves when picked. Other editable cells open an input on click or Enter; Enter or leaving the cell saves, Escape cancels. The input opens over the cell, at least 12rem wide whatever the column's width, and lists grow downwards; the columns and rows keep their size. A cell showing a link (a `ref`, say) gets a pencil button on hover that opens the input, since a click on the link follows it. A value the schema rejects keeps the input open, marked `aria-invalid`, so it can be corrected. Clearing a value removes the attribute. Nothing is editable in read-only mode (as with `readOnly`): enum and boolean cells show their value, no input opens, and rows can't be dragged. On page rows, editing `name` renames the page and updates links to it instead of writing a `name` attribute; this only happens when the column itself is marked `editable` (the table-level `editable` leaves page names read-only), and an empty name or one another page already has is refused (a change of case only is allowed).
- **Sorting:** clicking a sortable header (anywhere but its filter button) cycles ascending, descending, then off. The sorted column shows ▲ or ▼. One column sorts at a time, and missing values go last in both directions. Enums sort in schema order.
- **Filtering:** a filterable column's header gets a filter button: a checklist of values for enums, a checklist of the people in the rows for identities, yes / no / any for booleans, from–to for numbers and dates, and contains (ignoring case) for everything else. Filters combine with AND, and "Clear filters" resets them. A row that stops matching because you edited it stays visible, dimmed, until you change a filter.
- **Reordering:** with `reorder`, rows show in rank order (rank ascending, unranked last) and each row starts with a ⋯: drag it to move the row, or click it for Move up, Move down, Move to top and Move to bottom (with `actions`, the menu lists those instead). Moves go by the visible rows: with a filter active, hidden rows keep their places. While a column is sorted the ⋯ only opens the menu, and its moves are disabled ("Turn off sorting to reorder") until the sort is turned off. Dragging pauses while a cell is being edited. In read-only mode there is nothing to move: without `actions` the ⋯ is gone.
- **Row actions:** with `actions`, each row starts with a ⋯ menu (Shift+F10 or the ContextMenu key on a focused cell open it too). It lists the actions that apply to the row (`when`, `requireMode`). Picking one runs it; the row's actions are disabled while its action runs (a live update of the table may re-enable them early).
- **Long tables:** past `limit` rows (counted after filtering), the table ends in "Showing 200 of 1341" with "Show 200 more" and, when more than that is left, "Show all". Rows beyond it aren't built, which keeps a render fast whatever the number of rows. A row edited or moved here, or with an editor open, stays visible wherever it now sorts, so "Move to bottom" doesn't make it disappear. How many rows show is kept for the session.
- **View state:** saving or dragging makes the table re-render with fresh data. The sort, the filters, the dimmed rows, how far the table is scrolled sideways and an input you're typing in (with what you typed) carry over. They are kept for the session (the cursor passing through the expression or navigating away and back doesn't reset them). The sort and the filters are also remembered on this device after a reload; the rest resets.

# Implementation
```space-lua
-- priority: 20
-- lazy: true
widgets = widgets or {}

-- Rows built before "Show more": the cost of a render grows with every row
local DEFAULT_LIMIT = 200

local function trackOf(width)
  if width == "1fr" then return "minmax(0, 1fr)" end
  return width
end

--- Renders a schema-aware table of objects.
--- @param items table the rows, usually a query result
--- @param opts? table `{ tag?, columns?, editable?, reorder?, header?, empty?, readOnly?, stateKey?, actions?, limit?, onAdd? }`
--- @return table a block widget
--- @see API/widgets
function widgets.table(items, opts)
  opts = opts or {}
  items = items or {}

  local function emptyTable()
    if type(opts.empty) == "string" and opts.empty ~= "" then
      return widget.htmlBlock(dom.div {
        class = "sb-table-empty",
        dom.text(opts.empty),
      })
    end
    return widget.htmlBlock(dom.div { class = "sb-table" })
  end
  -- With onAdd, an empty table still shows, so its first row can be added
  if #items == 0 and opts.onAdd == nil then return emptyTable() end

  local function failure(message)
    return widget.htmlBlock(dom.div { class = "sb-table-error", dom.text(message) })
  end

  local checked, optionsError = dataKit.model.options("widgets.table", opts)
  if not checked then return failure(optionsError) end
  opts = checked.opts
  local ranked, rankAttribute, actions = checked.ranked, checked.rankAttribute, checked.actions
  local limit, limitError = dataKit.model.limitOption("widgets.table", "limit", opts.limit, DEFAULT_LIMIT)
  if not limit then return failure(limitError) end
  if opts.onAdd ~= nil and type(opts.onAdd) ~= "function" then
    return failure("widgets.table: onAdd must be a function")
  end
  local canAdd = opts.onAdd ~= nil and not opts.readOnly
  local tag = dataKit.model.resolveTag(items, opts.tag)
  local columns, errorText = dataKit.model.fields("widgets.table", tag, items, opts.columns)
  if #items == 0 and (not canAdd or not columns) then return emptyTable() end
  if not columns then return failure(errorText) end

  -- The column a row added with onAdd opens its editor in: the first one it
  -- can type in (an enum or a checkbox is edited in place, with no editor to open)
  local addAttribute
  for _, column in ipairs(columns) do
    if not addAttribute and not dataKit.kinds.of(column.kind).control
      and dataKit.model.isEditable(column, {}, opts) then
      addAttribute = column.attribute
    end
  end

  local reorder = ranked and not opts.readOnly
  local hasActions = #actions > 0
  local leading = reorder or hasActions
  local tracks = {}
  if leading then tracks[1] = "auto" end
  for _, column in ipairs(columns) do tracks[#tracks + 1] = trackOf(column.width) end
  local root
  local function markScrolling() dataKit.screen.markScrolling(root) end
  root = dom.div {
    class = "sb-table sb-data-widget",
    role = "table",
    style = { ["grid-template-columns"] = table.concat(tracks, " ") },
    onpointerdown = markScrolling,
    onfocusin = markScrolling,
  }
  local view = tableKit.screen.claim(opts, tag, columns, root)

  local rows = tableKit.data.rows {
    items = items, columns = columns, view = view, ranked = ranked, rankAttribute = rankAttribute,
  }
  local pager = dataKit.screen.pager(view, limit, rows.overlay.key)
  local state = { overlay = rows.overlay, view = view, editors = 0, editing = false }
  -- A row added with onAdd opens its editor on the first render that has it,
  -- and shows even when a filter would hide it (dimmed, like an edited row)
  local added = dataKit.screen.takeAdded(view, items, rows.overlay.key)
  if added then rows.markEdited(added) end

  local headEls, rowEls = {}, {}
  local actionRows = {}
  local pending = false
  -- The row order shown; kept while a cell is edited, since moving the row
  -- that holds the editor would take its focus
  local order = {}
  local headerRow
  local layout

  local controlEls, closers, clearSlot = {}, {}, nil
  local clearShown = false
  local noMatch = dom.div {
    class = "sb-table-no-match",
    role = "row",
    dom.span { dom.text("No rows match the filters") },
  }
  noMatch.setAttribute("hidden", "")

  local moreText = dom.text("")
  local moreButton = dom.button {
    class = "sb-table-more-button",
    type = "button",
    onclick = function()
      pager.more("rows")
      layout()
    end,
  }
  local allButton = dom.button {
    class = "sb-table-more-button",
    type = "button",
    onclick = function()
      pager.all("rows")
      layout()
    end,
    dom.text("Show all"),
  }
  local plusIcon = widget.icon("plus")
  local addRow = canAdd and dom.div {
    class = "sb-table-add",
    role = "row",
    dom.button {
      class = "sb-table-add-button",
      type = "button",
      ["aria-label"] = "Add a row",
      onclick = function() dataKit.screen.runAdd(view, opts.onAdd, nil, addAttribute) end,
      plusIcon and { plusIcon, dom.text(" Add") } or dom.text("+ Add"),
    },
  } or nil
  local moreRow = dom.div {
    class = "sb-table-more",
    role = "row",
    dom.span { moreText },
    moreButton,
    allButton,
  }

  local function filterControl(column)
    local key = dataKit.model.stateKey(column)
    local control, close = tableKit.cells.filterControl(column, items, rows.filter(key), function(filter)
      rows.setFilter(key, filter)
      dataKit.screen.keep(view)
      layout()
    end)
    controlEls[column], closers[column] = control, close
    return control
  end

  local function clearFilters()
    rows.clearFilters()
    for column, old in pairs(controlEls) do
      closers[column]()
      old.replaceWith(filterControl(column))
    end
    layout()
  end

  local function clearButtonNode()
    return dom.button {
      class = "sb-table-clear-filters",
      type = "button",
      onclick = function() clearFilters() end,
      dom.text("Clear filters"),
    }
  end
  local clearButton = clearButtonNode()
  noMatch.appendChild(clearButtonNode())

  local drag, reorderTo
  local editorKept = false
  local moves = reorder and {
    visible = rows.visible,
    sorted = function() return rows.sorting() ~= nil end,
    move = function(fromItem, targetItem, before)
      view.refocus = rows.overlay.key(fromItem)
      if not reorderTo(fromItem, targetItem, before) then view.refocus = nil end
    end,
  } or nil

  local function rowFor(item)
    local cells = {}
    local actionRow
    if leading then
      actionRow = tableKit.controls.row {
        actions = actions, opts = opts, item = item, view = rows.overlay.view, moves = moves,
        dragging = function() return drag and drag.dragging() end,
      }
      cells[1] = actionRow.cell
      actionRows[item] = actionRow
      if view.refocus ~= nil and view.refocus == rows.overlay.key(item) and actionRow.handle then
        view.refocus = nil
        actionRow.focusWhenShown()
      end
    end
    for _, column in ipairs(columns) do
      local cell, reopened = dataKit.fields.cell(state, opts, column, item, { role = "cell" })
      if reopened then editorKept = true end
      cells[#cells + 1] = cell
    end
    row = dom.div { class = "sb-table-row", role = "row", cells }
    if actionRow then actionRow.attach(row) end
    if drag then
      assert(actionRow.handle, "widgets.table: a reorderable row has no handle")
      drag.attach(item, row, actionRow.handle, actionRow.setDraggable)
    end
    rowEls[item] = row
    return row
  end

  layout = function()
    local active = rows.filtering()
    local stale = {}
    local shown, hidden, visible = pager.window(order, "rows", function(item)
      local passes, isStale = rows.shows(item, active)
      stale[item] = isStale == true
      return passes
    end)
    local desired = {}
    if headerRow then desired[1] = headerRow end
    local built = false
    for _, item in ipairs(shown) do
      local row = rowEls[item]
      if not row then
        row = rowFor(item)
        built = true
      end
      row.classList.toggle("sb-table-row-stale", stale[item])
      desired[#desired + 1] = row
    end
    if hidden > 0 then
      moreText.textContent = "Showing " .. tostring(visible - hidden) .. " of " .. tostring(visible)
      moreButton.textContent = pager.moreLabel(hidden)
      if hidden > limit then
        allButton.removeAttribute("hidden")
      else
        allButton.setAttribute("hidden", "")
      end
      desired[#desired + 1] = moreRow
    end
    if addRow then desired[#desired + 1] = addRow end
    if visible == 0 and active then
      noMatch.removeAttribute("hidden")
    else
      noMatch.setAttribute("hidden", "")
    end
    desired[#desired + 1] = noMatch
    dataKit.screen.reconcile(root, desired)
    if clearSlot and active ~= clearShown then
      clearShown = active
      if active then clearSlot.replaceChildren(clearButton) else clearSlot.replaceChildren() end
    end
    if built and drag then drag.refresh() end
  end

  local function applySort()
    pending = false
    if drag then drag.refresh() end
    local sorted, direction = rows.sorting()
    for _, column in ipairs(columns) do
      local head = headEls[column]
      if head then
        local d = sorted == column and direction or nil
        head.setAttribute("aria-sort",
          d == "asc" and "ascending" or d == "desc" and "descending" or "none")
      end
    end
    order = rows.ordered()
    layout()
  end

  state.onSaved = function(item)
    rows.markEdited(item)
    pager.pin(item)
    if actionRows[item] then actionRows[item].refresh() end
    if state.editing then
      pending = true
      layout()
    else
      applySort()
    end
  end
  state.onIdle = function()
    if pending then applySort() elseif drag then drag.refresh() end
  end
  state.onBusy = function()
    if drag then drag.refresh() end
  end

  reorderTo = function(fromItem, targetItem, before)
    pager.pin(fromItem)
    local ok, err = rows.move(fromItem, targetItem, before, function()
      applySort()
    end)
    if err ~= nil then editor.flashNotification("Failed to reorder: " .. tostring(err), "error") end
    return ok
  end
  if reorder then
    drag = tableKit.controls.drag({
      enabled = function() return rows.sorting() == nil and not state.editing end,
      onDrop = reorderTo,
    })
  end

  if opts.header ~= false then
    local cells = {}
    if leading then
      cells[1] = dom.div { class = "sb-table-head sb-table-menu-head", role = "columnheader", ["aria-label"] = "Row menu" }
    end
    for index, column in ipairs(columns) do
      local label = column.label or ""
      local content = dom.text(label)
      if column.sortable then
        content = dom.button {
          class = "sb-table-sort",
          type = "button",
          ["aria-label"] = "Sort by " .. label,
          onclick = function()
            rows.cycle(column)
            dataKit.screen.keep(view)
            applySort()
          end,
          dom.text(label),
        }
      end
      local control
      if column.filter and (column.attribute or column.value) then
        control = filterControl(column)
      end
      if index == #columns then
        clearSlot = dom.span { class = "sb-table-clear-slot" }
      end
      local head = dom.div {
        class = "sb-table-head",
        role = "columnheader",
        ["aria-sort"] = column.sortable and "none" or nil,
        content,
        control,
        clearSlot,
      }
      if column.sortable then headEls[column] = head end
      cells[#cells + 1] = head
    end
    headerRow = dom.div { class = "sb-table-row sb-table-header", role = "row", cells }
  end

  applySort()
  if not editorKept then view.editor = nil end
  return widget.htmlBlock(root)
end
```

Appears under *Display as* in the Data tab's query editor.

```space-lua
-- priority: 20
queryWidget.define {
  name = "table",
  label = "Interactive table",
  icon = "sheet",
  call = "widgets.table",
  description = "A table you can sort, filter and edit in place",
  category = "Interactive",
  docs = "Library/Std/Widgets/Table",
  options = {
    { key = "columns", label = "Columns", schema = queryWidget.fields { item = "column", extra = { label = schema.string(), sortable = schema.boolean(), filter = schema.boolean(), editable = schema.boolean() } }, auto = "Columns from the schema" },
    { key = "editable", label = "Editable cells", schema = schema.boolean(), auto = "On when the schema allows it" },
    { key = "reorder", label = "Order rows by", schema = queryWidget.attribute { types = { "number" }, wrap = "attribute" }, auto = "No reordering" },
    { key = "header", label = "Show header", schema = schema.boolean(), auto = "On" },
    { key = "limit", label = "Rows before \"Show more\"", schema = schema.number(), auto = "200", advanced = true, off = "Show all" },
    { key = "stateKey", label = "State key", schema = schema.string(), auto = "Derived from the query", advanced = true },
  },
}
```
