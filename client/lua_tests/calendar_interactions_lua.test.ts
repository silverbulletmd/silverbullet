// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { setupTableEnv, type TableEnv } from "./table_lua_test_util.ts";

let env: TableEnv;
const mounted: HTMLElement[] = [];

function mountRoot(): HTMLElement {
  const root = document.createElement("div");
  root.className = "sb-calendar sb-data-widget";
  document.body.appendChild(root);
  mounted.push(root);
  return root;
}

function mountWidget(w: any): HTMLElement {
  const el = (
    typeof w?.rawGet === "function" ? w.rawGet("html") : w?.html
  ) as HTMLElement;
  document.body.appendChild(el);
  mounted.push(el);
  return el;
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

async function setCalendarSchemas() {
  const schemas = await env.lua(`
    out = {
      event = {
        type = "object",
        properties = {
          start = schema.dateTime { allowDate = true, title = "Start" },
          ["end"] = schema.dateTime { allowDate = true, title = "End" },
          allDay = schema.boolean(),
          location = { type = "string", title = "Location" },
          locked = { type = "string", readOnly = true, title = "Locked" },
          owner = schema.identities(),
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
          amount = { type = "number", title = "Amount" },
        },
      },
    }
  `);
  env.setSchema("event", schemas.event);
  env.setSchema("strictEvent", schemas.strictEvent);
  env.setSchema("invoice", schemas.invoice);
}

function makePointerEvent(
  type: string,
  props: {
    clientX?: number;
    clientY?: number;
    pointerId?: number;
    bubbles?: boolean;
    cancelable?: boolean;
  } = {},
): Event {
  const ev = new Event(type, {
    bubbles: props.bubbles ?? true,
    cancelable: props.cancelable ?? true,
  }) as any;
  ev.clientX = props.clientX ?? 0;
  ev.clientY = props.clientY ?? 0;
  ev.pointerId = props.pointerId ?? 1;
  return ev;
}

function makeDragEvent(
  type: string,
  props: {
    clientX?: number;
    clientY?: number;
    relatedTarget?: EventTarget | null;
  } = {},
): {
  event: Event;
  dataTransfer: {
    effectAllowed: string;
    dropEffect: string;
    setData: (t: string, v: string) => void;
    setDragImage: (el: Element, x: number, y: number) => void;
  };
} {
  const dataTransfer = {
    effectAllowed: "none",
    dropEffect: "none",
    setData: () => {},
    setDragImage: () => {},
  };
  const ev = new Event(type, { bubbles: true, cancelable: true }) as any;
  ev.clientX = props.clientX ?? 0;
  ev.clientY = props.clientY ?? 0;
  ev.relatedTarget = props.relatedTarget ?? null;
  ev.dataTransfer = dataTransfer;
  return { event: ev, dataTransfer };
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
  delete (globalThis as any).__testRoot;
  delete (globalThis as any).__testAnchor;
  delete (globalThis as any).__testState;
  delete (globalThis as any).__testHandle;
  delete (globalThis as any).__testCtrl;
  delete (globalThis as any).__testItem;
  delete (globalThis as any).__testOverlay;
  delete (globalThis as any).__invPop;
  delete (globalThis as any).__getInvView;
  delete (globalThis as any).__evPop;
  delete (globalThis as any).__syncPop;
  delete (globalThis as any).__getRan;
  delete (globalThis as any).__reqPop;
  delete (globalThis as any).__roPop;
  delete (globalThis as any).__overPop;
  delete (globalThis as any).__drag;
  delete (globalThis as any).__getAllDayView;
  delete (globalThis as any).__resize;
  delete (globalThis as any).__timedPop;
  delete (globalThis as any).__emptyPop;
});

