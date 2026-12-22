#meta/api

This implements the widget API. Widgets are values describing what to render: static (markdown, html) or live (source, content). Consider using [[^Library/Std/APIs/DOM]] to construct HTML widgets.

```space-lua
-- priority: 50

widget = widget or {}

widgets = widgets or {}

local function validateWidgetSpec(spec)
  if type(spec) ~= "table" then
    error("widget.new: spec must be a table")
  end
  local markdown = spec.markdown
  if markdown ~= nil and type(markdown) ~= "string" then
    error("widget.new: markdown must be a string")
  end
  local html = spec.html
  if html ~= nil then
    local ht = type(html)
    if ht ~= "string" and ht ~= "table" and ht ~= "userdata" then
      error("widget.new: html must be a string or DOM element")
    end
  end
  local cssClasses = spec.cssClasses
  if cssClasses ~= nil then
    if type(cssClasses) ~= "table" then
      error("widget.new: cssClasses must be a table")
    end
    for _, cls in ipairs(cssClasses) do
      if type(cls) ~= "string" then
        error("widget.new: cssClasses entries must be strings")
      end
    end
  end
  local display = spec.display
  if display ~= nil and display ~= "block" and display ~= "inline" then
    error('widget.new: display must be "block" or "inline"')
  end
  if spec.events ~= nil and type(spec.events) ~= "table" then
    error("widget.new: events must be a table")
  end
  if spec.evaluate ~= nil and type(spec.evaluate) ~= "boolean" then
    error("widget.new: evaluate must be a boolean")
  end
  if spec.parts ~= nil and type(spec.parts) ~= "table" then
    error("widget.new: parts must be a table")
  end
  if spec.sandbox ~= nil and type(spec.sandbox) ~= "boolean" then
    error("widget.new: sandbox must be a boolean")
  end
  if spec.script ~= nil and type(spec.script) ~= "string" then
    error("widget.new: script must be a string")
  end
end

--- Creates a widget; a spec with `source` or `content` creates a live widget.
--- @param spec table { markdown?: string|widget, html?: string|HTMLElement, display?: "block"|"inline", cssClasses?: string[], events?: table, evaluate?: boolean, sandbox?: boolean, script?: string, source?: any, content?: any }
--- @return table a widget
--- @see API/widget
function widget.new(spec)
  if spec.source ~= nil or spec.content ~= nil then
    return widget.newLive(spec)
  end
  if type(spec.markdown) == "table" and spec.markdown._isWidget then
    local f = {}
    for k, v in pairs(spec.markdown) do f[k] = v end
    f.display = spec.display or f.display
    f.cssClasses = spec.cssClasses or f.cssClasses
    return f
  end
  validateWidgetSpec(spec)
  spec._isWidget = true
  return spec
end

--- Creates an inline HTML widget.
--- @param html string|HTMLElement HTML code or a DOM node, e.g. built with `dom.*`
--- @return table a widget
--- @see API/widget
function widget.html(html)
  return widget.new {
    html = html
  }
end

--- Creates an inline widget showing a Lucide icon, or nil when `name` isn't an icon.
--- @param name string a Lucide icon name, e.g. `lock`
--- @return table? a widget
--- @see API/widget
function widget.icon(name)
  local svg = type(name) == "string" and name ~= "" and icon.svg(name)
  if svg then return widget.html(svg) end
  return nil
end

--- Creates a block-level HTML widget.
--- @param html string|HTMLElement HTML code or a DOM node, e.g. built with `dom.*`
--- @return table a widget
--- @see API/widget
function widget.htmlBlock(html)
  return widget.new {
    html = html,
    display = "block"
  }
end

--- Creates an inline Markdown widget.
--- @param markdown string the Markdown to render
--- @param opts? table { evaluate?: boolean }; `evaluate = false` renders the Markdown without running `${...}` or transclusions
--- @return table a widget
--- @see API/widget
function widget.markdown(markdown, opts)
  return widget.new {
    markdown = markdown,
    evaluate = opts and opts.evaluate
  }
end

--- Creates a block-level Markdown widget.
--- @param markdown string the Markdown to render
--- @param opts? table { evaluate?: boolean }; `evaluate = false` renders the Markdown without running `${...}` or transclusions
--- @return table a widget
--- @see API/widget
function widget.markdownBlock(markdown, opts)
  return widget.new {
    markdown = markdown,
    display = "block",
    evaluate = opts and opts.evaluate
  }
end

--- Creates a sandboxed, scripted widget: `html` and `script` run inside an isolated iframe, the same machinery code widgets use.
--- `script` has access to `syscall()`, `loadJsByUrl` and auto height. The Copy button copies `markdown`. Equivalent to `widget.new` with `sandbox = true`.
--- @param spec table { html?: string, script?: string, markdown?: string, display?: "block"|"inline", cssClasses?: string[] }; `display` defaults to "block"
--- @return table a widget
--- @see API/widget
function widget.sandbox(spec)
  return widget.new {
    sandbox = true,
    html = spec.html,
    script = spec.script,
    display = spec.display or "block",
    markdown = spec.markdown,
    cssClasses = spec.cssClasses,
  }
end
```
