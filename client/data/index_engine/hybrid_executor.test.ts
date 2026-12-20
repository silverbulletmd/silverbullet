import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Config } from "../../config.ts";
import { EventHook } from "../../plugos/hooks/event.ts";
import { evalExpression } from "../../space_lua/compiler/compile.ts";
import { parseExpressionString } from "../../space_lua/parse.ts";
import {
  LuaEnv,
  LuaNativeJSFunction,
  LuaStackFrame,
  LuaTable,
} from "../../space_lua/runtime.ts";
import { luaBuildStandardEnv } from "../../space_lua/stdlib.ts";
import { DataStore } from "../datastore.ts";
import { MemoryKvPrimitives } from "../memory_kv_primitives.ts";
import { DataStoreMQ } from "../mq.datastore.ts";
import { ObjectIndex } from "../object_index.ts";
import { KvIndexTransport } from "./kv_transport.ts";
import { InMemoryPayloadStore } from "./memory_store.ts";
import { LocalWasmTransport } from "./wasm_transport.ts";

const TASKS = 1200;
const STATUSES = ["open", "blocked", "waiting"];

type Harness = {
  index: ObjectIndex;
  transport: LocalWasmTransport | KvIndexTransport;
  env: LuaEnv;
  calls: () => number;
  run: (text: string) => Promise<any[]>;
};

const open: ObjectIndex[] = [];

afterEach(async () => {
  await Promise.allSettled(open.splice(0).map((i) => i.close()));
});

function seed(): Map<string, ObjectValue<any>[]> {
  const pages = new Map<string, ObjectValue<any>[]>();
  for (let n = 1; n <= TASKS; n++) {
    const page = `P${n % 7}`;
    const list = pages.get(page) ?? [];
    list.push({
      ref: `${page}@${n}`,
      tag: "task",
      page,
      name: `task ${n}`,
      n,
      status: STATUSES[n % 3],
      // Over the engine's string column limit: comparisons on it overflow
      long: (n % 2 ? "A" : "B").repeat(120),
      itags: ["task"],
    });
    pages.set(page, list);
  }
  return pages;
}

function rowField(row: any, key: string): any {
  return row instanceof LuaTable ? row.rawGet(key) : row[key];
}

async function makeHarness(engine: "wasm" | "kv"): Promise<Harness> {
  const ds = new DataStore(new MemoryKvPrimitives());
  const eventHook = new EventHook();
  const config = new Config();
  const transport =
    engine === "wasm"
      ? new LocalWasmTransport(new InMemoryPayloadStore(`hx-${Math.random()}`))
      : new KvIndexTransport(ds);
  await transport.init();
  const index = new ObjectIndex(
    ds,
    config,
    eventHook,
    new DataStoreMQ(ds, eventHook),
    transport,
  );
  open.push(index);
  for (const [page, objs] of seed()) await index.indexObjects(page, objs);

  let calls = 0;
  const env = new LuaEnv(luaBuildStandardEnv());
  env.setLocal(
    "index",
    new LuaTable({
      tag: new LuaNativeJSFunction((tag: string) => index.objectsWithTag(tag)),
    }),
  );
  // Native, so the planner can't push them: they stay a Lua `select`
  env.setLocal(
    "render",
    new LuaNativeJSFunction((t: any) => {
      calls++;
      return `x${rowField(t, "n")}`;
    }),
  );
  env.setLocal(
    "status",
    new LuaNativeJSFunction((t: any) => rowField(t, "status")),
  );
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  const run = async (text: string) => {
    const val = await evalExpression(parseExpressionString(text), env, sf);
    return val instanceof LuaTable ? val.toJSArray() : val;
  };
  return { index, transport, env, calls: () => calls, run };
}

/** The same query run all in Lua (KV engine) */
async function allLua(text: string): Promise<any[]> {
  const h = await makeHarness("kv");
  return h.run(text);
}

