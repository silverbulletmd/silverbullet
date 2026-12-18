import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import { afterEach, describe, expect, test } from "vitest";
import { clientConfig, setClientConfig } from "../../client_core.ts";
import { Config } from "../../config.ts";
import { EventHook } from "../../plugos/hooks/event.ts";
import { evalExpression } from "../../space_lua/compiler/compile.ts";
import { parseExpressionString } from "../../space_lua/parse.ts";
import {
  LuaEnv,
  LuaNativeJSFunction,
  LuaRuntimeError,
  LuaStackFrame,
  jsToLuaValue,
  LuaTable,
  type LuaValue,
  luaKeys,
} from "../../space_lua/runtime.ts";
import { isSqlNull } from "../../space_lua/sliq_null.ts";
import { luaBuildStandardEnv } from "../../space_lua/stdlib.ts";
import { DataStore } from "../datastore.ts";
import { MemoryKvPrimitives } from "../memory_kv_primitives.ts";
import { DataStoreMQ } from "../mq.datastore.ts";
import { ObjectIndex } from "../object_index.ts";
import { InMemoryPayloadStore } from "./idb_store.ts";
import { KvIndexTransport } from "./kv_transport.ts";
import { isIndexQueryCollection } from "./query_planner.ts";
import { LocalWasmTransport } from "./wasm_transport.ts";

type ParityHarness = {
  kvIndex: ObjectIndex;
  wasmIndex: ObjectIndex;
  kvTransport: KvIndexTransport;
  wasmTransport: LocalWasmTransport;
  kvConfig: Config;
  wasmConfig: Config;
  kvEnv: LuaEnv;
  wasmEnv: LuaEnv;
  sf: LuaStackFrame;
  seedPage: (page: string, objects: ObjectValue<any>[]) => Promise<void>;
  evalBoth: (luaExpr: string) => Promise<{ kv: any; wasm: any }>;
  expectSameUnordered: (luaExpr: string) => Promise<void>;
  expectSameOrdered: (luaExpr: string) => Promise<void>;
  expectBothThrow: (luaExpr: string) => Promise<void>;
  close: () => Promise<void>;
};

function buildIndexLuaTable(objectIndex: ObjectIndex): LuaTable {
  return new LuaTable({
    tag: new LuaNativeJSFunction((tagName: string) =>
      objectIndex.objectsWithTag(tagName),
    ),
    objects: new LuaNativeJSFunction((tagName: string) =>
      objectIndex.objectsWithTag(tagName),
    ),
    pages: new LuaNativeJSFunction((tagName?: string) =>
      objectIndex.rootTaggedObjects("page", tagName),
    ),
    contentPages: new LuaNativeJSFunction((tagName?: string) =>
      objectIndex.contentPages(tagName),
    ),
    libraryPages: new LuaNativeJSFunction((tagName?: string) =>
      objectIndex.libraryPages(tagName),
    ),
    metaPages: new LuaNativeJSFunction((tagName?: string) =>
      objectIndex.libraryPages(tagName),
    ),
    subPages: new LuaNativeJSFunction((pageName: string) =>
      objectIndex.subPages(pageName),
    ),
    tasks: new LuaNativeJSFunction((tagName?: string) =>
      objectIndex.rootTaggedObjects("task", tagName),
    ),
    headers: new LuaNativeJSFunction((tagName?: string) =>
      objectIndex.rootTaggedObjects("header", tagName),
    ),
    items: new LuaNativeJSFunction((tagName?: string) =>
      objectIndex.rootTaggedObjects("item", tagName),
    ),
    paragraphs: new LuaNativeJSFunction((tagName?: string) =>
      objectIndex.rootTaggedObjects("paragraph", tagName),
    ),
    tables: new LuaNativeJSFunction((tagName?: string) =>
      objectIndex.rootTaggedObjects("table", tagName),
    ),
    relations: new LuaNativeJSFunction((kind?: string) =>
      objectIndex.relations(kind),
    ),
    links: new LuaNativeJSFunction(() => objectIndex.linkObjects()),
    documents: new LuaNativeJSFunction(() =>
      objectIndex.objectsWithTag("document"),
    ),
    tags: new LuaNativeJSFunction(() => objectIndex.tagRecords()),
    data: new LuaNativeJSFunction((tagName?: string) =>
      objectIndex.dataObjects(tagName),
    ),
    aspiringPages: new LuaNativeJSFunction(() => objectIndex.aspiringPages()),
    ambiguousLinks: new LuaNativeJSFunction(() => objectIndex.ambiguousLinks()),
    aggregates: new LuaNativeJSFunction(() => objectIndex.aggregates()),
  });
}

function buildLuaEnvWithIndex(
  objectIndex: ObjectIndex,
  extras?: Record<string, LuaValue>,
): LuaEnv {
  const std = luaBuildStandardEnv();
  const env = new LuaEnv(std);
  env.setLocal("index", buildIndexLuaTable(objectIndex));
  if (extras) {
    for (const [k, v] of Object.entries(extras)) {
      env.setLocal(k, v);
    }
  }
  return env;
}

function toParityComparable(val: unknown): unknown {
  if (isSqlNull(val)) {
    return "__SLIQ_NULL__";
  }
  if (val === null || val === undefined) {
    return null;
  }
  if (
    typeof val === "boolean" ||
    typeof val === "number" ||
    typeof val === "string"
  ) {
    return Object.is(val, -0) ? 0 : val;
  }
  if (val instanceof LuaTable) {
    const keys = luaKeys(val);
    if (keys.length === 0) {
      return [];
    }
    const isArrayOnly =
      val.length > 0 &&
      keys.every((k) => typeof k === "number" && Number.isInteger(k) && k >= 1);
    if (isArrayOnly) {
      const arr: unknown[] = [];
      for (let i = 1; i <= val.length; i++) {
        arr.push(toParityComparable(val.rawGet(i)));
      }
      return arr;
    }
    const obj: Record<string, unknown> = {};
    for (const k of keys.sort((a, b) => String(a).localeCompare(String(b)))) {
      obj[String(k)] = toParityComparable(val.rawGet(k));
    }
    return obj;
  }
  if (Array.isArray(val)) {
    return val.map(toParityComparable);
  }
  if (typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(val as Record<string, unknown>).sort()) {
      const v = (val as Record<string, unknown>)[k];
      if (v !== undefined) {
        out[k] = toParityComparable(v);
      }
    }
    return out;
  }
  return String(val);
}

function canonicalKey(val: unknown): string {
  return JSON.stringify(toParityComparable(val));
}

function asSortedMultiset(items: unknown): string[] {
  expect(Array.isArray(items)).toBe(true);
  return (items as unknown[]).map(canonicalKey).sort();
}

