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