describe("select and limit left in Lua stop early", () => {
  test("stops early when only select and limit stay in Lua", async () => {
    const h = await makeHarness("wasm");
    const q =
      'query[[from t = index.tag "task" where t.n > 0 order by t.n select render(t) limit 5]]';
    const res = await h.run(q);
    expect(res).toEqual(["x1", "x2", "x3", "x4", "x5"]);
    expect(res).toEqual(await allLua(q));
    expect(h.calls()).toBeLessThanOrEqual(64);
  });

  test("distinct collapse across chunks", async () => {
    const h = await makeHarness("wasm");
    const q =
      'query[[from t = index.tag "task" order by t.n select status(t) limit 3]]';
    const res = await h.run(q);
    expect(res).toEqual(["blocked", "waiting", "open"]);
    expect(res).toEqual(await allLua(q));
  });

  test("distinct keeps reading past the first chunk", async () => {
    const h = await makeHarness("wasm");
    // Only rows past n = 1000 give a fourth distinct value
    h.env.setLocal(
      "late",
      new LuaNativeJSFunction((t: any) =>
        rowField(t, "n") > 1000 ? "late" : "early",
      ),
    );
    const q =
      'query[[from t = index.tag "task" order by t.n select late(t) limit 2]]';
    const res = await h.run(q);
    expect(res).toEqual(["early", "late"]);
  });

  test("offset straddles a chunk", async () => {
    const h = await makeHarness("wasm");
    const q =
      'query[[from t = index.tag "task" order by t.n select render(t) limit 3 offset 498]]';
    const res = await h.run(q);
    expect(res).toEqual(["x499", "x500", "x501"]);
    expect(res).toEqual(await allLua(q));
    expect(h.calls()).toBeLessThan(TASKS);
  });

  test("fewer rows than the limit", async () => {
    const h = await makeHarness("wasm");
    const q =
      'query[[from t = index.tag "task" where t.n <= 7 order by t.n select render(t) limit 50]]';
    const res = await h.run(q);
    expect(res).toEqual(["x1", "x2", "x3", "x4", "x5", "x6", "x7"]);
  });

  test("no order by", async () => {
    const h = await makeHarness("wasm");
    const q = 'query[[from t = index.tag "task" select render(t) limit 5]]';
    const res = await h.run(q);
    expect(res).toHaveLength(5);
    expect(new Set(res).size).toBe(5);
    expect(h.calls()).toBeLessThanOrEqual(64);
  });

  test("a select that throws past the limit no longer throws", async () => {
    const h = await makeHarness("wasm");
    h.env.setLocal(
      "boom",
      new LuaNativeJSFunction((t: any) => {
        if (rowField(t, "n") > 10) throw new Error("boom");
        return rowField(t, "n");
      }),
    );
    const res = await h.run(
      'query[[from t = index.tag "task" order by t.n select boom(t) limit 3]]',
    );
    expect(res).toEqual([1, 2, 3]);
  });

  test("rows the engine can't decide still meet the where", async () => {
    const h = await makeHarness("wasm");
    const q = `query[[from t = index.tag "task" where t.long == "${"A".repeat(120)}" select render(t) limit 5]]`;
    const res = await h.run(q);
    expect(res).toHaveLength(5);
    for (const r of res) expect(Number(r.slice(1)) % 2).toBe(1);
  });

  test("select t with limit streams", async () => {
    const h = await makeHarness("wasm");
    const spy = vi.spyOn(h.transport, "hydrateLocators");
    const q =
      'query[[from t = index.tag "task" order by t.n select t limit 5]]';
    const res = await h.run(q);
    expect(res.map((t) => rowField(t, "n"))).toEqual([1, 2, 3, 4, 5]);
    const hydrated = spy.mock.calls.reduce((s, c) => s + c[0].length, 0);
    expect(hydrated).toBeLessThanOrEqual(64);
  });
});

describe("rows hydrated", () => {
  test("only the leading rows are hydrated", async () => {
    const h = await makeHarness("wasm");
    const spy = vi.spyOn(h.transport, "hydrateLocators");
    await h.run(
      'query[[from t = index.tag "task" order by t.n select render(t) limit 5]]',
    );
    const hydrated = spy.mock.calls.reduce((s, c) => s + c[0].length, 0);
    expect(hydrated).toBeLessThanOrEqual(64);
  });
});

/** The `n` of the last two tasks in the order KV reads them. */
async function lastTwoRead(h: Harness): Promise<number[]> {
  const resp = await h.transport.execute({
    kind: "single",
    pred: { kind: "tag", tag: "task" },
  });
  if (resp.kind !== "locators") throw new Error(resp.kind);
  expect(resp.docs.length).toBeGreaterThan(1000);
  return resp.docs.slice(-2).map((d) => Number(d.ref.split("@")[1]));
}

