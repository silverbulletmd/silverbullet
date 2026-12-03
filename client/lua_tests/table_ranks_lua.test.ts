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

/**
 * Moves item `from` to position `to` (1-based) of `items` (a Lua table
 * literal of `{ name, rank? }`, in rank order) through a ranked row model,
 * returning the order afterwards and the rank writes it made
 */
async function planMove(items: string, from: number, to: number) {
  env.updatesLog.length = 0;
  const next = await env.lua(`
    local items = ${items}
    local rows = tableKit.data.rows({ items = items, columns = {},
      view = { filters = {}, edited = {} }, ranked = true })
    rows.move(items[${from}], items[${to}], ${to < from}, function() end)
    local next = {}
    for i, item in ipairs(rows.ordered()) do next[i] = item.name end
    out = next
  `);
  const updates = env.updatesLog.map((u) => ({
    name: u.target.name as string,
    rank: u.patch.rank as number,
  }));
  return { next: next as string[], updates };
}

test("planMove writes the fewest ranks it can", async () => {
  // Unranked list: the moved item alone gets a rank
  expect(
    await planMove(`{ { name = "a" }, { name = "b" }, { name = "c" } }`, 3, 1),
  ).toEqual({
    next: ["c", "a", "b"],
    updates: [{ name: "c", rank: 1000 }],
  });

  const ranked = `{ { name = "a", rank = 1000 }, { name = "b", rank = 2000 }, { name = "c", rank = 3000 } }`;
  // Between two ranks: their midpoint
  expect(await planMove(ranked, 3, 2)).toEqual({
    next: ["a", "c", "b"],
    updates: [{ name: "c", rank: 1500 }],
  });
  // Past the end: one step further
  expect(await planMove(ranked, 1, 3)).toEqual({
    next: ["b", "c", "a"],
    updates: [{ name: "a", rank: 4000 }],
  });

  // Below the last ranked item, above unranked ones: one step past it
  expect(
    await planMove(
      `{ { name = "a", rank = 1000 }, { name = "b", rank = 2000 }, { name = "c" }, { name = "d" } }`,
      4,
      3,
    ),
  ).toEqual({
    next: ["a", "b", "d", "c"],
    updates: [{ name: "d", rank: 3000 }],
  });

  // All unranked, moving down: an unranked item can't anchor, so the items
  // up to the drop point get ranks
  expect(
    await planMove(`{ { name = "a" }, { name = "b" }, { name = "c" } }`, 1, 2),
  ).toEqual({
    next: ["b", "a", "c"],
    updates: [
      { name: "b", rank: 1000 },
      { name: "a", rank: 2000 },
    ],
  });

  // No whole number between 1000 and 1001: the neighbors are spread out
  const tight = await planMove(
    `{ { name = "a", rank = 1000 }, { name = "b", rank = 1001 }, { name = "c", rank = 2000 } }`,
    3,
    2,
  );
  expect(tight.next).toEqual(["a", "c", "b"]);
  const ranks: Record<string, number> = { a: 1000, b: 1001, c: 2000 };
  for (const u of tight.updates) {
    expect(Number.isInteger(u.rank)).toBe(true);
    ranks[u.name] = u.rank;
  }
  expect(ranks.a).toBeLessThan(ranks.c);
  expect(ranks.c).toBeLessThan(ranks.b);

  // Dropping an item on itself writes nothing
  expect(await planMove(`{ { name = "a" }, { name = "b" } }`, 1, 1)).toEqual({
    next: ["a", "b"],
    updates: [],
  });
});

test("rank order puts ranked items first, ignores ranks that aren't numbers and keeps ties in order", async () => {
  expect(
    await env.lua(`
    local rows = tableKit.data.rows({ items = {
        {name="u1"}, {name="r3", rank=3}, {name="u2"}, {name="r1", rank=1}, {name="s", rank="2"} },
      columns = {}, view = { filters = {}, edited = {} }, ranked = true })
    local names = {}
    for i, r in ipairs(rows.ordered()) do names[i] = r.name end
    out = names
  `),
  ).toEqual(["r1", "r3", "u1", "u2", "s"]);
});

// Unranked a, b, c with a moved to the bottom: b, c and a get ranks
const moveToBottom = (attribute: string) => `
    local items = { {name="a"}, {name="b"}, {name="c"} }
    local rows = tableKit.data.rows({ items = items, columns = {},
      view = { filters = {}, edited = {} }, ranked = true, rankAttribute = "${attribute}" })
    local ok = rows.move(items[1], items[3], false, function() end)
    local names = {}
    for i, r in ipairs(rows.ordered()) do names[i] = r.name end
    out = { ok = ok, order = names }
`;

test("a move writes each rank to the given attribute", async () => {
  expect(await env.lua(moveToBottom("order"))).toEqual({
    ok: true,
    order: ["b", "c", "a"],
  });
  expect(env.updatesLog.map((u) => [u.target.name, u.patch])).toEqual([
    ["b", { order: 1000 }],
    ["c", { order: 2000 }],
    ["a", { order: 3000 }],
  ]);
});

test("a move stops writing at the first failure and keeps what was written", async () => {
  env.failNextUpdates(1); // one write succeeds, the next throws
  expect(await env.lua(moveToBottom("rank"))).toEqual({
    ok: false,
    // b's rank was written; a and c are unranked again
    order: ["b", "a", "c"],
  });
  expect(env.updatesLog.map((u) => u.target.name)).toEqual(["b"]);
});