async function createParityHarness(opts?: {
  configure?: (config: Config) => void;
  envExtras?: Record<string, LuaValue>;
}): Promise<ParityHarness> {
  const kvDs = new DataStore(new MemoryKvPrimitives());
  const kvEventHook = new EventHook();
  const kvMq = new DataStoreMQ(kvDs, kvEventHook);
  const kvConfig = new Config();
  opts?.configure?.(kvConfig);
  const kvTransport = new KvIndexTransport(kvDs);
  await kvTransport.init();
  const kvIndex = new ObjectIndex(
    kvDs,
    kvConfig,
    kvEventHook,
    kvMq,
    kvTransport,
  );

  const wasmDs = new DataStore(new MemoryKvPrimitives());
  const wasmEventHook = new EventHook();
  const wasmMq = new DataStoreMQ(wasmDs, wasmEventHook);
  const wasmConfig = new Config();
  opts?.configure?.(wasmConfig);
  const wasmTransport = new LocalWasmTransport(
    new InMemoryPayloadStore("parity-wasm"),
  );
  try {
    await wasmTransport.init();
  } catch (err) {
    await Promise.allSettled([kvIndex.close(), wasmTransport.close()]);
    throw err;
  }
  const wasmIndex = new ObjectIndex(
    wasmDs,
    wasmConfig,
    wasmEventHook,
    wasmMq,
    wasmTransport,
  );

  const kvEnv = buildLuaEnvWithIndex(kvIndex, opts?.envExtras);
  const wasmEnv = buildLuaEnvWithIndex(wasmIndex, opts?.envExtras);
  const sf = LuaStackFrame.createWithGlobalEnv(kvEnv);

  const prevConfig = clientConfig();

  const toSerializableError = (err: unknown, expr: string): Error => {
    if (err instanceof LuaRuntimeError) {
      const clean = new Error(`${err.toPrettyString(expr)}\nQuery: ${expr}`);
      clean.name = err.name;
      clean.stack = err.stack;
      return clean;
    }
    if (err instanceof Error) {
      const clean = new Error(`${err.message}\nQuery: ${expr}`);
      clean.name = err.name;
      clean.stack = err.stack;
      return clean;
    }
    return new Error(`${String(err)}\nQuery: ${expr}`);
  };

  const evalSingle = async (
    expr: string,
    env: LuaEnv,
    cfg: Config,
  ): Promise<unknown> => {
    setClientConfig(cfg);
    try {
      const ast = parseExpressionString(expr);
      const val = await evalExpression(
        ast,
        env,
        LuaStackFrame.createWithGlobalEnv(env),
      );
      return toParityComparable(val);
    } catch (err) {
      throw toSerializableError(err, expr);
    } finally {
      if (prevConfig) setClientConfig(prevConfig);
    }
  };

  return {
    kvIndex,
    wasmIndex,
    kvTransport,
    wasmTransport,
    kvConfig,
    wasmConfig,
    kvEnv,
    wasmEnv,
    sf,
    seedPage: async (page, objects) => {
      await kvIndex.indexObjects(page, structuredClone(objects));
      await wasmIndex.indexObjects(page, structuredClone(objects));
    },
    evalBoth: async (luaExpr) => {
      const kv = await evalSingle(luaExpr, kvEnv, kvConfig);
      const wasm = await evalSingle(luaExpr, wasmEnv, wasmConfig);
      return { kv, wasm };
    },
    expectSameUnordered: async (luaExpr) => {
      const kv = await evalSingle(luaExpr, kvEnv, kvConfig);
      const wasm = await evalSingle(luaExpr, wasmEnv, wasmConfig);
      expect(asSortedMultiset(wasm)).toEqual(asSortedMultiset(kv));
    },
    expectSameOrdered: async (luaExpr) => {
      const kv = await evalSingle(luaExpr, kvEnv, kvConfig);
      const wasm = await evalSingle(luaExpr, wasmEnv, wasmConfig);
      expect(wasm).toEqual(kv);
    },
    expectBothThrow: async (luaExpr) => {
      await expect(evalSingle(luaExpr, kvEnv, kvConfig)).rejects.toThrow();
      await expect(evalSingle(luaExpr, wasmEnv, wasmConfig)).rejects.toThrow();
    },
    close: async () => {
      const results = await Promise.allSettled([
        kvIndex.close(),
        wasmIndex.close(),
      ]);
      for (const r of results) {
        if (r.status === "rejected") {
          throw r.reason;
        }
      }
    },
  };
}

const openHarnesses: ParityHarness[] = [];

afterEach(async () => {
  await Promise.allSettled(openHarnesses.splice(0).map((h) => h.close()));
});

