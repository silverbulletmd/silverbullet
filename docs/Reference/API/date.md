---
tags: api/space-lua
references:
- client/space_lua/stdlib/date.ts
- libraries/Library/Std/APIs/Date.md
---
APIs to read, compare, shift and format dates and date-times in the SilverBullet format.

Dates are encoded as `YYYY-MM-DD` strings and date-times are `YYYY-MM-DDTHH:MM` strings, optionally followed by seconds and a time zone (`2026-12-02T14:30:00+01:00`). A date-time without a zone is local time, as in the `created` and `lastModified` attributes of pages. Every function takes either a date or a date-time, works in local time, and returns strings of the same shapes, so results compare and sort as text in queries:

```lua
-- Overdue tasks
query[[
  from t = index.tasks()
  where not t.done and t.due and t.due < date.today()
]]
-- Due in the next week
query[[
  from t = index.tasks()
  where not t.done and t.due and t.due <= date.add(date.today(), { days = 7 })
]]
-- Pages changed this week, grouped by day
query[[
  from p = index.pages()
  where p.lastModified >= date.startOf(date.today(), "week")
  group by date.format(p.lastModified, "%A")
]]
```

# API
## date.today()
Today's date in the `YYYY-MM-DD` format. `date.tomorrow()` and `date.yesterday()` give the days around it.

## date.time()
The current time formatted with `HH:MM:SS`.

## date.now()
The current local date-time, as `YYYY-MM-DDTHH:MM:SS` (the shape of `lastModified`).

## date.isDate(value)
`date.isDate(value): boolean`

Whether `value` is a real `YYYY-MM-DD` calendar date (`2026-02-29` isn't).

## date.isDateTime(value)
`date.isDateTime(value): boolean`

Whether `value` is a date-time: `YYYY-MM-DDTHH:MM`, then optional seconds (`:SS`, `.fff`) and time zone (`Z` or `±HH:MM`).

## date.parse(value)
`date.parse(value): table?`

Splits a date or date-time (or a JavaScript `Date`) into its local parts, or returns `nil` when it doesn't parse. Date-times may also use a space instead of the `T`; one with a time zone is converted to local time.

The table has `kind` (`"date"` or `"datetime"`), `year`, `month`, `day`, `date` (`YYYY-MM-DD`), `weekday` (0 is Sunday) and `epoch` (seconds since 1970; local midnight for a date). A date-time also has `hour`, `min`, `sec` and `hasZone`.

The table returned by [[API/os|os.date]] with `"*t"` calls this field `wday` and numbers Sunday through Saturday from 1 to 7. For the same local timestamp, if `parsed = date.parse(value)`, then `os.date("*t", parsed.epoch).wday == parsed.weekday + 1`.


```lua
local p = date.parse("2026-12-02T14:30")
print(p.date, p.hour, p.min) -- 2026-12-02 14 30
```

## date.format(value, format?)
`date.format(value, format?): string`

Formats a date or date-time in local time. With a format, it uses the `strftime` codes of [[API/os|os.date]] (`%Y`, `%m`, `%d`, `%A`, `%B`, `%H`, `%M`, `%V` and so on); without, it gives `YYYY-MM-DD` or `YYYY-MM-DD HH:MM`. A value that doesn't parse comes back as text.

```lua
date.format("2026-12-02T14:30", "%Y-%m")  -- "2026-12"
date.format("2026-12-02", "%A %d %B")     -- "Wednesday 02 December"
date.format("2026-12-02T13:30:00Z")       -- "2026-12-02 14:30" (in Amsterdam)
```

## date.add(value, amounts)
`date.add(value, amounts): string?`

Adds time (or with negative amounts, subtracts it). `amounts` may have `years`, `months`, `weeks`, `days`, `hours` and `minutes`:

* Months and years keep the day of the month where they can, and otherwise use the month's last day (Jan 31 + 1 month is Feb 28 or 29).
* Weeks and days follow the calendar: one day later is the same time on the next day, also across a daylight saving change.
* Hours and minutes are elapsed time, and need a date-time.

The result has the shape of `value`: a date, a date-time without a zone, or a date-time with the local offset.

```lua
date.add("2026-01-31", { months = 1 })      -- "2026-02-28"
date.add("2026-12-02T14:30", { hours = 2 }) -- "2026-12-02T16:30:00"
```

## date.diffDays(a, b)
`date.diffDays(a, b): integer?`

The number of calendar days from `b` to `a` (`a - b`), going by local dates.

```lua
date.diffDays(t.due, date.today()) -- days left
```

## date.startOf(value, unit, weekStart?) and date.endOf(value, unit, weekStart?)
`date.startOf(value, unit, weekStart?): string?`

The first (or, with `endOf`, last) day of the `"week"`, `"month"` or `"year"` that `value` falls in, as a date. Weeks start on Monday; pass `weekStart` (0 for Sunday through 6 for Saturday) to change that.

```lua
date.startOf("2026-12-03", "week")   -- "2026-11-30"
date.endOf("2024-02-10", "month")    -- "2024-02-29"
```

## date.week(value)
`date.week(value): string?`

The ISO 8601 week `value` falls in, as `YYYY-Www`. Around New Year this can be the other year's week: `date.week("2027-01-03")` is `"2026-W53"`.

## date.weekday(value)
`date.weekday(value): integer?`

The day of the week, 0 for Sunday through 6 for Saturday.

## date.daysInMonth(year, month)
`date.daysInMonth(year, month): integer`

The number of days in a month (1 to 12).

## date.relative(value, from?)
`date.relative(value, from?): string?`

How far `value` is from now (or from `from`), in words in the reader's language: "today", "tomorrow", "in 3 days", "2 weeks ago". Date-times less than a day away count in hours, minutes or "now".

```lua
query[[
  from p = index.pages()
  order by p.lastModified desc limit 5
  select {
    name = p.name,
    changed = date.relative(p.lastModified)
  }
]]
```

## date.fromParts(parts)
`date.fromParts(parts): string`

Builds a date from `year`, `month` and `day`, or, with an `hour` (and optional `min` and `sec`), a date-time with the local UTC offset at that moment. Parts out of range roll over as in `os.time`: hour 24 is the next day's 00:00, day 32 the next month.

```lua
date.fromParts { year = 2026, month = 12, day = 2 }                       -- "2026-12-02"
date.fromParts { year = 2026, month = 12, day = 2, hour = 14, min = 30 }  -- "2026-12-02T14:30:00+01:00"
```