describe("a transport that doesn't push down", () => {
  test("reads its source once for a where ... limit that scans in chunks", async () => {
    const h = await makeHarness("kv");
    const [a, b] = await lastTwoRead(h);
    const spy = vi.spyOn(h.transport, "execute");
    // Not distinct (a query[[...]] is), so it takes the chunked path
    const res = await h.index.objectsWithTag("task").query(
      {
        objectVariable: "t",
        where: parseExpressionString(`t.n == ${a} or t.n == ${b}`),
        limit: 2,
      },
      h.env,
      LuaStackFrame.createWithGlobalEnv(h.env),
    );
    expect(res.map((t) => rowField(t, "n"))).toEqual([a, b]);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  test("reads its source once for a select ... limit that streams", async () => {
    const h = await makeHarness("kv");
    const [a, b] = await lastTwoRead(h);
    const spy = vi.spyOn(h.transport, "execute");
    h.env.setLocal(
      "late",
      new LuaNativeJSFunction((t: any) =>
        [a, b].includes(rowField(t, "n")) ? "late" : "early",
      ),
    );
    const res = await h.run(
      'query[[from t = index.tag "task" select late(t) limit 2]]',
    );
    expect(res).toEqual(["early", "late"]);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

test("limited distinct projections only request the visible rows", async () => {
  const h = await makeHarness("wasm");
  const spy = vi.spyOn(h.transport, "execute");
  const q =
    'query[[from t = index.tag "task" order by t.n select t.status limit 2 offset 1]]';
  expect(await h.run(q)).toEqual(["waiting", "open"]);
  expect(spy).toHaveBeenCalledWith(
    expect.objectContaining({ distinct: true, omit_total: true }),
  );
});

describe("query length", () => {
  test("counts indexed matches without loading their objects", async () => {
    const h = await makeHarness("wasm");
    const execute = vi.spyOn(h.transport, "execute");
    const hydrate = vi.spyOn(h.transport, "hydrateLocators");
    expect(
      await h.run(
        '#query[[from t = index.tag "task" where t.status == "open"]]',
      ),
    ).toBe(400);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(
      await h.run('#(query[[from t = index.tag "task" where t.n < 0]])'),
    ).toBe(0);
    expect(hydrate).not.toHaveBeenCalled();
  });

  test("keeps Lua filters, overflow, and distinct projections in the count", async () => {
    const h = await makeHarness("wasm");
    for (const q of [
      '#query[[from t = index.tag "task" where status(t) == "open"]]',
      `#query[[from t = index.tag "task" where t.long == "${"A".repeat(120)}"]]`,
      '#query[[from t = index.tag "task" select t.status]]',
      '#query[[from t = index.tag "task" where t.n <= 8 limit 10 offset 2]]',
    ]) {
      expect(await h.run(q)).toBe(await allLua(q));
    }
  });
});

describe("join projections", () => {
  const join =
    'from a = index.tag "task", b = index.tag "task" where a.n == b.n';

  test("reads columns from both sources without fetching objects, then deduplicates before slicing", async () => {
    const h = await makeHarness("wasm");
    const hydrate = vi.spyOn(h.transport, "hydrateLocators");
    expect(
      await h.run(
        `query[[${join} order by a.n select b.status limit 2 offset 1]]`,
      ),
    ).toEqual(["waiting", "open"]);
    const rows = await h.run(
      `query[[${join} order by a.n select {id=a.n, state=b.status} limit 2]]`,
    );
    expect(rows.map((r) => [rowField(r, "id"), rowField(r, "state")])).toEqual([
      [1, "blocked"],
      [2, "waiting"],
    ]);
    expect(hydrate).not.toHaveBeenCalled();
  });

  test("only returns the required distinct prefix when every column is present", async () => {
    const h = await makeHarness("wasm");
    const execute = vi.spyOn(h.transport, "execute");
    const result = await h.run(
      `query[[${join} select b.status limit 1 offset 1]]`,
    );
    const all = await h.run(`query[[${join} select b.status]]`);
    expect(result).toEqual(all.slice(1, 2));
    const response = await execute.mock.results[0].value;
    expect(response).toMatchObject({
      kind: "projected",
      rows: [expect.anything(), expect.anything()],
    });
  });

  test("uses the original select for overflow, payload fields, and Lua filters", async () => {
    const h = await makeHarness("wasm");
    expect(
      await h.run(`query[[${join} order by a.n select b.long limit 1]]`),
    ).toEqual(["A".repeat(120)]);
    expect(
      await h.run(`query[[${join} order by a.n select b.name limit 1]]`),
    ).toEqual(["task 1"]);
    expect(
      await h.run(
        `query[[${join} and status(a) == "open" order by a.n select b.n limit 1]]`,
      ),
    ).toEqual([3]);
  });
});