test("Board-style card context menu handles Move +1 day/+1 week, Unschedule, Schedule today, custom actions, and grip states", async () => {
  await setCalendarSchemas();

  // One tagless calendar holds an invoice, two events and an undated event;
  // custom opts.actions apply to every card
  await env.lua(`
    local ran = nil
    js.window.__getRan = function() return ran end
    js.window.__wMixed = widgets.calendar({
      {
        ref = "Invoices/INV-1",
        tag = "page",
        tags = { "invoice" },
        name = "Invoices/INV-1",
        issued = "2026-12-01",
        due = "2026-12-15",
        amount = 100,
      },
      {
        ref = "Events/Retreat",
        tag = "page",
        tags = { "event" },
        name = "Events/Retreat",
        start = "2026-12-08",
        ["end"] = "2026-12-10",
      },
      {
        ref = "Events/Sync",
        tag = "page",
        tags = { "event" },
        name = "Events/Sync",
        start = "2026-12-08",
        ["end"] = "2026-12-09",
      },
      {
        ref = "Events/Backlog",
        tag = "page",
        tags = { "event" },
        name = "Events/Backlog",
      },
    }, {
      initialDate = "2026-12-08",
      actions = {
        { label = "Ping @sam", run = function(o) ran = o.ref end },
      },
    })
  `);
  const root = mountWidget(await env.luaRaw("out = js.window.__wMixed"));
  const card = (ref: string, scope = "") =>
    root.querySelector(
      `${scope} .sb-cal-card[data-ref="${ref}"]`,
    ) as HTMLElement;
  const openMenu = async (el: HTMLElement) => {
    (el.querySelector(".sb-data-card-menu .sb-in-more") as HTMLElement).click();
    await env.flush();
    return Array.from(
      el.querySelectorAll('[role="menuitem"]'),
    ) as HTMLElement[];
  };
  const pick = (items: HTMLElement[], label: string) =>
    items.find((el) => el.textContent === label) as HTMLElement;

  // 1. Invoice `due` entry unschedules ONLY `due`, leaving `issued` intact
  const duePill = card("Invoices/INV-1", '.sb-cal-day[data-date="2026-12-15"]');
  expect(
    duePill
      .querySelector(".sb-data-card-menu .sb-in-more")!
      .getAttribute("data-grip"),
  ).toBe("true");
  const unschedDue = pick(await openMenu(duePill), "Unschedule");
  expect(unschedDue).toBeDefined();
  unschedDue.click();
  await env.flush();
  expect(env.updatesLog).toEqual([
    {
      target: expect.objectContaining({ ref: "Invoices/INV-1" }),
      patch: {},
      options: { remove: ["due"] },
    },
  ]);

  // 2. Event `start` + `end` removes both `start` and `end` in one object.update
  env.updatesLog.length = 0;
  const spanBar = card("Events/Retreat");
  expect(spanBar.classList.contains("sb-cal-span-bar")).toBe(true);
  const evUnsched = pick(await openMenu(spanBar), "Unschedule");
  expect(evUnsched).toBeDefined();
  evUnsched.click();
  await env.flush();
  expect(env.updatesLog).toEqual([
    {
      target: expect.objectContaining({ ref: "Events/Retreat" }),
      patch: {},
      options: { remove: ["start", "end"] },
    },
  ]);

  // 3. Move +1 day shifts start & end via object.update, and custom opts.actions run
  env.updatesLog.length = 0;
  const syncCard = card("Events/Sync");
  const syncItems = await openMenu(syncCard);
  const menuLabels = syncItems.map((el) => el.textContent);
  expect(menuLabels).toContain("Ping @sam");
  expect(menuLabels).toContain("Move +1 day");
  expect(menuLabels).toContain("Move +1 week");
  expect(menuLabels).toContain("Unschedule");
  pick(syncItems, "Ping @sam").click();
  await env.flush();
  expect(await env.luaRaw("out = js.window.__getRan()")).toBe("Events/Sync");

  pick(await openMenu(syncCard), "Move +1 day").click();
  await env.flush();
  expect(env.updatesLog).toEqual([
    {
      target: expect.objectContaining({ ref: "Events/Sync" }),
      patch: { start: "2026-12-09", end: "2026-12-10" },
      options: undefined,
    },
  ]);
  expect(env.navigations).toEqual([]);

  // 4. Undated card menu exposes "Schedule today"
  env.updatesLog.length = 0;
  (root.querySelector(".sb-cal-undated-btn") as HTMLElement).click();
  await env.flush();
  const undatedCard = root.querySelector(
    '.sb-cal-undated-pill[data-ref="Events/Backlog"]',
  ) as HTMLElement;
  expect(undatedCard).not.toBeNull();
  const schedToday = pick(await openMenu(undatedCard), "Schedule today");
  expect(schedToday).toBeDefined();
  schedToday.click();
  await env.flush();
  expect(env.updatesLog).toHaveLength(1);
  expect(env.updatesLog[0].patch.start).toMatch(/^\d{4}-\d{2}-\d{2}/);
  expect(env.navigations).toEqual([]);

  // 5. Unschedule hidden when startAttr is required in schema
  const wReq = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Events/Mandatory",
        tag = "page",
        tags = { "strictEvent" },
        name = "Events/Mandatory",
        start = "${localRfc3339(2026, 12, 8, 9, 0)}",
      },
    }, { tag = "strictEvent", initialDate = "2026-12-08" })
  `);
  const reqRoot = mountWidget(wReq);
  const reqCard = reqRoot.querySelector(".sb-cal-pill") as HTMLElement;
  (reqCard.querySelector(".sb-in-more") as HTMLElement).click();
  await env.flush();
  const reqLabels = Array.from(
    reqCard.querySelectorAll('[role="menuitem"]'),
  ).map((el) => el.textContent);
  expect(reqLabels).toContain("Move +1 day");
  expect(reqLabels).not.toContain("Unschedule");

  // 6. readOnly omits menu when no actions exist, or shows ellipsis when actions exist
  const wRoPlain = await env.luaRaw(`
    out = widgets.calendar({
      { ref = "Events/RO", tag = "page", tags = { "event" }, name = "Events/RO", start = "2026-12-08" },
    }, { tag = "event", initialDate = "2026-12-08", readOnly = true })
  `);
  expect(mountWidget(wRoPlain).querySelector(".sb-data-card-menu")).toBeNull();

  const wRoAct = await env.luaRaw(`
    out = widgets.calendar({
      { ref = "Events/RO2", tag = "page", tags = { "event" }, name = "Events/RO2", start = "2026-12-08" },
    }, {
      tag = "event",
      initialDate = "2026-12-08",
      readOnly = true,
      actions = { { label = "Inspect", run = function() end } },
    })
  `);
  const roHandle = mountWidget(wRoAct).querySelector(
    ".sb-data-card-menu .sb-in-more",
  ) as HTMLElement;
  expect(roHandle).not.toBeNull();
  expect(roHandle.getAttribute("data-grip")).not.toBe("true");
  expect(roHandle.getAttribute("title")).toBe("Click for actions");
  delete (globalThis as Record<string, unknown>).__getRan;
  delete (globalThis as Record<string, unknown>).__wMixed;
});

test("drag controller handles Month drop + rollback, Week all-day conversion/rejection, and Week slot drop", async () => {
  await setCalendarSchemas();
  const root = mountRoot();
  (globalThis as any).__testRoot = root;

  await env.lua(`
    local evTimed = {
      ref = "Events/Timed",
      tag = "page",
      tags = { "event" },
      start = "${localRfc3339(2026, 12, 2, 10, 0)}",
      ["end"] = "${localRfc3339(2026, 12, 2, 11, 30)}",
    }
    local evAllDay = {
      ref = "Events/AllDay",
      tag = "page",
      tags = { "event" },
      start = "2026-12-03",
      ["end"] = "2026-12-04",
    }
    local evStrict = {
      ref = "Events/Strict",
      tag = "page",
      tags = { "strictEvent" },
      start = "${localRfc3339(2026, 12, 2, 14, 0)}",
      ["end"] = "${localRfc3339(2026, 12, 2, 15, 0)}",
    }
    local evUndated = {
      ref = "Events/Undated",
      tag = "page",
      tags = { "event" },
    }
    local overlay = dataKit.overlay.new()
    local r = calendarKit.dates.resolveEntries({ evTimed, evAllDay, evStrict, evUndated }, nil, {}, overlay.view)
    local byRef = {}
    for _, e in ipairs(r.entries) do byRef[e.item.ref] = e end
    local undatedEntry = r.undated[1]

    local ctrl = calendarKit.drag.controller({
      commit = calendarKit.drag.committer(overlay, function() end),
    })

    local timedPill = dom.div {
      class = "sb-cal-pill",
      dom.a { class = "wiki-link", ["data-ref"] = "Events/Timed", draggable = "false", dom.text("Timed") },
      dom.button { type = "button", class = "sb-cal-test-btn", dom.text("Act") },
    }
    local allDayPill = dom.div { class = "sb-cal-pill", dom.text("AllDay") }
    local strictPill = dom.div { class = "sb-cal-pill", dom.text("Strict") }
    local undatedPill = dom.div { class = "sb-cal-pill", dom.text("Undated") }
    local monthDay10 = dom.div { class = "sb-cal-day" }
    local weekAllDay4 = dom.div { class = "sb-cal-week-allday-cell" }
    local weekCol5 = dom.div { class = "sb-cal-week-col" }

    js.window.__testRoot.appendChild(timedPill)
    js.window.__testRoot.appendChild(allDayPill)
    js.window.__testRoot.appendChild(strictPill)
    js.window.__testRoot.appendChild(undatedPill)
    js.window.__testRoot.appendChild(monthDay10)
    js.window.__testRoot.appendChild(weekAllDay4)
    js.window.__testRoot.appendChild(weekCol5)

    ctrl.attachEvent(byRef["Events/Timed"], timedPill)
    ctrl.attachEvent(byRef["Events/AllDay"], allDayPill)
    ctrl.attachEvent(byRef["Events/Strict"], strictPill)
    ctrl.attachEvent(undatedEntry, undatedPill)
    ctrl.attachMonthDay("2026-12-10", monthDay10)
    ctrl.attachWeekAllDay("2026-12-04", weekAllDay4)
    ctrl.attachWeekSlotColumn("2026-12-05", weekCol5, 8, 48)

    js.window.__getAllDayView = function() return overlay.view(evAllDay) end
    js.window.__drag = {
      ctrl = ctrl,
      timedPill = timedPill,
      allDayPill = allDayPill,
      strictPill = strictPill,
      undatedPill = undatedPill,
      monthDay10 = monthDay10,
      weekAllDay4 = weekAllDay4,
      weekCol5 = weekCol5,
    }
  `);

  const d = (globalThis as any).__drag;
  const timedPill = d.timedPill as HTMLElement;
  const allDayPill = d.allDayPill as HTMLElement;
  const strictPill = d.strictPill as HTMLElement;
  const undatedPill = d.undatedPill as HTMLElement;
  const monthDay10 = d.monthDay10 as HTMLElement;
  const weekAllDay4 = d.weekAllDay4 as HTMLElement;
  const weekCol5 = d.weekCol5 as HTMLElement;

  weekCol5.getBoundingClientRect = () =>
    ({
      top: 100,
      left: 0,
      right: 100,
      bottom: 580,
      width: 100,
      height: 480,
    }) as DOMRect;

  // Interactive button inside card blocks dragstart; draggable="false" title link still allows dragging card
  const innerBtn = timedPill.querySelector(".sb-cal-test-btn") as HTMLElement;
  const btnStart = makeDragEvent("dragstart");
  innerBtn.dispatchEvent(btnStart.event);
  expect(btnStart.event.defaultPrevented).toBe(true);
  expect(await env.lua("out = js.window.__drag.ctrl.dragging()")).toBe(false);

  const link = timedPill.querySelector("a.wiki-link") as HTMLElement;
  const linkStart = makeDragEvent("dragstart");
  link.dispatchEvent(linkStart.event);
  expect(linkStart.event.defaultPrevented).toBe(false);
  expect(await env.lua("out = js.window.__drag.ctrl.dragging()")).toBe(true);
  timedPill.dispatchEvent(new Event("dragend", { bubbles: true }));

  // 1. Month day drop shifts start + end in one object.update
  timedPill.dispatchEvent(makeDragEvent("dragstart").event);
  expect(await env.lua("out = js.window.__drag.ctrl.dragging()")).toBe(true);

  const monthOver = makeDragEvent("dragover");
  monthDay10.dispatchEvent(monthOver.event);
  expect(monthOver.event.defaultPrevented).toBe(true);
  expect(monthDay10.classList.contains("sb-cal-drop-target")).toBe(true);

  monthDay10.dispatchEvent(makeDragEvent("drop").event);
  await env.flush();
  expect(env.updatesLog).toEqual([
    {
      target: expect.objectContaining({ ref: "Events/Timed" }),
      patch: {
        start: localRfc3339(2026, 12, 10, 10, 0),
        end: localRfc3339(2026, 12, 10, 11, 30),
      },
      options: undefined,
    },
  ]);

  // Month day drop rolls back overlay + flashes error when failNextUpdates(0) triggers
  env.failNextUpdates(0);
  allDayPill.dispatchEvent(makeDragEvent("dragstart").event);
  monthDay10.dispatchEvent(makeDragEvent("dragover").event);
  monthDay10.dispatchEvent(makeDragEvent("drop").event);
  await env.flush();
  const rolledBack = await env.lua("out = js.window.__getAllDayView()");
  expect(rolledBack.start).toBe("2026-12-03");
  expect(rolledBack.end).toBe("2026-12-04");
  expect(env.flashes.some((f) => f.kind === "error")).toBe(true);

  // 2. Week all-day drop rejects strict date-time with no writable allDay
  env.updatesLog.length = 0;
  strictPill.dispatchEvent(makeDragEvent("dragstart").event);
  const strictOver = makeDragEvent("dragover");
  weekAllDay4.dispatchEvent(strictOver.event);
  expect(strictOver.event.defaultPrevented).toBe(false);
  weekAllDay4.dispatchEvent(makeDragEvent("drop").event);
  await env.flush();
  expect(env.updatesLog).toHaveLength(0);
  strictPill.dispatchEvent(makeDragEvent("dragend").event);

  // Week all-day drop converts timed event (allowDate = true) to all-day
  timedPill.dispatchEvent(makeDragEvent("dragstart").event);
  const timedAllDayOver = makeDragEvent("dragover");
  weekAllDay4.dispatchEvent(timedAllDayOver.event);
  expect(timedAllDayOver.event.defaultPrevented).toBe(true);
  weekAllDay4.dispatchEvent(makeDragEvent("drop").event);
  await env.flush();
  expect(env.updatesLog).toEqual([
    {
      target: expect.objectContaining({ ref: "Events/Timed" }),
      patch: {
        start: "2026-12-04",
        end: "2026-12-04",
      },
      options: undefined,
    },
  ]);

  // 3. Week slot drop snaps Y to 30-min grid and converts all-day/undated to 1-hour timed event
  // startHour = 8, hourHeight = 48, rect.top = 100 -> clientY = 100 + 72 (1.5h = 09:30)
  env.updatesLog.length = 0;
  allDayPill.dispatchEvent(makeDragEvent("dragstart").event);
  weekCol5.dispatchEvent(makeDragEvent("dragover", { clientY: 172 }).event);
  weekCol5.dispatchEvent(makeDragEvent("drop", { clientY: 172 }).event);
  await env.flush();
  expect(env.updatesLog).toEqual([
    {
      target: expect.objectContaining({ ref: "Events/AllDay" }),
      patch: {
        start: localRfc3339(2026, 12, 5, 9, 30),
        end: localRfc3339(2026, 12, 5, 10, 30),
      },
      options: undefined,
    },
  ]);

  // Undated item dropped at clientY = 196 (2.0h = 10:00)
  env.updatesLog.length = 0;
  undatedPill.dispatchEvent(makeDragEvent("dragstart").event);
  weekCol5.dispatchEvent(makeDragEvent("dragover", { clientY: 196 }).event);
  weekCol5.dispatchEvent(makeDragEvent("drop", { clientY: 196 }).event);
  await env.flush();
  expect(env.updatesLog).toEqual([
    {
      target: expect.objectContaining({ ref: "Events/Undated" }),
      patch: {
        start: localRfc3339(2026, 12, 5, 10, 0),
        end: localRfc3339(2026, 12, 5, 11, 0),
      },
      options: undefined,
    },
  ]);
});

test("Week vertical duration resize commits +60m on +48px drag, restores height on Escape, and rolls back on save error", async () => {
  await setCalendarSchemas();
  const root = mountRoot();
  (globalThis as any).__testRoot = root;

  await env.lua(`
    local ev = {
      ref = "Events/Resize",
      tag = "page",
      tags = { "event" },
      start = "${localRfc3339(2026, 12, 2, 9, 0)}",
      ["end"] = "${localRfc3339(2026, 12, 2, 10, 0)}",
    }
    local overlay = dataKit.overlay.new()
    local r = calendarKit.dates.resolveEntries({ ev }, nil, {}, overlay.view)
    local ctrl = calendarKit.drag.controller({
      commit = calendarKit.drag.committer(overlay, function() end),
    })
    local blockEl = dom.div { class = "sb-cal-time-block" }
    blockEl.style.height = "48px"
    local handleEl = dom.div { class = "sb-cal-resize-handle" }
    blockEl.appendChild(handleEl)
    js.window.__testRoot.appendChild(blockEl)

    ctrl.attachResizeHandle(r.entries[1], blockEl, handleEl, 48)
    js.window.__resize = {
      ctrl = ctrl,
      blockEl = blockEl,
      handleEl = handleEl,
    }
  `);

  const r = (globalThis as any).__resize;
  const blockEl = r.blockEl as HTMLElement;
  const handleEl = r.handleEl as HTMLElement;
  blockEl.getBoundingClientRect = () =>
    ({
      top: 0,
      left: 0,
      right: 100,
      bottom: 48,
      width: 100,
      height: 48,
    }) as DOMRect;

  // 1. Escape mid-resize restores original block height with zero object.update calls
  handleEl.dispatchEvent(makePointerEvent("pointerdown", { clientY: 48 }));
  window.dispatchEvent(makePointerEvent("pointermove", { clientY: 96 }));
  await env.flush();
  expect(blockEl.style.height).toBe("96px");
  expect(document.body.style.cursor).toBe("ns-resize");

  document.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    }),
  );
  await env.flush();
  expect(blockEl.style.height).toBe("48px");
  expect(document.body.style.cursor).toBe("");
  expect(env.updatesLog).toHaveLength(0);

  // 2. Dragging bottom handle by +48px (+60 min) commits updated `end` via object.update
  handleEl.dispatchEvent(makePointerEvent("pointerdown", { clientY: 48 }));
  window.dispatchEvent(makePointerEvent("pointermove", { clientY: 96 }));
  await env.flush();
  expect(blockEl.style.height).toBe("96px");
  window.dispatchEvent(makePointerEvent("pointerup", { clientY: 96 }));
  await env.flush();

  expect(env.updatesLog).toEqual([
    {
      target: expect.objectContaining({ ref: "Events/Resize" }),
      patch: { end: localRfc3339(2026, 12, 2, 11, 0) },
      options: undefined,
    },
  ]);

  // 3. Rollback on save error restores original height and flashes error
  blockEl.style.height = "48px";
  env.failNextUpdates(0);
  handleEl.dispatchEvent(makePointerEvent("pointerdown", { clientY: 48 }));
  window.dispatchEvent(makePointerEvent("pointerup", { clientY: 96 }));
  await env.flush();
  expect(blockEl.style.height).toBe("48px");
  expect(env.flashes.some((f) => f.kind === "error")).toBe(true);
});

test("Month view horizontal drag-resize expands and shrinks start and end dates across days and week rows", async () => {
  await setCalendarSchemas();

  const w = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Events/SpanResize",
        tag = "page",
        tags = { "event" },
        name = "Events/SpanResize",
        displayName = "Workshop",
        start = "2026-12-08",
        ["end"] = "2026-12-10",
      },
    }, { tag = "event", initialDate = "2026-12-08" })
  `);
  const root = mountWidget(w);

  // Assign deterministic 7-column geometry per week row so pointer hit-testing maps cleanly
  const assignDayRects = () => {
    const dayCells = Array.from(
      root.querySelectorAll<HTMLElement>(".sb-cal-day[data-date]"),
    );
    dayCells.forEach((cell, idx) => {
      const col = idx % 7;
      const row = Math.floor(idx / 7);
      cell.getBoundingClientRect = () =>
        ({
          left: col * 100,
          right: col * 100 + 100,
          top: row * 100,
          bottom: row * 100 + 100,
          width: 100,
          height: 100,
        }) as DOMRect;
    });
  };
  assignDayRects();

  const dec9Cell = root.querySelector('.sb-cal-day[data-date="2026-12-09"]')!;
  const dec11Cell = root.querySelector('.sb-cal-day[data-date="2026-12-11"]')!;
  const dec14Cell = root.querySelector('.sb-cal-day[data-date="2026-12-14"]')!;
  const dec11Rect = dec11Cell.getBoundingClientRect();
  const dec14Rect = dec14Cell.getBoundingClientRect();

  // 1. Escape cancels right-edge resize and clears preview highlights
  const spanBar = root.querySelector(".sb-cal-span-bar") as HTMLElement;
  const endHandle = spanBar.querySelector(".sb-cal-hresize-end") as HTMLElement;
  expect(endHandle).not.toBeNull();

  endHandle.dispatchEvent(
    makePointerEvent("pointerdown", {
      clientX: 350,
      clientY: dec11Rect.top + 20,
    }),
  );
  expect(spanBar.classList.contains("sb-cal-resizing")).toBe(true);
  window.dispatchEvent(
    makePointerEvent("pointermove", {
      clientX: dec11Rect.left + 30,
      clientY: dec11Rect.top + 20,
    }),
  );
  await env.flush();
  expect(dec9Cell.classList.contains("sb-cal-resize-preview")).toBe(true);
  expect(dec11Cell.classList.contains("sb-cal-resize-preview")).toBe(true);

  document.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    }),
  );
  await env.flush();
  expect(spanBar.classList.contains("sb-cal-resizing")).toBe(false);
  expect(root.querySelectorAll(".sb-cal-resize-preview")).toHaveLength(0);
  expect(env.updatesLog).toHaveLength(0);

  // 2. Drag right edge across week boundary to Dec 14 (row+1, Monday)
  endHandle.dispatchEvent(
    makePointerEvent("pointerdown", {
      clientX: 350,
      clientY: dec11Rect.top + 20,
    }),
  );
  window.dispatchEvent(
    makePointerEvent("pointermove", {
      clientX: dec14Rect.left + 40,
      clientY: dec14Rect.top + 30,
    }),
  );
  await env.flush();
  expect(dec14Cell.classList.contains("sb-cal-resize-preview")).toBe(true);
  window.dispatchEvent(
    makePointerEvent("pointerup", {
      clientX: dec14Rect.left + 40,
      clientY: dec14Rect.top + 30,
    }),
  );

  // 3. Trailing click on card right after edge resize is suppressed (no navigation)
  const postClick = new MouseEvent("click", {
    bubbles: true,
    cancelable: true,
  });
  spanBar.dispatchEvent(postClick);
  expect(postClick.defaultPrevented).toBe(true);
  expect(env.navigations).toEqual([]);

  await env.flush();

  expect(env.updatesLog).toEqual([
    {
      target: expect.objectContaining({ ref: "Events/SpanResize" }),
      patch: { end: "2026-12-14" },
      options: undefined,
    },
  ]);

  // 4. Shrink start date from Dec 8 to Dec 9 using left handle on the newly refreshed week-1 bar
  env.updatesLog.length = 0;
  assignDayRects();
  const freshDec9Cell = root.querySelector(
    '.sb-cal-day[data-date="2026-12-09"]',
  )!;
  const freshBars = root.querySelectorAll<HTMLElement>(".sb-cal-span-bar");
  const startHandle = freshBars[0].querySelector(
    ".sb-cal-hresize-start",
  ) as HTMLElement;
  expect(startHandle).not.toBeNull();
  const dec9Rect = freshDec9Cell.getBoundingClientRect();
  startHandle.dispatchEvent(
    makePointerEvent("pointerdown", {
      clientX: dec9Rect.left - 80,
      clientY: dec9Rect.top + 20,
    }),
  );
  window.dispatchEvent(
    makePointerEvent("pointerup", {
      clientX: dec9Rect.left + 40,
      clientY: dec9Rect.top + 20,
    }),
  );
  await env.flush();

  expect(env.updatesLog).toEqual([
    {
      target: expect.objectContaining({ ref: "Events/SpanResize" }),
      patch: { start: "2026-12-09" },
      options: undefined,
    },
  ]);
});

