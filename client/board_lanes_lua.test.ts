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

async function planInsert(targetItems: string, item: string, toIndex: number) {
  return (await env.lua(`
    local target = ${targetItems}
    local item = ${item}
    local plan = dataKit.overlay.planInsert(target, item, ${toIndex}, function(x)
      return dataKit.overlay.numRank(x, "rank")
    end)
    local nextNames = {}
    for i, entry in ipairs(plan.nextItems) do nextNames[i] = entry.name end
    local updates = {}
    for i, u in ipairs(plan.updates) do
      updates[i] = { name = u.item.name, rank = u.rank }
    end
    out = { next = nextNames, updates = updates }
  `)) as { next: string[]; updates: { name: string; rank: number }[] };
}

test("planInsert into an empty list at index 1 returns rank 1000", async () => {
  expect(await planInsert(`{}`, `{ name = "card" }`, 1)).toEqual({
    next: ["card"],
    updates: [{ name: "card", rank: 1000 }],
  });
});

test("planInsert at index 1 ahead of unranked items writes only the inserted item", async () => {
  const unranked = `{
    { name = "u1" },
    { name = "u2" },
    { name = "u3" },
    { name = "u4" },
    { name = "u5" },
  }`;
  expect(await planInsert(unranked, `{ name = "card" }`, 1)).toEqual({
    next: ["card", "u1", "u2", "u3", "u4", "u5"],
    updates: [{ name: "card", rank: 1000 }],
  });
});

test("planInsert at index 1 ahead of ranked items returns a rank below the first", async () => {
  const res = await planInsert(
    `{ { name = "a", rank = 1000 }, { name = "b", rank = 2000 } }`,
    `{ name = "card" }`,
    1,
  );
  expect(res.next).toEqual(["card", "a", "b"]);
  expect(res.updates).toEqual([{ name: "card", rank: 0 }]);
  expect(res.updates[0].rank).toBeLessThan(1000);
});

test("planInsert spreads neighbors when no integer fits between them", async () => {
  const res = await planInsert(
    `{ { name = "a", rank = 10 }, { name = "b", rank = 11 } }`,
    `{ name = "card" }`,
    2,
  );
  expect(res.next).toEqual(["a", "card", "b"]);
  expect(res.updates.length).toBeGreaterThanOrEqual(2);
  const ranks: Record<string, number> = { a: 10, b: 11 };
  for (let i = 0; i < res.updates.length; i++) {
    const u = res.updates[i];
    expect(Number.isInteger(u.rank)).toBe(true);
    ranks[u.name] = u.rank;
    if (i > 0) {
      expect(u.rank).toBeGreaterThan(res.updates[i - 1].rank);
    }
  }
  expect(ranks.a).toBeLessThan(ranks.card);
  expect(ranks.card).toBeLessThan(ranks.b);
});

test("planInsert handles fractional rank bounds without duplicate ranks", async () => {
  // below = 0.1, above = 3.8 with count = 3 -> allocates strictly increasing integers 1, 2, 3
  const multi = await planInsert(
    `{
      { name = "a", rank = 0.1 },
      { name = "b", rank = 0.2 },
      { name = "c", rank = 0.3 },
      { name = "d", rank = 3.8 },
    }`,
    `{ name = "card" }`,
    3,
  );
  expect(multi.next).toEqual(["a", "b", "card", "c", "d"]);
  expect(multi.updates).toEqual([
    { name: "b", rank: 1 },
    { name: "card", rank: 2 },
    { name: "c", rank: 3 },
  ]);

  // below = 0.9, above = 1.1 with count = 1 -> integer 1 fits strictly inside (0.9, 1.1)
  const singleFit = await planInsert(
    `{ { name = "a", rank = 0.9 }, { name = "b", rank = 1.1 } }`,
    `{ name = "card" }`,
    2,
  );
  expect(singleFit).toEqual({
    next: ["a", "card", "b"],
    updates: [{ name: "card", rank: 1 }],
  });

  // below = 0.1, above = 0.9 with count = 1 -> no integer fits, spreads neighbors
  const spread = await planInsert(
    `{ { name = "a", rank = 0.1 }, { name = "b", rank = 0.9 } }`,
    `{ name = "card" }`,
    2,
  );
  expect(spread.next).toEqual(["a", "card", "b"]);
  expect(spread.updates.length).toBeGreaterThanOrEqual(2);
  const spreadRanks: Record<string, number> = { a: 0.1, b: 0.9 };
  for (let i = 0; i < spread.updates.length; i++) {
    const u = spread.updates[i];
    expect(Number.isInteger(u.rank)).toBe(true);
    spreadRanks[u.name] = u.rank;
    if (i > 0) {
      expect(u.rank).toBeGreaterThan(spread.updates[i - 1].rank);
    }
  }
  expect(spreadRanks.a).toBeLessThan(spreadRanks.card);
  expect(spreadRanks.card).toBeLessThan(spreadRanks.b);
});

test("overlay.commit saves multi-attribute patches and removals, and takes back unsaved writes", async () => {
  const res = await env.lua(`
    local overlay = dataKit.overlay.new()
    local a, b = { ref = "a" }, { ref = "b", status = "todo" }
    local changes = 0
    local ok, err = overlay.commit({
      { item = a, changes = { { "status", "in-progress" }, { "rank", 500 } } },
      { item = b, changes = { { "rank", 500 }, { "status", nil } } },
    }, function() changes = changes + 1 end)
    out = { ok = ok, err = err, changes = changes, bStatus = overlay.view(b).status, busy = overlay.busy }
  `);
  expect(res).toEqual({ ok: true, changes: 1, busy: false });
  expect(env.updatesLog).toEqual([
    { target: { ref: "a" }, patch: { status: "in-progress", rank: 500 } },
    {
      target: { ref: "b", status: "todo" },
      patch: { rank: 500 },
      options: { remove: ["status"] },
    },
  ]);

  env.reset();
  env.failNextUpdates(1);
  const failRes = await env.lua(`
    local overlay = dataKit.overlay.new()
    local a, b = { ref = "a", rank = 1 }, { ref = "b", rank = 2 }
    local changes = 0
    local ok, err = overlay.commit({
      { item = a, changes = { { "status", "done" }, { "rank", 1000 } } },
      { item = b, changes = { { "rank", 2000 } } },
    }, function() changes = changes + 1 end)
    out = {
      ok = ok,
      err = tostring(err),
      changes = changes,
      aRank = overlay.view(a).rank,
      bRank = overlay.view(b).rank,
    }
  `);
  expect(failRes).toEqual({
    ok: false,
    err: expect.stringMatching(/disk full/),
    changes: 2,
    aRank: 1000,
    bRank: 2,
  });
  expect(env.updatesLog).toEqual([
    { target: { ref: "a", rank: 1 }, patch: { status: "done", rank: 1000 } },
  ]);
});

