---
tags: api/space-lua
references:
- libraries/Library/Std/Widgets/Widgets.md
- libraries/Library/Std/Widgets/Table.md
- libraries/Library/Std/Widgets/Board.md
- libraries/Library/Std/Widgets/Calendar.md
- libraries/Library/Std/Widgets/Query Widgets.md
---
Ready-made buttons and sub-page lists. They are built with the [[API/dom|DOM builder]] and implemented in [[^Library/Std/Widgets/Widgets]].

For chips, bars, number cards and responsive grids, install the [Dashboard library](https://github.com/silverbulletmd/silverbullet-libraries/blob/main/Library/silverbulletmd/Dashboard.md) through [[Workbench/Libraries|Workbench → Libraries]]. These helpers are distributed separately from core.

# API
## widgets.button(text, callback, attrs?)
A button that runs `callback` when clicked. `text` is shown literally. `attrs` adds attributes to the `<button>` element (see [[API/dom]]).

${widgets.button("Say hi", function()
  editor.flashNotification "Hi there!"
end)}

## widgets.commandButton(commandName) / widgets.commandButton(text, commandName, args?)
A button that runs a [[Reference/Concepts/Command|command]]. With one argument, the command name is also the label. `args` is a list of arguments passed to the command.

${widgets.commandButton("Reload", "System: Reload")}

## widgets.subPages(pageName?)
A list of the pages below `pageName` (default: the current page).

## widgets.table(items, opts)
A table of query results for viewing, editing, and reordering purposes. Options and examples are in [[^Library/Std/Widgets/Table]].

## widgets.board(items, opts)
A Kanban-style board of query results grouped into columns by a single-value attribute. Options and examples are in [[^Library/Std/Widgets/Board]].

## widgets.calendar(items, opts?)
An interactive, schema-aware calendar of query results with configurable Month and Week (hourly time-grid and all-day strip) views, multi-tag and multi-date schema auto-discovery, drag-to-reschedule, duration resizing, board-style cards with context actions, and direct object navigation. Options and examples are in [[^Library/Std/Widgets/Calendar]].

## queryWidget.define(def)
Registers a widget in the [[Workbench/Data|Data tab's]] query editor under *Display as*, with a generated form for its options. Definition fields and an example are in [[^Library/Std/Widgets/Query Widgets]]. Board, Calendar and Table register themselves.

## Input widgets
`widgets.textInput`, `numberInput`, `booleanInput`, `dateInput`, `dateTimeInput`, `selectInput`, `listInput`, `chipsInput`, `tagsInput`, `identitiesInput`, `refInput`, `refListInput`, `schemaInput`, `menu` and `openMenu` (opens a `menu` node from the keyboard) are form controls for your own widgets and forms. `widgets.inputFormats` registers inputs for custom formats. They are documented in [[^Library/Std/Widgets/Inputs]].
