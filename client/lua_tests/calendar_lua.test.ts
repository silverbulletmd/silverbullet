// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { setupTableEnv, type TableEnv } from "./table_lua_test_util.ts";

let env: TableEnv;
const mounted: HTMLElement[] = [];

function widgetHtml(widget: any): HTMLElement {
  return widget.rawGet("html") as HTMLElement;
}

function mountWidget(widget: any): HTMLElement {
  const el = widgetHtml(widget);
  document.body.appendChild(el);
  mounted.push(el);
  return el;
}

async function waitForConnected(): Promise<void> {
  await new Promise((r) => setTimeout(r, 35));
}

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

async function setStandardSchemas() {
  const schemas = await env.lua(`
    out = {
      issue = {
        type = "object",
        properties = {
          due = schema.date(),
          status = schema.enum {
            { value = "open", color = "#3b82f6", tone = "info", icon = "circle" },
            { value = "in-progress", color = "#f59e0b", tone = "warning", icon = "clock" },
            { value = "done", color = "#10b981", tone = "success", icon = "check" },
          },
          assignee = schema.identities(),
        },
      },
      event = {
        type = "object",
        properties = {
          start = schema.dateTime { allowDate = true, title = "Start" },
          ["end"] = schema.dateTime { allowDate = true, title = "End" },
          allDay = schema.boolean(),
          location = schema.string(),
        },
      },
      strictEvent = {
        type = "object",
        required = { "start" },
        properties = {
          start = schema.dateTime { title = "Start" },
          ["end"] = schema.dateTime { title = "End" },
        },
      },
      invoice = {
        type = "object",
        properties = {
          issued = { type = "string", format = "date", title = "Issued" },
          due = { type = "string", format = "date", title = "Due" },
          amount = schema.number(),
        },
      },
      person = {
        type = "object",
        properties = {
          email = schema.string(),
        },
      },
      page = {
        type = "object",
        properties = {
          created = { type = "string", readOnly = true },
          lastModified = { type = "string", readOnly = true },
        },
      },
    }
  `);
  env.setSchema("issue", schemas.issue);
  env.setSchema("event", schemas.event);
  env.setSchema("strictEvent", schemas.strictEvent);
  env.setSchema("invoice", schemas.invoice);
  env.setSchema("person", schemas.person);
  env.setSchema("page", schemas.page);
}

beforeAll(async () => {
  env = await setupTableEnv();
});

beforeEach(() => {
  env.reset();
});

afterEach(() => {
  while (mounted.length > 0) {
    mounted.pop()!.remove();
  }
  delete (globalThis as Record<string, unknown>).__onAddCalls;
  delete (globalThis as Record<string, unknown>).__getOnAddCalls;
});

test("option validation errors report clear messages for tag, views, view, fullWidth, initialDate, weekStart, hours, undatedLimit, title, and missing date attribute", async () => {
  await setStandardSchemas();

  const cases: { code: string; match: string | RegExp }[] = [
    {
      code: `widgets.calendar({}, { tag = "nonexistent" })`,
      match: /the tag nonexistent has no schema/,
    },
    {
      code: `widgets.calendar({ { ref = "A", due = "2026-12-01" } }, { views = {} })`,
      match: /views must be/,
    },
    {
      code: `widgets.calendar({ { ref = "A", due = "2026-12-01" } }, { views = { "agenda" } })`,
      match: /views must be/,
    },
    {
      code: `widgets.calendar({ { ref = "A", due = "2026-12-01" } }, { view = "agenda" })`,
      match: /view must be "month", "week", or "day"/,
    },
    {
      code: `widgets.calendar({ { ref = "A", due = "2026-12-01" } }, { views = { "week" }, view = "month" })`,
      match: /view must be one of the configured views/,
    },
    {
      code: `widgets.calendar({ { ref = "A", due = "2026-12-01" } }, { fullWidth = "yes" })`,
      match: /fullWidth must be true or false/,
    },
    {
      code: `widgets.calendar({ { ref = "A", due = "2026-12-01" } }, { initialDate = "2026-02-30" })`,
      match: /initialDate must be/,
    },
    {
      code: `widgets.calendar({ { ref = "A", due = "2026-12-01" } }, { weekStart = 2 })`,
      match: /weekStart must be/,
    },
    {
      code: `widgets.calendar({ { ref = "A", due = "2026-12-01" } }, { hours = { 18, 8 } })`,
      match: /hours must be/,
    },
    {
      code: `widgets.calendar({ { ref = "A", due = "2026-12-01" } }, { hours = { -1, 10 } })`,
      match: /hours must be/,
    },
    {
      code: `widgets.calendar({ { ref = "A", due = "2026-12-01" } }, { hours = { 8.5, 18 } })`,
      match: /hours must be/,
    },
    {
      code: `widgets.calendar({ { ref = "A", due = "2026-12-01" } }, { undatedLimit = 0 })`,
      match: /undatedLimit/,
    },
    {
      code: `widgets.calendar({ { ref = "A", start = "2026-12-01" } }, { tag = "event", title = { type = "bogus" } })`,
      match: /unknown column type bogus/,
    },
    {
      code: `widgets.calendar({ { ref = "A", start = "2026-12-01" } }, { tag = "event", title = { attribute = "location", sortable = true } })`,
      match: /sortable is not supported/,
    },
    {
      code: `widgets.calendar({ { ref = "A", due = "2026-12-01" } }, { start = 42 })`,
      match: /start must be an attribute name/,
    },
    {
      code: `widgets.calendar({ { ref = "A", due = "2026-12-01" } }, { endDate = { value = "x" } })`,
      match: /endDate.value must be a function/,
    },
    {
      code: `widgets.calendar({ { ref = "A", due = "2026-12-01" } }, { allDay = 1 })`,
      match: /allDay must be/,
    },
    {
      code: `widgets.calendar({ { ref = "Plain", tag = "page", name = "Plain", lastModified = "2026-12-01T10:00:00" } })`,
      match: /pass start = "lastModified"/,
    },
  ];

  for (const c of cases) {
    const w = await env.luaRaw(`out = ${c.code}`);
    const errEl = widgetHtml(w);
    expect(errEl.classList.contains("sb-data-error")).toBe(true);
    expect(errEl.textContent).toMatch(c.match);
  }
});

