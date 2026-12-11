/**
 * The native part of the `date` Space Lua API: parsing, arithmetic and
 * formatting of `YYYY-MM-DD` dates and date-times (`Library/Std/APIs/Date`
 * adds `today`, `tomorrow`, `yesterday`, `time` and the slash commands).
 *
 * Values stay strings, so they compare and sort as text in queries. All
 * results are in local time.
 */
import { untagNumber } from "../numeric.ts";
import {
  LuaBuiltinFunction,
  LuaRuntimeError,
  type LuaStackFrame,
  LuaTable,
} from "../runtime.ts";
import { isoWeekYear, luaFormatTime, weekNumber } from "./os.ts";

/** A date or date-time, as local wall-clock parts */
type Parsed = {
  kind: "date" | "datetime";
  year: number;
  month: number;
  day: number;
  hour: number;
  min: number;
  sec: number;
  /** Seconds since the Unix epoch; local midnight for a date */
  epoch: number;
  /** Whether a date-time was written with a time zone (`Z` or `±HH:MM`) */
  hasZone: boolean;
};

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})([Tt ])(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:([Zz])|([+-])(\d{2}):(\d{2}))?$/;

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function validDate(year: number, month: number, day: number): boolean {
  return (
    month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)
  );
}

function ymd(year: number, month: number, day: number): string {
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
}

function fromLocal(d: Date, kind: Parsed["kind"], hasZone = false): Parsed {
  return {
    kind,
    year: d.getFullYear(),
    month: d.getMonth() + 1,
    day: d.getDate(),
    hour: d.getHours(),
    min: d.getMinutes(),
    sec: d.getSeconds(),
    epoch: Math.floor(d.getTime() / 1000),
    hasZone,
  };
}

/** Parses a date or date-time; `strict` asks for the `T` between them */
function parseText(text: string, strict: boolean): Parsed | undefined {
  const s = text.trim();
  const dm = DATE_RE.exec(s);
  if (dm) {
    const [year, month, day] = [+dm[1], +dm[2], +dm[3]];
    if (!validDate(year, month, day)) return undefined;
    return fromLocal(new Date(year, month - 1, day), "date");
  }
  const m = DATE_TIME_RE.exec(s);
  if (!m || (strict && m[4] === " ")) return undefined;
  const [year, month, day, hour, min] = [+m[1], +m[2], +m[3], +m[5], +m[6]];
  const sec = m[7] === undefined ? 0 : +m[7];
  if (!validDate(year, month, day) || hour > 23 || min > 59 || sec > 59) {
    return undefined;
  }
  if (m[8] === undefined && m[9] === undefined) {
    return fromLocal(
      new Date(year, month - 1, day, hour, min, sec),
      "datetime",
    );
  }
  let offset = 0;
  if (m[9] !== undefined) {
    const [tzH, tzM] = [+m[10], +m[11]];
    if (tzH > 23 || tzM > 59) return undefined;
    offset = (m[9] === "-" ? -1 : 1) * (tzH * 60 + tzM);
  }
  const utc = Date.UTC(year, month - 1, day, hour, min, sec) - offset * 60000;
  return fromLocal(new Date(utc), "datetime", true);
}

function parseValue(v: unknown): Parsed | undefined {
  if (v instanceof Date) {
    return Number.isNaN(v.getTime())
      ? undefined
      : fromLocal(v, "datetime", true);
  }
  return typeof v === "string" ? parseText(v, false) : undefined;
}

function toDate(p: Parsed): Date {
  return new Date(p.year, p.month - 1, p.day, p.hour, p.min, p.sec);
}