async function seedRichCorpus(h: ParityHarness): Promise<void> {
  await h.seedPage("Projects/Alpha", [
    {
      ref: "Projects/Alpha",
      tag: "page",
      name: "Projects/Alpha",
      tags: ["project"],
      itags: ["page", "project"],
      status: "active",
      priority: 1,
      score: 95.5,
      lastModified: "2026-06-01T10:00:00Z",
      meta: { owner: "Alice", tier: { rank: 1 } },
      aliases: ["Alpha One"],
    },
    {
      ref: "Projects/Alpha@0",
      tag: "page-alias",
      page: "Projects/Alpha",
      name: "Alpha One",
    },
    {
      ref: "Projects/Alpha@10",
      tag: "task",
      page: "Projects/Alpha",
      name: "Ship index engine",
      done: false,
      priority: 2,
      due: "2026-07-01",
      tags: ["urgent"],
      itags: ["task", "urgent"],
      ilinks: ["Projects/Alpha", "People/Alice"],
    },
    {
      // Colliding (page, @10) anchor!
      ref: "Projects/Alpha@10",
      tag: "anchor",
      page: "Projects/Alpha",
      name: "ship-anchor",
      hostTag: "task",
    },
    {
      // Colliding (page, @20) relation + aspiring-page
      ref: "Projects/Alpha@20",
      tag: "relation",
      page: "Projects/Alpha",
      kind: "link",
      from: "Projects/Alpha",
      fromTag: "page",
      to: "Missing/Page",
      toTag: "page",
      range: [20, 35],
      snippet: "[[Missing/Page]]",
      pageLastModified: "2026-06-01T10:00:00Z",
      itags: ["relation"],
    },
    {
      ref: "Projects/Alpha@20",
      tag: "aspiring-page",
      page: "Projects/Alpha",
      name: "Missing/Page",
      pos: 20,
    },
    {
      ref: "Projects/Alpha@40",
      tag: "relation",
      page: "Projects/Alpha",
      kind: "co-mention",
      from: "Projects/Alpha",
      fromTag: "page",
      to: "People/Alice",
      toTag: "page",
      range: [40, 50],
      itags: ["relation"],
    },
    {
      ref: "Projects/Alpha@55",
      tag: "header",
      page: "Projects/Alpha",
      name: "Roadmap",
      level: 1,
    },
    {
      ref: "Projects/Alpha@70",
      tag: "item",
      page: "Projects/Alpha",
      name: "Bullet item #tag",
      tags: ["tag"],
      itags: ["item", "tag"],
    },
    {
      ref: "Projects/Alpha@90",
      tag: "paragraph",
      page: "Projects/Alpha",
      text: "Some paragraph body",
      tags: ["note"],
      itags: ["paragraph", "note"],
    },
    {
      ref: "Projects/Alpha@120",
      tag: "table",
      page: "Projects/Alpha",
      col: "val",
      itags: ["table"],
    },
    {
      ref: "project:page",
      tag: "tag",
      name: "project",
      page: "Projects/Alpha",
      parent: "page",
    },
  ]);

  await h.seedPage("Projects/Alpha/Sub", [
    {
      ref: "Projects/Alpha/Sub",
      tag: "page",
      name: "Projects/Alpha/Sub",
      tags: ["project"],
      itags: ["page", "project"],
      status: "paused",
      priority: 3,
      score: 40,
      lastModified: "2026-06-02T10:00:00Z",
      meta: { owner: "Bob", tier: { rank: 2 } },
    },
    {
      ref: "Projects/Alpha/Sub@5",
      tag: "task",
      page: "Projects/Alpha/Sub",
      name: "Write tests",
      done: true,
      priority: 1,
      tags: ["urgent"],
      itags: ["task", "urgent"],
      ilinks: ["Projects/Alpha"],
    },
  ]);

  await h.seedPage("Projects/Beta", [
    {
      ref: "Projects/Beta",
      tag: "page",
      name: "Projects/Beta",
      tags: ["project"],
      itags: ["page", "project"],
      status: "active",
      priority: 1,
      score: 80,
      lastModified: "2026-06-03T10:00:00Z",
      meta: { owner: "Alice", tier: { rank: 1 } },
    },
    {
      ref: "Projects/Beta@10",
      tag: "task",
      page: "Projects/Beta",
      name: "Benchmarks",
      done: false,
      priority: 1,
      due: "2026-06-15",
      itags: ["task"],
      ilinks: ["Projects/Beta", "Projects/Alpha"],
    },
    {
      ref: "Projects/Beta@30",
      tag: "relation",
      page: "Projects/Beta",
      kind: "at-mention",
      from: "Projects/Beta",
      fromTag: "page",
      to: "People/Alice",
      toTag: "page",
      range: [30, 40],
      itags: ["relation"],
    },
    {
      ref: "Projects/Beta@50",
      tag: "ambiguous-link",
      page: "Projects/Beta",
      name: "Duplicate",
      candidates: ["A/Duplicate", "B/Duplicate"],
    },
  ]);

  await h.seedPage("People/Alice", [
    {
      ref: "People/Alice",
      tag: "page",
      name: "People/Alice",
      tags: ["person"],
      itags: ["page", "person"],
      status: "active",
      lastModified: "2026-05-15T10:00:00Z",
    },
    {
      ref: "People/Alice@1",
      tag: "data",
      page: "People/Alice",
      role: "engineer",
      itags: ["data"],
    },
    {
      ref: "People/Alice@2",
      tag: "contact",
      page: "People/Alice",
      email: "alice@example.com",
      tags: ["vip"],
      itags: ["contact", "vip", "data"],
    },
    {
      ref: "contact:tag",
      tag: "tag",
      name: "contact",
      page: "People/Alice",
      parent: "data",
    },
  ]);

  await h.seedPage("Library/Templates/Project", [
    {
      ref: "Library/Templates/Project",
      tag: "page",
      name: "Library/Templates/Project",
      tags: ["project"],
      itags: ["page", "project"],
      status: "template",
      priority: 10,
      lastModified: "2026-05-01T10:00:00Z",
    },
  ]);

  await h.seedPage("assets/diagram.png", [
    {
      ref: "assets/diagram.png",
      tag: "document",
      name: "assets/diagram.png",
      page: "assets/diagram.png",
      contentType: "image/png",
      size: 1234,
    },
  ]);
}