test("zero-config #issue calendar auto-picks due + status colorBy, renders Month pills, and auto-collapses Week hourly grid", async () => {
  await setStandardSchemas();

  const w = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Issues/ISS-1",
        tag = "page",
        tags = { "issue" },
        name = "Issues/ISS-1",
        displayName = "Fix parser",
        due = "2026-12-08",
        status = "open",
        assignee = { "@nora" },
      },
      {
        ref = "Issues/ISS-2",
        tag = "page",
        tags = { "issue" },
        name = "Issues/ISS-2",
        displayName = "Ship release",
        due = "2026-12-10",
        status = "done",
        assignee = { "@sam" },
      },
    }, { initialDate = "2026-12-08" })
  `);
  const root = mountWidget(w);

  expect(root.querySelector(".sb-cal-period")?.textContent).toBe(
    "December 2026",
  );
  const pills = Array.from(
    root.querySelectorAll(".sb-cal-pill"),
  ) as HTMLElement[];
  expect(pills).toHaveLength(2);
  expect(pills[0].textContent).toContain("Fix parser");
  expect(pills[0].classList.contains("sb-data-tone-info")).toBe(true);
  expect(pills[0].style.getPropertyValue("--sb-cal-event-color")).toBe(
    "#3b82f6",
  );
  expect(pills[1].textContent).toContain("Ship release");
  expect(pills[1].classList.contains("sb-data-tone-success")).toBe(true);

  // Switch to Week view: date-only schema auto-collapses hourly grid
  const weekBtn = Array.from(root.querySelectorAll(".sb-cal-view-btn")).find(
    (b) => b.textContent === "Week",
  ) as HTMLElement;
  weekBtn.click();
  await env.flush();

  expect(root.querySelector(".sb-cal-week-compact")).not.toBeNull();
  expect(root.querySelector(".sb-cal-time-grid")).toBeNull();
  expect(root.querySelectorAll(".sb-cal-hour-slot")).toHaveLength(0);
  expect(root.querySelectorAll(".sb-cal-pill")).toHaveLength(2);
});

test("zero-config mixed index.pages() plots all schema-dated entries, badges multi-date #invoice, keeps only unscheduled #issue in Undated, and skips #person/plain", async () => {
  await setStandardSchemas();

  const w = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Events/Workshop",
        tag = "page",
        tags = { "event" },
        name = "Events/Workshop",
        displayName = "Design Workshop",
        start = "2026-12-03",
      },
      {
        ref = "Issues/ISS-10",
        tag = "page",
        tags = { "issue" },
        name = "Issues/ISS-10",
        displayName = "Audit logs",
        due = "2026-12-04",
        status = "in-progress",
      },
      {
        ref = "Issues/ISS-11",
        tag = "page",
        tags = { "issue" },
        name = "Issues/ISS-11",
        displayName = "Backlog triage",
        status = "open",
      },
      {
        ref = "Invoices/INV-7",
        tag = "page",
        tags = { "invoice" },
        name = "Invoices/INV-7",
        displayName = "INV-7",
        issued = "2026-12-02",
        due = "2026-12-16",
        amount = 900,
      },
      {
        ref = "Notes/Scratch",
        tag = "page",
        tags = {},
        name = "Notes/Scratch",
      },
      {
        ref = "People/Priya",
        tag = "page",
        tags = { "person" },
        name = "People/Priya",
        email = "priya@example.com",
      },
    }, { initialDate = "2026-12-05" })
  `);
  const root = mountWidget(w);

  const pills = Array.from(
    root.querySelectorAll(".sb-cal-pill"),
  ) as HTMLElement[];
  expect(pills).toHaveLength(4);

  const invoicePills = pills.filter((p) => p.textContent?.includes("INV-7"));
  expect(invoicePills).toHaveLength(2);
  const badges = invoicePills
    .map((p) => p.querySelector(".sb-cal-pill-attr")?.textContent)
    .sort();
  expect(badges).toEqual(["Due", "Issued"]);

  const eventPill = pills.find((p) =>
    p.textContent?.includes("Design Workshop"),
  )!;
  expect(eventPill.querySelector(".sb-cal-pill-attr")).toBeNull();

  // Only the unscheduled #issue appears in Undated (1)
  const undatedBtn = root.querySelector(".sb-cal-undated-btn") as HTMLElement;
  expect(undatedBtn).not.toBeNull();
  expect(undatedBtn.textContent).toBe("Undated (1)");

  undatedBtn.click();
  await env.flush();
  const undatedPills = Array.from(
    root.querySelectorAll(".sb-cal-undated-pill"),
  ) as HTMLElement[];
  expect(undatedPills).toHaveLength(1);
  expect(undatedPills[0].textContent).toContain("Backlog triage");
});