test("planInsert handles middle, end, after-unranked, and invalid inputs", async () => {
  expect(
    await planInsert(
      `{ { name = "a", rank = 1000 }, { name = "b", rank = 2000 } }`,
      `{ name = "card" }`,
      2,
    ),
  ).toEqual({
    next: ["a", "card", "b"],
    updates: [{ name: "card", rank: 1500 }],
  });

  expect(
    await planInsert(
      `{ { name = "a", rank = 1000 }, { name = "b", rank = 2000 } }`,
      `{ name = "card" }`,
      3,
    ),
  ).toEqual({
    next: ["a", "b", "card"],
    updates: [{ name: "card", rank: 3000 }],
  });

  expect(
    await planInsert(
      `{ { name = "u1" }, { name = "u2" } }`,
      `{ name = "card" }`,
      3,
    ),
  ).toEqual({
    next: ["u1", "u2", "card"],
    updates: [
      { name: "u1", rank: 1000 },
      { name: "u2", rank: 2000 },
      { name: "card", rank: 3000 },
    ],
  });

  const duplicate = await env.lua(`
    local existing = { name = "a", rank = 1000 }
    local plan = dataKit.overlay.planInsert({ existing }, existing, 1, function(x) return x.rank end)
    out = { n = #plan.nextItems, updates = #plan.updates }
  `);
  expect(duplicate).toEqual({ n: 1, updates: 0 });
});

test("dataKit.model.fields supports prefix, exclude, includeName, allowSortFilter, and propertyRequired", async () => {
  env.setSchema("issue", {
    type: "object",
    required: ["status", "title"],
    properties: {
      status: { type: "string", enum: ["todo", "done"] },
      title: { type: "string" },
      due: { type: "string", format: "date" },
    },
  });

  const res = await env.lua(`
    local items = {
      { tag = "page", tags = { "issue" }, name = "A", status = "todo", title = "One", due = "2026-01-01", rank = 1000, extra = "hi" },
    }
    local f, err = dataKit.model.fields("widgets.board", "issue", items, nil, {
      allowSortFilter = false,
      exclude = { status = true, rank = true },
      includeName = false,
    })
    local attrs = {}
    for i, field in ipairs(f) do attrs[i] = field.attribute end
    local _, badSort = dataKit.model.fields("widgets.board", "issue", items, { { attribute = "title", sortable = true } }, {
      allowSortFilter = false,
    })
    local _, badFilter = dataKit.model.fields("widgets.board", "issue", items, { { attribute = "title", filter = true } }, {
      allowSortFilter = false,
    })
    local _, missing = dataKit.model.fields("widgets.board", "issue", items, { { attribute = "missing" } }, {
    })
    local fExcludeName, errExclName = dataKit.model.fields("widgets.board", "issue", items, nil, {
      allowSortFilter = false,
      exclude = { name = true },
    })
    local attrsExclName = {}
    for i, field in ipairs(fExcludeName) do attrsExclName[i] = field.attribute end
    local schema = index.tagSchema("issue")
    out = {
      err = err == nil,
      attrs = attrs,
      errExclName = errExclName == nil,
      attrsExclName = attrsExclName,
      badSort = badSort,
      badFilter = badFilter,
      missing = missing,
      reqStatus = dataKit.model.propertyRequired(schema, "status"),
      reqDue = dataKit.model.propertyRequired(schema, "due"),
      reqNil = dataKit.model.propertyRequired(nil, "status"),
    }
  `);
  expect(res.err).toBe(true);
  expect(res.attrs).not.toContain("name");
  expect(res.attrs).not.toContain("status");
  expect(res.attrs).not.toContain("rank");
  expect(res.attrs).toContain("title");
  expect(res.attrs).toContain("due");
  expect(res.attrs).toContain("extra");
  expect(res.errExclName).toBe(true);
  expect(res.attrsExclName).not.toContain("name");
  expect(res.badSort).toBe("widgets.board: sortable is not supported");
  expect(res.badFilter).toBe("widgets.board: filter is not supported");
  expect(res.missing).toBe(
    "widgets.board: the issue schema has no property missing",
  );
  expect(res.reqStatus).toBe(true);
  expect(res.reqDue).toBe(false);
  expect(res.reqNil).toBe(false);
});

