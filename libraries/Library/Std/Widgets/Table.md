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
| `actions` | per-row actions, opt-in: a list of `{ label, run(obj), icon?, when(obj)?, requireMode? }` (below). Each row gets a ⋯ menu at its start listing them; with `reorder` they replace the move items, and the ⋯ is still dragged to move the row |
| `stateKey` | saves the table's view state (sort, filters, edited rows, an open editor and the sideways scroll position), scoped to the containing page and this key. Give it when two tables on one page would otherwise share one: same tag, same columns. Kept for the session, reset on reload |

### Row actions

Like the `actions` of navigator views. Each entry:

| key | meaning |
|---|---|
| `label` | the menu entry's text (required) |
| `run(obj)` | what the action does (required). It gets the row's object as queried, the one `object.update` accepts. Changed data re-renders the table, so there is nothing to refresh |
| `icon` | a Lucide icon name shown before the label |
| `when(obj)` | shows the action only for rows where it returns true, `obj` includes values saved by editing but not yet re-queried |
| `requireMode` | `"rw"` hides the action in read-only mode, and when `readOnly` is set |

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
- **View state:** saving or dragging makes the table re-render with fresh data. The sort, the filters, the dimmed rows, how far the table is scrolled sideways and an input you're typing in (with what you typed) carry over. They are kept for the session (the cursor passing through the expression or navigating away and back doesn't reset them) and reset on reload.

# Implementation
```space-lua
-- priority: 20
widgets = widgets or {}

local function trackOf(width)
  if width == "1fr" then return "minmax(0, 1fr)" end
  return width
end

--- Renders a schema-aware table of objects.
--- @param items table the rows, usually a query result
--- @param opts? table `{ tag?, columns?, editable?, reorder?, header?, empty?, readOnly?, stateKey?, actions? }`
--- @return table a block widget
--- @see API/widgets
function widgets.table(items, opts)
  opts = opts or {}
  items = items or {}
  if not opts.readOnly and system.getMode() ~= "rw" then
    local copy = {}
    for k, v in pairs(opts) do copy[k] = v end
    copy.readOnly = true
    opts = copy
  end

  if #items == 0 then
    if type(opts.empty) == "string" and opts.empty ~= "" then
      return widget.htmlBlock(dom.div {
        class = "sb-table-empty",
        dom.text(opts.empty),
      })
    end
    return widget.htmlBlock(dom.div { class = "sb-table" })
  end

  local function failure(message)
    return widget.htmlBlock(dom.div { class = "sb-table-error", dom.text(message) })
  end

  if opts.tag and not index.tagSchema(opts.tag) then
    return failure("widgets.table: the tag " .. opts.tag .. " has no schema")
  end
  local tag = tableKit.data.resolveTag(items, opts.tag)
  local columns, errorText = tableKit.data.columns(tag, items, opts.columns)
  if not columns then return failure(errorText) end

  local reorderOpt = opts.reorder
  if reorderOpt ~= nil and reorderOpt ~= false and reorderOpt ~= true then
    local valid = type(reorderOpt) == "table" and next(reorderOpt) == "attribute"
      and next(reorderOpt, "attribute") == nil
      and type(reorderOpt.attribute) == "string" and reorderOpt.attribute ~= ""
    if not valid then
      return failure('widgets.table: reorder takes true or { attribute = "…" }')
    end
  end

  local ranked = opts.reorder and true or false
  local reorder = ranked and not opts.readOnly
  local rankAttribute = type(opts.reorder) == "table" and opts.reorder.attribute or "rank"
  local actions, actionsError = tableKit.controls.validate(opts.actions)
  if not actions then return failure(actionsError) end
  local hasActions = #actions > 0
  local leading = reorder or hasActions
  local tracks = {}
  if leading then tracks[1] = "auto" end
  for _, column in ipairs(columns) do tracks[#tracks + 1] = trackOf(column.width) end
  local root
  local function markScrolling() tableKit.screen.markScrolling(root) end
  root = dom.div {
    class = "sb-table",
    role = "table",
    style = { ["grid-template-columns"] = table.concat(tracks, " ") },
    onpointerdown = markScrolling,
    onfocusin = markScrolling,
  }
  local view = tableKit.screen.claim(opts, tag, columns, root)

  local rows = tableKit.data.rows {
    items = items, columns = columns, view = view, ranked = ranked, rankAttribute = rankAttribute,
  }
  local state = { overlay = rows.overlay, view = view, editors = 0, editing = false }

  local headEls, rowEls = {}, {}
  local actionRows = {}
  local pending = false

  local controlEls, closers, clearSlot = {}, {}, nil
  local clearShown = false
  local applyFilter
  local noMatch = dom.div {
    class = "sb-table-no-match",
    role = "row",
    dom.span { dom.text("No rows match the filters") },
  }
  noMatch.setAttribute("hidden", "")

  local function filterControl(column)
    local key = tableKit.data.stateKey(column)
    local control, close = tableKit.cells.filterControl(column, items, rows.filter(key), function(filter)
      rows.setFilter(key, filter)
      applyFilter()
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
    applyFilter()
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

  applyFilter = function()
    local active = rows.filtering()
    local visible = 0
    for _, item in ipairs(items) do
      local row = rowEls[item]
      local shown, stale = rows.shows(item, active)
      if shown then
        row.removeAttribute("hidden")
        visible = visible + 1
      else
        row.setAttribute("hidden", "")
      end
      row.classList.toggle("sb-table-row-stale", stale)
    end
    if visible == 0 and active then
      noMatch.removeAttribute("hidden")
    else
      noMatch.setAttribute("hidden", "")
    end
    if clearSlot and active ~= clearShown then
      clearShown = active
      if active then clearSlot.replaceChildren(clearButton) else clearSlot.replaceChildren() end
    end
  end

  local drag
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
    for _, item in ipairs(rows.ordered()) do root.appendChild(rowEls[item]) end
    root.appendChild(noMatch)
  end

  state.onSaved = function(item)
    rows.markEdited(item)
    if actionRows[item] then actionRows[item].refresh() end
    applyFilter()
    if state.editing then pending = true else applySort() end
  end
  state.onIdle = function()
    if pending then applySort() elseif drag then drag.refresh() end
  end
  state.onBusy = function()
    if drag then drag.refresh() end
  end

  local function reorderTo(fromItem, targetItem, before)
    local ok, err = rows.move(fromItem, targetItem, before, function()
      applySort()
      applyFilter()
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
    root.appendChild(dom.div { class = "sb-table-row sb-table-header", role = "row", cells })
  end
  local moves = reorder and {
    visible = rows.visible,
    sorted = function() return rows.sorting() ~= nil end,
    move = function(fromItem, targetItem, before)
      view.refocus = rows.overlay.key(fromItem)
      if not reorderTo(fromItem, targetItem, before) then view.refocus = nil end
    end,
  } or nil
  local editorKept = false
  for _, item in ipairs(items) do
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
      local cell, reopened = tableKit.cells.cell(state, opts, column, item)
      if reopened then editorKept = true end
      cells[#cells + 1] = cell
    end
    local row = dom.div { class = "sb-table-row", role = "row", cells }
    if actionRow then actionRow.attach(row) end
    if drag then
      assert(actionRow.handle, "widgets.table: a reorderable row has no handle")
      drag.attach(item, row, actionRow.handle, actionRow.setDraggable)
    end
    rowEls[item] = row
  end
  if not editorKept then view.editor = nil end

  applySort()
  applyFilter()
  return widget.htmlBlock(root)
end
```