test("Board-style card interactions: direct click/Enter/middle navigation, Shift+F10 and grip context menu", async () => {
  await setStandardSchemas();

  const w = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Events/Standup",
        tag = "page",
        tags = { "event" },
        name = "Events/Standup",
        displayName = "Daily Standup",
        start = "2026-12-09",
        location = "Room 2",
      },
    }, {
      initialDate = "2026-12-09",
      actions = {
        { label = "Notify @leo", run = function() end },
      },
    })
  `);
  const root = mountWidget(w);
  const pill = root.querySelector(".sb-cal-pill") as HTMLElement;
  expect(pill).not.toBeNull();
  expect(pill.classList.contains("sb-cal-card")).toBe(true);
  expect(root.querySelector(".sb-cal-event-dot")).toBeNull();
  expect(
    pill
      .querySelector(".sb-data-card-menu .sb-in-more")
      ?.getAttribute("data-grip"),
  ).toBe("true");
  const titleLink = pill.querySelector("a.wiki-link") as HTMLElement;
  expect(titleLink).not.toBeNull();
  expect(titleLink.getAttribute("data-ref")).toBe("Events/Standup");
  expect(titleLink.getAttribute("draggable")).toBe("false");

  // Plain click on card chrome navigates directly
  pill.click();
  await env.flush();
  expect(env.navigations).toEqual(["Events/Standup"]);

  // Middle-click mousedown and auxclick preventDefault synchronously and navigate
  const midDown = new MouseEvent("mousedown", {
    bubbles: true,
    cancelable: true,
    button: 1,
  });
  pill.dispatchEvent(midDown);
  expect(midDown.defaultPrevented).toBe(true);

  const midAux = new MouseEvent("auxclick", {
    bubbles: true,
    cancelable: true,
    button: 1,
  });
  pill.dispatchEvent(midAux);
  expect(midAux.defaultPrevented).toBe(true);
  await env.flush();
  expect(env.navigations).toEqual(["Events/Standup", "Events/Standup"]);

  // Enter on focused card navigates directly
  pill.focus();
  pill.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    }),
  );
  await env.flush();
  expect(env.navigations).toEqual([
    "Events/Standup",
    "Events/Standup",
    "Events/Standup",
  ]);

  // Shift+F10 opens card context menu with actions, Move +1 day/+1 week, Unschedule
  pill.focus();
  pill.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "F10",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  await env.flush();
  const menuItems = Array.from(pill.querySelectorAll('[role="menuitem"]')).map(
    (el) => el.textContent,
  );
  expect(menuItems).toContain("Notify @leo");
  expect(menuItems).toContain("Move +1 day");
  expect(menuItems).toContain("Move +1 week");
  expect(menuItems).toContain("Unschedule");
});

test("onAdd passes YYYY-MM-DD on Month day + (even for strict dateTime), passes RFC 3339 1h span on Week hour slot, and hides when readOnly or mode=ro", async () => {
  await setStandardSchemas();

  await env.lua(`
    local calls = {}
    js.window.__onAddCalls = function(s, e)
      calls[#calls + 1] = { s = s, e = e }
    end
    js.window.__getOnAddCalls = function() return calls end
  `);

  const wMonth = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Events/Strict1",
        tag = "page",
        tags = { "strictEvent" },
        name = "Events/Strict1",
        start = "${localRfc3339(2026, 12, 2, 9, 0)}",
      },
    }, {
      tag = "strictEvent",
      initialDate = "2026-12-02",
      onAdd = function(s, e)
        js.window.__onAddCalls(s, e)
      end,
    })
  `);
  const monthRoot = mountWidget(wMonth);
  const dayCell = monthRoot.querySelector(
    '.sb-cal-day[data-date="2026-12-15"]',
  ) as HTMLElement;
  const dayAddBtn = dayCell.querySelector(".sb-cal-day-add") as HTMLElement;
  expect(dayAddBtn).not.toBeNull();
  dayAddBtn.click();
  await env.flush();

  expect(await env.lua("out = js.window.__getOnAddCalls()")).toEqual([
    { s: "2026-12-15" },
  ]);

  // Week empty hour slot calls onAdd(startRfc3339, endRfc3339)
  const wWeek = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Events/Strict1",
        tag = "page",
        tags = { "strictEvent" },
        name = "Events/Strict1",
        start = "${localRfc3339(2026, 12, 2, 9, 0)}",
      },
    }, {
      tag = "strictEvent",
      view = "week",
      initialDate = "2026-12-02",
      onAdd = function(s, e)
        js.window.__onAddCalls(s, e)
      end,
    })
  `);
  const weekRoot = mountWidget(wWeek);
  const slot10 = weekRoot.querySelector(
    '.sb-cal-hour-slot[data-day="2026-12-03"][data-hour="10"]',
  ) as HTMLElement;
  expect(slot10).not.toBeNull();
  slot10.click();
  await env.flush();

  expect(await env.lua("out = js.window.__getOnAddCalls()")).toEqual([
    { s: "2026-12-15" },
    {
      s: localRfc3339(2026, 12, 3, 10, 0),
      e: localRfc3339(2026, 12, 3, 11, 0),
    },
  ]);

  // Hidden when readOnly = true
  const wRo = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Events/Strict1",
        tag = "page",
        tags = { "strictEvent" },
        start = "${localRfc3339(2026, 12, 2, 9, 0)}",
      },
    }, {
      tag = "strictEvent",
      readOnly = true,
      initialDate = "2026-12-02",
      onAdd = function() end,
    })
  `);
  expect(widgetHtml(wRo).querySelector(".sb-cal-day-add")).toBeNull();

  // Hidden when system.getMode() == "ro"
  env.setMode("ro");
  const wSysRo = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Events/Strict1",
        tag = "page",
        tags = { "strictEvent" },
        start = "${localRfc3339(2026, 12, 2, 9, 0)}",
      },
    }, {
      tag = "strictEvent",
      view = "week",
      initialDate = "2026-12-02",
      onAdd = function() end,
    })
  `);
  expect(widgetHtml(wSysRo).querySelector(".sb-cal-day-add")).toBeNull();
  expect(
    widgetHtml(wSysRo).querySelector('.sb-cal-hour-slot[role="button"]'),
  ).toBeNull();
});

test("lazy and capped Undated tray builds zero pill DOM while collapsed and paginates with undatedLimit", async () => {
  await setStandardSchemas();

  const w = await env.luaRaw(`
    local items = {}
    for i = 1, 5 do
      items[i] = {
        ref = "Issues/U-" .. i,
        tag = "page",
        tags = { "issue" },
        name = "Issues/U-" .. i,
        displayName = "Undated " .. i,
      }
    end
    out = widgets.calendar(items, {
      tag = "issue",
      initialDate = "2026-12-01",
      undatedLimit = 3,
    })
  `);
  const root = mountWidget(w);

  const toggle = root.querySelector(".sb-cal-undated-btn") as HTMLElement;
  expect(toggle.textContent).toBe("Undated (5)");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  // Zero pill DOM built while collapsed
  expect(root.querySelectorAll(".sb-cal-undated-pill")).toHaveLength(0);

  // Expand
  toggle.click();
  await env.flush();
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(root.querySelectorAll(".sb-cal-undated-pill")).toHaveLength(3);
  const moreBtn = root.querySelector(".sb-cal-undated-more") as HTMLElement;
  expect(moreBtn).not.toBeNull();
  expect(moreBtn.textContent).toBe("Show 2 more");

  // Click Show 2 more
  moreBtn.click();
  await env.flush();
  expect(root.querySelectorAll(".sb-cal-undated-pill")).toHaveLength(5);
  expect(root.querySelector(".sb-cal-undated-more")).toBeNull();
});

test("empty behavior: shows empty message without onAdd, renders empty grid with onAdd", async () => {
  await setStandardSchemas();

  const wEmpty = await env.luaRaw(`
    out = widgets.calendar({}, {
      tag = "event",
      empty = "No upcoming events",
    })
  `);
  const emptyEl = widgetHtml(wEmpty);
  expect(emptyEl.classList.contains("sb-data-empty")).toBe(true);
  expect(emptyEl.textContent).toBe("No upcoming events");

  const wGrid = await env.luaRaw(`
    out = widgets.calendar({}, {
      tag = "event",
      initialDate = "2026-12-01",
      empty = "No upcoming events",
      onAdd = function() end,
    })
  `);
  const gridEl = widgetHtml(wGrid);
  expect(gridEl.querySelector(".sb-data-empty")).toBeNull();
  expect(gridEl.querySelector(".sb-cal-month")).not.toBeNull();
  expect(gridEl.querySelectorAll(".sb-cal-day-add").length).toBeGreaterThan(0);

  // Empty timed tag in Week view with onAdd keeps hourly grid
  const wWeekGrid = await env.luaRaw(`
    out = widgets.calendar({}, {
      tag = "strictEvent",
      view = "week",
      initialDate = "2026-12-01",
      onAdd = function() end,
    })
  `);
  expect(
    widgetHtml(wWeekGrid).querySelector(".sb-cal-time-grid"),
  ).not.toBeNull();
});

test("stateKey persists active view across reload and preserves anchorDate and undatedOpen across live re-render", async () => {
  await setStandardSchemas();

  const renderCall = `
    widgets.calendar({
      {
        ref = "Events/Reopen",
        tag = "page",
        tags = { "event" },
        name = "Events/Reopen",
        displayName = "Planning Sync",
        start = "2026-12-10",
        location = "Lab A",
      },
      {
        ref = "Events/Backlog",
        tag = "page",
        tags = { "event" },
        name = "Events/Backlog",
        displayName = "Unscheduled Event",
      },
    }, {
      tag = "event",
      stateKey = "team-cal",
      initialDate = "2026-12-10",
      editable = true,
    })
  `;

  const w1 = await env.luaRaw(
    `out = ${renderCall.replace("editable = true,", "")}`,
  );
  const root1 = mountWidget(w1);

  // Switch view to Week, advance 1 week, open Undated tray
  const weekBtn = Array.from(root1.querySelectorAll(".sb-cal-view-btn")).find(
    (b) => b.textContent === "Week",
  ) as HTMLElement;
  weekBtn.click();
  await env.flush();

  const nextBtn = root1.querySelector(".sb-cal-next") as HTMLElement;
  nextBtn.click();
  await env.flush();
  const periodAfterStep =
    root1.querySelector(".sb-cal-period")?.textContent ?? "";
  expect(periodAfterStep).not.toBe("Dec 7 – 13, 2026");

  // Step back to Dec 7 - 13, then Dec 3, then back to Dec 7 - 13, and open Undated tray
  (root1.querySelector(".sb-cal-prev") as HTMLElement).click();
  await env.flush();
  const prevBtn = root1.querySelector(".sb-cal-prev") as HTMLElement;
  prevBtn.click();
  await env.flush();
  const movedPeriod = root1.querySelector(".sb-cal-period")?.textContent;
  expect(movedPeriod).toBe("Nov 30 – Dec 6, 2026");

  (root1.querySelector(".sb-cal-next") as HTMLElement).click();
  await env.flush();
  (root1.querySelector(".sb-cal-undated-btn") as HTMLElement).click();
  await env.flush();

  // Simulate live re-render (unmount old, mount new)
  root1.remove();
  const w2 = await env.luaRaw(
    `out = ${renderCall.replace("editable = true,", "")}`,
  );
  const root2 = mountWidget(w2);
  await waitForConnected();
  await env.flush();

  // Active view, anchorDate, and undatedOpen all survived
  expect(
    root2.querySelector(".sb-cal-view-btn.sb-cal-view-active")?.textContent,
  ).toBe("Week");
  expect(root2.querySelector(".sb-cal-period")?.textContent).toBe(
    "Dec 7 – 13, 2026",
  );
  expect(
    root2.querySelector(".sb-cal-undated-btn")?.getAttribute("aria-expanded"),
  ).toBe("true");
  expect(root2.querySelectorAll(".sb-cal-undated-pill")).toHaveLength(1);

  // Now simulate full reload: session state resets, persisted `view` survives via clientStore
  root2.remove();
  env.reload();
  const w3 = await env.luaRaw(
    `out = ${renderCall.replace("editable = true,", "")}`,
  );
  const root3 = mountWidget(w3);
  await waitForConnected();

  expect(
    root3.querySelector(".sb-cal-view-btn.sb-cal-view-active")?.textContent,
  ).toBe("Week");
  expect(
    root3.querySelector(".sb-cal-undated-btn")?.getAttribute("aria-expanded"),
  ).toBe("false");
});

test("Month view renders all multi-day spanning bars and all single-day cards directly", async () => {
  await setStandardSchemas();

  const w = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Events/Multi",
        tag = "page",
        tags = { "event" },
        displayName = "Conference",
        start = "2026-12-08",
        ["end"] = "2026-12-10",
      },
      { ref = "Events/S1", tag = "page", tags = { "event" }, displayName = "S1", start = "2026-12-08" },
      { ref = "Events/S2", tag = "page", tags = { "event" }, displayName = "S2", start = "2026-12-08" },
      { ref = "Events/S3", tag = "page", tags = { "event" }, displayName = "S3", start = "2026-12-08" },
    }, { tag = "event", initialDate = "2026-12-08" })
  `);
  const root = mountWidget(w);

  const spanBars = Array.from(
    root.querySelectorAll(".sb-cal-span-bar"),
  ) as HTMLElement[];
  expect(spanBars).toHaveLength(1);
  expect(spanBars[0].textContent).toContain("Conference");

  const dec8 = root.querySelector(
    '.sb-cal-day[data-date="2026-12-08"]',
  ) as HTMLElement;
  expect(dec8.querySelectorAll(".sb-cal-pill")).toHaveLength(3);
});