test("dataKit.fields.cell supports look (role, placeholder)", async () => {
  await env.lua(`
    testState = { overlay = dataKit.overlay.new(), view = {}, editors = 0, editing = false }
    testField = { attribute = "note", label = "Note", kind = "string", schema = { type = "string" }, editable = true }
    enumField = { attribute = "status", label = "Status", kind = "enum", schema = { type = "string", enum = { "a", "b" } }, editable = true }
    testItem = { ref = "card-1" }
    out = true
  `);
  const cell = (await env.luaRaw(`
    out = dataKit.fields.cell(testState, { editable = true }, testField, testItem, {
      placeholder = "Add note",
    })
  `)) as HTMLElement;
  expect(cell.classList.contains("sb-data-cell")).toBe(true);
  // Outside a table, a cell that opens an editor is a button named by its field
  expect(cell.getAttribute("role")).toBe("button");
  expect(cell.getAttribute("aria-label")).toBe("Note: empty");
  expect(cell.querySelector(".sb-data-placeholder")?.textContent).toBe(
    "Add note",
  );
  const tableCell = (await env.luaRaw(`
    out = dataKit.fields.cell(testState, { editable = true }, testField, testItem, { role = "cell" })
  `)) as HTMLElement;
  expect(tableCell.getAttribute("role")).toBe("cell");

  // Enum cells never render the placeholder
  const enumCell = (await env.luaRaw(`
    out = dataKit.fields.cell(testState, { editable = true }, enumField, testItem, {
      placeholder = "Pick status",
    })
  `)) as HTMLElement;
  expect(enumCell.querySelector(".sb-data-placeholder")).toBeNull();

  // Read-only cells never render the placeholder
  const roCell = (await env.luaRaw(`
    out = dataKit.fields.cell(testState, { readOnly = true }, testField, testItem, {
      placeholder = "Add note",
    })
  `)) as HTMLElement;
  expect(roCell.querySelector(".sb-data-placeholder")).toBeNull();

  // Editing and committing saves the value and removes the placeholder
  cell.click();
  await env.flush();
  const textarea = cell.querySelector("textarea") as HTMLTextAreaElement;
  textarea.value = "Hello";
  textarea.dispatchEvent(
    new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
  );
  await env.flush();
  expect(cell.querySelector(".sb-data-placeholder")).toBeNull();
  expect(cell.textContent).toBe("Hello");
  expect(env.updatesLog).toEqual([
    { target: { ref: "card-1" }, patch: { note: "Hello" } },
  ]);
});

test("dataKit.actions.runner handles running lock and error flashes", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  (window as any).actionGate = () => gate;
  await env.lua(`
    actionCalls = {}
    actionDefs = {
      { label = "Slow", run = function(o) actionCalls[#actionCalls + 1] = o.ref; js.window.actionGate() end },
      { label = "Broken", run = function() error("boom") end },
      { label = "Hidden", when = function(o) return o.show end, run = function() end },
      { label = "WriteOnly", requireMode = "rw", run = function() end },
    }
    actionRunner = dataKit.actions.runner(actionDefs, { readOnly = true })
    entries = actionRunner.entries({ ref = "c1" }, { ref = "c1" })
    out = { labels = { entries[1].label, entries[2].label }, n = #entries }
  `);
  expect(
    await env.lua(
      `out = { n = #entries, l1 = entries[1].label, l2 = entries[2].label }`,
    ),
  ).toEqual({
    n: 2,
    l1: "Slow",
    l2: "Broken",
  });

  // Trigger Slow while running -> new entries see disabled = true
  const slowPromise = env.lua(`entries[1].onSelect()`);
  await env.flush();
  const locked = await env.lua(`
    local nextEntries = actionRunner.entries({ ref = "c1" }, { ref = "c1" })
    out = { disabled = nextEntries[1].disabled == true, reason = nextEntries[1].reason }
  `);
  expect(locked).toEqual({ disabled: true, reason: "Running…" });
  release();
  await slowPromise;

  // Trigger Broken -> flashes error and releases running lock
  await env.lua(`entries[2].onSelect()`);
  expect(env.flashes).toEqual([
    {
      msg: expect.stringMatching(/^Action "Broken" failed: .*boom/),
      kind: "error",
    },
  ]);
  expect(
    await env.lua(
      `out = actionRunner.entries({ ref = "c1" }, { ref = "c1" })[1].disabled == nil`,
    ),
  ).toBe(true);
  delete (window as any).actionGate;
});

test("dataKit.screen detects sb-data-scrolls and keeps views by key", async () => {
  const area = document.createElement("div");
  area.className = "content";
  Object.defineProperty(area, "clientWidth", {
    value: 300,
    configurable: true,
  });
  const boardEl = document.createElement("div");
  boardEl.className = "sb-board";
  boardEl.getBoundingClientRect = () =>
    ({
      width: 500,
      left: 0,
      right: 500,
      top: 0,
      bottom: 100,
      height: 100,
    }) as DOMRect;
  area.appendChild(boardEl);
  document.body.appendChild(area);
  (window as any).testBoardEl = boardEl;

  const res = await env.lua(`
    dataKit.screen.markScrolling(js.window.testBoardEl)
    local v = dataKit.screen.claimView("board-key", js.window.testBoardEl, function()
      return { custom = true }
    end)
    out = {
      scrolls = js.window.testBoardEl.classList.contains("sb-data-scrolls"),
      custom = v.custom,
      roots = #v.roots,
      kept = dataKit.screen.views["board-key"] == v,
    }
  `);
  expect(res).toEqual({
    scrolls: true,
    custom: true,
    roots: 1,
    kept: true,
  });

  env.reset();
  expect(await env.lua(`out = dataKit.screen.views["board-key"] == nil`)).toBe(
    true,
  );
  boardEl.remove();
  area.remove();
  delete (window as any).testBoardEl;
});

const boardIssueSchema = {
  type: "object",
  required: ["status"],
  properties: {
    title: { type: "string" },
    status: {
      type: "string",
      title: "Status",
      enum: ["todo", "in-progress", "done"],
      values: {
        todo: {
          label: "To Do",
          icon: "circle",
          color: "#666",
          tone: "neutral",
        },
        "in-progress": {
          label: "In Progress",
          icon: "clock",
          color: "#09f",
          tone: "info",
        },
        done: { label: "Done", icon: "check", color: "#0a0", tone: "success" },
      },
    },
    priority: { type: "string", enum: ["low", "high"] },
    assignee: {
      anyOf: [
        { type: "array", items: { type: "string", format: "identity" } },
        { type: "string", format: "identities" },
      ],
    },
    blockedBy: { type: "array", items: { type: "string", format: "ref" } },
    lockedField: { type: "string", readOnly: true },
  },
};

