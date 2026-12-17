import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { evalExpression } from "../compiler/compile.ts";
import { parseExpressionString } from "../parse.ts";
import { LuaEnv, LuaStackFrame, luaValueToJS } from "../runtime.ts";
import { luaBuildStandardEnv } from "../stdlib.ts";

const env = new LuaEnv(luaBuildStandardEnv());

async function lua(expr: string): Promise<any> {
  const e = parseExpressionString(expr);
  const sf = LuaStackFrame.createWithGlobalEnv(env, e.ctx);
  return luaValueToJS(await evalExpression(e, env, sf), sf);
}

// Daylight saving starts 2026-03-29 02:00 (+01:00 → +02:00)
const savedTz = process.env.TZ;
beforeAll(() => {
  process.env.TZ = "Europe/Amsterdam";
});
afterAll(() => {
  process.env.TZ = savedTz;
});

describe("date", () => {
  test("isDate and isDateTime", async () => {
    expect(await lua('date.isDate("2024-02-29")')).toBe(true);
    expect(await lua('date.isDate("2026-02-29")')).toBe(false);
    expect(await lua('date.isDate("2026-12-02T10:00")')).toBe(false);
    expect(await lua('date.isDateTime("2026-12-02T10:00")')).toBe(true);
    expect(await lua('date.isDateTime("2026-12-02T11:41:44.123")')).toBe(true);
    expect(await lua('date.isDateTime("2026-12-02T10:00+05:30")')).toBe(true);
    // A space for the T is read by parse, but isn't a date-time value
    expect(await lua('date.isDateTime("2026-12-02 10:00")')).toBe(false);
    expect(await lua('date.isDateTime("2026-12-02T24:00")')).toBe(false);
    expect(await lua('date.isDateTime("2026-12-02")')).toBe(false);
    expect(await lua("date.isDateTime(42)")).toBe(false);
  });

  test("parse gives local parts and converts zoned date-times", async () => {
    expect(await lua('date.parse("2026-12-02")')).toEqual({
      kind: "date",
      year: 2026,
      month: 12,
      day: 2,
      date: "2026-12-02",
      weekday: 3,
      epoch: Date.UTC(2026, 11, 1, 23) / 1000,
    });
    expect(await lua('date.parse("2026-07-15T10:30:45Z")')).toMatchObject({
      kind: "datetime",
      date: "2026-07-15",
      hour: 12,
      min: 30,
      sec: 45,
      hasZone: true,
      epoch: Date.UTC(2026, 6, 15, 10, 30, 45) / 1000,
    });
    // Across midnight into the next local day
    expect(await lua('date.parse("2026-12-02T23:30:00-02:00")')).toMatchObject({
      date: "2026-12-03",
      hour: 2,
      min: 30,
    });
    expect(await lua('date.parse(" 2026-12-02 14:30 ")')).toMatchObject({
      hour: 14,
      min: 30,
      sec: 0,
      hasZone: false,
    });
    expect(await lua('date.parse("2026-13-01")')).toBeNull();
    expect(await lua('date.parse("not a date")')).toBeNull();
  });

  test("format: default shape, strftime, and passthrough", async () => {
    expect(await lua('date.format("2026-12-02")')).toBe("2026-12-02");
    expect(await lua('date.format("2026-12-02T09:05:59Z")')).toBe(
      "2026-12-02 10:05",
    );
    expect(await lua('date.format("2026-12-02T14:30", "%Y-%m")')).toBe(
      "2026-12",
    );
    expect(await lua('date.format("2026-12-02", "%A %d %B")')).toBe(
      "Wednesday 02 December",
    );
    expect(await lua('date.format("someday")')).toBe("someday");
    expect(await lua("date.format(nil)")).toBe("");
  });

  test("add: months clamp, days follow the calendar, hours are elapsed time", async () => {
    expect(await lua('date.add("2026-01-31", { months = 1 })')).toBe(
      "2026-02-28",
    );
    expect(await lua('date.add("2024-02-29", { years = 1 })')).toBe(
      "2025-02-28",
    );
    expect(await lua('date.add("2026-01-15", { months = -1 })')).toBe(
      "2025-12-15",
    );
    expect(await lua('date.add("2026-12-28", { weeks = 1, days = 1 })')).toBe(
      "2027-01-05",
    );
    expect(await lua('date.add("2026-03-28T12:00", { days = 1 })')).toBe(
      "2026-03-29T12:00:00",
    );
    expect(await lua('date.add("2026-03-28T12:00", { hours = 24 })')).toBe(
      "2026-03-29T13:00:00",
    );
    // A zoned input keeps a zone: the local offset at the new moment
    expect(
      await lua('date.add("2026-03-28T12:00:00+01:00", { days = 2 })'),
    ).toBe("2026-03-30T12:00:00+02:00");
    expect(await lua('date.add("nope", { days = 1 })')).toBeNull();
    await expect(lua('date.add("2026-12-02", { hours = 1 })')).rejects.toThrow(
      "hours and minutes need a date-time",
    );
    await expect(lua('date.add("2026-12-02", { day = 1 })')).rejects.toThrow(
      'unknown unit "day"',
    );
    await expect(lua('date.add("2026-12-02", { days = 1.5 })')).rejects.toThrow(
      "whole number",
    );
  });

  test("diffDays and weekday", async () => {
    expect(await lua('date.add("2026-02-28", { days = 1 })')).toBe(
      "2026-03-01",
    );
    expect(await lua('date.add("2026-03-01", { days = -1 })')).toBe(
      "2026-02-28",
    );
    expect(await lua('date.diffDays("2026-03-30", "2026-03-28")')).toBe(2);
    expect(await lua('date.diffDays("2026-02-28", "2026-03-01")')).toBe(-1);
    expect(
      await lua('date.diffDays("2026-12-03T00:10", "2026-12-02T23:50")'),
    ).toBe(1);
    expect(await lua('date.weekday("1970-01-01")')).toBe(4);
    expect(await lua('date.weekday("1969-12-31")')).toBe(3);
    expect(await lua("date.daysInMonth(1900, 2)")).toBe(28);
    expect(await lua("date.daysInMonth(2000, 2)")).toBe(29);
  });

  test("startOf and endOf", async () => {
    // 2026-12-03 is a Thursday
    expect(await lua('date.startOf("2026-12-03", "week")')).toBe("2026-11-30");
    expect(await lua('date.endOf("2026-12-03", "week")')).toBe("2026-12-06");
    expect(await lua('date.startOf("2026-12-03", "week", 0)')).toBe(
      "2026-11-29",
    );
    expect(await lua('date.startOf("2026-11-30", "week")')).toBe("2026-11-30");
    expect(await lua('date.startOf("2026-12-03T15:00", "month")')).toBe(
      "2026-12-01",
    );
    expect(await lua('date.endOf("2024-02-10", "month")')).toBe("2024-02-29");
    expect(await lua('date.startOf("2026-12-03", "year")')).toBe("2026-01-01");
    expect(await lua('date.endOf("2026-12-03", "year")')).toBe("2026-12-31");
    await expect(lua('date.startOf("2026-12-03", "day")')).rejects.toThrow(
      'unit must be "week", "month" or "year"',
    );
  });

  test("week gives the ISO week", async () => {
    expect(await lua('date.week("2026-01-01")')).toBe("2026-W01");
    expect(await lua('date.week("2026-12-31")')).toBe("2026-W53");
    expect(await lua('date.week("2027-01-03")')).toBe("2026-W53");
    expect(await lua('date.week("2027-01-04")')).toBe("2027-W01");
  });

  test("relative", async () => {
    const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
    const rel = (v: string, from: string) =>
      lua(`date.relative("${v}", "${from}")`);
    expect(await rel("2026-12-03", "2026-12-03")).toBe(rtf.format(0, "day"));
    expect(await rel("2026-12-04", "2026-12-03")).toBe(rtf.format(1, "day"));
    expect(await rel("2026-11-30", "2026-12-03")).toBe(rtf.format(-3, "day"));
    expect(await rel("2026-12-17", "2026-12-03")).toBe(rtf.format(2, "week"));
    expect(await rel("2027-02-10", "2026-12-03")).toBe(rtf.format(2, "month"));
    expect(await rel("2024-06-01", "2026-12-03")).toBe(rtf.format(-2, "year"));
    expect(await rel("2026-12-03T10:00", "2026-12-03T10:00:30")).toBe(
      rtf.format(0, "second"),
    );
    expect(await rel("2026-12-03T09:15", "2026-12-03T10:00")).toBe(
      rtf.format(-45, "minute"),
    );
    expect(await rel("2026-12-03T15:00", "2026-12-03T10:00")).toBe(
      rtf.format(5, "hour"),
    );
    // A date-time a few days off counts in days
    expect(await rel("2026-12-05T08:00", "2026-12-03T23:00")).toBe(
      rtf.format(2, "day"),
    );
    expect(await lua('date.relative("nope")')).toBeNull();
  });

  test("fromParts", async () => {
    expect(
      await lua("date.fromParts { year = 2026, month = 2, day = 3 }"),
    ).toBe("2026-02-03");
    expect(
      await lua(
        "date.fromParts { year = 2026, month = 1, day = 15, hour = 9, min = 30, sec = 15 }",
      ),
    ).toBe("2026-01-15T09:30:15+01:00");
    expect(
      await lua(
        "date.fromParts { year = 2026, month = 7, day = 15, hour = 9 }",
      ),
    ).toBe("2026-07-15T09:00:00+02:00");
    // Rolls over like os.time
    expect(
      await lua(
        "date.fromParts { year = 2026, month = 12, day = 31, hour = 24 }",
      ),
    ).toBe("2027-01-01T00:00:00+01:00");
    await expect(
      lua("date.fromParts { year = 2026, month = 12 }"),
    ).rejects.toThrow("day is required");
  });

  test("now has the shape of lastModified", async () => {
    const now = await lua("date.now()");
    expect(now).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    expect(await lua(`date.isDateTime("${now}")`)).toBe(true);
  });
});