test("Week timed grid expands hours and lays out overlapping events side-by-side", async () => {
  await setStandardSchemas();

  const wWeek = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Events/Early",
        tag = "page",
        tags = { "event" },
        displayName = "Early Breakfast",
        start = "${localRfc3339(2026, 12, 2, 6, 30)}",
        ["end"] = "${localRfc3339(2026, 12, 2, 7, 30)}",
      },
      {
        ref = "Events/OverlapA",
        tag = "page",
        tags = { "event" },
        displayName = "Overlap A",
        start = "${localRfc3339(2026, 12, 2, 10, 0)}",
        ["end"] = "${localRfc3339(2026, 12, 2, 11, 0)}",
      },
      {
        ref = "Events/OverlapB",
        tag = "page",
        tags = { "event" },
        displayName = "Overlap B",
        start = "${localRfc3339(2026, 12, 2, 10, 30)}",
        ["end"] = "${localRfc3339(2026, 12, 2, 11, 30)}",
      },
    }, { tag = "event", view = "week", initialDate = "2026-12-02" })
  `);
  const weekRoot = mountWidget(wWeek);

  expect(
    weekRoot.querySelector('.sb-cal-hour-slot[data-hour="6"]'),
  ).not.toBeNull();
  const blocks = Array.from(
    weekRoot.querySelectorAll(".sb-cal-time-block"),
  ) as HTMLElement[];
  expect(blocks).toHaveLength(3);
  const overlapA = blocks.find((b) => b.textContent?.includes("Overlap A"))!;
  const overlapB = blocks.find((b) => b.textContent?.includes("Overlap B"))!;
  expect(overlapA.style.width).toBe("50%");
  expect(overlapA.style.left).toBe("0%");
  expect(overlapB.style.width).toBe("50%");
  expect(overlapB.style.left).toBe("50%");
});

test("views option configures enabled views & switcher visibility, and fullWidth toggles .sb-breakout-full", async () => {
  await setStandardSchemas();

  // Single view { "month" } hides switcher and renders month
  const wMonthOnly = await env.luaRaw(`
    out = widgets.calendar({
      { ref = "Events/M1", tag = "page", tags = { "event" }, displayName = "M1", start = "2026-12-08" },
    }, { tag = "event", views = { "month" }, initialDate = "2026-12-08" })
  `);
  const monthOnlyRoot = mountWidget(wMonthOnly);
  expect(monthOnlyRoot.querySelector(".sb-cal-view-switch")).toBeNull();
  expect(monthOnlyRoot.querySelector(".sb-cal-month")).not.toBeNull();
  expect(monthOnlyRoot.classList.contains("sb-breakout-full")).toBe(false);

  // Single view { "week" } defaults active view to week and hides switcher
  const wWeekOnly = await env.luaRaw(`
    out = widgets.calendar({
      { ref = "Events/W1", tag = "page", tags = { "event" }, displayName = "W1", start = "2026-12-08" },
    }, { tag = "event", views = { "week" }, initialDate = "2026-12-08" })
  `);
  const weekOnlyRoot = mountWidget(wWeekOnly);
  expect(weekOnlyRoot.querySelector(".sb-cal-view-switch")).toBeNull();
  expect(weekOnlyRoot.querySelector(".sb-cal-week")).not.toBeNull();

  // Ordered views { "week", "month" } renders switcher in that order & starts in Week
  const wOrdered = await env.luaRaw(`
    out = widgets.calendar({
      { ref = "Events/O1", tag = "page", tags = { "event" }, displayName = "O1", start = "2026-12-08" },
    }, { tag = "event", views = { "week", "month" }, fullWidth = true, initialDate = "2026-12-08" })
  `);
  const orderedRoot = mountWidget(wOrdered);
  expect(orderedRoot.classList.contains("sb-breakout-full")).toBe(true);
  const switchLabels = Array.from(
    orderedRoot.querySelectorAll(".sb-cal-view-btn"),
  ).map((el) => el.textContent);
  expect(switchLabels).toEqual(["Week", "Month"]);
  expect(orderedRoot.querySelector(".sb-cal-week")).not.toBeNull();

  // Switching to Month works cleanly
  (orderedRoot.querySelectorAll(".sb-cal-view-btn")[1] as HTMLElement).click();
  await env.flush();
  expect(orderedRoot.querySelector(".sb-cal-month")).not.toBeNull();
});

test("title, colorBy variants, weekStart=0, and Today button", async () => {
  await setStandardSchemas();

  const wSun = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Issues/C1",
        tag = "page",
        tags = { "issue" },
        name = "Issues/C1",
        displayName = "Alpha",
        due = "2026-12-08",
        status = "open",
        summary = "Custom Title",
      },
    }, {
      tag = "issue",
      initialDate = "2026-12-08",
      weekStart = 0,
      title = "summary",
      colorBy = function(o) return "#ef4444" end,
    })
  `);
  const sunRoot = mountWidget(wSun);
  const weekdays = Array.from(sunRoot.querySelectorAll(".sb-cal-weekday")).map(
    (el) => el.textContent,
  );
  expect(weekdays).toEqual(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]);

  const pill = sunRoot.querySelector(".sb-cal-pill") as HTMLElement;
  expect(pill.textContent).toContain("Custom Title");
  expect(pill.classList.contains("sb-cal-card-colored")).toBe(true);
  expect(pill.style.getPropertyValue("--sb-cal-event-color")).toBe("#ef4444");

  // Today button jumps period back to current month
  (sunRoot.querySelector(".sb-cal-prev") as HTMLElement).click();
  await env.flush();
  expect(sunRoot.querySelector(".sb-cal-period")?.textContent).toBe(
    "November 2026",
  );
  (sunRoot.querySelector(".sb-cal-today-btn") as HTMLElement).click();
  await env.flush();
  const now = new Date();
  const monthNames = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ];
  expect(sunRoot.querySelector(".sb-cal-period")?.textContent).toBe(
    `${monthNames[now.getMonth()]} ${now.getFullYear()}`,
  );

  // colorBy = false disables schema enum colors and colored card accent class
  const wNoColor = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Issues/C2",
        tag = "page",
        tags = { "issue" },
        displayName = "Plain Color",
        due = "2026-12-08",
        status = "open",
      },
    }, { tag = "issue", initialDate = "2026-12-08", colorBy = false })
  `);
  const noColorPill = widgetHtml(wNoColor).querySelector(
    ".sb-cal-pill",
  ) as HTMLElement;
  expect(noColorPill.classList.contains("sb-cal-card-colored")).toBe(false);
  expect(noColorPill.classList.contains("sb-data-tone-info")).toBe(false);
  expect(noColorPill.style.getPropertyValue("--sb-cal-event-color")).toBe("");
});

test("post-save card Move +1 day performs single refresh and Unschedule removes card cleanly", async () => {
  await setStandardSchemas();

  // Spy on calendarKit.views.renderMonth to verify single refreshAll() per move
  const renderCount = await env.lua(`
    local origRenderMonth = calendarKit.views.renderMonth
    local count = 0
    calendarKit.views.renderMonth = function(...)
      count = count + 1
      return origRenderMonth(...)
    end
    js.window.__getRenderCount = function() return count end
    js.window.__resetRenderCount = function() count = 0 end
    js.window.__restoreRenderMonth = function() calendarKit.views.renderMonth = origRenderMonth end
    out = true
  `);
  expect(renderCount).toBe(true);

  try {
    const w = await env.luaRaw(`
      out = widgets.calendar({
        {
          ref = "Events/AnchorTest",
          tag = "page",
          tags = { "event" },
          name = "Events/AnchorTest",
          displayName = "Anchor Sync",
          start = "2026-12-08",
          location = "Room 1",
        },
      }, {
        tag = "event",
        initialDate = "2026-12-08",
      })
    `);
    const root = mountWidget(w);
    await waitForConnected();
    await env.lua("js.window.__resetRenderCount()");

    const pillBefore = root.querySelector(".sb-cal-pill") as HTMLElement;
    (
      pillBefore.querySelector(".sb-data-card-menu .sb-in-more") as HTMLElement
    ).click();
    await env.flush();

    const moveBtn = Array.from(
      pillBefore.querySelectorAll('[role="menuitem"]'),
    ).find((el) => el.textContent === "Move +1 day") as HTMLElement;
    moveBtn.click();
    await env.flush();

    expect(await env.lua("out = js.window.__getRenderCount()")).toBe(1);
    expect(pillBefore.isConnected).toBe(false);
    const dec9Pill = root.querySelector(
      '.sb-cal-day[data-date="2026-12-09"] .sb-cal-pill',
    ) as HTMLElement;
    expect(dec9Pill).not.toBeNull();

    await env.lua("js.window.__resetRenderCount()");
    (dec9Pill.querySelector(".sb-in-more") as HTMLElement).click();
    await env.flush();
    const unschedBtn = Array.from(
      dec9Pill.querySelectorAll('[role="menuitem"]'),
    ).find((el) => el.textContent === "Unschedule") as HTMLElement;
    unschedBtn.click();
    await env.flush();

    expect(await env.lua("out = js.window.__getRenderCount()")).toBe(1);
    expect(
      root.querySelector('.sb-cal-day[data-date="2026-12-09"] .sb-cal-pill'),
    ).toBeNull();
    expect(root.querySelector(".sb-cal-undated-btn")?.textContent).toBe(
      "Undated (1)",
    );
  } finally {
    await env.lua("js.window.__restoreRenderMonth()");
    delete (globalThis as Record<string, unknown>).__getRenderCount;
    delete (globalThis as Record<string, unknown>).__resetRenderCount;
    delete (globalThis as Record<string, unknown>).__restoreRenderMonth;
  }
});

test("Week time-block omits .sb-cal-resize-handle when endSchema forbids datetime", async () => {
  await setStandardSchemas();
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

  const wMixed = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Events/Mixed",
        tag = "page",
        tags = { "mixedEvent" },
        displayName = "Mixed End Date",
        start = "${localRfc3339(2026, 12, 2, 9, 0)}",
        ["end"] = "2026-12-02",
      },
    }, { tag = "mixedEvent", view = "week", initialDate = "2026-12-02" })
  `);
  const mixedRoot = mountWidget(wMixed);
  const block = mixedRoot.querySelector(".sb-cal-time-block");
  expect(block).not.toBeNull();
  expect(
    block!.querySelector(".sb-cal-resize-handle.sb-cal-resize-handle-top"),
  ).not.toBeNull();
  expect(
    block!.querySelector(
      ".sb-cal-resize-handle:not(.sb-cal-resize-handle-top)",
    ),
  ).toBeNull();
});

