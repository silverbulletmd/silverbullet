---
description: API to define custom document editors for file extensions from Space Lua
tags: meta/api
---
API to define custom document editors for file extensions from Space Lua.

# API

## documentEditor.define(def)
Registers a document editor for one or more file extensions. Repeated calls for the same `name` merge (set a field to `config.unset` to remove it).

Available keys:

* `name`: The unique name of the document editor.
* `extensions`: A list of file extensions (without leading dots, matched case-insensitively) that this editor handles.
* `open`: A callback `function(ctx)` invoked when opening a matching document. Mounts its UI directly into `ctx.container` (`HTMLElement`), receives `ctx.data` (`Uint8Array`), `ctx.meta` (`DocumentMeta`), `ctx.details` (optional navigation ref details), `ctx.readOnly` (boolean), `ctx.markDirty()` (marks the document dirty and schedules autosave), and `ctx.save(bytes)` (writes `Uint8Array` back to the document). Returns an optional lifecycle handle table with any of: `openFile(data, meta, details)`, `requestSave()`, `focus()`, `updateTheme()`, and `destroy()`.
* `embed` *(optional)*: A callback `function(path, opts)` invoked when a matching document is transcluded in a page with `![[path]]`. Receives `opts = { alias, dimension, url }` and returns a Markdown string or a widget created with `widget.new{}`.

Example:

```lua
documentEditor.define {
  name = "Canvas",
  extensions = { "canvas" },
  open = function(ctx)
    local pre = js.window.document.createElement("pre")
    pre.textContent = encoding.utf8Decode(ctx.data)
    ctx.container.appendChild(pre)
    return {
      openFile = function(data, meta, details)
        pre.textContent = encoding.utf8Decode(data)
      end,
      requestSave = function()
        ctx.save(encoding.utf8Encode(pre.textContent))
      end,
      focus = function()
        pre.focus()
      end,
      updateTheme = function() end,
      destroy = function()
        pre.remove()
      end,
    }
  end,
  embed = function(path, opts)
    return widget.markdown("Embedded: " .. path)
  end,
}
```

# Implementation
Most of the heavy lifting happens in SB itself. This is just a thin wrapper around the config object API: it writes the definition into `config` under `documentEditors.<name>`.

```space-lua
-- priority: 99
documentEditor = documentEditor or {}

--- Registers a document editor for the given extensions, or merges `def` into an existing one.
--- @param def table { name: string, extensions: string[], open: function(ctx) }
--- @see API/documentEditor
function documentEditor.define(def)
  config.merge({"documentEditors", def.name}, def)
end
```
