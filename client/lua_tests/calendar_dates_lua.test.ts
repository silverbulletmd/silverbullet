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

function localRfc3339(
  y: number,
  m: number,
  d: number,
  hour: number,
  min: number,
  sec = 0,
): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${String(y).padStart(4, "0")}-${pad(m)}-${pad(d)}T${pad(hour)}:${pad(min)}:${pad(sec)}${expectedLocalOffset(y, m, d, hour, min, sec)}`;
}

async function setCalendarSchemas() {
  await env.lua(`
    eventSchema = {
      type = "object",
      properties = {
        start = schema.dateTime { allowDate = true, title = "Start" },
        ["end"] = schema.dateTime { allowDate = true, title = "End" },
        allDay = schema.boolean(),
        location = schema.string(),
      },
    }
    issueSchema = {
      type = "object",
      properties = {
        due = schema.date(),
        status = schema.enum { "open", "done" },
      },
    }
    invoiceSchema = {
      type = "object",
      properties = {
        issued = { type = "string", format = "date", title = "Issued" },
        due = { type = "string", format = "date", title = "Due" },
        amount = schema.number(),
      },
    }
    personSchema = {
      type = "object",
      properties = {
        email = schema.string(),
      },
    }
    pageSchema = {
      type = "object",
      properties = {
        created = { type = "string", readOnly = true },
        lastModified = { type = "string", readOnly = true },
      },
    }
    out = {
      event = eventSchema,
      issue = issueSchema,
      invoice = invoiceSchema,
      person = personSchema,
      page = pageSchema,
    }
  `);
  const schemas = await env.lua("out = out");
  env.setSchema("event", schemas.event);
  env.setSchema("issue", schemas.issue);
  env.setSchema("invoice", schemas.invoice);
  env.setSchema("person", schemas.person);
  env.setSchema("page", schemas.page);
}

test("schema auto-discovery across mixed index.pages() collapses pairs, splits multi-date tags, tracks undated, and skips untyped/dateless tags", async () => {
  await setCalendarSchemas();

  const res = await env.lua(`
    local items = {
      {
        ref = "Events/Offsite",
        tag = "page",
        tags = { "event" },
        start = "2026-12-08",
        ["end"] = "2026-12-10",
      },
      {
        ref = "Issues/ISS-1",
        tag = "page",
        tags = { "issue" },
        due = "2026-12-05",
      },
      {
        ref = "Issues/ISS-2",
        tag = "page",
        tags = { "issue" },
      },
      {
        ref = "Issues/ISS-bad",
        tag = "page",
        tags = { "issue" },
        due = "not-a-date",
      },
      {
        ref = "Invoices/INV-1",
        tag = "page",
        tags = { "invoice" },
        issued = "2026-12-01",
        due = "2026-12-15",
      },
      {
        ref = "Invoices/INV-partial",
        tag = "page",
        tags = { "invoice" },
        issued = "2026-12-03",
      },
      {
        ref = "Invoices/INV-empty",
        tag = "page",
        tags = { "invoice" },
      },
      {
        ref = "People/Nora",
        tag = "page",
        tags = { "person" },
        email = "nora@example.com",
      },
      {
        ref = "Notes/Plain",
        tag = "page",
        tags = {},
      },
    }
    local r = calendarKit.dates.resolveEntries(items, "page", {}, nil)
    local entries = {}
    for i, e in ipairs(r.entries) do
      entries[i] = {
        entryKey = e.entryKey,
        itemKey = e.itemKey,
        itemTag = e.itemTag,
        startAttr = e.startAttr,
        endAttr = e.endAttr,
        startDay = e.startDay,
        endDay = e.endDay,
        isAllDay = e.isAllDay,
        multiDay = e.multiDay,
        showAttrBadge = e.showAttrBadge,
        attrLabel = e.attrLabel,
        startEditable = e.startEditable,
        endEditable = e.endEditable,
      }
    end
    local undated = {}
    for i, u in ipairs(r.undated) do
      undated[i] = {
        itemKey = u.itemKey,
        itemTag = u.itemTag,
        startAttr = u.startAttr,
        startEditable = u.startEditable,
        invalidRaw = u.invalidRaw,
      }
    end
    out = {
      entries = entries,
      undated = undated,
    }
  `);

  // 1 event + 1 scheduled issue + 2 invoice entries (INV-1) + 1 partial invoice = 5 entries
  expect(res.entries).toHaveLength(5);

  const byKey = new Map<string, any>();
  for (const e of res.entries) {
    byKey.set(`${e.itemKey}:${e.startAttr}`, e);
  }

  expect(byKey.get("Events/Offsite:start")).toMatchObject({
    itemTag: "event",
    startAttr: "start",
    endAttr: "end",
    startDay: "2026-12-08",
    endDay: "2026-12-10",
    isAllDay: true,
    multiDay: true,
    showAttrBadge: false,
    startEditable: true,
    endEditable: true,
  });

  expect(byKey.get("Issues/ISS-1:due")).toMatchObject({
    itemTag: "issue",
    startAttr: "due",
    startDay: "2026-12-05",
    endDay: "2026-12-05",
    isAllDay: true,
    multiDay: false,
    showAttrBadge: false,
    startEditable: true,
  });

  const invIssued = byKey.get("Invoices/INV-1:issued");
  const invDue = byKey.get("Invoices/INV-1:due");
  expect(invIssued).toMatchObject({
    itemTag: "invoice",
    startAttr: "issued",
    startDay: "2026-12-01",
    showAttrBadge: true,
    attrLabel: "Issued",
  });
  expect(invDue).toMatchObject({
    itemTag: "invoice",
    startAttr: "due",
    startDay: "2026-12-15",
    showAttrBadge: true,
    attrLabel: "Due",
  });
  expect(invIssued.entryKey).not.toBe(invDue.entryKey);

  // Partial invoice has only 1 entry and does NOT appear in undated
  expect(byKey.get("Invoices/INV-partial:issued")).toBeDefined();

  // Undated: ISS-2, ISS-bad, INV-empty (NOT Nora, NOT Plain, NOT INV-partial)
  expect(res.undated).toEqual([
    {
      itemKey: "Issues/ISS-2",
      itemTag: "issue",
      startAttr: "due",
      startEditable: true,
    },
    {
      itemKey: "Issues/ISS-bad",
      itemTag: "issue",
      startAttr: "due",
      startEditable: true,
      invalidRaw: "not-a-date",
    },
    {
      itemKey: "Invoices/INV-empty",
      itemTag: "invoice",
      startAttr: "due",
      startEditable: true,
    },
  ]);
});

test("untyped fallback discovers start/date/due when zero items have schema date properties, and returns hint error when nothing matches", async () => {
  const fallback = await env.lua(`
    local tasks = {
      { ref = "tasks#1", tag = "task", tags = { "task" }, text = "Pay rent", due = "2026-12-05" },
      { ref = "tasks#2", tag = "task", tags = { "task" }, text = "Undated task" },
    }
    local r = calendarKit.dates.resolveEntries(tasks, "task", {}, nil)
    out = {
      count = #r.entries,
      first = r.entries[1] and {
        itemKey = r.entries[1].itemKey,
        startAttr = r.entries[1].startAttr,
        startDay = r.entries[1].startDay,
        startEditable = r.entries[1].startEditable,
      },
      undatedCount = #r.undated,
    }
  `);
  expect(fallback).toEqual({
    count: 1,
    first: {
      itemKey: "tasks#1",
      startAttr: "due",
      startDay: "2026-12-05",
      startEditable: false,
    },
    undatedCount: 0,
  });

  const hint = await env.lua(`
    local pages = {
      { ref = "NoteA", tag = "page", lastModified = "2026-12-02T10:00:00Z" },
      { ref = "NoteB", tag = "page", lastModified = "2026-12-03T11:00:00Z" },
    }
    local r, err = calendarKit.dates.resolveEntries(pages, nil, {}, nil)
    out = { err = err, resolved = r ~= nil }
  `);
  expect(hint.resolved).toBe(false);
  expect(hint.err).toContain("lastModified");
  expect(hint.err).toContain("start");
});

test("explicit start supports string, candidate list, and function(obj)", async () => {
  await setCalendarSchemas();

  // String attribute: lastModified (read-only)
  const strRes = await env.lua(`
    local items = {
      { ref = "PageA", tag = "page", lastModified = "2026-12-02T14:30:00Z" },
      { ref = "PageB", tag = "page" },
    }
    local r = calendarKit.dates.resolveEntries(items, "page", { start = "lastModified" }, nil)
    out = {
      allDateOnly = r.allDateOnly,
      entry = r.entries[1] and {
        startAttr = r.entries[1].startAttr,
        startEditable = r.entries[1].startEditable,
        isAllDay = r.entries[1].isAllDay,
      },
      undatedAttr = r.undated[1] and r.undated[1].startAttr,
      undatedEditable = r.undated[1] and r.undated[1].startEditable,
    }
  `);
  expect(strRes).toEqual({
    allDateOnly: false,
    entry: {
      startAttr: "lastModified",
      startEditable: false,
      isAllDay: false,
    },
    undatedAttr: "lastModified",
    undatedEditable: false,
  });

  // Candidate list: picks first non-empty attribute per item
  const candRes = await env.lua(`
    local items = {
      { ref = "Events/E1", tag = "page", tags = { "event" }, start = "2026-12-02", ["end"] = "2026-12-03" },
      { ref = "Issues/I1", tag = "page", tags = { "issue" }, due = "2026-12-04" },
      { ref = "Issues/I2", tag = "page", tags = { "issue" } },
    }
    local r = calendarKit.dates.resolveEntries(items, nil, { start = { "start", "due", "date" } }, nil)
    out = {
      entries = {
        { itemKey = r.entries[1].itemKey, startAttr = r.entries[1].startAttr, endAttr = r.entries[1].endAttr, startEditable = r.entries[1].startEditable },
        { itemKey = r.entries[2].itemKey, startAttr = r.entries[2].startAttr, startEditable = r.entries[2].startEditable },
      },
      undated = {
        itemKey = r.undated[1].itemKey,
        startAttr = r.undated[1].startAttr,
        startEditable = r.undated[1].startEditable,
      },
    }
  `);
  expect(candRes).toEqual({
    entries: [
      {
        itemKey: "Events/E1",
        startAttr: "start",
        endAttr: "end",
        startEditable: true,
      },
      { itemKey: "Issues/I1", startAttr: "due", startEditable: true },
    ],
    undated: {
      itemKey: "Issues/I2",
      startAttr: "due",
      startEditable: true,
    },
  });

  // Function start (read-only)
  const fnRes = await env.lua(`
    local items = {
      { ref = "Custom/1", custom = "2026-12-09" },
    }
    local r = calendarKit.dates.resolveEntries(items, nil, {
      start = function(o) return o.custom end,
    }, nil)
    out = {
      startDay = r.entries[1].startDay,
      startAttr = r.entries[1].startAttr,
      startEditable = r.entries[1].startEditable,
      isAllDay = r.entries[1].isAllDay,
    }
  `);
  expect(fnRes).toEqual({
    startDay: "2026-12-09",
    startEditable: false,
    isAllDay: true,
  });
});

test("span rules: all-day inclusive, timed exclusive 00:00, missing endDate 60m default, cross-midnight, and >=24h all-day strip", async () => {
  await setCalendarSchemas();

  const res = await env.lua(`
    local items = {
      -- 1. All-day inclusive Dec 8..10 = 3 days
      { ref = "allday3", tag = "event", start = "2026-12-08", ["end"] = "2026-12-10" },
      -- 2. Timed exclusive 00:00 end does not bleed onto Dec 3
      { ref = "midnight_end", tag = "event", start = "${localRfc3339(2026, 12, 2, 22, 0)}", ["end"] = "${localRfc3339(2026, 12, 3, 0, 0)}" },
      -- 3. Timed without endDate defaults to 60 min visual block
      { ref = "no_end", tag = "event", start = "${localRfc3339(2026, 12, 4, 9, 30)}" },
      -- 4. Cross-midnight 22:00 -> 01:00
      { ref = "cross_midnight", tag = "event", start = "${localRfc3339(2026, 12, 5, 22, 0)}", ["end"] = "${localRfc3339(2026, 12, 6, 1, 0)}" },
      -- 5. >= 24h timed event goes to all-day strip
      { ref = "long24h", tag = "event", start = "${localRfc3339(2026, 12, 11, 9, 0)}", ["end"] = "${localRfc3339(2026, 12, 12, 9, 0)}" },
    }
    local r = calendarKit.dates.resolveEntries(items, "event", {}, nil)
    local byId = {}
    for _, e in ipairs(r.entries) do
      byId[e.itemKey] = {
        startDay = e.startDay,
        endDay = e.endDay,
        startMin = e.startMin,
        endMin = e.endMin,
        isAllDay = e.isAllDay,
        multiDay = e.multiDay,
      }
    end
    -- Week segments for cross-midnight on Dec 5 and Dec 6
    local dec5 = calendarKit.grid.layoutDayTimed(r.entries, "2026-12-05")
    local dec6 = calendarKit.grid.layoutDayTimed(r.entries, "2026-12-06")
    -- >=24h timed event excluded from timed grid on Dec 11
    local dec11 = calendarKit.grid.layoutDayTimed(r.entries, "2026-12-11")
    -- Month/Week tracks include both cross-midnight and >=24h
    local wk = calendarKit.grid.weekGrid("2026-12-02", 1)
    local packed = calendarKit.grid.packWeekSpans(r.entries, wk.days)
    out = {
      byId = byId,
      dec5Segs = #dec5.segments,
      dec5First = dec5.segments[1] and {
        id = dec5.segments[1].entry.itemKey,
        startMin = dec5.segments[1].startMin,
        endMin = dec5.segments[1].endMin,
        clippedStart = dec5.segments[1].clippedStart,
        clippedEnd = dec5.segments[1].clippedEnd,
      },
      dec6First = dec6.segments[1] and {
        id = dec6.segments[1].entry.itemKey,
        startMin = dec6.segments[1].startMin,
        endMin = dec6.segments[1].endMin,
        clippedStart = dec6.segments[1].clippedStart,
        clippedEnd = dec6.segments[1].clippedEnd,
      },
      dec11Segs = #dec11.segments,
      packedTracksCount = #packed.tracks,
      crossTrack = packed.tracks[1] and packed.tracks[1][1] and {
        id = packed.tracks[1][1].entry.itemKey,
        startCol = packed.tracks[1][1].startCol,
        span = packed.tracks[1][1].span,
      },
    }
  `);

  expect(res.byId.allday3).toMatchObject({
    startDay: "2026-12-08",
    endDay: "2026-12-10",
    isAllDay: true,
    multiDay: true,
  });
  expect(res.byId.midnight_end).toMatchObject({
    startDay: "2026-12-02",
    endDay: "2026-12-02",
    startMin: 22 * 60,
    endMin: 24 * 60,
    isAllDay: false,
    multiDay: false,
  });
  expect(res.byId.no_end).toMatchObject({
    startDay: "2026-12-04",
    endDay: "2026-12-04",
    startMin: 9 * 60 + 30,
    endMin: 10 * 60 + 30,
    isAllDay: false,
    multiDay: false,
  });
  expect(res.byId.cross_midnight).toMatchObject({
    startDay: "2026-12-05",
    endDay: "2026-12-06",
    startMin: 22 * 60,
    endMin: 60,
    isAllDay: false,
    multiDay: true,
  });
  expect(res.byId.long24h).toMatchObject({
    startDay: "2026-12-11",
    endDay: "2026-12-12",
    isAllDay: true,
    multiDay: true,
  });

  expect(res.dec5First).toEqual({
    id: "cross_midnight",
    startMin: 22 * 60,
    endMin: 24 * 60,
    clippedStart: false,
    clippedEnd: true,
  });
  expect(res.dec6First).toEqual({
    id: "cross_midnight",
    startMin: 0,
    endMin: 60,
    clippedStart: true,
    clippedEnd: false,
  });
  expect(res.dec11Segs).toBe(0);
  expect(res.packedTracksCount).toBe(1);
  expect(res.crossTrack).toEqual({
    id: "cross_midnight",
    startCol: 6, // Dec 5 is Saturday -> col 6 in Mon-start week (Nov 30..Dec 6)
    span: 2,
  });
});

test("mixed-offset chronological sorting orders 14:30+01:00 before 10:00-05:00", async () => {
  await setCalendarSchemas();

  const order = await env.lua(`
    local items = {
      { ref = "ny", tag = "event", start = "2026-12-02T10:00:00-05:00" },
      { ref = "ams", tag = "event", start = "2026-12-02T14:30:00+01:00" },
    }
    local r = calendarKit.dates.resolveEntries(items, "event", {}, nil)
    local wk = calendarKit.grid.weekGrid("2026-12-02", 1)
    local packed = calendarKit.grid.packWeekSpans(r.entries, wk.days)
    local single = packed.singleByDay[r.entries[1].startDay]
    out = {
      resolved = { r.entries[1].itemKey, r.entries[2].itemKey },
      singleDay = single and { single[1].itemKey, single[2].itemKey },
    }
  `);

  expect(order.resolved).toEqual(["ams", "ny"]);
  expect(order.singleDay).toEqual(["ams", "ny"]);
});

test("monthGrid and weekGrid compute grids, labels, and weekStart=0/1", async () => {
  const grids = await env.lua(`
    local mMon = calendarKit.grid.monthGrid("2026-12-10", 1)
    local mSun = calendarKit.grid.monthGrid("2026-12-10", 0)
    local wMon = calendarKit.grid.weekGrid("2026-12-02", 1)
    local wSun = calendarKit.grid.weekGrid("2026-12-02", 0)
    local wDefault = calendarKit.grid.weekGrid(nil, 1)
    out = {
      mMon = {
        year = mMon.year,
        month = mMon.month,
        label = mMon.label,
        weekCount = #mMon.weeks,
        firstDay = mMon.weeks[1].days[1],
        dec1 = mMon.weeks[1].days[2],
        lastDay = mMon.weeks[#mMon.weeks].days[7],
      },
      mSunFirst = mSun.weeks[1].days[1],
      wMon = {
        startYmd = wMon.startYmd,
        endYmd = wMon.endYmd,
        label = wMon.label,
        firstWeekday = wMon.days[1].weekday,
        lastWeekday = wMon.days[7].weekday,
      },
      wSun = {
        startYmd = wSun.startYmd,
        endYmd = wSun.endYmd,
        firstWeekday = wSun.days[1].weekday,
      },
      wDefault = {
        startYmd = wDefault.startYmd,
        endYmd = wDefault.endYmd,
        dayCount = #wDefault.days,
      },
    }
  `);

  expect(grids.mMon.year).toBe(2026);
  expect(grids.mMon.month).toBe(12);
  expect(grids.mMon.label).toBe("December 2026");
  expect(grids.mMon.weekCount).toBe(5);
  expect(grids.mMon.firstDay).toEqual({
    ymd: "2026-11-30",
    day: 30,
    inMonth: false,
  });
  expect(grids.mMon.dec1).toEqual({
    ymd: "2026-12-01",
    day: 1,
    inMonth: true,
  });
  expect(grids.mMon.lastDay).toEqual({
    ymd: "2027-01-03",
    day: 3,
    inMonth: false,
  });

  // Dec 1 2026 is Tuesday -> Sunday-start grid begins Nov 29
  expect(grids.mSunFirst).toEqual({
    ymd: "2026-11-29",
    day: 29,
    inMonth: false,
  });

  expect(grids.wMon).toEqual({
    startYmd: "2026-11-30",
    endYmd: "2026-12-06",
    label: "Nov 30 – Dec 6, 2026",
    firstWeekday: "Mon",
    lastWeekday: "Sun",
  });
  expect(grids.wSun).toEqual({
    startYmd: "2026-11-29",
    endYmd: "2026-12-05",
    firstWeekday: "Sun",
  });
  expect(grids.wDefault.dayCount).toBe(7);
  expect(grids.wDefault.startYmd).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(grids.wDefault.endYmd).toMatch(/^\d{4}-\d{2}-\d{2}$/);
});

test("packWeekSpans packs non-overlapping multi-day spans into shared tracks and marks week-boundary continuations", async () => {
  await setCalendarSchemas();

  const packed = await env.lua(`
    local items = {
      -- Spans across previous and next week boundaries (Nov 28 .. Dec 8)
      { ref = "long", tag = "event", start = "2026-11-28", ["end"] = "2026-12-08" },
      -- Mon-Tue Dec 1..2 -> Nov 30..Dec 6 col 2..3
      { ref = "early", tag = "event", start = "2026-12-01", ["end"] = "2026-12-02" },
      -- Thu-Sat Dec 3..5 -> Nov 30..Dec 6 col 4..6 (fits on same track as early!)
      { ref = "late", tag = "event", start = "2026-12-03", ["end"] = "2026-12-05" },
      -- Single day Dec 2
      { ref = "single", tag = "event", start = "2026-12-02" },
    }
    local r = calendarKit.dates.resolveEntries(items, "event", {}, nil)
    local wk = calendarKit.grid.weekGrid("2026-12-02", 1)
    local p = calendarKit.grid.packWeekSpans(r.entries, wk.days)
    local tracks = {}
    for ti, tr in ipairs(p.tracks) do
      tracks[ti] = {}
      for si, seg in ipairs(tr) do
        tracks[ti][si] = {
          id = seg.entry.itemKey,
          startCol = seg.startCol,
          span = seg.span,
          continuesBefore = seg.continuesBefore,
          continuesAfter = seg.continuesAfter,
        }
      end
    end
    out = {
      tracks = tracks,
      dec2Single = p.singleByDay["2026-12-02"] and p.singleByDay["2026-12-02"][1].itemKey,
    }
  `);

  expect(packed.tracks).toHaveLength(2);
  expect(packed.tracks[0]).toEqual([
    {
      id: "long",
      startCol: 1,
      span: 7,
      continuesBefore: true,
      continuesAfter: true,
    },
  ]);
  expect(packed.tracks[1]).toEqual([
    {
      id: "early",
      startCol: 2,
      span: 2,
      continuesBefore: false,
      continuesAfter: false,
    },
    {
      id: "late",
      startCol: 4,
      span: 3,
      continuesBefore: false,
      continuesAfter: false,
    },
  ]);
  expect(packed.dec2Single).toBe("single");
});

test("layoutDayTimed clusters 2-way and 3-way overlapping timed events and expands hour window", async () => {
  await setCalendarSchemas();

  const layout = await env.lua(`
    local items = {
      -- Early solo event at 06:30-07:30 -> expands minHour to 6
      { ref = "early", tag = "event", start = "${localRfc3339(2026, 12, 2, 6, 30)}", ["end"] = "${localRfc3339(2026, 12, 2, 7, 30)}" },
      -- 2-way overlap: 09:00-10:00 and 09:30-10:30
      { ref = "twoA", tag = "event", start = "${localRfc3339(2026, 12, 2, 9, 0)}", ["end"] = "${localRfc3339(2026, 12, 2, 10, 0)}" },
      { ref = "twoB", tag = "event", start = "${localRfc3339(2026, 12, 2, 9, 30)}", ["end"] = "${localRfc3339(2026, 12, 2, 10, 30)}" },
      -- 3-way overlap: 14:00-16:00, 14:30-15:30, 15:00-19:15 (expands maxHour to 20)
      { ref = "triA", tag = "event", start = "${localRfc3339(2026, 12, 2, 14, 0)}", ["end"] = "${localRfc3339(2026, 12, 2, 16, 0)}" },
      { ref = "triB", tag = "event", start = "${localRfc3339(2026, 12, 2, 14, 30)}", ["end"] = "${localRfc3339(2026, 12, 2, 15, 30)}" },
      { ref = "triC", tag = "event", start = "${localRfc3339(2026, 12, 2, 15, 0)}", ["end"] = "${localRfc3339(2026, 12, 2, 19, 15)}" },
    }
    local r = calendarKit.dates.resolveEntries(items, "event", {}, nil)
    local l = calendarKit.grid.layoutDayTimed(r.entries, "2026-12-02")
    local segs = {}
    for i, s in ipairs(l.segments) do
      segs[i] = {
        id = s.entry.itemKey,
        col = s.col,
        colCount = s.colCount,
        startMin = s.startMin,
        endMin = s.endMin,
      }
    end
    out = { segs = segs, minHour = l.minHour, maxHour = l.maxHour }
  `);

  expect(layout.minHour).toBe(6);
  expect(layout.maxHour).toBe(20);
  expect(layout.segs).toEqual([
    { id: "early", col: 1, colCount: 1, startMin: 390, endMin: 450 },
    { id: "twoA", col: 1, colCount: 2, startMin: 540, endMin: 600 },
    { id: "twoB", col: 2, colCount: 2, startMin: 570, endMin: 630 },
    { id: "triA", col: 1, colCount: 3, startMin: 840, endMin: 960 },
    { id: "triB", col: 2, colCount: 3, startMin: 870, endMin: 930 },
    { id: "triC", col: 3, colCount: 3, startMin: 900, endMin: 1155 },
  ]);
});

test("write planners: DST-aware Month drop, Week all-day drop/rejection, Week slot drop, Undated drop, and >=30m resize", async () => {
  await setCalendarSchemas();
  await env.lua(`
    strictDtSchema = {
      type = "object",
      properties = {
        start = schema.dateTime(),
        ["end"] = schema.dateTime(),
      },
    }
  `);
  const strictSchema = await env.lua("out = strictDtSchema");
  env.setSchema("strictEvent", strictSchema);

  const winterStart = localRfc3339(2026, 1, 15, 10, 0);
  const winterEnd = localRfc3339(2026, 1, 15, 11, 30);
  const expectedSummerStart = localRfc3339(2026, 7, 15, 10, 0);
  const expectedSummerEnd = localRfc3339(2026, 7, 15, 11, 30);

  const plans = await env.lua(`
    local evItems = {
      -- Timed winter event for DST month drop
      { ref = "winter", tag = "event", start = "${winterStart}", ["end"] = "${winterEnd}" },
      -- All-day multi-day event
      { ref = "allday", tag = "event", start = "2026-12-08", ["end"] = "2026-12-10" },
      -- Timed with allDay boolean option
      { ref = "timed_flag", tag = "event", start = "${localRfc3339(2026, 12, 2, 14, 0)}", ["end"] = "${localRfc3339(2026, 12, 2, 15, 0)}", allDay = true },
      -- Undated event
      { ref = "undated_ev", tag = "event" },
    }
    local evRes = calendarKit.dates.resolveEntries(evItems, "event", { allDay = "allDay" }, nil)
    local byId = {}
    for _, e in ipairs(evRes.entries) do byId[e.itemKey] = e end
    local undatedEv = evRes.undated[1]

    local strictItems = {
      { ref = "strict_timed", tag = "strictEvent", start = "${localRfc3339(2026, 12, 2, 10, 0)}", ["end"] = "${localRfc3339(2026, 12, 2, 11, 0)}" },
      { ref = "strict_undated", tag = "strictEvent" },
    }
    local strictRes = calendarKit.dates.resolveEntries(strictItems, "strictEvent", {}, nil)
    local strictTimed = strictRes.entries[1]
    local strictUndated = strictRes.undated[1]

    local allDayRejectChanges, allDayRejectErr = calendarKit.plans.planWeekAllDayDrop(strictTimed, "2026-12-04")

    -- Note: winter entry has allDayAttr = "allDay" (false), so it's timed -> weekAllDayDrop converts to YYYY-MM-DD
    local timedToAllDay = calendarKit.plans.planWeekAllDayDrop(byId.winter, "2026-12-05")

    out = {
      monthDst = calendarKit.plans.planMonthDrop(byId.winter, "2026-07-15"),
      monthAllDay = calendarKit.plans.planMonthDrop(byId.allday, "2026-12-12"),
      allDayRejectChanges = allDayRejectChanges,
      allDayRejectErr = allDayRejectErr,
      timedToAllDay = timedToAllDay,
      slotTimed = calendarKit.plans.planWeekSlotDrop(byId.winter, "2026-12-03", 9 * 60 + 30),
      slotAllDay = calendarKit.plans.planWeekSlotDrop(byId.allday, "2026-12-03", 14 * 60),
      slotFlagged = calendarKit.plans.planWeekSlotDrop(byId.timed_flag, "2026-12-03", 11 * 60),
      slotUndated = calendarKit.plans.planWeekSlotDrop(undatedEv, "2026-12-03", 16 * 60),
      undatedAllowDate = calendarKit.plans.planUndatedDayDrop(undatedEv, "2026-12-09"),
      undatedStrictDt = calendarKit.plans.planUndatedDayDrop(strictUndated, "2026-12-09"),
      resizeClamp = calendarKit.plans.planResize(byId.winter, 10 * 60 + 10),
      resizeGrow = calendarKit.plans.planResize(byId.winter, 12 * 60 + 30),
      resizeMidnight = calendarKit.plans.planResize(byId.winter, 24 * 60),
    }
  `);

  expect(plans.monthDst).toEqual([
    ["start", expectedSummerStart],
    ["end", expectedSummerEnd],
  ]);
  expect(plans.monthAllDay).toEqual([
    ["start", "2026-12-12"],
    ["end", "2026-12-14"],
  ]);
  expect(plans.allDayRejectChanges).toBeUndefined();
  expect(plans.allDayRejectErr).toBeTruthy();

  expect(plans.timedToAllDay).toEqual([
    ["start", "2026-12-05"],
    ["end", "2026-12-05"],
  ]);

  // Timed slot drop preserves 90-minute duration
  expect(plans.slotTimed).toEqual([
    ["start", localRfc3339(2026, 12, 3, 9, 30)],
    ["end", localRfc3339(2026, 12, 3, 11, 0)],
  ]);
  // All-day slot drop converts to 1h timed event
  expect(plans.slotAllDay).toEqual([
    ["start", localRfc3339(2026, 12, 3, 14, 0)],
    ["end", localRfc3339(2026, 12, 3, 15, 0)],
  ]);
  // Flagged all-day slot drop clears [allDay] attribute
  expect(plans.slotFlagged).toEqual([
    ["start", localRfc3339(2026, 12, 3, 11, 0)],
    ["end", localRfc3339(2026, 12, 3, 12, 0)],
    ["allDay", null],
  ]);
  // Undated slot drop writes start + 1h end
  expect(plans.slotUndated).toEqual([
    ["start", localRfc3339(2026, 12, 3, 16, 0)],
    ["end", localRfc3339(2026, 12, 3, 17, 0)],
  ]);

  expect(plans.undatedAllowDate).toEqual([["start", "2026-12-09"]]);
  expect(plans.undatedStrictDt).toEqual([
    ["start", localRfc3339(2026, 12, 9, 9, 0)],
  ]);

  // Resize clamped to >= 30m from 10:00 -> 10:30
  expect(plans.resizeClamp).toEqual([
    ["end", localRfc3339(2026, 1, 15, 10, 30)],
  ]);
  expect(plans.resizeGrow).toEqual([
    ["end", localRfc3339(2026, 1, 15, 12, 30)],
  ]);
  // Resize to 24:00 emits 00:00:00 on next day
  expect(plans.resizeMidnight).toEqual([
    ["end", localRfc3339(2026, 1, 16, 0, 0)],
  ]);
});

test("allDateOnly respects a schema with allowDate even in readOnly mode, and overlayView/overlay.commit apply planner writes", async () => {
  await setCalendarSchemas();

  const res = await env.lua(`
    local issues = { { ref = "I1", tag = "issue", due = "2026-12-05" } }
    local eventsAllDay = { { ref = "E1", tag = "event", start = "2026-12-05" } }
    local rIssue = calendarKit.dates.resolveEntries(issues, "issue", { readOnly = true }, nil)
    local rEvent = calendarKit.dates.resolveEntries(eventsAllDay, "event", { readOnly = true }, nil)

    local overlay = dataKit.overlay.new()
    local ev = { ref = "E2", tag = "event", start = "${localRfc3339(2026, 12, 2, 14, 0)}", ["end"] = "${localRfc3339(2026, 12, 2, 15, 0)}", allDay = true }
    local rBefore = calendarKit.dates.resolveEntries({ ev }, "event", { allDay = "allDay" }, overlay.view)
    local changes = calendarKit.plans.planWeekSlotDrop(rBefore.entries[1], "2026-12-03", 11 * 60)
    overlay.commit({ { item = ev, changes = changes } }, function() end)
    local rAfter = calendarKit.dates.resolveEntries({ ev }, "event", { allDay = "allDay" }, overlay.view)

    out = {
      issueAllDateOnly = rIssue.allDateOnly,
      eventAllDateOnly = rEvent.allDateOnly,
      eventStartEditable = rEvent.entries[1].startEditable,
      beforeAllDay = rBefore.entries[1].isAllDay,
      afterAllDay = rAfter.entries[1].isAllDay,
      afterStartDay = rAfter.entries[1].startDay,
      afterStartMin = rAfter.entries[1].startMin,
    }
  `);

  expect(res).toEqual({
    issueAllDateOnly: true,
    eventAllDateOnly: false,
    eventStartEditable: false,
    beforeAllDay: true,
    afterAllDay: false,
    afterStartDay: "2026-12-03",
    afterStartMin: 11 * 60,
  });
  expect(env.updatesLog).toEqual([
    {
      target: {
        ref: "E2",
        tag: "event",
        start: localRfc3339(2026, 12, 2, 14, 0),
        end: localRfc3339(2026, 12, 2, 15, 0),
        allDay: true,
      },
      patch: {
        start: localRfc3339(2026, 12, 3, 11, 0),
        end: localRfc3339(2026, 12, 3, 12, 0),
      },
      options: { remove: ["allDay"] },
    },
  ]);
});

test("planWeekAllDayDrop preserves timestamps for >=24h timed entries under allowDate/allDay schemas, and schema auto-discovery supports opts.endDate.value", async () => {
  await setCalendarSchemas();

  const res = await env.lua(`
    local items = {
      {
        ref = "long_ev",
        tag = "event",
        start = "${localRfc3339(2026, 12, 11, 9, 0)}",
        ["end"] = "${localRfc3339(2026, 12, 12, 9, 0)}",
      },
    }
    local r = calendarKit.dates.resolveEntries(items, "event", { allDay = "allDay" }, nil)
    local sameDay = calendarKit.plans.planWeekAllDayDrop(r.entries[1], "2026-12-11")
    local movedDay = calendarKit.plans.planWeekAllDayDrop(r.entries[1], "2026-12-14")

    -- Schema auto-discovery with opts.endDate = { value = fn }
    local issues = {
      {
        ref = "ISS-span",
        tag = "page",
        tags = { "issue" },
        due = "2026-12-05",
      },
    }
    local rEndFn = calendarKit.dates.resolveEntries(issues, nil, {
      endDate = {
        value = function(obj) return date.add(obj.due, { days = 2 }) end,
      },
    }, nil)

    out = {
      sameDayCount = #sameDay,
      movedDay = movedDay,
      endFnEntry = rEndFn.entries[1] and {
        startDay = rEndFn.entries[1].startDay,
        endDay = rEndFn.entries[1].endDay,
        multiDay = rEndFn.entries[1].multiDay,
        endEditable = rEndFn.entries[1].endEditable,
      },
    }
  `);

  expect(res.sameDayCount).toBe(0);
  expect(res.movedDay).toEqual([
    ["start", localRfc3339(2026, 12, 14, 9, 0)],
    ["end", localRfc3339(2026, 12, 15, 9, 0)],
  ]);
  expect(res.endFnEntry).toEqual({
    startDay: "2026-12-05",
    endDay: "2026-12-07",
    multiDay: true,
    endEditable: false,
  });
});

test("planResize returns nil when endSchema forbids datetime, packWeekSpans handles empty weekDays, and planUndatedDayDrop rejects invalid targetDay", async () => {
  await setCalendarSchemas();
  const mixedSchema = await env.lua(`
    out = {
      type = "object",
      properties = {
        start = schema.dateTime { title = "Start" },
        ["end"] = schema.date { title = "End" },
      },
    }
  `);
  env.setSchema("mixedEvent", mixedSchema);

  const res = await env.lua(`
    local mixedItems = {
      {
        ref = "mixed_1",
        tag = "mixedEvent",
        start = "${localRfc3339(2026, 12, 2, 9, 0)}",
        ["end"] = "2026-12-02",
      },
      {
        ref = "mixed_undated",
        tag = "mixedEvent",
      },
    }
    local r = calendarKit.dates.resolveEntries(mixedItems, "mixedEvent", {}, nil)
    local packedEmpty = calendarKit.grid.packWeekSpans(r.entries, {})
    out = {
      resizeMixed = calendarKit.plans.planResize(r.entries[1], 11 * 60),
      packedEmptyTracksCount = #packedEmpty.tracks,
      packedEmptySingleCount = 0,
      invalidDateDrop = calendarKit.plans.planUndatedDayDrop(r.undated[1], "not-a-date"),
    }
    for _ in pairs(packedEmpty.singleByDay) do
      out.packedEmptySingleCount = out.packedEmptySingleCount + 1
    end
  `);

  expect(res.resizeMixed).toBeUndefined();
  expect(res.packedEmptyTracksCount).toBe(0);
  expect(res.packedEmptySingleCount).toBe(0);
  expect(res.invalidDateDrop).toBeUndefined();
});

test("planDaySpanResize and planResizeStart resize multi-day spans and Week start edges with schema guards", async () => {
  await setCalendarSchemas();

  const res = await env.lua(`
    local evOne = {
      ref = "ev_one",
      tag = "event",
      start = "2026-12-08",
    }
    local evSpan = {
      ref = "ev_span",
      tag = "event",
      start = "2026-12-06",
      ["end"] = "2026-12-10",
    }
    local evTimed = {
      ref = "ev_timed",
      tag = "event",
      start = "${localRfc3339(2026, 12, 8, 10, 0)}",
      ["end"] = "${localRfc3339(2026, 12, 10, 11, 30)}",
    }
    local evTimedOpen = {
      ref = "ev_timed_open",
      tag = "event",
      start = "${localRfc3339(2026, 12, 8, 10, 0)}",
    }
    local issueSingle = {
      ref = "iss_single",
      tag = "issue",
      due = "2026-12-08",
    }
    local r = calendarKit.dates.resolveEntries({ evOne, evSpan, evTimed, evTimedOpen, issueSingle }, nil, {}, nil)
    local byRef = {}
    for _, e in ipairs(r.entries) do byRef[e.item.ref] = e end
    local rRo = calendarKit.dates.resolveEntries({ evSpan }, nil, { readOnly = true }, nil)

    out = {
      expandEndOne = calendarKit.plans.planDaySpanResize(byRef.ev_one, "end", "2026-12-10"),
      expandStartOne = calendarKit.plans.planDaySpanResize(byRef.ev_one, "start", "2026-12-06"),
      shrinkEndSpan = calendarKit.plans.planDaySpanResize(byRef.ev_span, "end", "2026-12-08"),
      clampEndBeforeStart = calendarKit.plans.planDaySpanResize(byRef.ev_span, "end", "2026-12-02"),
      shrinkStartSpan = calendarKit.plans.planDaySpanResize(byRef.ev_span, "start", "2026-12-08"),
      clampStartAfterEnd = calendarKit.plans.planDaySpanResize(byRef.ev_span, "start", "2026-12-15"),
      shrinkTimedEndSameDay = calendarKit.plans.planDaySpanResize(byRef.ev_timed, "end", "2026-12-08"),
      expandTimedStart = calendarKit.plans.planDaySpanResize(byRef.ev_timed, "start", "2026-12-05"),
      noEndAttr = calendarKit.plans.planDaySpanResize(byRef.iss_single, "end", "2026-12-10"),
      readOnlySpan = calendarKit.plans.planDaySpanResize(rRo.entries[1], "end", "2026-12-12"),
      pullStartEarlier = calendarKit.plans.planResizeStart(byRef.ev_timed_open, 8 * 60 + 30),
      clampStartWeek = calendarKit.plans.planResizeStart(byRef.ev_timed_open, 14 * 60),
    }
  `);

  expect(res.expandEndOne).toEqual([["end", "2026-12-10"]]);
  expect(res.expandStartOne).toEqual([
    ["start", "2026-12-06"],
    ["end", "2026-12-08"],
  ]);
  expect(res.shrinkEndSpan).toEqual([["end", "2026-12-08"]]);
  expect(res.clampEndBeforeStart).toEqual([["end", "2026-12-06"]]);
  expect(res.shrinkStartSpan).toEqual([["start", "2026-12-08"]]);
  expect(res.clampStartAfterEnd).toEqual([["start", "2026-12-10"]]);
  expect(res.shrinkTimedEndSameDay).toEqual([
    ["end", localRfc3339(2026, 12, 8, 11, 30)],
  ]);
  expect(res.expandTimedStart).toEqual([
    ["start", localRfc3339(2026, 12, 5, 10, 0)],
  ]);
  expect(res.noEndAttr).toEqual({});
  expect(res.readOnlySpan).toEqual({});
  expect(res.pullStartEarlier).toEqual([
    ["start", localRfc3339(2026, 12, 8, 8, 30)],
    ["end", localRfc3339(2026, 12, 8, 11, 0)],
  ]);
  // Clamped to default end (11:00) - 30m = 10:30
  expect(res.clampStartWeek).toEqual([
    ["start", localRfc3339(2026, 12, 8, 10, 30)],
    ["end", localRfc3339(2026, 12, 8, 11, 0)],
  ]);
});

test("formatMinuteRange formats intra-day and midnight-rollover minute ranges", async () => {
  const res = await env.lua(`
    local s1, e1 = calendarKit.grid.formatMinuteRange("2026-12-03", 10 * 60 + 30, 12 * 60)
    local s2, e2 = calendarKit.grid.formatMinuteRange("2026-12-31", 23 * 60 + 30, 24 * 60)
    out = { s1 = s1, e1 = e1, s2 = s2, e2 = e2 }
  `);
  expect(res.s1).toBe(localRfc3339(2026, 12, 3, 10, 30));
  expect(res.e1).toBe(localRfc3339(2026, 12, 3, 12, 0));
  expect(res.s2).toBe(localRfc3339(2026, 12, 31, 23, 30));
  expect(res.e2).toBe(localRfc3339(2027, 1, 1, 0, 0));
});