test("resolveGroupBy auto-picks first enum, supports explicit groupBy, rejects multi-valued, detects editable and required", async () => {
  env.setSchema("issue", boardIssueSchema);

  const res = await env.lua(`
    local items = {
      { ref = "i1", status = "todo", priority = "high", lockedField = "x", custom = "alpha" },
    }
    local autoSpec, autoErr = boardKit.lanes.resolveGroupBy("issue", items, {})
    local expSpec, expErr = boardKit.lanes.resolveGroupBy("issue", items, { groupBy = "priority" })
    local infSpec, infErr = boardKit.lanes.resolveGroupBy("issue", items, { groupBy = "custom" })
    local roPropSpec = boardKit.lanes.resolveGroupBy("issue", items, { groupBy = "lockedField" })
    local roOptSpec = boardKit.lanes.resolveGroupBy("issue", items, { groupBy = "priority", readOnly = true })
    local _, badAssignee = boardKit.lanes.resolveGroupBy("issue", items, { groupBy = "assignee" })
    local _, badBlocked = boardKit.lanes.resolveGroupBy("issue", items, { groupBy = "blockedBy" })
    local _, badTableVal = boardKit.lanes.resolveGroupBy("issue", {
      { ref = "i2", untypedList = { "a", "b" } },
    }, { groupBy = "untypedList" })
    local _, badUnknown = boardKit.lanes.resolveGroupBy("issue", items, { groupBy = "nope" })
    local _, badEmpty = boardKit.lanes.resolveGroupBy("issue", items, { groupBy = "" })
    local _, noTagNoGroup = boardKit.lanes.resolveGroupBy(nil, items, {})

    out = {
      auto = autoSpec and {
        attribute = autoSpec.attribute,
        label = autoSpec.label,
        kind = autoSpec.kind,
        inferred = autoSpec.inferred,
        editable = autoSpec.editable,
        required = autoSpec.required,
      },
      autoErr = autoErr,
      exp = expSpec and {
        attribute = expSpec.attribute,
        editable = expSpec.editable,
        required = expSpec.required,
      },
      expErr = expErr,
      inf = infSpec and {
        attribute = infSpec.attribute,
        inferred = infSpec.inferred,
        editable = infSpec.editable,
        required = infSpec.required,
      },
      infErr = infErr,
      roPropEditable = roPropSpec and roPropSpec.editable,
      roOptEditable = roOptSpec and roOptSpec.editable,
      badAssignee = badAssignee,
      badBlocked = badBlocked,
      badTableVal = badTableVal,
      badUnknown = badUnknown,
      badEmpty = badEmpty,
      noTagNoGroup = noTagNoGroup,
    }
  `);

  expect(res.autoErr).toBeUndefined();
  expect(res.auto).toEqual({
    attribute: "status",
    label: "Status",
    kind: "enum",
    inferred: false,
    editable: true,
    required: true,
  });
  expect(res.expErr).toBeUndefined();
  expect(res.exp).toEqual({
    attribute: "priority",
    editable: true,
    required: false,
  });
  expect(res.infErr).toBeUndefined();
  expect(res.inf).toEqual({
    attribute: "custom",
    inferred: true,
    editable: false,
    required: false,
  });
  expect(res.roPropEditable).toBe(false);
  expect(res.roOptEditable).toBe(false);
  expect(res.badAssignee).toBe(
    'widgets.board: groupBy attribute "assignee" must be single-valued',
  );
  expect(res.badBlocked).toBe(
    'widgets.board: groupBy attribute "blockedBy" must be single-valued',
  );
  expect(res.badTableVal).toBe(
    'widgets.board: groupBy attribute "untypedList" must be single-valued',
  );
  expect(res.badUnknown).toMatch(/nope/);
  expect(res.badEmpty).toBe("widgets.board: groupBy must be an attribute name");
  expect(res.noTagNoGroup).toBe("widgets.board: specify groupBy");

  env.setSchema("plain", {
    type: "object",
    properties: { title: { type: "string" } },
  });
  const noEnum = await env.lua(`
    local _, err = boardKit.lanes.resolveGroupBy("plain", {}, {})
    out = err
  `);
  expect(noEnum).toBe(
    "widgets.board: specify groupBy (tag plain has no enum property)",
  );
});

test("buildColumns preserves schema order, inherits metadata, supports explicit columns, and dynamic unset/other lanes", async () => {
  env.setSchema("issue", boardIssueSchema);

  const res = await env.lua(`
    local items = {
      { ref = "a", status = "todo" },
      { ref = "b", status = "mystery" },
    }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local modelNoUnset = boardKit.lanes.model({
      items = items,
      groupSpec = groupSpec,
      columns = cols,
      explicitColumns = false,
      view = { collapsed = {} },
      ranked = false,
    })
    local colSummaries = {}
    for i, c in ipairs(modelNoUnset.columns()) do
      colSummaries[i] = {
        value = c.value,
        label = c.label,
        icon = c.icon,
        color = c.color,
        tone = c.tone,
        kind = c.kind,
        count = #modelNoUnset.cards(c.key),
      }
    end

    -- Add an unset item -> No Status lane appears
    local itemsWithUnset = {
      { ref = "a", status = "todo" },
      { ref = "b", status = "mystery" },
      { ref = "c" },
    }
    local modelWithUnset = boardKit.lanes.model({
      items = itemsWithUnset,
      groupSpec = groupSpec,
      columns = cols,
      explicitColumns = false,
      view = { collapsed = {} },
      ranked = false,
    })
    local unsetKinds = {}
    for i, c in ipairs(modelWithUnset.columns()) do
      unsetKinds[i] = { kind = c.kind, label = c.label }
    end

    -- Explicit columns subset/reorder/override/collapsed excludes unknown values (no Other lane)
    local expCols = boardKit.lanes.buildColumns(groupSpec, itemsWithUnset, {
      { value = "done", collapsed = true, label = "Finished" },
      "todo",
    })
    local expModel = boardKit.lanes.model({
      items = itemsWithUnset,
      groupSpec = groupSpec,
      columns = expCols,
      explicitColumns = true,
      view = { collapsed = {} },
      ranked = false,
    })
    local expSummaries = {}
    for i, c in ipairs(expModel.columns()) do
      expSummaries[i] = {
        value = c.value,
        label = c.label,
        icon = c.icon,
        color = c.color,
        tone = c.tone,
        kind = c.kind,
        collapsed = expModel.isCollapsed(c),
        count = #expModel.cards(c.key),
      }
    end

    out = {
      colSummaries = colSummaries,
      unsetKinds = unsetKinds,
      expSummaries = expSummaries,
      mysteryLane = expModel.laneOf(itemsWithUnset[2]) == nil,
    }
  `);

  expect(res.colSummaries).toEqual([
    {
      value: "todo",
      label: "To Do",
      icon: "circle",
      color: "#666",
      tone: "neutral",
      kind: "normal",
      count: 1,
    },
    {
      value: "in-progress",
      label: "In Progress",
      icon: "clock",
      color: "#09f",
      tone: "info",
      kind: "normal",
      count: 0,
    },
    {
      value: "done",
      label: "Done",
      icon: "check",
      color: "#0a0",
      tone: "success",
      kind: "normal",
      count: 0,
    },
    {
      label: "Other",
      kind: "other",
      count: 1,
    },
  ]);

  expect(res.unsetKinds).toEqual([
    { kind: "normal", label: "To Do" },
    { kind: "normal", label: "In Progress" },
    { kind: "normal", label: "Done" },
    { kind: "unset", label: "No Status" },
    { kind: "other", label: "Other" },
  ]);

  expect(res.expSummaries).toEqual([
    {
      value: "done",
      label: "Finished",
      icon: "check",
      color: "#0a0",
      tone: "success",
      kind: "normal",
      collapsed: true,
      count: 0,
    },
    {
      value: "todo",
      label: "To Do",
      icon: "circle",
      color: "#666",
      tone: "neutral",
      kind: "normal",
      collapsed: false,
      count: 1,
    },
    {
      label: "No Status",
      kind: "unset",
      collapsed: false,
      count: 1,
    },
  ]);
  expect(res.mysteryLane).toBe(true);
});

