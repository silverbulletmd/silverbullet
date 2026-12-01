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

// Builds `rows` (a row model) over `items` with `columns`, then runs `body`;
// `names(list)` turns a list of rows into their names
async function withRows(opts: string, body: string) {
  return await env.lua(`
    local items = {
      { name = "a", ref = "a", n = 3, rank = 2000 },
      { name = "b", ref = "b", n = 1 },
      { name = "c", ref = "c", n = 2, rank = 1000 },
    }
    local columns = dataKit.model.fields("widgets.table", nil, items, {
      { attribute = "name", filter = true }, { attribute = "n", sortable = true } })
    local view = { filters = {}, edited = {} }
    local rows = tableKit.data.rows({ items = items, columns = columns, view = view ${opts} })
    local function names(list)
      local out = {}
      for i, r in ipairs(list) do out[i] = r.name end
      return out
    end
    ${body}
  `);
}

test("the overlay shows pending values, removals included, and restores them", async () => {
  const res = await env.lua(`
    local o = tableKit.data.rows({ items = {}, columns = {}, view = { filters = {}, edited = {} } }).overlay
    local item = { a = 1, b = 2 }
    local prevA = o.set(item, "a", 10)
    o.set(item, "b", nil)
    local view = o.view(item)
    o.restore(item, "a", prevA)
    out = { viewA = view.a, viewB = view.b == nil, restoredA = o.view(item).a,
      itemA = item.a, itemB = item.b }
  `);
  expect(res).toEqual({
    viewA: 10,
    viewB: true,
    restoredA: 1,
    itemA: 1,
    itemB: 2,
  });
});

test("ordered() is query order, rank order when ranked, and the pending ranks count", async () => {
  const res = await withRows(
    ", ranked = true, rankAttribute = 'rank'",
    `
    local before = names(rows.ordered())
    rows.overlay.set(items[2], "rank", 500)
    out = { before = before, after = names(rows.ordered()) }
  `,
  );
  expect(res).toEqual({ before: ["c", "a", "b"], after: ["b", "c", "a"] });
  const plain = await withRows("", `out = names(rows.ordered())`);
  expect(plain).toEqual(["a", "b", "c"]);
});

test("cycle sorts by the shown values: ascending, descending, off", async () => {
  const res = await withRows(
    "",
    `
    local sorted = {}
    rows.overlay.set(items[1], "n", 0)
    for i = 1, 3 do
      rows.cycle(columns[2])
      sorted[i] = { names(rows.ordered()), view.sort and view.sort.direction or "off" }
    end
    out = sorted
  `,
  );
  expect(res).toEqual([
    [["a", "b", "c"], "asc"],
    [["c", "b", "a"], "desc"],
    [["a", "b", "c"], "off"],
  ]);
});

// visible() lists the queried items; the edit is in the overlay
test("visible() applies filters but keeps edited rows that stopped matching, until a filter changes", async () => {
  const res = await withRows(
    "",
    `
    rows.setFilter(dataKit.model.stateKey(columns[1]), { text = "a" })
    local filtered = names(rows.visible())
    rows.overlay.set(items[1], "name", "z")
    rows.markEdited(items[1])
    local _, stale = rows.shows(items[1])
    local kept = names(rows.visible())
    rows.setFilter(dataKit.model.stateKey(columns[1]), { text = "a" })
    out = { filtered = filtered, kept = kept, stale = stale,
      after = #rows.visible(), filtering = rows.filtering() }
    rows.clearFilters()
    out.cleared = names(rows.visible())
  `,
  );
  expect(res).toEqual({
    filtered: ["a"],
    kept: ["a"],
    stale: true,
    after: 0,
    filtering: true,
    cleared: ["a", "b", "c"],
  });
});

test("move writes ranks optimistically, and a failed write takes back the rest", async () => {
  env.failNextUpdates(0);
  const res = await withRows(
    ", ranked = true, rankAttribute = 'rank'",
    `
    local changes = 0
    local during
    local ok, err = rows.move(items[2], items[3], true, function()
      changes = changes + 1
      if changes == 1 then during = names(rows.ordered()) end
    end)
    out = { ok = ok, err = tostring(err), changes = changes, during = during,
      after = names(rows.ordered()) }
  `,
  );
  expect(res).toEqual({
    ok: false,
    err: expect.stringMatching(/disk full/),
    changes: 2,
    during: ["b", "c", "a"],
    after: ["c", "a", "b"],
  });

  env.reset();
  const saved = await withRows(
    ", ranked = true, rankAttribute = 'rank'",
    `
    local ok = rows.move(items[2], items[3], true, function() end)
    out = { ok = ok, after = names(rows.ordered()), key = rows.overlay.key(items[2]) }
  `,
  );
  expect(saved).toEqual({ ok: true, after: ["b", "c", "a"], key: "b" });
  expect(env.updatesLog.map((u) => u.patch)).toEqual([{ rank: 0 }]);
});

test("a move that fails midway keeps the ranks written and takes back the rest", async () => {
  // No room between 1 and 2: the move rewrites all three ranks
  env.failNextUpdates(1);
  const res = await env.lua(`
    local items = { { name = "a", rank = 1 }, { name = "b", rank = 2 }, { name = "c", rank = 3 } }
    local rows = tableKit.data.rows({ items = items, columns = {},
      view = { filters = {}, edited = {} }, ranked = true })
    local ok = rows.move(items[3], items[2], true, function() end)
    local after = {}
    for i, r in ipairs(rows.ordered()) do after[i] = r.name end
    out = { ok = ok, after = after }
  `);
  // a's write (1000) went through; c and b are back at 3 and 2
  expect(res).toEqual({ ok: false, after: ["b", "c", "a"] });
  expect(env.updatesLog.map((u) => [u.target.name, u.patch])).toEqual([
    ["a", { rank: 1000 }],
  ]);
});