test("color normalization promotes semantic tone tokens and drops invalid CSS colors", async () => {
  await setStandardSchemas();
  const prevCss = (globalThis as Record<string, unknown>).CSS;
  (globalThis as Record<string, unknown>).CSS = {
    supports: (_prop: string, val: string) =>
      val.startsWith("#") || val === "green",
  };
  try {
    const wTone = await env.luaRaw(`
      out = widgets.calendar({
        {
          ref = "Events/ToneBar",
          tag = "page",
          tags = { "event" },
          displayName = "Tone Bar",
          start = "2026-12-01",
          ["end"] = "2026-12-03",
        },
        {
          ref = "Events/CssBar",
          tag = "page",
          tags = { "event" },
          displayName = "CSS Bar",
          start = "2026-12-02T09:00:00+01:00",
        },
        {
          ref = "Events/BogusBar",
          tag = "page",
          tags = { "event" },
          displayName = "Bogus Bar",
          start = "2026-12-02T11:00:00+01:00",
        },
      }, {
        tag = "event",
        initialDate = "2026-12-02",
        colorBy = function(o)
          if o.ref == "Events/ToneBar" then return { color = "success" } end
          if o.ref == "Events/CssBar" then return "#1f7a43" end
          return "not-a-color"
        end,
      })
    `);
    const root = mountWidget(wTone);
    const byKey = (key: string) =>
      [...root.querySelectorAll<HTMLElement>("[data-entry-key]")].find(
        (el) => el.getAttribute("data-entry-key") === key,
      ) ?? null;

    const toneEl = byKey("Events/ToneBar\nstart");
    expect(toneEl).not.toBeNull();
    expect(toneEl!.classList.contains("sb-data-tone-success")).toBe(true);
    expect(toneEl!.style.getPropertyValue("--sb-cal-event-color")).toBe("");

    const cssEl = byKey("Events/CssBar\nstart");
    expect(cssEl).not.toBeNull();
    expect(cssEl!.style.getPropertyValue("--sb-cal-event-color")).toBe(
      "#1f7a43",
    );

    const bogusEl = byKey("Events/BogusBar\nstart");
    expect(bogusEl).not.toBeNull();
    expect(bogusEl!.style.getPropertyValue("--sb-cal-event-color")).toBe("");
    expect(
      [...bogusEl!.classList].some((c) => c.startsWith("sb-data-tone-")),
    ).toBe(false);
  } finally {
    if (prevCss === undefined) {
      delete (globalThis as Record<string, unknown>).CSS;
    } else {
      (globalThis as Record<string, unknown>).CSS = prevCss;
    }
  }
});

