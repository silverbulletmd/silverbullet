#meta/api

Today's date and the current time, by default in `YYYY-MM-dd` format with times in `HH:mm:ss` (24h) format, as well as slash commands. Set `date.date_format` or `date.time_format` (`os.date` formats) to change them. The rest of the `date` API (parsing, arithmetic, formatting) is built in (`date.parse`, `date.add`, `date.format` and more; see the `date` API reference in the SilverBullet documentation).

Included slash commands:

* `/today` for today's date.
* `/tomorrow` for tomorrow's date.
* `/yesterday` for yesterday's date.

# Examples
Today: ${date.today()} and ${date.time()}

# Implementation
```space-lua
-- priority: 10

-- Parsing, arithmetic and formatting are native (client/space_lua/stdlib/date.ts); this adds
-- the configurable today/tomorrow/yesterday/time
date = date or {}
date.date_format = "%Y-%m-%d"
date.time_format = "%H:%M:%S"

-- Today's date shifted by `days`, as calendar days (so not 24 hours, which
-- lands on the wrong day around a daylight saving change)
local function dayFromToday(days)
  local t = os.date("*t")
  return os.date(date.date_format, os.time({ year = t.year, month = t.month, day = t.day + days, hour = 12 }))
end

--- Returns today's date, formatted with `date.date_format` (`YYYY-MM-DD` by default).
--- @return string the date
function date.today()
  return os.date(date.date_format)
end

--- Returns tomorrow's date, formatted with `date.date_format` (`YYYY-MM-DD` by default).
--- @return string the date
function date.tomorrow()
  return dayFromToday(1)
end

--- Returns yesterday's date, formatted with `date.date_format` (`YYYY-MM-DD` by default).
--- @return string the date
function date.yesterday()
  return dayFromToday(-1)
end

--- Returns the current time, formatted with `date.time_format` (`HH:MM:SS`, 24h, by default).
--- @return string the time
function date.time()
  return os.date(date.time_format)
end

slashCommand.define {
  name = "today",
  displayName = "Today",
  description = "Insert today's date",
  icon = "calendar",
  aliases = {"date"},
  group = "Dates",
  priority = 3,
  exceptContexts = {"FencedCode", "FrontMatter", "LuaDirective"},
  run = function()
    editor.insertAtCursor(date.today())
  end
}

slashCommand.define {
  name = "yesterday",
  displayName = "Yesterday",
  description = "Insert yesterday's date",
  icon = "calendar",
  aliases = {"date"},
  group = "Dates",
  priority = 1,
  exceptContexts = {"FencedCode", "FrontMatter", "LuaDirective"},
  run = function()
    editor.insertAtCursor(date.yesterday())
  end
}

slashCommand.define {
  name = "tomorrow",
  displayName = "Tomorrow",
  description = "Insert tomorrow's date",
  icon = "calendar",
  aliases = {"date"},
  group = "Dates",
  priority = 2,
  exceptContexts = {"FencedCode", "FrontMatter", "LuaDirective"},
  run = function()
    editor.insertAtCursor(date.tomorrow())
  end
}
```