/** `YYYY-MM-DDTHH:MM:SS` plus the UTC offset in effect at that moment */
function rfc3339(d: Date): string {
  const offset = -d.getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  const abs = Math.abs(offset);
  return `${localDateTime(d)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function localDateTime(d: Date): string {
  return `${ymd(d.getFullYear(), d.getMonth() + 1, d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** A result shaped like its input: a date, or a date-time with or without zone */
function render(d: Date, like: Parsed): string {
  if (like.kind === "date") {
    return ymd(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  return like.hasZone ? rfc3339(d) : localDateTime(d);
}

function num(v: unknown, what: string, sf: LuaStackFrame): number {
  const n = untagNumber(v);
  if (!Number.isInteger(n)) {
    throw new LuaRuntimeError(`${what} must be a whole number`, sf);
  }
  return n;
}

const ADD_UNITS = ["years", "months", "weeks", "days", "hours", "minutes"];

function add(
  p: Parsed,
  delta: Record<string, number>,
  sf: LuaStackFrame,
): string {
  const { years = 0, months = 0, weeks = 0, days = 0 } = delta;
  const { hours = 0, minutes = 0 } = delta;
  if (p.kind === "date" && (hours || minutes)) {
    throw new LuaRuntimeError(
      "date.add: hours and minutes need a date-time",
      sf,
    );
  }
  // Months first, keeping the day where the month has it (Jan 31 + 1 month is
  // Feb 28 or 29); then days on the calendar, so a day stays a day across a
  // daylight saving change; then hours and minutes as elapsed time
  const total = p.year * 12 + (p.month - 1) + years * 12 + months;
  const year = Math.floor(total / 12);
  const month = total - year * 12 + 1;
  const day = Math.min(p.day, daysInMonth(year, month)) + weeks * 7 + days;
  const wall = new Date(year, month - 1, day, p.hour, p.min, p.sec);
  return render(new Date(wall.getTime() + (hours * 60 + minutes) * 60000), p);
}

function daysBetween(a: Parsed, b: Parsed): number {
  return Math.round(
    (Date.UTC(a.year, a.month - 1, a.day) -
      Date.UTC(b.year, b.month - 1, b.day)) /
      86400000,
  );
}

type Unit = "week" | "month" | "year";

function startOf(p: Parsed, unit: Unit, weekStart: number): Date {
  switch (unit) {
    case "week": {
      const d = new Date(p.year, p.month - 1, p.day);
      return new Date(
        p.year,
        p.month - 1,
        p.day - ((d.getDay() - weekStart + 7) % 7),
      );
    }
    case "month":
      return new Date(p.year, p.month - 1, 1);
    case "year":
      return new Date(p.year, 0, 1);
  }
}

function endOf(p: Parsed, unit: Unit, weekStart: number): Date {
  const s = startOf(p, unit, weekStart);
  switch (unit) {
    case "week":
      return new Date(s.getFullYear(), s.getMonth(), s.getDate() + 6);
    case "month":
      return new Date(p.year, p.month, 0);
    case "year":
      return new Date(p.year, 11, 31);
  }
}

function relative(p: Parsed, from: Parsed): string {
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (p.kind === "datetime" && from.kind === "datetime") {
    const secs = p.epoch - from.epoch;
    const abs = Math.abs(secs);
    if (abs < 60) return rtf.format(0, "second");
    if (abs < 3600) return rtf.format(Math.trunc(secs / 60), "minute");
    if (abs < 86400) return rtf.format(Math.trunc(secs / 3600), "hour");
  }
  const days = daysBetween(p, from);
  const abs = Math.abs(days);
  if (abs < 7) return rtf.format(days, "day");
  if (abs < 30) return rtf.format(Math.trunc(days / 7), "week");
  const months = (p.year - from.year) * 12 + (p.month - from.month);
  if (Math.abs(months) < 12) {
    return rtf.format(months || Math.sign(days), "month");
  }
  return rtf.format(Math.trunc(months / 12), "year");
}

function field(t: unknown, key: string): unknown {
  return t instanceof LuaTable ? t.rawGet(key) : undefined;
}

function unitArg(unit: unknown, fn: string, sf: LuaStackFrame): Unit {
  if (unit === "week" || unit === "month" || unit === "year") return unit;
  throw new LuaRuntimeError(
    `date.${fn}: unit must be "week", "month" or "year"`,
    sf,
  );
}

function weekStartArg(v: unknown, fn: string, sf: LuaStackFrame): number {
  if (v === undefined || v === null) return 1;
  const n = num(v, `date.${fn}: weekStart`, sf);
  if (n < 0 || n > 6) {
    throw new LuaRuntimeError(
      `date.${fn}: weekStart must be 0 (Sunday) to 6 (Saturday)`,
      sf,
    );
  }
  return n;
}

const VALUE = {
  name: "value",
  type: "string",
  description: "A `YYYY-MM-DD` date or a date-time.",
};

/** A fresh `date` table for one Lua environment; Library/Std/APIs/Date extends it */
export function dateApi(): LuaTable {
  return new LuaTable({
    isDate: new LuaBuiltinFunction({
      callback: (_sf, v: unknown) =>
        typeof v === "string" && DATE_RE.test(v) && !!parseText(v, true),
      description: "Whether a value is a real `YYYY-MM-DD` calendar date.",
      signatures: ["date.isDate(value): boolean"],
      examples: [{ code: 'date.isDate("2026-02-29") -- false' }],
    }),
    isDateTime: new LuaBuiltinFunction({
      callback: (_sf, v: unknown) =>
        typeof v === "string" &&
        v === v.trim() &&
        parseText(v, true)?.kind === "datetime",
      description:
        "Whether a value is a date-time: `YYYY-MM-DDTHH:MM`, then optional seconds (`:SS`, `.fff`) and time zone (`Z` or `±HH:MM`). Without a zone it's local time, as in `created` and `lastModified`.",
      signatures: ["date.isDateTime(value): boolean"],
      examples: [{ code: 'date.isDateTime("2026-12-02T14:30") -- true' }],
    }),
    parse: new LuaBuiltinFunction({
      callback: (_sf, v: unknown) => {
        const p = parseValue(v);
        if (!p) return null;
        return new LuaTable({
          kind: p.kind,
          year: p.year,
          month: p.month,
          day: p.day,
          date: ymd(p.year, p.month, p.day),
          weekday: toDate(p).getDay(),
          epoch: p.epoch,
          ...(p.kind === "datetime"
            ? { hour: p.hour, min: p.min, sec: p.sec, hasZone: p.hasZone }
            : {}),
        });
      },
      description:
        "Parses a date or date-time into its local parts. Date-times may use a space for the `T` and leave out seconds and the time zone; one with a zone is converted to local time.",
      signatures: ["date.parse(value): table?"],
      parameters: [
        {
          ...VALUE,
          type: "string|userdata",
          description: "A date, a date-time, or a JavaScript `Date`.",
        },
      ],
      returns: [
        {
          type: "table?",
          description:
            '`kind` ("date" or "datetime"), `year`, `month`, `day`, `date` (`YYYY-MM-DD`), `weekday` (0 is Sunday) and `epoch` (seconds; local midnight for a date); a date-time also has `hour`, `min`, `sec` and `hasZone`. `nil` when it doesn\'t parse.',
        },
      ],
      examples: [{ code: 'date.parse("2026-12-02T14:30").hour -- 14' }],
    }),
    now: new LuaBuiltinFunction({
      callback: () => localDateTime(new Date()),
      description:
        "The current local date-time, as `YYYY-MM-DDTHH:MM:SS` (the shape of `lastModified`).",
      signatures: ["date.now(): string"],
      examples: [
        {
          code: "query[[from p = index.pages() where p.lastModified > date.add(date.now(), { hours = -1 })]]",
        },
      ],
    }),
    format: new LuaBuiltinFunction({
      callback: (_sf, v: unknown, fmt?: unknown) => {
        const p = parseValue(v);
        if (!p) return v === null || v === undefined ? "" : String(v);
        if (typeof fmt === "string")
          return luaFormatTime(fmt, toDate(p), false);
        const day = ymd(p.year, p.month, p.day);
        return p.kind === "date" ? day : `${day} ${pad(p.hour)}:${pad(p.min)}`;
      },
      description:
        "Formats a date or date-time in local time: with a `strftime` format as in `os.date`, otherwise as `YYYY-MM-DD` or `YYYY-MM-DD HH:MM`. A value that doesn't parse comes back as text.",
      signatures: ["date.format(value, format?): string"],
      parameters: [
        VALUE,
        {
          name: "format",
          type: "string",
          optional: true,
          description: "`strftime` format, e.g. `%Y-%m` or `%A`.",
        },
      ],
      examples: [{ code: 'date.format(p.lastModified, "%Y-%m") -- "2026-12"' }],
    }),
    add: new LuaBuiltinFunction({
      callback: (sf, v: unknown, delta: unknown) => {
        const p = parseValue(v);
        if (!p) return null;
        if (!(delta instanceof LuaTable)) {
          throw new LuaRuntimeError("date.add: amounts must be a table", sf);
        }
        const amounts: Record<string, number> = {};
        for (const key of delta.keys()) {
          if (!ADD_UNITS.includes(key as string)) {
            throw new LuaRuntimeError(
              `date.add: unknown unit "${key}" (use ${ADD_UNITS.join(", ")})`,
              sf,
            );
          }
          amounts[key as string] = num(
            delta.rawGet(key),
            `date.add: ${key}`,
            sf,
          );
        }
        return add(p, amounts, sf);
      },
      description:
        "Adds (or with negative amounts, subtracts) time. Months and years keep the day where the month has it (Jan 31 + 1 month is Feb 28 or 29); days follow the calendar; hours and minutes need a date-time. The result has the shape of the input.",
      signatures: ["date.add(value, amounts): string?"],
      parameters: [
        VALUE,
        {
          name: "amounts",
          type: "table",
          description:
            "Any of `years`, `months`, `weeks`, `days`, `hours` and `minutes`.",
        },
      ],
      examples: [
        {
          code: 'date.add("2026-01-31", { months = 1 }) -- "2026-02-28"',
        },
      ],
    }),
    diffDays: new LuaBuiltinFunction({
      callback: (_sf, a: unknown, b: unknown) => {
        const [pa, pb] = [parseValue(a), parseValue(b)];
        return pa && pb ? daysBetween(pa, pb) : null;
      },
      description:
        "The calendar days from `b` to `a` (`a - b`), by their local dates.",
      signatures: ["date.diffDays(a, b): integer?"],
      examples: [{ code: "date.diffDays(t.due, date.today()) -- days left" }],
    }),
    weekday: new LuaBuiltinFunction({
      callback: (_sf, v: unknown) => {
        const p = parseValue(v);
        return p ? toDate(p).getDay() : null;
      },
      description: "The day of the week: 0 for Sunday through 6 for Saturday.",
      signatures: ["date.weekday(value): integer?"],
    }),
    daysInMonth: new LuaBuiltinFunction({
      callback: (sf, year: unknown, month: unknown) =>
        daysInMonth(
          num(year, "date.daysInMonth: year", sf),
          num(month, "date.daysInMonth: month", sf),
        ),
      description: "The number of days in a month (1-12) of a year.",
      signatures: ["date.daysInMonth(year, month): integer"],
    }),
    startOf: new LuaBuiltinFunction({
      callback: (sf, v: unknown, unit: unknown, weekStart?: unknown) => {
        const p = parseValue(v);
        if (!p) return null;
        const d = startOf(
          p,
          unitArg(unit, "startOf", sf),
          weekStartArg(weekStart, "startOf", sf),
        );
        return ymd(d.getFullYear(), d.getMonth() + 1, d.getDate());
      },
      description:
        "The first day of the week, month or year a date or date-time falls in. Weeks start on Monday unless `weekStart` says otherwise.",
      signatures: ["date.startOf(value, unit, weekStart?): string?"],
      parameters: [
        VALUE,
        {
          name: "unit",
          type: "string",
          description: '"week", "month" or "year".',
        },
        {
          name: "weekStart",
          type: "integer",
          optional: true,
          description: "0 (Sunday) to 6 (Saturday); 1 (Monday) by default.",
        },
      ],
      examples: [
        {
          code: 'query[[from p = index.pages() where p.lastModified >= date.startOf(date.today(), "week")]]',
        },
      ],
    }),
    endOf: new LuaBuiltinFunction({
      callback: (sf, v: unknown, unit: unknown, weekStart?: unknown) => {
        const p = parseValue(v);
        if (!p) return null;
        const d = endOf(
          p,
          unitArg(unit, "endOf", sf),
          weekStartArg(weekStart, "endOf", sf),
        );
        return ymd(d.getFullYear(), d.getMonth() + 1, d.getDate());
      },
      description:
        "The last day of the week, month or year a date or date-time falls in. A date-time on that day sorts after it as text, so compare those with `< date.add(date.endOf(...), { days = 1 })`.",
      signatures: ["date.endOf(value, unit, weekStart?): string?"],
      examples: [
        {
          code: 'query[[from t = index.tasks() where t.due and t.due <= date.endOf(date.today(), "month")]]',
        },
      ],
    }),
    week: new LuaBuiltinFunction({
      callback: (_sf, v: unknown) => {
        const p = parseValue(v);
        if (!p) return null;
        const d = toDate(p);
        return `${isoWeekYear(d, false)}-W${pad(weekNumber(d, false, 1, true))}`;
      },
      description: "The ISO 8601 week a date falls in, as `YYYY-Www`.",
      signatures: ["date.week(value): string?"],
      examples: [{ code: 'date.week("2026-12-31") -- "2026-W53"' }],
    }),
    relative: new LuaBuiltinFunction({
      callback: (_sf, v: unknown, from?: unknown) => {
        const p = parseValue(v);
        const base =
          from === undefined || from === null
            ? fromLocal(new Date(), "datetime")
            : parseValue(from);
        return p && base ? relative(p, base) : null;
      },
      description:
        'How far a date or date-time is from now, in the reader\'s language: "today", "in 3 days", "2 weeks ago", "5 minutes ago".',
      signatures: ["date.relative(value, from?): string?"],
      parameters: [
        VALUE,
        {
          name: "from",
          type: "string",
          optional: true,
          description: "Measure from this date or date-time instead of now.",
        },
      ],
      examples: [{ code: "date.relative(p.lastModified)" }],
    }),
    fromParts: new LuaBuiltinFunction({
      callback: (sf, parts: unknown) => {
        if (!(parts instanceof LuaTable)) {
          throw new LuaRuntimeError(
            "date.fromParts: parts must be a table",
            sf,
          );
        }
        const optional = (key: string) => {
          const v = field(parts, key);
          return v === undefined || v === null
            ? undefined
            : num(v, `date.fromParts: ${key}`, sf);
        };
        const required = (key: string) => {
          const n = optional(key);
          if (n === undefined) {
            throw new LuaRuntimeError(`date.fromParts: ${key} is required`, sf);
          }
          return n;
        };
        const [year, month, day] = ["year", "month", "day"].map(required);
        const hour = optional("hour");
        if (hour === undefined) {
          const d = new Date(year, month - 1, day);
          return ymd(d.getFullYear(), d.getMonth() + 1, d.getDate());
        }
        const min = optional("min") ?? 0;
        const sec = optional("sec") ?? 0;
        return rfc3339(new Date(year, month - 1, day, hour, min, sec));
      },
      description:
        "Builds a `YYYY-MM-DD` date, or with an `hour`, an RFC 3339 date-time with the local UTC offset in effect at that moment. Out-of-range parts roll over, as in `os.time` (hour 24 is the next day's 00:00).",
      signatures: ["date.fromParts(parts): string"],
      parameters: [
        {
          name: "parts",
          type: "table",
          description:
            "`year`, `month` and `day`; optional `hour`, `min` and `sec`.",
        },
      ],
      examples: [
        {
          code: 'date.fromParts { year = 2026, month = 12, day = 2, hour = 14, min = 30 } -- "2026-12-02T14:30:00+01:00"',
        },
      ],
    }),
  });
}