test("horizontal resize handles render only when event type has start and end attributes (omitting continued/readOnly edges)", async () => {
  await setStandardSchemas();

  // Cross-week span renders end handle on week 1 (continuesAfter) = absent, start handle on week 2 (continuesBefore) = absent
  const wSpan = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Events/CrossWeek",
        tag = "page",
        tags = { "event" },
        displayName = "Cross Week",
        start = "2026-12-05",
        ["end"] = "2026-12-08",
      },
      {
        ref = "Events/SingleDay",
        tag = "page",
        tags = { "event" },
        displayName = "Single Day",
        start = "2026-12-10",
      },
    }, { tag = "event", initialDate = "2026-12-08" })
  `);
  const spanRoot = mountWidget(wSpan);
  const bars = Array.from(
    spanRoot.querySelectorAll<HTMLElement>(".sb-cal-span-bar"),
  );
  expect(bars).toHaveLength(2);
  expect(bars[0].querySelector(".sb-cal-hresize-start")).not.toBeNull();
  expect(bars[0].querySelector(".sb-cal-hresize-end")).toBeNull();
  expect(bars[1].querySelector(".sb-cal-hresize-start")).toBeNull();
  expect(bars[1].querySelector(".sb-cal-hresize-end")).not.toBeNull();

  const singlePill = spanRoot.querySelector(".sb-cal-pill") as HTMLElement;
  expect(singlePill.querySelector(".sb-cal-hresize-start")).not.toBeNull();
  expect(singlePill.querySelector(".sb-cal-hresize-end")).not.toBeNull();

  // Single-date #issue (no end attribute) renders zero horizontal resize handles
  const wIssue = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Issues/OneDate",
        tag = "page",
        tags = { "issue" },
        displayName = "Fix bug",
        due = "2026-12-10",
      },
    }, { tag = "issue", initialDate = "2026-12-10" })
  `);
  expect(
    mountWidget(wIssue).querySelectorAll(".sb-cal-hresize-handle"),
  ).toHaveLength(0);

  // readOnly hides all resize handles
  const wRo = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Events/RoSpan",
        tag = "page",
        tags = { "event" },
        displayName = "RO",
        start = "2026-12-10",
        ["end"] = "2026-12-12",
      },
    }, { tag = "event", initialDate = "2026-12-10", readOnly = true })
  `);
  expect(
    mountWidget(wRo).querySelectorAll(".sb-cal-hresize-handle"),
  ).toHaveLength(0);
});

test("default page titles show the last path segment with full-path tooltip, and string-returning title functions render clickable links", async () => {
  await setStandardSchemas();

  const wDefault = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Events/2026/Planning",
        tag = "page",
        tags = { "event" },
        name = "Events/2026/Planning",
        start = "2026-12-09",
      },
      {
        ref = "Events/DisplayNamed",
        tag = "page",
        tags = { "event" },
        name = "Events/DisplayNamed",
        displayName = "Named Event",
        start = "2026-12-10",
      },
    }, { tag = "event", initialDate = "2026-12-09" })
  `);
  const defaultRoot = mountWidget(wDefault);
  const links = Array.from(
    defaultRoot.querySelectorAll<HTMLAnchorElement>(".sb-cal-pill a.wiki-link"),
  );
  const planLink = links.find(
    (a) => a.getAttribute("data-ref") === "Events/2026/Planning",
  )!;
  expect(planLink.textContent).toBe("Planning");
  expect(planLink.getAttribute("title")).toBe("Events/2026/Planning");

  const namedLink = links.find(
    (a) => a.getAttribute("data-ref") === "Events/DisplayNamed",
  )!;
  expect(namedLink.textContent).toBe("Named Event");
  expect(namedLink.getAttribute("title")).toBe("Events/DisplayNamed");

  // Explicit title = "name" preserves the full path
  const wFullName = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Events/2026/Planning",
        tag = "page",
        tags = { "event" },
        name = "Events/2026/Planning",
        start = "2026-12-09",
      },
    }, { tag = "event", initialDate = "2026-12-09", title = "name" })
  `);
  const fullLink = mountWidget(wFullName).querySelector(
    ".sb-cal-pill a.wiki-link",
  ) as HTMLAnchorElement;
  expect(fullLink.textContent).toBe("Events/2026/Planning");
  expect(fullLink.getAttribute("data-ref")).toBe("Events/2026/Planning");

  // title = function(o) returning a plain string wraps it in a clickable wiki-link
  const wCustomFn = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Events/2026/Planning",
        tag = "page",
        tags = { "event" },
        name = "Events/2026/Planning",
        start = "2026-12-09",
      },
    }, {
      tag = "event",
      initialDate = "2026-12-09",
      title = function(o) return "Custom: " .. (o.name:match("[^/]+$") or o.name) end,
    })
  `);
  const customRoot = mountWidget(wCustomFn);
  const customLink = customRoot.querySelector(
    ".sb-cal-pill a.wiki-link",
  ) as HTMLAnchorElement;
  expect(customLink).not.toBeNull();
  expect(customLink.textContent).toBe("Custom: Planning");
  expect(customLink.getAttribute("data-ref")).toBe("Events/2026/Planning");

  // Month timed pills omit inline time text and expose the time range via title tooltip
  const wTimedMonth = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Events/Kickoff",
        tag = "page",
        tags = { "event" },
        name = "Events/Kickoff",
        start = "${localRfc3339(2026, 12, 9, 9, 30)}",
        ["end"] = "${localRfc3339(2026, 12, 9, 11, 30)}",
      },
    }, { tag = "event", initialDate = "2026-12-09" })
  `);
  const timedPill = mountWidget(wTimedMonth).querySelector(
    ".sb-cal-pill",
  ) as HTMLElement;
  expect(timedPill).not.toBeNull();
  expect(timedPill.querySelector(".sb-cal-pill-time")).toBeNull();
  expect(timedPill.getAttribute("title")).toBe("09:30–11:30 · Kickoff");
});

test("Day view renders 1 day column (timed or compact) and steps by 1 day", async () => {
  await setStandardSchemas();

  const wDay = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Events/Kickoff",
        tag = "page",
        tags = { "event" },
        name = "Events/Kickoff",
        start = "${localRfc3339(2026, 12, 2, 9, 30)}",
        ["end"] = "${localRfc3339(2026, 12, 2, 11, 0)}",
      },
      {
        ref = "Events/NextDay",
        tag = "page",
        tags = { "event" },
        name = "Events/NextDay",
        start = "${localRfc3339(2026, 12, 3, 14, 0)}",
        ["end"] = "${localRfc3339(2026, 12, 3, 15, 0)}",
      },
    }, { tag = "event", view = "day", initialDate = "2026-12-02" })
  `);
  const root = mountWidget(wDay);
  const switchLabels = Array.from(
    root.querySelectorAll(".sb-cal-view-btn"),
  ).map((el) => el.textContent);
  expect(switchLabels).toEqual(["Month", "Week", "Day"]);
  expect(root.querySelector(".sb-cal-week.sb-cal-day-view")).not.toBeNull();
  expect(root.querySelectorAll(".sb-cal-week-col")).toHaveLength(1);
  expect(root.querySelector(".sb-cal-period")?.textContent).toBe(
    "Wed, Dec 2, 2026",
  );
  expect(
    Array.from(
      root.querySelectorAll(".sb-cal-time-block .sb-cal-pill-title"),
    ).map((el) => el.textContent),
  ).toEqual(["Kickoff"]);
  const kickoffBlock = root.querySelector(".sb-cal-time-block") as HTMLElement;
  expect(kickoffBlock.querySelector(".sb-cal-block-time")).toBeNull();
  expect(kickoffBlock.getAttribute("title")).toBe("09:30–11:00 · Kickoff");

  // Next advances by exactly 1 day
  (root.querySelector(".sb-cal-next") as HTMLElement).click();
  await env.flush();
  expect(root.querySelector(".sb-cal-period")?.textContent).toBe(
    "Thu, Dec 3, 2026",
  );
  const periodPicker = root.querySelector(
    ".sb-cal-period-picker",
  ) as HTMLInputElement;
  expect(periodPicker).not.toBeNull();
  expect(periodPicker.value).toBe("2026-12-03");
  expect(
    Array.from(
      root.querySelectorAll(".sb-cal-time-block .sb-cal-pill-title"),
    ).map((el) => el.textContent),
  ).toEqual(["NextDay"]);

  // Picking a date from the period header date picker jumps directly to that date
  periodPicker.value = "2026-12-02";
  periodPicker.dispatchEvent(new window.Event("change", { bubbles: true }));
  await env.flush();
  expect(root.querySelector(".sb-cal-period")?.textContent).toBe(
    "Wed, Dec 2, 2026",
  );
  expect(
    Array.from(
      root.querySelectorAll(".sb-cal-time-block .sb-cal-pill-title"),
    ).map((el) => el.textContent),
  ).toEqual(["Kickoff"]);

  // Single-view views = { "day" } hides switcher and renders date-only compact 1-col Day view
  const wDayOnly = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Issues/Fix",
        tag = "page",
        tags = { "issue" },
        name = "Issues/Fix",
        due = "2026-12-02",
      },
    }, { tag = "issue", views = { "day" }, initialDate = "2026-12-02" })
  `);
  const dayOnlyRoot = mountWidget(wDayOnly);
  expect(dayOnlyRoot.querySelector(".sb-cal-view-switch")).toBeNull();
  expect(
    dayOnlyRoot.querySelector(
      ".sb-cal-week.sb-cal-week-compact.sb-cal-day-view",
    ),
  ).not.toBeNull();
  expect(dayOnlyRoot.querySelectorAll(".sb-cal-week-col-compact")).toHaveLength(
    1,
  );
});
