// @vitest-environment happy-dom
import { beforeAll, beforeEach, expect, test } from "vitest";
import { setupTableEnv, type TableEnv } from "./table_lua_test_util.ts";

let env: TableEnv;

beforeAll(async () => {
  env = await setupTableEnv();
});

beforeEach(() => {
  env.reset();
});

function expectedLocalOffset(
  y: number,
  m: number,
  d: number,
  hour: number,
  min: number,
  sec = 0,
): string {
  const offsetMin = -new Date(y, m - 1, d, hour, min, sec).getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${sign}${hh}:${mm}`;
}

test("widgets.dateTimeInput edits, preserves non-zero seconds on date change, and clears to nil", async () => {
  const winterInit = `2026-01-15T14:30:45${expectedLocalOffset(2026, 1, 15, 14, 30, 45)}`;
  const summerExpected = `2026-07-15T14:30:45${expectedLocalOffset(2026, 7, 15, 14, 30, 45)}`;
  const summerNewTime = `2026-07-15T16:15:00${expectedLocalOffset(2026, 7, 15, 16, 15, 0)}`;

  const el = (await env.luaRaw(`
    dtChanges = {}
    out = widgets.dateTimeInput {
      value = "${winterInit}",
      onChange = function(v) table.insert(dtChanges, v == nil and "__nil__" or v) end,
    }
  `)) as HTMLElement;

  expect(el.classList.contains("sb-in-datetime-field")).toBe(true);
  const dateInput = el.querySelector("input.sb-in-date") as HTMLInputElement;
  const timeInput = el.querySelector("input.sb-in-time") as HTMLInputElement;
  const datePicker = el.querySelector(
    "input.sb-in-date-picker",
  ) as HTMLInputElement;
  const timePicker = el.querySelector(
    "input.sb-in-time-picker",
  ) as HTMLInputElement;

  expect(dateInput).not.toBeNull();
  expect(timeInput).not.toBeNull();
  expect(datePicker.type).toBe("date");
  expect(timePicker.type).toBe("time");
  expect(dateInput.value).toBe("2026-01-15");
  expect(timeInput.value).toBe("14:30");
  expect(dateInput.getAttribute("data-sb-committed")).toBe("2026-01-15");
  expect(timeInput.getAttribute("data-sb-committed")).toBe("14:30");

  // Edit only date to a summer date: preserves :45 seconds and recomputes DST offset
  dateInput.value = "2026-07-15";
  dateInput.dispatchEvent(new window.Event("change", { bubbles: true }));
  await env.flush();

  expect(dateInput.getAttribute("data-sb-committed")).toBe("2026-07-15");
  expect(await env.lua("out = dtChanges")).toEqual([summerExpected]);

  // Edit time via native time picker: input updates text live without committing yet, change commits and resets seconds to :00
  timePicker.value = "16:15";
  timePicker.dispatchEvent(new window.Event("input", { bubbles: true }));
  await env.flush();
  expect(timeInput.value).toBe("16:15");
  expect(await env.lua("out = #dtChanges")).toBe(1);

  timePicker.dispatchEvent(new window.Event("change", { bubbles: true }));
  await env.flush();

  expect(timeInput.value).toBe("16:15");
  expect(timeInput.getAttribute("data-sb-committed")).toBe("16:15");
  expect(await env.lua("out = dtChanges")).toEqual([
    summerExpected,
    summerNewTime,
  ]);

  // Clear both fields: emits nil
  dateInput.value = "";
  dateInput.dispatchEvent(new window.Event("change", { bubbles: true }));
  await env.flush();
  // Time is still set while date is empty -> marked invalid, not yet cleared
  expect(dateInput.classList.contains("sb-in-invalid")).toBe(true);
  expect(await env.lua("out = #dtChanges")).toBe(2);

  timeInput.value = "";
  timeInput.dispatchEvent(new window.Event("change", { bubbles: true }));
  await env.flush();
  expect(dateInput.classList.contains("sb-in-invalid")).toBe(false);
  expect(timeInput.classList.contains("sb-in-invalid")).toBe(false);
  expect(await env.lua("out = dtChanges")).toEqual([
    summerExpected,
    summerNewTime,
    "__nil__",
  ]);

  // readOnly renders plain text via date.format
  const ro = (await env.luaRaw(`
    out = widgets.dateTimeInput {
      value = "${winterInit}",
      readOnly = true,
      onChange = function() end,
    }
  `)) as HTMLElement;
  expect(ro.classList.contains("sb-in-plain")).toBe(true);
  expect(ro.textContent).toBe("2026-01-15 14:30");
});

test("widgets.dateTimeInput enforces allowDate=true vs allowDate=false when time is empty", async () => {
  const dtOffset = expectedLocalOffset(2026, 5, 10, 10, 0, 0);

  // allowDate = true: clearing time emits bare YYYY-MM-DD
  const allowEl = (await env.luaRaw(`
    allowChanges = {}
    out = widgets.dateTimeInput {
      value = "2026-05-10T10:00:00${dtOffset}",
      allowDate = true,
      onChange = function(v) table.insert(allowChanges, v == nil and "__nil__" or v) end,
    }
  `)) as HTMLElement;
  const allowTime = allowEl.querySelector(
    "input.sb-in-time",
  ) as HTMLInputElement;
  allowTime.value = "";
  allowTime.dispatchEvent(new window.Event("change", { bubbles: true }));
  await env.flush();
  expect(allowTime.classList.contains("sb-in-invalid")).toBe(false);
  expect(await env.lua("out = allowChanges")).toEqual(["2026-05-10"]);

  // allowDate = false: clearing time marks invalid and does NOT emit bare date
  const strictEl = (await env.luaRaw(`
    strictChanges = {}
    out = widgets.dateTimeInput {
      value = "2026-05-10T10:00:00${dtOffset}",
      allowDate = false,
      onChange = function(v) table.insert(strictChanges, v == nil and "__nil__" or v) end,
    }
  `)) as HTMLElement;
  const strictTime = strictEl.querySelector(
    "input.sb-in-time",
  ) as HTMLInputElement;
  strictTime.value = "";
  strictTime.dispatchEvent(new window.Event("change", { bubbles: true }));
  await env.flush();
  expect(strictTime.classList.contains("sb-in-invalid")).toBe(true);
  expect(strictTime.title).not.toBe("");
  expect(await env.lua("out = #strictChanges")).toBe(0);

  // Entering an invalid time marks invalid without emitting, then restoring valid time clears invalid
  allowTime.value = "25:99";
  allowTime.dispatchEvent(new window.Event("change", { bubbles: true }));
  await env.flush();
  expect(allowTime.classList.contains("sb-in-invalid")).toBe(true);
  expect(allowTime.title).toContain("25");
  expect(await env.lua("out = allowChanges")).toEqual(["2026-05-10"]);

  allowTime.value = "11:45";
  allowTime.dispatchEvent(new window.Event("change", { bubbles: true }));
  await env.flush();
  expect(allowTime.classList.contains("sb-in-invalid")).toBe(false);
  expect(await env.lua("out = allowChanges")).toEqual([
    "2026-05-10",
    `2026-05-10T11:45:00${expectedLocalOffset(2026, 5, 10, 11, 45, 0)}`,
  ]);
});

test("a date-time is kind datetime with or without allowDate, and allowsDate tells them apart", async () => {
  const kinds = await env.lua(`
    local k = widgets.inputSchema.kindOf
    out = {
      dt = k(schema.dateTime()),
      dtNullable = k(schema.nullable(schema.dateTime())),
      dtOrDate = k(schema.dateTime { allowDate = true }),
      dtOrDateNullable = k(schema.nullable(schema.dateTime { allowDate = true })),
      dtOrDateInlineNull = k({
        anyOf = {
          { type = "string", format = "date" },
          { type = "string", format = "date-time" },
          { type = "null" },
        },
      }),
      allows = {
        widgets.inputSchema.allowsDate(schema.date()),
        widgets.inputSchema.allowsDate(schema.dateTime()),
        widgets.inputSchema.allowsDate(schema.nullable(schema.dateTime())),
        widgets.inputSchema.allowsDate(schema.dateTime { allowDate = true }),
        widgets.inputSchema.allowsDate(schema.nullable(schema.dateTime { allowDate = true })),
        widgets.inputSchema.allowsDate(schema.string()),
      },
    }
  `);

  expect(kinds).toEqual({
    dt: "datetime",
    dtNullable: "datetime",
    dtOrDate: "datetime",
    dtOrDateNullable: "datetime",
    dtOrDateInlineNull: "datetime",
    allows: [true, false, false, true, true, false],
  });

  // schemaInput with schema.dateTime() -> allowDate = false + preserves description
  const strictNode = (await env.luaRaw(`
    strictSchemaChanges = {}
    out = widgets.schemaInput(
      schema.dateTime { description = "Exact timestamp" },
      {
        value = "2026-05-10",
        onChange = function(v) table.insert(strictSchemaChanges, v) end,
      }
    )
  `)) as HTMLElement;
  expect(strictNode.classList.contains("sb-in-datetime-field")).toBe(true);
  expect(strictNode.title).toBe("Exact timestamp");
  const strictDate = strictNode.querySelector(
    "input.sb-in-date",
  ) as HTMLInputElement;
  const strictTime = strictNode.querySelector(
    "input.sb-in-time",
  ) as HTMLInputElement;
  strictDate.value = "2026-05-11";
  strictDate.dispatchEvent(new window.Event("change", { bubbles: true }));
  await env.flush();
  expect(strictTime.classList.contains("sb-in-invalid")).toBe(true);
  expect(await env.lua("out = #strictSchemaChanges")).toBe(0);

  // schemaInput with nullable allowDate=true -> allowDate = true
  const flexNode = (await env.luaRaw(`
    flexSchemaChanges = {}
    out = widgets.schemaInput(
      schema.nullable(schema.dateTime { allowDate = true, description = "Event start" }),
      {
        onChange = function(v) table.insert(flexSchemaChanges, v) end,
      }
    )
  `)) as HTMLElement;
  expect(flexNode.classList.contains("sb-in-datetime-field")).toBe(true);
  expect(flexNode.title).toBe("Event start");
  const flexPicker = flexNode.querySelector(
    "input.sb-in-date-picker",
  ) as HTMLInputElement;
  flexPicker.value = "2026-08-20";
  flexPicker.dispatchEvent(new window.Event("change", { bubbles: true }));
  await env.flush();
  expect(await env.lua("out = flexSchemaChanges")).toEqual(["2026-08-20"]);
});