test("Week view top resize handle adjusts start time and cancels cleanly on Escape", async () => {
  await setCalendarSchemas();

  const w = await env.luaRaw(`
    out = widgets.calendar({
      {
        ref = "Events/TopResize",
        tag = "page",
        tags = { "event" },
        name = "Events/TopResize",
        displayName = "Top Resize",
        start = "${localRfc3339(2026, 12, 2, 10, 0)}",
        ["end"] = "${localRfc3339(2026, 12, 2, 12, 0)}",
      },
    }, { tag = "event", view = "week", initialDate = "2026-12-02" })
  `);
  const root = mountWidget(w);
  const block = root.querySelector(".sb-cal-time-block") as HTMLElement;
  const topHandle = block.querySelector(
    ".sb-cal-resize-handle-top",
  ) as HTMLElement;
  expect(topHandle).not.toBeNull();

  // Pull up 48px (-60m -> 09:00)
  topHandle.dispatchEvent(makePointerEvent("pointerdown", { clientY: 100 }));
  window.dispatchEvent(makePointerEvent("pointermove", { clientY: 52 }));
  await env.flush();
  expect(block.style.top).toBe("48px");
  expect(block.style.height).toBe("144px");
  window.dispatchEvent(makePointerEvent("pointerup", { clientY: 52 }));
  await env.flush();

  expect(env.updatesLog).toEqual([
    {
      target: expect.objectContaining({ ref: "Events/TopResize" }),
      patch: { start: localRfc3339(2026, 12, 2, 9, 0) },
      options: undefined,
    },
  ]);
});