test("buildColumns avoids key collisions between boolean and string and rejects invalid explicit columns", async () => {
  const res = await env.lua(`
    local items = {
      { ref = "a", flag = true },
      { ref = "b", flag = "true" },
    }
    local groupSpec = boardKit.lanes.resolveGroupBy(nil, items, { groupBy = "flag" })
    local cols, err = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local _, dupErr = boardKit.lanes.buildColumns(groupSpec, items, { "a", "a" })
    local _, emptyErr = boardKit.lanes.buildColumns(groupSpec, items, {})
    local _, tableErr = boardKit.lanes.buildColumns(groupSpec, items, { { value = {} } })
    out = {
      err = err,
      n = #cols,
      k1 = cols[1].key,
      k2 = cols[2].key,
      distinctKeys = cols[1].key ~= cols[2].key,
      dupErr = dupErr,
      emptyErr = emptyErr,
      tableErr = tableErr,
    }
  `);
  expect(res.err).toBeUndefined();
  expect(res.n).toBe(2);
  expect(res.distinctKeys).toBe(true);
  expect(res.dupErr).toMatch(/duplicate/i);
  expect(res.emptyErr).toBeDefined();
  expect(res.tableErr).toBeDefined();
});

test("canDropInLane enforces editable, readOnly, Other, and required unset rules", async () => {
  env.setSchema("issue", boardIssueSchema);

  const res = await env.lua(`
    local items = {
      { ref = "a", status = "todo", priority = "low", custom = "x" },
      { ref = "b", status = "mystery" },
      { ref = "c" },
    }
    local reqSpec = boardKit.lanes.resolveGroupBy("issue", items, { groupBy = "status" })
    local reqCols = boardKit.lanes.buildColumns(reqSpec, items, nil)
    local reqModel = boardKit.lanes.model({
      items = items, groupSpec = reqSpec, columns = reqCols, explicitColumns = false,
      view = { collapsed = {} }, ranked = false,
    })
    local optSpec = boardKit.lanes.resolveGroupBy("issue", items, { groupBy = "priority" })
    local optCols = boardKit.lanes.buildColumns(optSpec, items, nil)
    local optModel = boardKit.lanes.model({
      items = items, groupSpec = optSpec, columns = optCols, explicitColumns = false,
      view = { collapsed = {} }, ranked = false,
    })
    local roModel = boardKit.lanes.model({
      items = items, groupSpec = optSpec, columns = optCols, explicitColumns = false,
      view = { collapsed = {} }, ranked = false, readOnly = true,
    })
    local infSpec = boardKit.lanes.resolveGroupBy("issue", items, { groupBy = "custom" })
    local infCols = boardKit.lanes.buildColumns(infSpec, items, nil)
    local infModel = boardKit.lanes.model({
      items = items, groupSpec = infSpec, columns = infCols, explicitColumns = false,
      view = { collapsed = {} }, ranked = false,
    })

    local function colByKind(m, kind)
      for _, c in ipairs(m.columns()) do if c.kind == kind then return c end end
    end

    out = {
      reqNormal = reqModel.canDropInLane(colByKind(reqModel, "normal")),
      reqUnset = reqModel.canDropInLane(colByKind(reqModel, "unset")),
      reqOther = reqModel.canDropInLane(colByKind(reqModel, "other")),
      optNormal = optModel.canDropInLane(colByKind(optModel, "normal")),
      optUnset = optModel.canDropInLane(colByKind(optModel, "unset")),
      roNormal = roModel.canDropInLane(colByKind(roModel, "normal")),
      infNormal = infModel.canDropInLane(colByKind(infModel, "normal")),
      nilCol = optModel.canDropInLane(nil),
    }
  `);

  expect(res).toEqual({
    reqNormal: true,
    reqUnset: false,
    reqOther: false,
    optNormal: true,
    optUnset: true,
    roNormal: false,
    infNormal: false,
    nilCol: false,
  });
});

