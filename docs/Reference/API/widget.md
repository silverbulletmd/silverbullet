---
tags: api/space-lua
references:
- libraries/Library/Std/APIs/Widget.md
- client/space_lua/render_widget.ts
- client/codemirror/widgets/lua_widget.ts
- client/navigator/view_value.ts
lastReviewed: "2026-06-29"
---
A widget is a value that describes what to render. Three questions decide how it behaves: what value you return, where you place it, and when it re-runs. Widgets render wherever they’re placed, often through [[Reference/Space Lua#Expressions]] — see [[Reference/Concepts/View#Widgets and views]].

# What a plain `${...}` renders
You don’t need a widget for most things. An expression renders whatever value it returns:

* A string renders as Markdown.
* A table (a query result, for example) renders as a table, and a list of plain values as one value per line. Lines are joined on purpose: item templates such as `templates.taskItem` concatenate into a list that way.
* A number or boolean renders as text.
* A widget renders as that widget, and `..`, `table.concat` and templates can embed widgets (see [[#Combining widgets with text]]).
* A bare DOM node renders like `widget.html(node)`.

A plain expression runs when the page opens, and again whenever something it read changes (see [[#When expressions update]]). Reach for a widget when you need one of the following:

* Render as a block, or add CSS classes: `widget.new { markdown = ..., display = "block", cssClasses = {...} }`
* Show text without running `${...}` or transclusions inside it: `evaluate = false`
* Build custom HTML with listeners: `widget.html(dom...)`
* Run JavaScript in isolation: `widget.sandbox { ... }`
* Show rows as a list, tree or table with filter, selection and actions: `widget.new { source = ..., presentation = ... }`
* Show a panel or a docked view: `view.define { widget = ... }`
* Re-run on something SilverBullet doesn’t track: `widget.new { content = ..., refreshOn = {...} }`

# Widget types
## Markdown widgets
When setting a `markdown` key, or using the `widget.markdown` API, a markdown-based widget can be created.

To use these example definitions, put them in `space-lua` blocks on a page under `Library/` in your own space.

```space-lua
function helloWorld(name)
  return widget.markdown("Hello world, *" .. name .. "*!")
end
```

Can be used as follows:

```markdown
${helloWorld("Sam")}
```

After installing the definition in a `space-lua` block, this displays “Hello world, *Sam*!”.

### Showing text without evaluating it
Markdown widgets evaluate what they render: `${...}` expressions run, and `![[Page]]` pulls in other pages. When a widget shows text written by someone else (an imported note, a form entry, generated text), pass `evaluate = false`. The text is still rendered as Markdown (formatting, lists, links), but expressions and transclusions stay literal text:

```space-lua
widget.markdownBlock(importedText, { evaluate = false })
widget.new { markdown = importedText, evaluate = false }
```

For text placed inside HTML, escape it with `string.escapeHtml` instead.

## DOM widgets
To render a custom HTML-based widget, use the [[API/dom]] elements passed as an argument to `widget.html`:

```space-lua
function marquee(text)
  return widget.html(dom.marquee {
    class = "my-marquee",
    onclick = function()
      editor.flashNotification "You clicked me"
    end,
    text
  })
end
```

We can combine this with some [[Reference/Theming/Space Style]] to style it:

```space-style
.my-marquee {
  color: purple;
}
```

This block doesn’t run here, because this isn’t a [[Library Page]]. The live copy for this site is on [[^Library/Website/Doc Examples]].

This can be used as follows:
```markdown
${marquee "Scrolling text"}
```

After installing the definition, this displays scrolling text. Clicking it shows a notification.

## Combining widgets with text
Concatenating a widget with text (`..`), joining a list that contains widgets (`table.concat`), or interpolating a widget in a [[Reference/Concepts/Template|template]] produces a *fragment*: Markdown with the widgets embedded. A fragment renders anywhere a widget does, keeping each embedded widget interactive:

${"* Status: "
  .. widgets.button("Refresh", function() editor.flashNotification("Look at me, I'm refreshing!") end)
  .. "\n* Owner: [[People/Sam Rivera]]"
}

`widget.markdown` and `widget.markdownBlock` accept a fragment too. A widget or fragment can’t be used as text: `tostring`, the `string` functions and APIs that expect a string raise an error. Use `widget.toMarkdown(w)` to get its Markdown (HTML-only widgets contribute nothing).

## Sandboxed widgets
For widgets that need to run JavaScript, e.g. to drive a third-party rendering library, set `sandbox = true`. The `html` (and the optional `script`) then run together inside an **isolated sandbox iframe**, so the widget’s scripts and styles can’t interfere with the editor. (`widget.sandbox` is a shortcut that sets this for you.)

Inside the sandbox the script has access to:
* `syscall(name, ...args)` — call any [[API|syscall]] (returns a promise), e.g. `syscall("editor.navigate", "Some Page")`.
* `loadJsByUrl(url)` — load an external classic script (returns a promise that resolves once loaded).
* automatic height — the iframe sizes itself to its content.

The widget’s `markdown` value (if set) is what **Copy as Markdown** copies and **Bake into page** writes — handy for exposing a scripted widget’s source. Without it the widget has neither. Sandboxed widgets render as a block.

```space-lua
function clock()
  return widget.sandbox {
    html = [[<div id="t"></div>]],
    markdown = "Not supported",
    script = [[
      var el = document.getElementById("t");
      setInterval(() => { el.innerText = new Date().toLocaleTimeString(); }, 1000);
    ]],
  }
end
```

```markdown
${clock()}
```

After installing the definition, this shows a clock updated every second inside its sandbox.

# When expressions update
An expression re-runs when something it read changes, and only then. SilverBullet records what each evaluation reads.

`${1 + 1}` and other expressions that read nothing changeable run once. When a re-run produces the same output, the widget is left as it was. This applies to `${...}` expressions, Lua code fences, custom syntax, frontmatter previews, views and [[Reference/Space Lua#Page variables|page variables]].

Not tracked: `datastore`, `config`, network calls, plug functions (`system.invokeFunction`), time and randomness, Lua globals and JavaScript APIs. To re-run on those, render through a content function with an explicit `refreshOn`:

${widget.new {
  content = function()
    return os.date("%H:%M:%S")
  end,
  refreshOn = { "cron:secondPassed" }
}}

Top and bottom widgets from `hooks:renderTopWidgets` / `hooks:renderBottomWidgets` are not tracked because they’re legacy — use a page-docked view instead.

# Lists, trees and tables
## widget.new { source }
Builds a list, tree or table from `source(ctx)`, which returns objects. A widget with `source` can’t also set `markdown` or `html`. Render it in a page expression or pass it to `view.define` as `widget`. It reloads when `refreshOn` fires, and on *Widget: Reload* or *Widgets: Refresh All*.

For a minimal inline list that navigates on click:

${widget.new {
  source = function()
    return {
      { name = "SilverBullet" },
      { name = "Funding" },
    }
  end,
  onSelect = function(obj) editor.navigate(obj.name) end,
}}

`onSelect` makes rows selectable. To reuse the widget, return `widget.new { ... }` from a function and call that function in the expression.

### Data and refresh
* `source(ctx)`: Returns the objects to display. Each object is passed unchanged to callbacks.
* `content(ctx)`: Returns any value `${...}` accepts, or `nil` to display nothing. See [[#Content functions]]. Content widgets have no rows or filter input.
* `refreshOn`: Events that reload the source or content, on top of anything the source or content read (see [[#When expressions update]]). Use the trigger names `"index"` (the space index changed), `"navigate"` (another page or document opened) and `"edit"` (the open page was edited). Any other entry is an event name.
* `stateKey`: Saves an inline tree’s expansion state locally, scoped to the containing page and this key. Without it, expansion is transient.
* `title`: Adds a panel-style heading to an inline view. A registration can override it for its panel.
* `label`, `placeholder`, `helpText`: Configure panel text: a short picker verb, filter placeholder, and help below the input. A segment can override the last two.

`source` receives a table with `phrase`, `segment` and `dock` keys: the current filter phrase, active segment label (or `nil`), and rendering location. `content` receives the same context. An inline view has `dock = "inline"`. The source can use `ctx.dock` to return different objects for a panel and an embedded view.

### Presentation
`presentation.mode` supports `"list"` (the default), `"tree"` for hierarchical paths, or `"table"` for columns. A widget with `content` does not use a presentation mode.

* `row`: List/tree row display: `primary`, `label`, `description`, `decorations`, `cssClass`, and `icon`.
* `limit`: Maximum displayed rows. Defaults to 200. Inline and page-docked trees are uncapped.
* `hierarchy`: Tree path field and separator. Defaults to `{ field = "name", separator = "/" }`. Duplicate paths merge into one node. With another `field`, objects nest by that attribute (objects without it fall back to `name`) and keep their own `name`, so a tree can build a hierarchy that isn't the folder structure. Folders that no object fills reach callbacks with the path as their `name`, so `view.moveByRename` only fits trees that nest by `name`.
* `foldersFirst`: Group tree folders first. Defaults to `true`.
* `expandAll`: Start all tree folders open and remember those closed.
* `expansionScope`: Registered tree expansion scope: `"view"` (default, persisted) or `"page"` (transient while on the page). Inline trees use `stateKey`.
* `uploadFiles`: Let a panel tree accept dropped files and folders. Tree paths must be Space folder paths. Upload asks the user to confirm the destination.
* `createIcon`: Icon for a panel’s create row.
* `columns`: Explicit table columns. Omit to derive them from the source objects.

`presentation.row.primary` supplies list text. `label` overrides a tree path segment. `primary`, `label`, `description`, and `cssClass` each accept an object attribute name or a function of the object. `row.icon` accepts an icon string or a function returning one. An icon is an [[Icons|icon name]] such as `"lock"`. Action, segment, create-row, and decoration (chip) icons take the same names.

A string `row.description` appears inline and supports Markdown in document lists. For an excerpt below the primary text, return `{ text = "...", label = "...", highlights = { { start, end } } }`. The text and optional label are plain text. Highlights use zero-based UTF-16 offsets with exclusive ends. `row.decorations(obj)` returns chips with `text`, `icon`, `cssClass`, `position` (`"left"` or `"right"`), and `title`. The `sb-hashtag` class gives a tag pill. `sb-nav-chip-hint` right-aligns a hint.

For a Markdown excerpt, `row.summary` can supply a table with `text`, optional `sourcePage`, optional `maxChars`, and optional plain-text `suffix`. It uses the same formatting as `widget.markdownSummary`. In a tree the excerpt replaces the displayed row label. In a list it replaces the displayed description. The existing label and description still supply text for filtering.

### Table columns
`presentation = { mode = "table" }` derives columns from the union of attributes in the loaded objects. It keeps the first object’s attribute order and appends new attributes in the order they first appear in later objects. Filtering and `presentation.limit` do not change those columns in client search mode. Source order is also the row order. Table headers do not sort rows, so sort the source before returning it if needed. For sortable, filterable, editable tables of query results, use `widgets.table` ([[API/widgets]]).

This inline table needs no column definitions:
Inline, it looks like a plain query table with left-aligned headers.

${widget.new {
  title = "Projects",
  source = function()
    return {
      { name = "Projects/Sketchbook", status = "Active", done = false },
      { name = "Projects/Garden journal", status = "Paused", done = true },
    }
  end,
  presentation = { mode = "table" },
  filter = { inline = true },
}}

For live data, replace the static `source` with a query:
```space-lua
source = function()
  return query [[
    from p = index.pages("project")
    order by p.name
  ]]
end,
```

Declare `presentation.columns` to choose the displayed attributes, order, labels, or rendering types. A column needs `attribute` or `value(obj)`. A computed column can omit `attribute`. The callback result still passes through the declared type’s renderer.

${widget.new {
  title = "Projects",
  source = function()
    return {
      { name = "Projects/Sketchbook", estimate = 8, spent = 3, done = false },
      { name = "Projects/Garden journal", estimate = 5, spent = 5, done = true },
    }
  end,
  presentation = {
    mode = "table",
    columns = {
      { attribute = "name", label = "Project", type = "ref" },
      { attribute = "done", type = "boolean" },
      { label = "Remaining", type = "number",
        value = function(obj) return obj.estimate - obj.spent end },
    },
  },
  filter = { inline = true },
  actions = {
    { icon = "file-text", label = "Open",
      run = function(obj) editor.navigate(obj.name) end },
  },
}}

In each:

* `attribute`: Literal source-object key to display when `value` is absent.
* `label`: Header text. Defaults to the attribute name, or an empty header for a computed column.
* `value(obj)`: Computes the displayed value from the original object.
* `type`: Selects a renderer: `ref`, `number`, `boolean`, `url`, `text`, or `markdown`.

Supported `type`s:

* `ref`: Clickable SilverBullet reference from a bare reference or a complete `[[wiki link]]`. Preserves aliases, headers, anchors, and positions.
* `number`: Locale-formatted, right-aligned finite number. Also accepts a nonempty numeric string without locale separators.
* `boolean`: Disabled checkbox with the standard checkbox styling. Accepts booleans and the strings `true` and `false`, ignoring case and surrounding whitespace.
* `url`: Clickable absolute URL, subject to SilverBullet’s URL safety policy.
* `text`: Literal text, including any Markdown syntax.
* `markdown`: Rendered Markdown.

Without a type, strings—including `value(obj)` results—render as Markdown. Numbers and booleans display as text, arrays as comma-separated values, nested objects as compact JSON, and missing values as empty cells. With a type, array elements use that renderer. Invalid typed values remain visible as literal text. Tables scroll horizontally when needed.

Without `onSelect`, table rows have no selection styling or row focus stop. Links and actions remain interactive. With `onSelect`, activating a row passes its original object. Links and actions do not activate the row. A row's actions menu (⋯) appears in an unlabeled trailing column, on hover or keyboard focus and continuously on touch devices. Running an action refreshes the table. In table panels, `Tab` follows the normal focus order so links and actions are reachable.

### Filtering and search
Panels have a filter input by default. An embedded list, tree, or table gets one only with `filter = { inline = true }`. It appears in the view’s heading when `title` is set. Each embedded view keeps its own phrase. `filter = false` hides the input and disables phrase filtering while leaving navigation keys and keymaps available.

* `search = "client"`: Default: load rows once, apply segment predicates, then fuzzy-rank matches.
* `search = "source"`: Rerun `source(ctx)` as the phrase or segment changes. The source controls filtering and row order. Requests are debounced and stale results discarded. Segment `where` predicates are ignored.
* `filter.fields`: Map source-object attribute names to [[API/search|search weights]]. Computed table `value(obj)` results are not searched unless also present in the source object.
* `filter.pathCompletion`: On an empty phrase, `Space` inserts the current folder (or root page name). `Alt-Space` completes one path segment from the best match.
* `filter.hashtagFilter`: Interpret `#meet` as a prefix match against row `tags`, then rank using the remaining phrase.
* `filter.stripPrefix`: Remove a leading character before ranking.

Inline filtering runs before `presentation.limit`. With `search = "source"`, the inline input passes its phrase to `source(ctx)`. With `search = "client"`, the view ranks the loaded rows. Segment, dropdown, and phrase filters compose in panels.

### Selection and panel interactions
`onSelect(obj, ctx)` runs when a selectable row is activated. `ctx.from` identifies a view that routed here through a prefix, when applicable. Return `false` to keep a panel open. `onSelect` and `actions` work in inline views and panels. The other options in this section are panel features.

* `actions`: Row actions, offered in the row's ⋯ menu, which the menu key or Shift-F10 on the selected or focused row also opens. Each entry has `label`, `run(obj)`, optional `icon`, optional `when(obj)`, and optional `requireMode = "rw"` to hide it in read-only mode. Actions run independently of `onSelect`, disable while running, and refresh the view afterward.
* `onCreate(phrase)`: Adds a create row for a nonempty phrase with no exact match. Activate it with `Enter` or use `Shift-Enter` anywhere in the list.
* `keymap`: Maps browser `KeyboardEvent.key` names to callbacks receiving the selected object. Built-in navigation keys are reserved.
* `segments`: Named panel subsets. Each entry has a unique `label`, optional `where(obj)`, `icon`, `default`, single-character `prefix`, `placeholder`, and `helpText`.
* `dropdown`: Choice filter with `options`, `key(obj)` or `where(obj, value)`, and optional labels and default.
* `prefixViews`: Maps a character typed into an empty phrase to another registered view, for example `{ ["#"] = "std.tags" }`.
* `onMove(obj, newName)`: Handles a desktop tree-row drop onto a folder or root. See [[API/view#view.moveByRename]].

An action’s `label` is its tooltip and accessible name. `run(obj)` performs it. Tree folders reach callbacks as `{ name = <path>, isFolder = true }`. A page with children keeps its own attributes and gains `isFolder`. Ask for confirmation inside `run` when an action needs it.

In client search mode, `segments[i].where(obj)` filters before fuzzy ranking. In source search mode, use `ctx.segment` instead. The active segment is remembered per view. A segment’s empty `helpText` hides the panel help for that segment. `Ctrl-Left` and `Ctrl-Right` switch segments from a table panel’s filter input.

`dropdown.options` is a list of `{ label, value }` entries or a function called with the loaded rows on each source load or refresh. `dropdown.key(obj)` supplies a row’s value. `where(obj, value)` is an alternative predicate, and `key` wins if both are present. `placeholder` labels the selector. `allLabel` labels its always-available unfiltered choice. `default` is an initial value or a function evaluated with the options. Saved selection takes precedence. An unavailable choice falls back to the default and then to All.

`onMove` receives the target folder plus the dragged row’s last path segment as `newName`. Hovering a collapsed tree folder opens it. Duplicate destinations abort with an error. `presentation.uploadFiles` and `onMove` apply to panel trees, not inline views.

## Content functions
For content instead of rows, pass `content(ctx)` to `widget.new`. It returns any value a `${...}` expression accepts: Markdown, a table or query result, a number, a fragment, a sandbox, a DOM node, or a nested list, tree or table widget. It re-runs when what it read changes. Add `refreshOn` for anything else.

```space-lua
widget.new {
  content = function()
    return "## Current page\n\n" .. editor.getCurrentPage()
  end,
}
```

A query becomes a table that follows the index:

```space-lua
widget.new {
  content = function()
    return query [[from index.tag("task") where not _.done limit 5]]
  end,
}
```

A page-docked content view runs its `content` once per page load. Content views don’t support row options. `stateKey` saves expansion only. Focus and selection are not persisted.

# Widget menu and commands
A block widget has one actions menu. On desktop it opens from the ⋮ that shows in the left margin, level with the widget's top, while the mouse is anywhere over it; on touch devices from the ⋯ always visible in its top-right corner. An inline `${...}` has its menu as a submenu (“Expression ▸”) of its paragraph's ⋮ on desktop. Entries appear only when they apply:

* **Go to definition** and **Open**: jump to the Space Lua that defines the widget, or open what it shows.
* **Edit source**: moves the cursor into the `${...}`.
* **Edit in query builder**: for a `${query[[...]]}`, opens it in the Workbench.
* **Bake into page**: replaces the expression with its current Markdown (the same text as Copy). Views stay live and can’t be baked.
* **Copy as Markdown**: list, tree and table widgets copy their rows. A view with `content` has nothing to copy.
* **Move up**, **Move down** and **Delete**: for a `${...}` on lines of its own, move the whole expression past the block next to it, or remove it. On desktop the ⋮ adds them for other widget blocks too: data blocks, embeds, code widgets, baked sections and rendered tables.

A `${...}` on lines of its own is one block with one menu. While you edit its source (cursor inside), the same menu opens from the ⋮ handle on its first line, with **Show result** (moves the cursor out so it renders) in place of Edit source, and no Copy. A `${...}` inside a paragraph keeps the paragraph’s menu.

Views docked above or below the page have the same ⋯ menu in their title bar (on hover, for a minimal frame), with **Go to definition** and **Copy as Markdown** where they apply. In a sidebar, the bottom panel or the modal, a content view’s header has it for **Copy as Markdown**. The dock menu and × stay beside it.

HTML-only widgets have no Markdown, so they have neither Copy nor Bake. Bake is hidden in read-only mode. *Baked Sections: Update* re-bakes fragments the same way.

Inline results have no button of their own: on desktop use the submenu in their paragraph's ⋮, or put the cursor in the `${...}` and run a command: *Widget: Copy*, *Widget: Bake*, or *Widget: Reload*. *Widgets: Refresh All* re-runs every widget on the page; widgets also re-run by themselves when what they read changes, so the widget menu has no Reload.

# API
## widget.new(spec)
To render a widget, call `widget.new` with a `spec` table setting any of the following keys:

* `markdown`: Renders the value as markdown. For `html`/sandbox widgets it is not displayed but is what **Copy as Markdown** and **Bake into page** use.
* `html`: Renders a HTML DOM as a widget. It is usually used in conjunction with the [[API/dom]] API.
* `sandbox`: When `true`, render `html` (and `script`) inside an isolated sandbox iframe (see [[#Sandboxed widgets]]).
* `script`: JavaScript to run inside the sandbox iframe. Only runs when `sandbox = true`.
* `display`: Render the value either `inline` or as a `block` (defaults to `inline`).
* `cssClasses`: A list of CSS class names to set on the widget’s wrapper element.
* `source` or `content`: Builds a [[#Lists, trees and tables|list, tree or table]] or a [[#Content functions|content function]] instead. It re-runs when what it read changes. Add `refreshOn` for other events. Can’t be combined with `markdown` or `html`.

## widget.markdown(text)
Shortcut for `widget.new { markdown = text }`

## widget.markdownSummary(text, options?)
Creates a composable inline widget for a short Markdown excerpt. It keeps emphasis, inline code and links, and flattens headings, lists and blockquotes to text. Expressions appear as an ellipsis and never run. An excerpt made up only of expressions renders empty.

- `sourcePage` gives relative links their original context. Defaults to the current page.
- `maxChars` limits visible characters, including the truncation ellipsis. Defaults to 160.

```space-lua
"* " .. markdown.link(page.name) .. " " ..
  widget.markdownSummary(excerpt, { sourcePage = page.name })
```

## widget.html(htmlOrDOM)
Shortcut for `widget.new { html = htmlOrDOM }`

Usually used in conjunction with [[API/dom]].

## widget.icon(name)
An inline widget showing the [Lucide](https://lucide.dev/icons) icon `name` (see [[API/icon#icon.svg]]), or nil when there is no such icon, so `widget.icon("lock") or dom.text("🔒")` gives a fallback.

## widget.htmlBlock(htmlOrDOM)
Shortcut for `widget.new { html = htmlOrDOM, display = "block" }`

Block-level version of `widget.html`.

## widget.markdownBlock(text)
Shortcut for `widget.new { markdown = text, display = "block" }`

Block-level version of `widget.markdown`. Useful for content that needs to render as a block element (lists, tables, headings, etc.).

## widget.toMarkdown(w)
Returns a widget’s Markdown, the same text Copy as Markdown and Bake into page use: a fragment’s text with each embedded widget’s Markdown (tables as GFM), a list, tree or table widget’s rows, and `""` for HTML-only widgets and content views.

## widget.sandbox(spec)
Convenience wrapper for a [[#Sandboxed widgets|sandboxed]] widget — equivalent to `widget.new` with `sandbox = true` (and `display = "block"` by default).

Keys:
* `html`
* `script`
* `markdown` (what Copy as Markdown and Bake into page use)
* `cssClasses`
* `display` (defaults to `block`)

# Legacy
These still work but can’t be moved, closed or configured. Use a [[Reference/Concepts/View|view]] instead.

* `hooks:renderTopWidgets` and `hooks:renderBottomWidgets` events return widgets shown above or below every page. Use `view.define` with `dock = "page-top"` or `"page-bottom"` and `frame = "minimal"`.
* Plug code widgets render in an iframe.
