---
tags: api/space-lua
references:
- libraries/Library/Std/APIs/DOM.md
- client/space_lua/stdlib/dom.ts
- client/space_lua/render_widget.ts
---
Build DOM elements from Lua tables, follow pointer drags, and run code once an element is on screen.

# Usage
```space-lua
-- any HTML tag can be used here
dom.span {
  -- tag attributes can be set like this:
  class = "my-class",
  id = "my-id",
  -- Plain text body elements can be added like this (rendered as markdown)
  "Span content",
  -- Literal text, never interpreted:
  dom.text("**not bold**"),
  -- And elements can be nested
  dom.strong { "I am strong" },
  -- Widgets can also be embedded
  widget.html "<b>Bold</b>",
  widget.html(dom.marquee { "nested widget" })
}
```

Example:
${widget.html(dom.marquee {
  "I'm in a ",
  dom.span {
    style="color:red;",
    "marquee"
  }
})}

# API
## dom.* {attribute1=value, attribute2=value, childElement1, childElement2}
Renders a HTML DOM.

* `attribute=value` key/value mappings are translated to HTML DOM attributes. A `nil` or `false` value leaves the attribute out.
* `class` can also be a list: `class = { "card", isUrgent and "card-urgent" }` (`false` entries are skipped).
* `style` can also be a table of CSS properties, custom properties included: `style = { width = "40%", ["--accent"] = "teal" }`.
* `on*` keys (`onclick = function() ... end`) add event listeners.
* Plain text elements such as `"Hello **world**"` are parsed and rendered as markdown translated to HTML.
* `dom.text(s)` adds `s` as literal text: no markdown, no HTML. Use it for anything you didn’t write yourself (page names, titles, user input).
* DOM elements (for instance those resulting from additional `dom.*` calls) are injected in place.
* [[API/widget|widgets]] are rendered in place.
* A list of children is added in order, and `nil`/`false` children are skipped, so loops and conditions need no special handling:

```space-lua
local items = {}
for _, p in ipairs(query[[from p = index.pages("project")]]) do
  table.insert(items, dom.li { dom.text(p.name) })
end
dom.ul { items, showFooter and dom.li { "..." } }
```

## dom.text(s)
Returns a text node holding `s` (converted with `tostring`) exactly as written.

For instance:

```space-lua
dom.span {
  class = "class-attribute",
  dom.span {
    "A first nested span"
  },
  dom.span {
    "A second nested span"
  },
}
```

Would be roughly equivalent to the following HTML:

```html
<span class="class-attribute">
  <span>A first nested span</span>
  <span>A second nested span</span>
</span>
```

This API is implemented using Lua metatables, its implementation lives here: [[^Library/Std/APIs/DOM]]

## dom.trackPointer
`dom.trackPointer(startEvent, handlers): function`

Follows a pointer drag from its `pointerdown` event: move updates at most once per frame, a cursor kept while dragging, and cancelling on Escape, `pointercancel` or when a node is removed. Returns a function that cancels.

**Parameters:**

- `startEvent` (`userdata`) — The `pointerdown` event that starts the drag.
- `handlers` (`table`) — `onMove(info)`, `onEnd(info)` and `onCancel()`, all optional; `cursor` (a CSS cursor while dragging); `whileConnected` (a node: the drag cancels once it's removed). `info` has `dx`, `dy`, `clientX`, `clientY`, `startX`, `startY` and `target`.

**Returns:**

- `function` — Cancels the drag, calling `onCancel`.

**Example:**

```lua
handle.addEventListener("pointerdown", function(e)
  dom.trackPointer(e, {
    cursor = "ew-resize",
    onMove = function(info) panel.style.width = (startWidth + info.dx) .. "px" end,
  })
end)
```

## dom.onConnected
`dom.onConnected(node, fn): function`

Calls `fn` once `node` is in the document: right after the current code when it already is, otherwise once it's attached (within about a second; a node attached later is taken as thrown away). Use it for work that needs layout, such as focusing an input or measuring an element. Returns a function that cancels.

**Parameters:**

- `node` (`userdata`) — The DOM node.
- `fn` (`function`) — Called with no arguments.

**Returns:**

- `function` — Cancels the call if it hasn't happened yet.

**Example:**

```lua
local input = dom.input { type = "text" }
dom.onConnected(input, function() input.focus() end)
```