test("model.moveToLane handles unranked cross-column moves, unset removal, prepend into unranked, and append below unranked", async () => {
  env.setSchema("issue", {
    type: "object",
    properties: {
      status: { type: "string", enum: ["todo", "in-progress", "done"] },
    },
  });

  // 1. Unranked cross-column move emits 1 object.update setting [groupBy]
  const unrankedRes = await env.lua(`
    local items = {
      { ref = "a", status = "todo" },
      { ref = "b", status = "in-progress" },
    }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local m = boardKit.lanes.model({
      items = items, groupSpec = groupSpec, columns = cols, explicitColumns = false,
      view = { collapsed = {} }, ranked = false,
    })
    local changes = 0
    local ok = m.moveToLane(items[1], cols[2], { mode = "append" }, function() changes = changes + 1 end)
    out = {
      ok = ok,
      changes = changes,
      laneAfter = m.laneOf(items[1]) == cols[2].key,
    }
  `);
  expect(unrankedRes).toEqual({ ok: true, changes: 1, laneAfter: true });
  expect(env.updatesLog).toEqual([
    { target: { ref: "a", status: "todo" }, patch: { status: "in-progress" } },
  ]);

  // 2. Cross-column move to No Status emits { remove = { groupBy } }
  env.reset();
  env.setSchema("issue", {
    type: "object",
    properties: {
      status: { type: "string", enum: ["todo", "done"] },
    },
  });
  const unsetRes = await env.lua(`
    local items = {
      { ref = "a", status = "todo" },
      { ref = "u" },
    }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local m = boardKit.lanes.model({
      items = items, groupSpec = groupSpec, columns = cols, explicitColumns = false,
      view = { collapsed = {} }, ranked = false,
    })
    local unsetCol = m.columnByKey("__unset__")
    local ok = m.moveToLane(items[1], unsetCol, { mode = "append" }, function() end)
    out = { ok = ok, laneAfter = m.laneOf(items[1]) }
  `);
  expect(unsetRes).toEqual({ ok: true, laneAfter: "__unset__" });
  expect(env.updatesLog).toEqual([
    {
      target: { ref: "a", status: "todo" },
      patch: {},
      options: { remove: ["status"] },
    },
  ]);

  // 3. Collapsed-rail mode="prepend" into a lane with 5 unranked items emits ONLY 1 update with status + rank=1000
  env.reset();
  env.setSchema("issue", boardIssueSchema);
  const prependRes = await env.lua(`
    local items = {
      { ref = "card", status = "todo" },
      { ref = "u1", status = "in-progress" },
      { ref = "u2", status = "in-progress" },
      { ref = "u3", status = "in-progress" },
      { ref = "u4", status = "in-progress" },
      { ref = "u5", status = "in-progress" },
    }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local m = boardKit.lanes.model({
      items = items, groupSpec = groupSpec, columns = cols, explicitColumns = false,
      view = { collapsed = {} }, ranked = true, rankAttribute = "rank",
    })
    local ok = m.moveToLane(items[1], cols[2], { mode = "prepend" }, function() end)
    local laneCards = m.cards(cols[2].key)
    local refs = {}
    for i, c in ipairs(laneCards) do refs[i] = c.ref end
    out = { ok = ok, refs = refs }
  `);
  expect(prependRes).toEqual({
    ok: true,
    refs: ["card", "u1", "u2", "u3", "u4", "u5"],
  });
  expect(env.updatesLog).toEqual([
    {
      target: { ref: "card", status: "todo" },
      patch: { status: "in-progress", rank: 1000 },
    },
  ]);

  // 4. Expanded-lane mode="append" below unranked items emits 1 update setting status and remove = { "rank" }
  env.reset();
  env.setSchema("issue", boardIssueSchema);
  const appendRes = await env.lua(`
    local items = {
      { ref = "card", status = "todo", rank = 500 },
      { ref = "u1", status = "in-progress" },
      { ref = "u2", status = "in-progress" },
    }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local m = boardKit.lanes.model({
      items = items, groupSpec = groupSpec, columns = cols, explicitColumns = false,
      view = { collapsed = {} }, ranked = true, rankAttribute = "rank",
    })
    local ok = m.moveToLane(items[1], cols[2], { mode = "append" }, function() end)
    local laneCards = m.cards(cols[2].key)
    local refs = {}
    for i, c in ipairs(laneCards) do refs[i] = c.ref end
    out = { ok = ok, refs = refs }
  `);
  expect(appendRes).toEqual({
    ok: true,
    refs: ["card", "u1", "u2"],
  });
  expect(env.updatesLog).toEqual([
    {
      target: { ref: "card", status: "todo", rank: 500 },
      patch: { status: "in-progress" },
      options: { remove: ["rank"] },
    },
  ]);

  // 5. Cross-lane append of an UNRANKED card below unranked items does NOT include remove = { "rank" }
  env.reset();
  env.setSchema("issue", boardIssueSchema);
  const appendUnrankedRes = await env.lua(`
    local items = {
      { ref = "card", status = "todo" },
      { ref = "u1", status = "in-progress" },
      { ref = "u2", status = "in-progress" },
    }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local m = boardKit.lanes.model({
      items = items, groupSpec = groupSpec, columns = cols, explicitColumns = false,
      view = { collapsed = {} }, ranked = true, rankAttribute = "rank",
    })
    local ok = m.moveToLane(items[1], cols[2], { mode = "append" }, function() end)
    out = { ok = ok, laneAfter = m.laneOf(items[1]) }
  `);
  expect(appendUnrankedRes).toEqual({
    ok: true,
    laneAfter: "string:in-progress",
  });
  expect(env.updatesLog).toEqual([
    {
      target: { ref: "card", status: "todo" },
      patch: { status: "in-progress" },
    },
  ]);

  // 6. busy is true during notify() and resets even if changed() throws
  env.reset();
  env.setSchema("issue", boardIssueSchema);
  const busyRes = await env.lua(`
    local items = {
      { ref = "a", status = "todo", rank = 1000 },
      { ref = "b", status = "todo", rank = 2000 },
    }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local m = boardKit.lanes.model({
      items = items, groupSpec = groupSpec, columns = cols, explicitColumns = false,
      view = { collapsed = {} }, ranked = true, rankAttribute = "rank",
    })
    local reentrantOk
    local ok1 = m.moveToLane(items[1], cols[2], { mode = "prepend" }, function()
      reentrantOk = m.moveToLane(items[2], cols[2], { mode = "prepend" }, function() end)
    end)
    local threwOk = pcall(function()
      m.moveToLane(items[2], cols[2], { mode = "prepend" }, function()
        error("notify failed")
      end)
    end)
    local afterErrOk = m.moveToLane(items[2], cols[2], { mode = "prepend" }, function() end)
    out = {
      ok1 = ok1,
      reentrantOk = reentrantOk,
      threwOk = threwOk,
      afterErrOk = afterErrOk,
    }
  `);
  expect(busyRes).toEqual({
    ok1: true,
    reentrantOk: false,
    threwOk: false,
    afterErrOk: true,
  });
});

