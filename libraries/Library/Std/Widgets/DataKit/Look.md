---
description: Shared presentation helpers for data widgets.
---
Shared presentation for `widgets.board` and `widgets.calendar`: an item's colors, tones and icons (from enum value metadata or a `colorBy` result) and the indicator showing them. Internal implementation of data widgets. Not a public API: it may change without notice.

```space-lua
-- priority: 30
-- lazy: true
dataKit = dataKit or {}

local TONES = {
  success = true,
  warning = true,
  danger = true,
  info = true,
  neutral = true,
  accent = true,
}

-- The first of `obj`'s `...` attributes with a non-empty string or a number, as text
local function pickText(obj, ...)
  for i = 1, select("#", ...) do
    local v = obj[select(i, ...)]
    if type(v) == "string" and v ~= "" then return v end
    if type(v) == "number" then return tostring(v) end
  end
  return nil
end

-- A copy of validCssColor in Library/Std/Widgets/Inputs/Scalar (not exported
-- there): keep the two in step
local function validCssColor(value)
  if type(value) ~= "string" then return nil end
  value = value:match("^%s*(.-)%s*$")
  if value == "" or value:find("[;{}<>]") or value:find("\\", 1, true) then
    return nil
  end
  local css = js.window and js.window.CSS
  if not css or not css.supports then return nil end
  local ok, supported = pcall(function() return css.supports("color", value) end)
  if ok and supported == true then return value end
  return nil
end

-- The look `{ color?, tone?, icon? }` of `info`: enum value metadata, or a
-- colorBy result (a CSS color, a tone name, or such a table). A tone name
-- given as a color becomes the tone; an invalid color is dropped. Nil when
-- nothing is left
local function of(info)
  local rawColor, rawTone, rawIcon
  if type(info) == "string" then
    rawColor = info
  elseif type(info) == "table" then
    rawColor, rawTone, rawIcon = info.color, info.tone, info.icon
  else
    return nil
  end
  local tone = (type(rawTone) == "string" and rawTone:match("^[A-Za-z0-9_%-]+$")) and rawTone or nil
  local color
  if type(rawColor) == "string" then
    local trimmed = rawColor:match("^%s*(.-)%s*$")
    if TONES[trimmed] then
      tone = tone or trimmed
    else
      color = validCssColor(trimmed)
    end
  end
  local icon = (type(rawIcon) == "string" and rawIcon ~= "") and rawIcon or nil
  if not color and not tone and not icon then return nil end
  return { color = color, tone = tone, icon = icon }
end

local function toneClass(look)
  return look and look.tone and ("sb-data-tone-" .. look.tone) or nil
end

-- `look`'s icon (class `iconClass`) in its tone or color; without an icon
-- that shows, a dot (class `dotClass`) when one is given. Nil otherwise
local function indicator(look, iconClass, dotClass)
  if not look then return nil end
  local iconWidget = look.icon and widget.icon(look.icon) or nil
  if iconWidget then
    return dom.span {
      class = { iconClass, toneClass(look) },
      style = look.color and { color = look.color } or nil,
      ["aria-hidden"] = "true",
      iconWidget,
    }
  end
  if dotClass then
    return dom.span {
      class = { dotClass, toneClass(look) },
      style = look.color and { ["background-color"] = look.color } or nil,
      ["aria-hidden"] = "true",
    }
  end
  return nil
end

dataKit.look = {
  pickText = pickText,
  of = of,
  toneClass = toneClass,
  indicator = indicator,
}
```