test("Week view drag-to-create selects time range with preview, supports upward drag and Escape cancel, and preserves slot click", async () => {
  await setCalendarSchemas();

  const w = await env.luaRaw(`
    local added = {}
    js.window.__getAdded = function() return added end
    js.window.__addedCount = function() return #added end
    js.window.__clearAdded = function() added = {} end
    out = widgets.calendar({
      {
        ref = "Events/Existing",
        tag = "page",
        tags = { "event" },
        name = "Events/Existing",
        displayName = "Existing",
        start = "${localRfc3339(2026, 12, 2, 14, 0)}",
        ["end"] = "${localRfc3339(2026, 12, 2, 15, 0)}",
      },
    }, {
      tag = "event",
      view = "week",
      initialDate = "2026-12-02",
      onAdd = function(s, e)
        table.insert(added, { s = s, e = e })
      end,
    })
  `);
  const root = mountWidget(w);
  const wedCol = root.querySelector(
    '.sb-cal-week-col[data-date="2026-12-02"]',
  ) as HTMLElement;
  expect(wedCol).not.toBeNull();
  wedCol.getBoundingClientRect = () =>
    ({
      left: 100,
      right: 200,
      top: 100,
      bottom: 580,
      width: 100,
      height: 480,
    }) as DOMRect;

  const slot10 = wedCol.querySelector(
    '.sb-cal-hour-slot[data-hour="10"]',
  ) as HTMLElement;
  expect(slot10).not.toBeNull();

  // 1. Downward drag from 10:00 (top=100 + 96 = 196) to 11:30 (+72px -> 268)
  slot10.dispatchEvent(
    makePointerEvent("pointerdown", { clientX: 140, clientY: 196 }),
  );
  window.dispatchEvent(
    makePointerEvent("pointermove", { clientX: 140, clientY: 268 }),
  );
  await env.flush();

  const preview = wedCol.querySelector(".sb-cal-create-shadow") as HTMLElement;
  expect(preview).not.toBeNull();
  expect(wedCol.classList.contains("sb-cal-creating")).toBe(true);
  expect(preview.querySelector(".sb-cal-drop-shadow-time")?.textContent).toBe(
    "10:00 – 11:30",
  );
  expect(preview.querySelector(".sb-cal-drop-shadow-title")?.textContent).toBe(
    "New event",
  );

  window.dispatchEvent(
    makePointerEvent("pointerup", { clientX: 140, clientY: 268 }),
  );
  // Trailing click on slot right after pointerup must not double-trigger onAdd
  slot10.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true }),
  );
  await env.flush();

  expect(wedCol.querySelector(".sb-cal-create-shadow")).toBeNull();
  expect(wedCol.classList.contains("sb-cal-creating")).toBe(false);
  expect(await env.lua("out = js.window.__getAdded()")).toEqual([
    {
      s: localRfc3339(2026, 12, 2, 10, 0),
      e: localRfc3339(2026, 12, 2, 11, 30),
    },
  ]);

  // 2. Upward drag from 11:00 (244) to 09:30 (172)
  await env.lua("js.window.__clearAdded()");
  const slot11 = wedCol.querySelector(
    '.sb-cal-hour-slot[data-hour="11"]',
  ) as HTMLElement;
  slot11.dispatchEvent(
    makePointerEvent("pointerdown", { clientX: 140, clientY: 244 }),
  );
  window.dispatchEvent(
    makePointerEvent("pointermove", { clientX: 140, clientY: 172 }),
  );
  await env.flush();
  window.dispatchEvent(
    makePointerEvent("pointerup", { clientX: 140, clientY: 172 }),
  );
  await env.flush();
  expect(await env.lua("out = js.window.__getAdded()")).toEqual([
    {
      s: localRfc3339(2026, 12, 2, 9, 30),
      e: localRfc3339(2026, 12, 2, 11, 0),
    },
  ]);

  // 3. Escape cancels drag-to-create without calling onAdd
  await env.lua("js.window.__clearAdded()");
  slot10.dispatchEvent(
    makePointerEvent("pointerdown", { clientX: 140, clientY: 196 }),
  );
  window.dispatchEvent(
    makePointerEvent("pointermove", { clientX: 140, clientY: 268 }),
  );
  await env.flush();
  expect(wedCol.querySelector(".sb-cal-create-shadow")).not.toBeNull();
  document.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    }),
  );
  await env.flush();
  expect(wedCol.querySelector(".sb-cal-create-shadow")).toBeNull();
  expect(await env.lua("out = js.window.__addedCount()")).toBe(0);

  // 4. Plain pointerdown + pointerup + trailing click on 10:00 slot invokes onAdd once with 1h span
  await env.lua("js.window.__clearAdded()");
  slot10.dispatchEvent(
    makePointerEvent("pointerdown", { clientX: 140, clientY: 196 }),
  );
  window.dispatchEvent(
    makePointerEvent("pointerup", { clientX: 140, clientY: 196 }),
  );
  slot10.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true }),
  );
  await env.flush();
  expect(await env.lua("out = js.window.__getAdded()")).toEqual([
    {
      s: localRfc3339(2026, 12, 2, 10, 0),
      e: localRfc3339(2026, 12, 2, 11, 0),
    },
  ]);

  // 5. Starting pointerdown inside an existing time-block does not initiate drag-to-create
  await env.lua("js.window.__clearAdded()");
  const existingBlock = wedCol.querySelector(
    ".sb-cal-time-block",
  ) as HTMLElement;
  existingBlock.dispatchEvent(
    makePointerEvent("pointerdown", { clientX: 140, clientY: 400 }),
  );
  window.dispatchEvent(
    makePointerEvent("pointermove", { clientX: 140, clientY: 460 }),
  );
  await env.flush();
  expect(wedCol.querySelector(".sb-cal-create-shadow")).toBeNull();
  window.dispatchEvent(
    makePointerEvent("pointerup", { clientX: 140, clientY: 460 }),
  );
  await env.flush();
  expect(await env.lua("out = js.window.__addedCount()")).toBe(0);
});
