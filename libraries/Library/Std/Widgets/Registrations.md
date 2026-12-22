---
description: The widgets' registrations, which run at boot while the widget code itself loads on first use.
---
The widget pages' blocks are lazy (`-- lazy: true`): each runs the first time a page uses one of the names it defines. A registration has to be in place at boot, so the widgets' registrations are here, in eager blocks.

The namespace for custom input formats exists at boot, before `widgets.schemaInput`'s block has loaded, so a Library page can add to it (`widgets.inputFormats.rating = ...`).

```space-lua
-- priority: 50
widgets.inputFormats = widgets.inputFormats or {}
```

The Widgets configuration category, the table of contents' settings, and the object form as the default renderer of page frontmatter and data blocks. `objectForm.render` is a placeholder until the object form's block loads, and calling it loads the block.

```space-lua
-- priority: 10
config.defineCategory {
  name = "Widgets",
  description = "Enable and configure built-in widgets (table of contents, linked mentions, etc.)",
  priority = 45,
}

-- The Table of Contents view has no `enabled` key -- it remembers its own dock
-- and open state -- but it does have a floor: a page with fewer headers than
-- this has no outline worth showing, so the view renders nothing at all there.
config.define("std.widgets.toc", {
  type = "object",
  properties = {
    minHeaders = {
      type = "number",
      default = 3,
      description = "Minimum number of headers required before rendering a table of contents at all.",
      ui = { category = "Widgets", label = "Minimum headers for TOC", priority = 3 },
    },
  }
})

tag.define { name = "page", renderFrontmatter = objectForm.render }
tag.define { name = "data", renderDataBlock = objectForm.render }
```