test("model.moveToLane card-relative before between [10, 11] emits atomic write + neighbor spread, and rolls back cleanly on write #1 or write #2 failure", async () => {
  env.setSchema("issue", boardIssueSchema);

  // Success path
  const okRes = await env.lua(`
    local items = {
      { ref = "card", status = "todo", rank = 500 },
      { ref = "a", status = "in-progress", rank = 10 },
      { ref = "b", status = "in-progress", rank = 11 },
    }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local m = boardKit.lanes.model({
      items = items, groupSpec = groupSpec, columns = cols, explicitColumns = false,
      view = { collapsed = {} }, ranked = true, rankAttribute = "rank",
    })
    local ok = m.moveToLane(items[1], cols[2], { mode = "before", targetItem = items[3] }, function() end)
    local refs = {}
    for i, c in ipairs(m.cards(cols[2].key)) do refs[i] = c.ref end
    out = { ok = ok, refs = refs }
  `);
  expect(okRes).toEqual({ ok: true, refs: ["a", "card", "b"] });
  expect(env.updatesLog.length).toBeGreaterThanOrEqual(2);
  const cardWrite = env.updatesLog.find((u) => u.target.ref === "card");
  expect(cardWrite?.patch.status).toBe("in-progress");
  expect(typeof cardWrite?.patch.rank).toBe("number");

  // Write #1 fails (failNextUpdates(0)): everything rolls back, card returns to todo at rank 500
  env.reset();
  env.setSchema("issue", boardIssueSchema);
  env.failNextUpdates(0);
  const fail1Res = await env.lua(`
    local items = {
      { ref = "card", status = "todo", rank = 500 },
      { ref = "a", status = "in-progress", rank = 10 },
      { ref = "b", status = "in-progress", rank = 11 },
    }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local m = boardKit.lanes.model({
      items = items, groupSpec = groupSpec, columns = cols, explicitColumns = false,
      view = { collapsed = {} }, ranked = true, rankAttribute = "rank",
    })
    local changes = 0
    local duringLane
    local ok, err = m.moveToLane(items[1], cols[2], { mode = "before", targetItem = items[3] }, function()
      changes = changes + 1
      if changes == 1 then duringLane = m.laneOf(items[1]) end
    end)
    out = {
      ok = ok,
      err = tostring(err),
      changes = changes,
      duringLane = duringLane == cols[2].key,
      afterLane = m.laneOf(items[1]) == cols[1].key,
      afterCardRank = m.overlay.view(items[1]).rank,
      afterARank = m.overlay.view(items[2]).rank,
      afterBRank = m.overlay.view(items[3]).rank,
    }
  `);
  expect(fail1Res).toEqual({
    ok: false,
    err: expect.stringMatching(/disk full/),
    changes: 2,
    duringLane: true,
    afterLane: true,
    afterCardRank: 500,
    afterARank: 10,
    afterBRank: 11,
  });
  expect(env.updatesLog).toEqual([]);

  // Write #2 fails (failNextUpdates(1)): write #1 (neighbor a) persisted, writes #2 (card) & #3 (neighbor b) rolled back cleanly
  env.reset();
  env.setSchema("issue", boardIssueSchema);
  env.failNextUpdates(1);
  const fail2Res = await env.lua(`
    local items = {
      { ref = "card", status = "todo", rank = 500 },
      { ref = "a", status = "in-progress", rank = 10 },
      { ref = "b", status = "in-progress", rank = 11 },
    }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local m = boardKit.lanes.model({
      items = items, groupSpec = groupSpec, columns = cols, explicitColumns = false,
      view = { collapsed = {} }, ranked = true, rankAttribute = "rank",
    })
    local changes = 0
    local ok, err = m.moveToLane(items[1], cols[2], { mode = "before", targetItem = items[3] }, function()
      changes = changes + 1
    end)
    out = {
      ok = ok,
      err = tostring(err),
      changes = changes,
      afterLane = m.laneOf(items[1]) == cols[1].key,
      afterCardRank = m.overlay.view(items[1]).rank,
      afterARank = m.overlay.view(items[2]).rank,
      afterBRank = m.overlay.view(items[3]).rank,
    }
  `);
  expect(fail2Res.ok).toBe(false);
  expect(fail2Res.err).toMatch(/disk full/);
  expect(fail2Res.changes).toBe(2);
  expect(fail2Res.afterLane).toBe(true);
  expect(fail2Res.afterCardRank).toBe(500);
  expect(fail2Res.afterARank).toBe(1000);
  expect(fail2Res.afterBRank).toBe(11);
  expect(env.updatesLog).toEqual([
    {
      target: { ref: "a", status: "in-progress", rank: 10 },
      patch: { rank: 1000 },
    },
  ]);
});

test("toggleCollapsed persists in view.collapsed across fresh model construction", async () => {
  env.setSchema("issue", boardIssueSchema);
  const res = await env.lua(`
    local items = { { ref = "a", status = "todo" } }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local view = { collapsed = {} }
    local m1 = boardKit.lanes.model({
      items = items, groupSpec = groupSpec, columns = cols, explicitColumns = false,
      view = view, ranked = false,
    })
    local before = m1.isCollapsed(cols[1])
    local afterToggle = m1.toggleCollapsed(cols[1])
    local m2 = boardKit.lanes.model({
      items = items, groupSpec = groupSpec, columns = cols, explicitColumns = false,
      view = view, ranked = false,
    })
    local inM2 = m2.isCollapsed(cols[1])
    local toggledBack = m2.toggleCollapsed(cols[1])
    out = {
      before = before,
      afterToggle = afterToggle,
      inM2 = inM2,
      toggledBack = toggledBack,
    }
  `);
  expect(res).toEqual({
    before: false,
    afterToggle: true,
    inM2: true,
    toggledBack: false,
  });
});