describe("Differential Parity Suite: KvIndexTransport vs LocalWasmTransport", () => {
  test("1. collection families: tag, objects, root_tag, contentPages, libraryPages, subPages, documents, aspiringPages, ambiguousLinks, tagRecords, relations, links, dataObjects", async () => {
    const h = await createParityHarness();
    openHarnesses.push(h);
    await seedRichCorpus(h);

    // Wasm collections must carry IndexQueryCollection metadata
    expect(isIndexQueryCollection(h.wasmIndex.objectsWithTag("page"))).toBe(
      true,
    );
    expect(isIndexQueryCollection(h.wasmIndex.contentPages())).toBe(true);
    expect(isIndexQueryCollection(h.wasmIndex.libraryPages())).toBe(true);
    expect(isIndexQueryCollection(h.wasmIndex.subPages("Projects"))).toBe(true);
    expect(isIndexQueryCollection(h.wasmIndex.relations("link"))).toBe(true);
    expect(isIndexQueryCollection(h.wasmIndex.linkObjects())).toBe(true);
    expect(isIndexQueryCollection(h.wasmIndex.dataObjects())).toBe(true);
    expect(isIndexQueryCollection(h.wasmIndex.tagRecords())).toBe(true);
    expect(isIndexQueryCollection(h.wasmIndex.aspiringPages())).toBe(true);
    expect(isIndexQueryCollection(h.wasmIndex.ambiguousLinks())).toBe(true);
    expect(
      isIndexQueryCollection(h.wasmIndex.rootTaggedObjects("task", "urgent")),
    ).toBe(true);

    // KV collections remain plain LuaQueryCollection
    expect(isIndexQueryCollection(h.kvIndex.objectsWithTag("page"))).toBe(
      false,
    );

    const unorderedQueries = [
      `query[[from index.tag("project")]]`,
      `query[[from index.objects("urgent")]]`,
      `query[[from index.pages()]]`,
      `query[[from index.pages("project")]]`,
      `query[[from index.tasks()]]`,
      `query[[from index.tasks("urgent")]]`,
      `query[[from index.headers()]]`,
      `query[[from index.items()]]`,
      `query[[from index.paragraphs()]]`,
      `query[[from index.tables()]]`,
      `query[[from index.documents()]]`,
      `query[[from index.contentPages()]]`,
      `query[[from index.contentPages("project")]]`,
      `query[[from index.libraryPages()]]`,
      `query[[from index.libraryPages("project")]]`,
      `query[[from index.subPages("Projects/Alpha")]]`,
      `query[[from index.relations()]]`,
      `query[[from index.relations("link")]]`,
      `query[[from index.relations("at-mention")]]`,
      `query[[from index.links()]]`,
      `query[[from index.tag("link")]]`,
      `query[[from index.tags()]]`,
      `query[[from index.data()]]`,
      `query[[from index.data("vip")]]`,
      `query[[from index.aspiringPages()]]`,
      `query[[from index.ambiguousLinks()]]`,
    ];

    for (const q of unorderedQueries) {
      await h.expectSameUnordered(q);
    }

    expect(await h.wasmIndex.countTag("task")).toBe(
      await h.kvIndex.countTag("task"),
    );
    expect(await h.wasmIndex.countTag("nonexistent")).toBe(0);
    expect(await h.wasmIndex.tagNames()).toEqual(["contact", "project"]);
    expect(await h.wasmIndex.tagNames()).toEqual(await h.kvIndex.tagNames());
  });

  test("2. colliding (page, ref) objects, getObjectByRef, and root vs secondary deleteObject", async () => {
    const h = await createParityHarness();
    openHarnesses.push(h);
    await seedRichCorpus(h);

    // Point lookups across colliding @10 and @20 refs + virtual "link"
    for (const [page, tag, ref] of [
      ["Projects/Alpha", "task", "Projects/Alpha@10"],
      ["Projects/Alpha", "anchor", "Projects/Alpha@10"],
      ["Projects/Alpha", "relation", "Projects/Alpha@20"],
      ["Projects/Alpha", "aspiring-page", "Projects/Alpha@20"],
      ["Projects/Alpha", "link", "Projects/Alpha@20"],
      ["Projects/Alpha", "page", "Projects/Alpha"],
      ["Projects/Alpha", "page", "Missing"],
    ] as const) {
      const kvObj = await h.kvIndex.getObjectByRef(page, tag, ref);
      const wasmObj = await h.wasmIndex.getObjectByRef(page, tag, ref);
      expect(toParityComparable(wasmObj)).toEqual(toParityComparable(kvObj));
    }

    // Secondary-tag delete on Projects/Alpha@10 ("urgent") leaves host task intact
    await h.kvIndex.deleteObject(
      "Projects/Alpha",
      "urgent",
      "Projects/Alpha@10",
    );
    await h.wasmIndex.deleteObject(
      "Projects/Alpha",
      "urgent",
      "Projects/Alpha@10",
    );
    await h.expectSameUnordered(`query[[from index.tasks("urgent")]]`);
    await h.expectSameUnordered(`query[[from index.tasks()]]`);

    // Root-tag delete on colliding anchor @10 leaves task @10 intact
    await h.kvIndex.deleteObject(
      "Projects/Alpha",
      "anchor",
      "Projects/Alpha@10",
    );
    await h.wasmIndex.deleteObject(
      "Projects/Alpha",
      "anchor",
      "Projects/Alpha@10",
    );
    expect(
      await h.wasmIndex.getObjectByRef(
        "Projects/Alpha",
        "anchor",
        "Projects/Alpha@10",
      ),
    ).toBeUndefined();
    expect(
      await h.kvIndex.getObjectByRef(
        "Projects/Alpha",
        "anchor",
        "Projects/Alpha@10",
      ),
    ).toBeUndefined();
    expect(
      (
        await h.wasmIndex.getObjectByRef(
          "Projects/Alpha",
          "task",
          "Projects/Alpha@10",
        )
      )?.name,
    ).toBe("Ship index engine");

    // Root-tag delete on Projects/Alpha/Sub@5 removes both "task" and secondary "urgent"
    await h.kvIndex.deleteObject(
      "Projects/Alpha/Sub",
      "task",
      "Projects/Alpha/Sub@5",
    );
    await h.wasmIndex.deleteObject(
      "Projects/Alpha/Sub",
      "task",
      "Projects/Alpha/Sub@5",
    );
    await h.expectSameUnordered(`query[[from index.tag("urgent")]]`);
    await h.expectSameUnordered(`query[[from index.tasks()]]`);
  });

  test("3. where predicates: and/or/not, ranges, startsWith, table.includes, nested dotted paths, row-invariants, and user functions", async () => {
    const h = await createParityHarness({
      envExtras: {
        targetStatus: "active",
        targetOwner: "Alice",
        isHighScore: new LuaNativeJSFunction(
          (score: number) => typeof score === "number" && score >= 80,
        ),
        safeGuard: new LuaNativeJSFunction(
          (t: any) =>
            t &&
            typeof t === "object" &&
            (t instanceof LuaTable
              ? t.rawGet("due") !== null && t.rawGet("due") !== undefined
              : t.due !== undefined && t.due !== null),
        ),
        hasMeta: new LuaNativeJSFunction(
          (p: any) =>
            p &&
            typeof p === "object" &&
            (p instanceof LuaTable
              ? p.rawGet("meta") !== null && p.rawGet("meta") !== undefined
              : p.meta !== undefined && p.meta !== null),
        ),
      },
    });
    openHarnesses.push(h);
    await seedRichCorpus(h);

    const queries = [
      `query[[from p = index.pages() where p.status == targetStatus and p.priority ~= nil and not (p.priority > 5)]]`,
      `query[[from p = index.pages() where p.status == "active" or p.status == "paused"]]`,
      `query[[from p = index.pages() where p.priority ~= nil and p.priority >= 1 and p.priority <= 3]]`,
      `query[[from p = index.pages() where p.priority ~= nil and p.priority > 1 and p.priority < 10]]`,
      `query[[from p = index.pages() where p.meta ~= nil and p.meta.owner == targetOwner and p.meta.tier.rank == 1]]`,
      `query[[from p = index.pages() where hasMeta(p) and p.meta.owner == targetOwner]]`,
      `query[[from p = index.pages() where string.startsWith(p.name, "Projects/")]]`,
      `query[[from p = index.pages() where p.name:startsWith("Projects/Alpha")]]`,
      `query[[from t = index.tasks() where not t.done and table.includes(t.ilinks, "Projects/Alpha")]]`,
      `query[[from p = index.pages() where p.status == targetStatus and isHighScore(p.score)]]`,
      // Unbound variable resolution (no objectVariable)
      `query[[from index.pages() where status == "active" and priority == 1]]`,
      // Short-circuit `and`: safeGuard(t) filters out nil `due` before `<` runs
      `query[[from t = index.tasks() where safeGuard(t) and t.due < "2026-06-20"]]`,
    ];

    for (const q of queries) {
      await h.expectSameUnordered(q);
    }
  });

  test("4. strict ErrorBailout parity on nil and type mismatches in <, <=, >, >=, startsWith", async () => {
    const h = await createParityHarness({
      envExtras: {
        alwaysTrue: new LuaNativeJSFunction(() => true),
      },
    });
    openHarnesses.push(h);
    await seedRichCorpus(h);
    await h.seedPage("BadTypes", [
      {
        ref: "BadTypes@1",
        tag: "task",
        page: "BadTypes",
        name: "Bad due type",
        done: false,
        due: 12345,
      },
    ]);

    await h.expectBothThrow(
      `query[[from t = index.tasks() where t.due < "2026-12-31"]]`,
    );
    await h.expectBothThrow(
      `query[[from t = index.tasks() where t.due >= "2026-01-01"]]`,
    );
    await h.expectBothThrow(
      `query[[from p = index.pages() where p.priority > 0]]`,
    );
    await h.expectBothThrow(
      `query[[from t = index.tasks() where string.startsWith(t.due, "2026")]]`,
    );
    await h.expectBothThrow(
      `query[[from t = index.tasks() where alwaysTrue(t) and t.due < "2026-12-31"]]`,
    );
    await h.expectBothThrow(
      `query[[from p = index.pages() where p.meta.owner == "Alice"]]`,
    );
    await h.expectBothThrow(
      `query[[from p = index.pages() select { owner = p.meta.owner }]]`,
    );
    await h.expectBothThrow(
      `query[[from p = index.pages() order by p.meta.owner asc]]`,
    );
  });

  test("5. order by: multi-key, nulls first/last, emoji UTF-16 ordering, Intl.Collator, and custom using", async () => {
    const h = await createParityHarness({
      envExtras: {
        revLenCmp: new LuaNativeJSFunction((a: string, b: string) => {
          return String(a).length < String(b).length;
        }),
      },
    });
    openHarnesses.push(h);
    await h.seedPage("SortPage", [
      {
        ref: "SortPage@1",
        tag: "card",
        page: "SortPage",
        group: "B",
        rank: 2,
        label: "\uFFFF",
      },
      {
        ref: "SortPage@2",
        tag: "card",
        page: "SortPage",
        group: "A",
        rank: null,
        label: "😀",
      },
      {
        ref: "SortPage@3",
        tag: "card",
        page: "SortPage",
        group: "A",
        rank: 1,
        label: "alpha",
      },
      {
        ref: "SortPage@4",
        tag: "card",
        page: "SortPage",
        group: "A",
        rank: 1,
        label: "Beta",
      },
      {
        ref: "SortPage@5",
        tag: "card",
        page: "SortPage",
        group: "B",
        label: "gamma",
      },
    ]);

    const orderedQueries = [
      `query[[from c = index.tag("card") order by c.group asc, c.rank desc nulls last, c.ref asc]]`,
      `query[[from c = index.tag("card") order by c.rank asc nulls first, c.ref asc]]`,
      `query[[from c = index.tag("card") order by c.rank desc nulls last, c.ref asc]]`,
      // UTF-16 astral emoji ("😀" = 0xD83D) sorts BEFORE BMP 0xFFFF
      `query[[from c = index.tag("card") order by c.label asc select c.label]]`,
      // Custom `using` comparator
      `query[[from c = index.tag("card") where c.label ~= nil order by c.label using revLenCmp, c.ref asc select c.ref]]`,
    ];

    for (const q of orderedQueries) {
      await h.expectSameOrdered(q);
    }

    // With queryCollation enabled (case-insensitive / numeric collation via Intl.Collator)
    h.kvConfig.set("queryCollation", {
      enabled: true,
      locale: "en",
      options: { sensitivity: "base" },
    });
    h.wasmConfig.set("queryCollation", {
      enabled: true,
      locale: "en",
      options: { sensitivity: "base" },
    });
    await h.expectSameOrdered(
      `query[[from c = index.tag("card") order by c.label asc, c.ref asc select c.label]]`,
    );
  });

  test("6. group by, builtin & custom aggregates, overridden aggregates, and having", async () => {
    const customAgg = {
      initialize: () => 0,
      iterate: (acc: number, v: number) => acc + (v ?? 0) * 2,
      finish: (acc: number) => acc,
    };
    const h = await createParityHarness({
      configure: (cfg) => {
        cfg.set(["aggregates", "doubleSum"], customAgg);
      },
    });
    openHarnesses.push(h);
    await seedRichCorpus(h);

    await h.expectSameUnordered(
      `query[[from p = index.pages() where p.priority ~= nil group by p.status select { status = key, n = count(), total = sum(p.priority), avgP = avg(p.priority), minP = min(p.priority), maxP = max(p.priority) }]]`,
    );
    await h.expectSameOrdered(
      `query[[from p = index.pages() where p.priority ~= nil group by p.status having count() >= 1 and sum(p.priority) >= 2 order by total desc, status asc select { status = key, total = sum(p.priority), n = count() }]]`,
    );
    // Multi-key group by + scalar `select key`
    await h.expectSameUnordered(
      `query[[from p = index.pages() where p.priority ~= nil group by p.status, p.priority select { k = key, n = count() }]]`,
    );
    await h.expectSameUnordered(
      `query[[from p = index.pages() where p.priority ~= nil group by p.status, p.priority select key]]`,
    );
    // Implicit single group (aggregates without group by)
    await h.expectSameOrdered(
      `query[[from t = index.tasks() select { total = count(), minPri = min(t.priority), maxPri = max(t.priority) }]]`,
    );
    // Custom Lua aggregate stays residual and matches
    await h.expectSameUnordered(
      `query[[from p = index.pages() where p.priority ~= nil group by p.status select { status = key, dbl = doubleSum(p.priority) }]]`,
    );
    // Builtin override disables pushdown for that aggregate
    h.kvConfig.set(["aggregates", "sum"], {
      initialize: () => 100,
      iterate: (acc: number, v: number) => acc + (v ?? 0),
    });
    h.wasmConfig.set(["aggregates", "sum"], {
      initialize: () => 100,
      iterate: (acc: number, v: number) => acc + (v ?? 0),
    });
    await h.expectSameUnordered(
      `query[[from p = index.pages() where p.priority ~= nil group by p.status select { status = key, s = sum(p.priority) }]]`,
    );
  });

  test("7. select, SLIQ_NULL normalization, distinct, limit, and offset", async () => {
    const h = await createParityHarness();
    openHarnesses.push(h);
    await seedRichCorpus(h);

    // A pushed table projection drops nil fields as Lua does: no `due`
    // column when no row has one
    await h.expectSameUnordered(
      `query[[from p = index.contentPages() where p.meta ~= nil select { name = p.name, owner = p.meta.owner, due = p.due }]]`,
    );
    await h.expectSameOrdered(
      `query[[from p = index.contentPages() order by p.name select { name = p.name, pri = p.priority }]]`,
    );
    await h.expectSameUnordered(
      `query[[from p = index.pages() where p.meta ~= nil select { name = p.name, owner = p.meta.owner, due = p.due }]]`,
    );
    await h.expectSameUnordered(
      `query[[from p = index.pages() select p.status]]`,
    );
    await h.expectSameOrdered(
      `query[[from p = index.pages() where p.priority ~= nil order by p.priority asc, p.name asc limit 2 offset 1 select { name = p.name, pri = p.priority }]]`,
    );
    // `select` referencing payload-only prose field + `distinct` + `limit`
    await h.expectSameOrdered(
      `query[[from t = index.tasks() order by t.ref asc limit 2 select { ref = t.ref, text = t.name, due = t.due }]]`,
    );
    // `name` on tag collections: pushed when no prose object carries the tag
    await h.expectSameOrdered(
      `query[[from p = index.pages() where p.name ~= nil order by p.name select p.name]]`,
    );
    await h.expectSameOrdered(
      `query[[from p = index.tag "project" where p.name ~= "" order by p.name desc select p.name]]`,
    );
    await h.expectSameOrdered(
      `query[[from t = index.tag "urgent" where t.name ~= nil order by t.name select t.name]]`,
    );
    await h.expectSameOrdered(
      `query[[from t = index.tag "note" where t.text ~= nil order by t.ref select t.text]]`,
    );
    // `select t` and `table.select` as projections
    await h.expectSameOrdered(
      `query[[from t = index.tasks() order by t.ref select t limit 3]]`,
    );
    await h.expectSameOrdered(
      `query[[from p = index.pages() order by p.ref select p]]`,
    );
    await h.expectSameOrdered(
      `query[[from t = index.tasks() order by t.ref select table.select(t, "ref", "due")]]`,
    );
    await h.expectSameOrdered(
      `query[[from t = index.tasks() order by t.ref select table.select(t, {"ref", "priority"}) limit 2]]`,
    );
    await h.expectSameUnordered(
      `query[[from p = index.pages() select table.select(p, "status")]]`,
    );
    // A Lua `select` with the limit: streamed, stops once the limit is filled
    await h.expectSameOrdered(
      `query[[from t = index.tasks() order by t.ref asc select { ref = t.ref, up = string.upper(t.ref) } limit 2]]`,
    );
    await h.expectSameOrdered(
      `query[[from t = index.tasks() order by t.ref asc select string.upper(t.ref) limit 2 offset 1]]`,
    );
    await h.expectSameOrdered(
      `query[[from p = index.pages() order by p.ref asc select string.upper(p.status or "none") limit 2]]`,
    );
  });

  test("8. tag metatables (__index) in where, order by, select, and returned values", async () => {
    const h = await createParityHarness({
      configure: (cfg) => {
        const indexTbl = new LuaTable();
        void indexTbl.set("computedKind", "work-item");
        void indexTbl.set("priority", 99);
        const mt = new LuaTable();
        void mt.set("__index", indexTbl);
        cfg.set(["tags", "task", "metatable"], mt);
      },
    });
    openHarnesses.push(h);
    await seedRichCorpus(h);

    const { kv, wasm } = await h.evalBoth(
      `query[[from t = index.tasks() where t.computedKind == "work-item" and t.priority >= 1 order by t.ref asc select { ref = t.ref, kind = t.computedKind, pri = t.priority }]]`,
    );
    expect(wasm).toEqual(kv);
    expect((wasm as any[]).length).toBe(3);

    // Raw objects returned by objectsWithTag retain metatable access
    const wasmItems = await h.wasmIndex.objectsWithTag("task").query(
      {
        objectVariable: "t",
        where: parseExpressionString(`t.computedKind == "work-item"`),
      },
      h.wasmEnv,
      h.sf,
      h.wasmConfig,
    );
    const kvItems = await h.kvIndex.objectsWithTag("task").query(
      {
        objectVariable: "t",
        where: parseExpressionString(`t.computedKind == "work-item"`),
      },
      h.kvEnv,
      h.sf,
      h.kvConfig,
    );
    expect(wasmItems.length).toBe(kvItems.length);
    expect(wasmItems[0]).toBeInstanceOf(LuaTable);
    expect(wasmItems[0].metatable).toBe(
      h.wasmConfig.get(["tags", "task", "metatable"], undefined),
    );

    // queryLuaObjects still returns plain JS objects without LuaTable wrapper
    const plain = await h.wasmIndex.queryLuaObjects(h.wasmEnv, "task", {});
    expect(plain.length).toBe(3);
    expect(plain[0]).not.toBeInstanceOf(LuaTable);
  });

  test("9. 2-way joins (equi-join, array-containment, prefix-join, with order by / limit / residual)", async () => {
    const h = await createParityHarness();
    openHarnesses.push(h);
    await seedRichCorpus(h);

    // Array-containment join: table.includes(t.ilinks, p.name)
    await h.expectSameUnordered(
      `query[[from t = index.tasks(), p = index.pages("project") where not t.done and p.status == "active" and table.includes(t.ilinks, p.name) select { task = t.ref, project = p.name }]]`,
    );
    await h.expectSameOrdered(
      `query[[from t = index.tasks(), p = index.pages("project") where table.includes(t.ilinks, p.name) order by t.ref asc, p.name asc limit 3 select { task = t.ref, project = p.name }]]`,
    );

    // Equi-join: r.to == p.name
    await h.expectSameUnordered(
      `query[[from r = index.relations(), p = index.pages() where r.to == p.name select { fromPage = r.page, target = p.name, kind = r.kind }]]`,
    );

    // Prefix join on guaranteed string fields: t.page:startsWith(p.name)
    await h.expectSameUnordered(
      `query[[from t = index.tasks(), p = index.pages("project") where t.page:startsWith(p.name) select { task = t.ref, parent = p.name }]]`,
    );

    // Equi-join on `name` of a tag collection (pushed when no task, item
    // or paragraph carries the tag), and the same with a #project task
    await h.seedPage("Tracker", [
      {
        ref: "Tracker@1",
        tag: "task",
        page: "Tracker",
        name: "Plan Alpha",
        project: "Projects/Alpha",
        itags: ["task"],
      },
      {
        ref: "Tracker@2",
        tag: "task",
        page: "Tracker",
        name: "Plan Beta",
        project: "Projects/Beta",
        itags: ["task"],
      },
      {
        ref: "Tracker@3",
        tag: "task",
        page: "Tracker",
        name: "Orphan",
        project: "Nowhere",
        itags: ["task"],
      },
    ]);
    const tagJoin = `query[[from t = index.tag "task", p = index.tag "project" where t.project == p.name order by t.ref select { task = t.name, project = p.name }]]`;
    await h.expectSameOrdered(tagJoin);
    await h.seedPage("Tracker2", [
      {
        ref: "Tracker2@1",
        tag: "task",
        page: "Tracker2",
        name: "Projects/Alpha",
        project: "Projects/Alpha",
        tags: ["project"],
        itags: ["task", "project"],
      },
    ]);
    await h.expectSameOrdered(tagJoin);

    // Join with residual error-throwing predicate on nil field throws on both
    await h.expectBothThrow(
      `query[[from t = index.tasks(), p = index.pages("project") where table.includes(t.ilinks, p.name) and t.due < "2026-12-31"]]`,
    );
  });

  test("10. per-tag mustValidate / transform subsets, tag page decorations, overflow fields, clearFileIndex, and upserts", async () => {
    const h = await createParityHarness({
      configure: (cfg) => {
        cfg.set(["tags", "strictTag"], {
          mustValidate: true,
          schema: {
            type: "object",
            properties: { score: { type: "number" } },
            required: ["score"],
          },
        });
        cfg.set(["tags", "project"], {
          icon: "briefcase",
          pageDecoration: { prefix: "P ", cssClasses: ["proj"] },
        });
        cfg.set(["tags", "derived"], {
          transform: (o: ObjectValue<any>) => [
            { ...o, transformed: true },
            {
              ref: `${o.ref}@spawn`,
              tag: "spawned",
              page: o.page,
              fromRef: o.ref,
            },
          ],
        });
      },
    });
    openHarnesses.push(h);

    const longSummaryA = "A".repeat(160);
    const longSummaryB = "B".repeat(160);
    const manyItems = Array.from({ length: 70 }, (_, i) => `item-${i}`);

    await h.seedPage("Mixed", [
      // Root tag "page" passes, secondary "strictTag" fails mustValidate -> indexed ONLY under "page" & "project"
      {
        ref: "Mixed",
        tag: "page",
        name: "Mixed",
        tags: ["project", "strictTag"],
        itags: ["page", "project", "strictTag"],
        summary: longSummaryA,
        items: manyItems,
      },
      {
        ref: "Mixed@10",
        tag: "derived",
        page: "Mixed",
        name: "Base",
        tags: ["note"],
        itags: ["derived", "note"],
      },
      // Root tag fails mustValidate and has no secondary tags -> never indexed
      {
        ref: "Mixed@99",
        tag: "strictTag",
        page: "Mixed",
        name: "Invalid",
      },
    ]);
    await h.seedPage("Second", [
      {
        ref: "Second",
        tag: "page",
        name: "Second",
        tags: ["project"],
        itags: ["page", "project"],
        summary: longSummaryB,
      },
    ]);

    expect(await h.wasmIndex.countTag("strictTag")).toBe(0);
    expect(await h.kvIndex.countTag("strictTag")).toBe(0);
    await h.expectSameUnordered(`query[[from index.pages("project")]]`);
    await h.expectSameUnordered(`query[[from index.tag("derived")]]`);
    await h.expectSameUnordered(`query[[from index.tag("note")]]`);
    await h.expectSameUnordered(`query[[from index.tag("spawned")]]`);

    // Page decoration parity
    const kvMixed = await h.kvIndex.getObjectByRef("Mixed", "page", "Mixed");
    const wasmMixed = await h.wasmIndex.getObjectByRef(
      "Mixed",
      "page",
      "Mixed",
    );
    expect(wasmMixed?.pageDecoration).toEqual(kvMixed?.pageDecoration);
    expect(wasmMixed?.pageDecoration).toEqual({
      prefix: "P ",
      icon: "briefcase",
      cssClasses: ["proj"],
    });

    // Overflow fields (> 96 byte string & > 64 element array) work identically in where, order by, select
    await h.expectSameUnordered(
      `query[[from p = index.pages() where p.summary == ${JSON.stringify(longSummaryA)} select p.name]]`,
    );
    await h.expectSameOrdered(
      `query[[from p = index.pages() order by p.summary desc select p.name]]`,
    );
    await h.expectSameUnordered(
      `query[[from p = index.pages() where table.includes(p.items, "item-69") select p.name]]`,
    );

    // Upsert second object onto existing page, then clearFileIndex
    await h.seedPage("Mixed", [
      {
        ref: "Mixed@5",
        tag: "task",
        page: "Mixed",
        name: "Added task",
        done: false,
      },
    ]);
    await h.expectSameUnordered(`query[[from index.tasks()]]`);

    await h.kvIndex.clearFileIndex("Mixed.md");
    await h.wasmIndex.clearFileIndex("Mixed.md");
    await h.expectSameUnordered(`query[[from index.pages()]]`);
    await h.expectSameUnordered(`query[[from index.tasks()]]`);
  });

  test("11. anchored Lua patterns pushed as prefixes match plain Lua", async () => {
    // Labels per tag: all strings, then strings mixed with each kind of
    // non-string a prefix test can meet.
    const labels: Record<string, unknown[]> = {
      strs: [
        "Projects/Alpha",
        "Projects",
        "Proj",
        "projects/lower",
        "a.b-c%d",
        "a.b-c%",
        "axb-c%d",
        "Ünïcode",
        "Ün",
        "Ün",
        "😀 smile",
        "",
        "x^y",
        "[br]acket",
        "1.5 apples",
      ],
      nums: ["Projects/Alpha", "12", 12, 1.5, 7],
      missing: ["Projects/Alpha", "Proj", undefined],
      tables: ["Projects/Alpha", { a: 1 }],
      bools: ["Projects/Alpha", true],
    };
    const plain: Record<string, unknown> = {};
    const h = await createParityHarness({
      envExtras: { plain: jsToLuaValue(plain) },
    });
    openHarnesses.push(h);
    for (const [tag, values] of Object.entries(labels)) {
      const objects = values.map((label, i) => {
        const o: Record<string, unknown> = {
          ref: `Things_${tag}@${i}`,
          tag,
          page: `Things_${tag}`,
        };
        if (label !== undefined) o.label = label;
        return o as ObjectValue<any>;
      });
      await h.seedPage(`Things_${tag}`, objects);
      plain[tag] = objects;
    }
    h.wasmEnv.setLocal("plain", jsToLuaValue(plain));
    h.kvEnv.setLocal("plain", jsToLuaValue(plain));

    // [pattern after `^`, the literal it matches]
    const literals: [string, string][] = [
      ["Projects", "Projects"],
      ["Projects/", "Projects/"],
      ["Proj", "Proj"],
      ["a%.b%-c%%", "a.b-c%"],
      ["", ""],
      ["Ün", "Ün"],
      ["😀", "😀"],
      ["x%^", "x^"],
      ["%[br%]", "[br]"],
      ["1", "1"],
      ["1%.5", "1.5"],
      // Unescaped magic: stays in Lua, must still agree
      ["a.b", "a.b"],
    ];
    const forms: ((pat: string, lit: string) => string)[] = [
      (pat) => `string.find(p.label, "^${pat}")`,
      (pat) => `p.label:find("^${pat}")`,
      (pat) => `string.match(p.label, "^${pat}")`,
      (pat) => `p.label:match("^${pat}")`,
      (pat) => `string.find(p.label, "^${pat}") ~= nil`,
      (pat) => `nil ~= p.label:match("^${pat}")`,
      (pat) => `string.find(p.label, "^${pat}") == nil`,
      (pat) => `not string.find(p.label, "^${pat}")`,
      (pat) => `not p.label:match("^${pat}")`,
      (_, lit) => `string.sub(p.label, 1, ${lit.length}) == "${lit}"`,
      (_, lit) => `"${lit}" == p.label:sub(1, ${lit.length})`,
      (_, lit) => `p.label:sub(1, ${lit.length}) ~= "${lit}"`,
      // Mismatched lengths stay in Lua
      (_, lit) => `string.sub(p.label, 1, ${lit.length + 1}) == "${lit}"`,
      (_, lit) => `p.label:sub(1, ${Math.max(lit.length - 1, 0)}) == "${lit}"`,
      // `init` and `plain` make no prefix test
      (pat) => `string.find(p.label, "^${pat}", 1, true)`,
      (pat) => `string.find(p.label, "^${pat}", 2)`,
    ];

    const outcome = async (env: LuaEnv, cfg: Config, expr: string) => {
      setClientConfig(cfg);
      try {
        const val = await evalExpression(
          parseExpressionString(expr),
          env,
          LuaStackFrame.createWithGlobalEnv(env),
        );
        return { rows: asSortedMultiset(toParityComparable(val)) };
      } catch {
        return { error: true };
      }
    };

    const prevConfig = clientConfig();
    try {
      let errors = 0;
      for (const tag of Object.keys(labels)) {
        for (const [pat, lit] of literals) {
          for (const form of forms) {
            const where = form(pat, lit);
            const lua = await outcome(
              h.wasmEnv,
              h.wasmConfig,
              `query[[from p = plain.${tag} where ${where} select p.ref]]`,
            );
            const indexed = `query[[from p = index.tag("${tag}") where ${where} select p.ref]]`;
            expect(
              await outcome(h.wasmEnv, h.wasmConfig, indexed),
              `wasm: ${indexed}`,
            ).toEqual(lua);
            expect(
              await outcome(h.kvEnv, h.kvConfig, indexed),
              `kv: ${indexed}`,
            ).toEqual(lua);
            if ("error" in lua) errors++;
          }
        }
      }
      // Non-strings and missing fields do throw in some forms.
      expect(errors).toBeGreaterThan(0);
    } finally {
      if (prevConfig) setClientConfig(prevConfig);
    }
  });

  test('12. a bare where tests Lua truthiness on both paths: 0 and "" are true, nil and false are false', async () => {
    const h = await createParityHarness();
    openHarnesses.push(h);
    const vals: [string, unknown][] = [
      ["zero", 0],
      ["empty", ""],
      ["nil", undefined],
      ["false", false],
      ["true", true],
      ["text", "a"],
    ];
    await h.seedPage(
      "Truth",
      vals.map(([id, x]) => {
        const o: Record<string, unknown> = {
          ref: `Truth@${id}`,
          tag: "truthy",
          itags: ["truthy"],
          page: "Truth",
          label: id === "zero" ? "" : "x",
        };
        if (x !== undefined) o.x = x;
        return o as ObjectValue<any>;
      }),
    );
    const refs = async (expr: string) => {
      const { kv, wasm } = await h.evalBoth(expr);
      const names = (v: any) =>
        (toParityComparable(v) as string[])
          .map((r: any) => r.split("@")[1])
          .sort();
      expect(names(wasm)).toEqual(names(kv));
      return names(kv);
    };
    expect(
      await refs(
        `query[[from p = index.tag("truthy") where p.x select p.ref]]`,
      ),
    ).toEqual(["empty", "text", "true", "zero"]);
    expect(
      await refs(
        `query[[from p = index.tag("truthy") where not p.x select p.ref]]`,
      ),
    ).toEqual(["false", "nil"]);
    // The CHANGELOG's recipe for the old JavaScript-truthiness behavior
    expect(
      await refs(
        `query[[from p = index.tag("truthy") where p.x and p.x ~= 0 and p.x ~= "" select p.ref]]`,
      ),
    ).toEqual(["text", "true"]);
    // string.match(f, "^") returns "", which is true in Lua
    expect(
      await refs(
        `query[[from p = index.tag("truthy") where p.label:match("^") select p.ref]]`,
      ),
    ).toEqual(["empty", "false", "nil", "text", "true", "zero"]);
    expect(
      await refs(
        `query[[from p = index.tag("truthy") where not p.label:match("^") select p.ref]]`,
      ),
    ).toEqual([]);
  });

  test('13. a bare match(f, "^") over numbers and missing fields agrees with plain Lua', async () => {
    const labels: Record<string, unknown[]> = {
      bareNums: [12, 0, 1.5],
      bareMissing: [undefined, undefined],
      bareMixed: ["", "x", 7, undefined],
    };
    const plain: Record<string, unknown> = {};
    const h = await createParityHarness();
    openHarnesses.push(h);
    for (const [tag, values] of Object.entries(labels)) {
      const objects = values.map((label, i) => {
        const o: Record<string, unknown> = {
          ref: `Bare_${tag}@${i}`,
          tag,
          page: `Bare_${tag}`,
        };
        if (label !== undefined) o.label = label;
        return o as ObjectValue<any>;
      });
      await h.seedPage(`Bare_${tag}`, objects);
      plain[tag] = objects;
    }
    h.wasmEnv.setLocal("plain", jsToLuaValue(plain));
    h.kvEnv.setLocal("plain", jsToLuaValue(plain));

    const outcome = async (env: LuaEnv, cfg: Config, expr: string) => {
      setClientConfig(cfg);
      try {
        const val = await evalExpression(
          parseExpressionString(expr),
          env,
          LuaStackFrame.createWithGlobalEnv(env),
        );
        return { rows: asSortedMultiset(toParityComparable(val)) };
      } catch {
        return { error: true };
      }
    };
    const wheres = [
      `string.match(p.label, "^")`,
      `not string.match(p.label, "^")`,
      `p.label:match("^")`,
      `string.find(p.label, "^")`,
      `string.match(p.label, "^") == ""`,
    ];
    const prevConfig = clientConfig();
    try {
      const seen = { rows: 0, errors: 0 };
      for (const tag of Object.keys(labels)) {
        for (const where of wheres) {
          const lua = await outcome(
            h.wasmEnv,
            h.wasmConfig,
            `query[[from p = plain.${tag} where ${where} select p.ref]]`,
          );
          const indexed = `query[[from p = index.tag("${tag}") where ${where} select p.ref]]`;
          expect(
            await outcome(h.wasmEnv, h.wasmConfig, indexed),
            `wasm: ${indexed}`,
          ).toEqual(lua);
          expect(
            await outcome(h.kvEnv, h.kvConfig, indexed),
            `kv: ${indexed}`,
          ).toEqual(lua);
          if ("error" in lua) seen.errors++;
          else seen.rows++;
        }
      }
      // Both outcomes occur: numbers match as strings, nil throws.
      expect(seen.rows).toBeGreaterThan(0);
      expect(seen.errors).toBeGreaterThan(0);
    } finally {
      if (prevConfig) setClientConfig(prevConfig);
    }
  });
});