test("model handles same-lane before, same-lane prepend/append, non-enum all-unset, and resolveGroupBy with explicit columns", async () => {
  env.setSchema("issue", boardIssueSchema);

  const res = await env.lua(`
    -- resolveGroupBy with unknown attr succeeds when columns are explicitly provided
    local expSpec, expErr = boardKit.lanes.resolveGroupBy("issue", {}, {
      groupBy = "stage",
      columns = { "one", "two" },
    })

    -- non-enum attribute where all items are unset -> base columns empty, unset lane holds items
    local unsetItems = { { ref = "u1", stage = "" }, { ref = "u2" } }
    local nsSpec = boardKit.lanes.resolveGroupBy(nil, unsetItems, { groupBy = "stage" })
    local nsCols = boardKit.lanes.buildColumns(nsSpec, unsetItems, nil)
    local nsModel = boardKit.lanes.model({
      items = unsetItems, groupSpec = nsSpec, columns = nsCols, explicitColumns = false,
      view = { collapsed = {} }, ranked = false,
    })

    -- same-lane moves: before + prepend + append below unranked
    local items = {
      { ref = "a", status = "todo", rank = 1000 },
      { ref = "b", status = "todo", rank = 2000 },
      { ref = "u", status = "todo" },
    }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local m = boardKit.lanes.model({
      items = items, groupSpec = groupSpec, columns = cols, explicitColumns = false,
      view = { collapsed = {} }, ranked = true, rankAttribute = "rank",
    })
    local okWithin = m.moveToLane(items[2], cols[1], { mode = "before", targetItem = items[1] }, function() end)
    local afterWithin = {}
    for i, c in ipairs(m.cards(cols[1].key)) do afterWithin[i] = c.ref end

    -- same-lane append below unranked removes rank from ranked item b
    local okAppend = m.moveToLane(items[2], cols[1], { mode = "append" }, function() end)
    local afterAppend = {}
    for i, c in ipairs(m.cards(cols[1].key)) do afterAppend[i] = c.ref end

    out = {
      expErr = expErr,
      expInferred = expSpec.inferred,
      expEditable = expSpec.editable,
      nsBaseCount = #nsCols,
      nsModelCols = #nsModel.columns(),
      nsUnsetCount = #nsModel.cards("__unset__"),
      okWithin = okWithin,
      afterWithin = afterWithin,
      okAppend = okAppend,
      afterAppend = afterAppend,
    }
  `);

  expect(res).toEqual({
    expInferred: true,
    expEditable: false,
    nsBaseCount: 0,
    nsModelCols: 1,
    nsUnsetCount: 2,
    okWithin: true,
    afterWithin: ["b", "a", "u"],
    okAppend: true,
    afterAppend: ["a", "b", "u"],
  });
  expect(env.updatesLog).toEqual([
    { target: { ref: "b", status: "todo", rank: 2000 }, patch: { rank: 0 } },
    {
      target: { ref: "b", status: "todo", rank: 2000 },
      patch: {},
      options: { remove: ["rank"] },
    },
  ]);
});

test("model.moveToLane handles boolean false columns without falling back to nil", async () => {
  env.setSchema("task", {
    type: "object",
    properties: {
      done: { type: "boolean", title: "Done" },
    },
  });

  const res = await env.lua(`
    local items = {
      { ref = "t1", done = true },
      { ref = "t2", done = false },
    }
    local groupSpec = boardKit.lanes.resolveGroupBy("task", items, { groupBy = "done" })
    local cols = boardKit.lanes.buildColumns(groupSpec, items, {
      { value = false, label = "Open" },
      { value = true, label = "Done" },
    })
    local m = boardKit.lanes.model({
      items = items, groupSpec = groupSpec, columns = cols, explicitColumns = true,
      view = { collapsed = {} }, ranked = true, rankAttribute = "rank",
    })
    local falseCol = m.columnByKey("boolean:false")
    local ok = m.moveToLane(items[1], falseCol, { mode = "prepend" }, function() end)
    out = {
      ok = ok,
      laneAfter = m.laneOf(items[1]),
      overlayVal = m.overlay.view(items[1]).done,
      falseCount = #m.cards("boolean:false"),
    }
  `);

  expect(res).toEqual({
    ok: true,
    laneAfter: "boolean:false",
    overlayVal: false,
    falseCount: 2,
  });
  expect(env.updatesLog).toEqual([
    {
      target: { ref: "t1", done: true },
      patch: { done: false, rank: 1000 },
    },
  ]);

  // Also test unranked moveToLane onto boolean:false
  env.reset();
  env.setSchema("task", {
    type: "object",
    properties: {
      done: { type: "boolean", title: "Done" },
    },
  });
  const unrankedBoolRes = await env.lua(`
    local items = {
      { ref = "t1", done = true },
      { ref = "t2", done = false },
    }
    local groupSpec = boardKit.lanes.resolveGroupBy("task", items, { groupBy = "done" })
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local m = boardKit.lanes.model({
      items = items, groupSpec = groupSpec, columns = cols, explicitColumns = false,
      view = { collapsed = {} }, ranked = false,
    })
    local falseCol = m.columnByKey("boolean:false")
    local ok = m.moveToLane(items[1], falseCol, { mode = "append" }, function() end)
    out = {
      ok = ok,
      laneAfter = m.laneOf(items[1]),
      overlayVal = m.overlay.view(items[1]).done,
    }
  `);
  expect(unrankedBoolRes).toEqual({
    ok: true,
    laneAfter: "boolean:false",
    overlayVal: false,
  });
  expect(env.updatesLog).toEqual([
    {
      target: { ref: "t1", done: true },
      patch: { done: false },
    },
  ]);
});
