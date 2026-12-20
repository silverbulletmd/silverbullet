import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import { afterEach, describe, expect, test } from "vitest";
import { relationToLink } from "../../../plugs/index/link.ts";
import { clientConfig, setClientConfig } from "../../client_core.ts";
import { Config } from "../../config.ts";
import { evalExpression } from "../../space_lua/compiler/compile.ts";
import { parseExpressionString } from "../../space_lua/parse.ts";
import { ArrayQueryCollection } from "../../space_lua/query_collection.ts";
import {
  LuaEnv,
  LuaNativeJSFunction,
  LuaRuntimeError,
  LuaStackFrame,
  LuaTable,
  type LuaValue,
  luaKeys,
} from "../../space_lua/runtime.ts";
import { isSqlNull } from "../../space_lua/sliq_null.ts";
import { luaBuildStandardEnv } from "../../space_lua/stdlib.ts";
import type { ObjectIndex } from "../object_index.ts";
import { isIndexQueryCollection } from "./planner_source.ts";
import {
  createTestIndex,
  indexLuaTable,
  TEST_ENGINES,
  type TestIndexEngine,
} from "./test_engine.ts";

// The oracle for every query: the same text evaluated over plain tables of
// the seeded objects, with no index engine and no `ObjectIndex` behind it.

type Obj = Record<string, any>;

const hasTag = (o: Obj, tag: string) =>
  o.tag === tag || !!o.tags?.includes(tag) || !!o.itags?.includes(tag);
const isLibrary = (o: Obj) => String(o.name).startsWith("Library/");

/** `index.<name>` over `all`, as plain rows. */
function oracleSources(all: Obj[]): Record<string, (arg?: string) => Obj[]> {
  const rooted = (rootTag: string) => (tag?: string) =>
    tag
      ? all.filter((o) => o.tag === rootTag && hasTag(o, tag))
      : all.filter((o) => hasTag(o, rootTag));
  const links = () =>
    all
      .filter((o) => o.tag === "relation" && o.kind !== "co-mention")
      .map(relationToLink)
      .filter((l) => l !== undefined) as Obj[];
  const pagesWhere = (keep: (o: Obj) => boolean) => (tag?: string) =>
    all.filter(
      (o) =>
        keep(o) &&
        (tag ? o.tag === "page" && hasTag(o, tag) : hasTag(o, "page")),
    );
  const byTag = (tag?: string) =>
    tag === "link" ? links() : all.filter((o) => hasTag(o, tag!));
  const libraryPages = pagesWhere(isLibrary);
  return {
    tag: byTag,
    objects: byTag,
    pages: rooted("page"),
    tasks: rooted("task"),
    headers: rooted("header"),
    items: rooted("item"),
    paragraphs: rooted("paragraph"),
    tables: rooted("table"),
    documents: () => all.filter((o) => hasTag(o, "document")),
    contentPages: pagesWhere((o) => !isLibrary(o)),
    libraryPages,
    metaPages: libraryPages,
    subPages: (page) =>
      all.filter(
        (o) => hasTag(o, "page") && String(o.name).startsWith(`${page}/`),
      ),
    relations: (kind) =>
      kind
        ? all.filter((o) => o.tag === "relation" && o.kind === kind)
        : all.filter((o) => hasTag(o, "relation")),
    links,
    tags: () => all.filter((o) => o.tag === "tag"),
    data: (tag) =>
      all.filter((o) => o.itags?.includes("data") && (!tag || hasTag(o, tag))),
    aspiringPages: () => all.filter((o) => hasTag(o, "aspiring-page")),
    ambiguousLinks: () => all.filter((o) => hasTag(o, "ambiguous-link")),
  };
}

type Harness = {
  index: ObjectIndex;
  config: Config;
  env: LuaEnv;
  sf: LuaStackFrame;
  /** Everything seeded so far, as seeded. */
  seeded: () => Obj[];
  seedPage: (page: string, objects: ObjectValue<any>[]) => Promise<void>;
  /** The result of `luaExpr` on the engine, normalised. */
  run: (luaExpr: string) => Promise<any>;
  /**
   * The result of `luaExpr` over the seeded objects, normalised. The oracle
   * knows only `seedPage`: it is valid until the test deletes or clears
   * through `index` (those tests assert explicit rows instead).
   */
  oracle: (luaExpr: string) => Promise<any>;
  /** Rows or an error, for queries that may throw. */
  outcome: (
    luaExpr: string,
    on: "engine" | "oracle",
  ) => Promise<{ rows: string[] } | { error: true }>;
  /** Engine and oracle agree up to order; returns the rows. Only before any delete or clear. */
  expectSameUnordered: (luaExpr: string) => Promise<any[]>;
  expectSameOrdered: (luaExpr: string) => Promise<any[]>;
  expectBothThrow: (luaExpr: string) => Promise<void>;
};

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

const openIndexes: ObjectIndex[] = [];

afterEach(async () => {
  await Promise.allSettled(openIndexes.splice(0).map((i) => i.close()));
});

async function createHarness(
  engine: TestIndexEngine,
  opts?: {
    configure?: (config: Config) => void;
    envExtras?: Record<string, LuaValue>;
  },
): Promise<Harness> {
  const config = new Config();
  opts?.configure?.(config);
  const { index } = await createTestIndex(engine, { config });
  openIndexes.push(index);

  const seeded = new Map<string, Obj>();
  const makeEnv = (indexTable: LuaTable) => {
    const env = new LuaEnv(luaBuildStandardEnv());
    env.setLocal("index", indexTable);
    for (const [k, v] of Object.entries(opts?.envExtras ?? {})) {
      env.setLocal(k, v);
    }
    return env;
  };
  const env = makeEnv(indexLuaTable(index));
  const oracleTable = new LuaTable();
  const oracleEnv = makeEnv(oracleTable);
  for (const name of Object.keys(oracleSources([]))) {
    void oracleTable.rawSet(
      name,
      new LuaNativeJSFunction(
        (arg?: string) =>
          new ArrayQueryCollection(
            structuredClone(oracleSources([...seeded.values()])[name](arg)),
          ),
      ),
    );
  }

  const toSerializableError = (err: unknown, expr: string): Error => {
    const message =
      err instanceof LuaRuntimeError
        ? err.toPrettyString(expr)
        : err instanceof Error
          ? err.message
          : String(err);
    const clean = new Error(`${message}\nQuery: ${expr}`);
    if (err instanceof Error) {
      clean.name = err.name;
      clean.stack = err.stack;
    }
    return clean;
  };
  const evalIn = async (expr: string, on: LuaEnv): Promise<unknown> => {
    const prevConfig = clientConfig();
    setClientConfig(config);
    try {
      const val = await evalExpression(
        parseExpressionString(expr),
        on,
        LuaStackFrame.createWithGlobalEnv(on),
      );
      return toParityComparable(val);
    } catch (err) {
      throw toSerializableError(err, expr);
    } finally {
      if (prevConfig) setClientConfig(prevConfig);
    }
  };

  const h: Harness = {
    index,
    config,
    env,
    sf: LuaStackFrame.createWithGlobalEnv(env),
    seeded: () => [...seeded.values()],
    seedPage: async (page, objects) => {
      for (const o of objects) {
        seeded.set(`${page}\0${o.tag}\0${o.ref}`, structuredClone(o));
      }
      await index.indexObjects(page, structuredClone(objects));
    },
    run: (expr) => evalIn(expr, env),
    oracle: (expr) => evalIn(expr, oracleEnv),
    outcome: async (expr, on) => {
      try {
        const val = await evalIn(expr, on === "engine" ? env : oracleEnv);
        return { rows: asSortedMultiset(val) };
      } catch {
        return { error: true };
      }
    },
    expectSameUnordered: async (expr) => {
      const expected = await h.oracle(expr);
      expect(asSortedMultiset(await h.run(expr)), expr).toEqual(
        asSortedMultiset(expected),
      );
      return expected as any[];
    },
    expectSameOrdered: async (expr) => {
      const expected = await h.oracle(expr);
      expect(await h.run(expr), expr).toEqual(expected);
      return expected as any[];
    },
    expectBothThrow: async (expr) => {
      await expect(h.run(expr), `engine: ${expr}`).rejects.toThrow();
      await expect(h.oracle(expr), `oracle: ${expr}`).rejects.toThrow();
    },
  };
  return h;
}

async function seedRichCorpus(h: Harness): Promise<void> {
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

const FAMILY_QUERIES: [string, number][] = [
  [`query[[from index.tag("project")]]`, 4],
  [`query[[from index.objects("urgent")]]`, 2],
  [`query[[from index.pages()]]`, 5],
  [`query[[from index.pages("project")]]`, 4],
  [`query[[from index.tasks()]]`, 3],
  [`query[[from index.tasks("urgent")]]`, 2],
  [`query[[from index.headers()]]`, 1],
  [`query[[from index.items()]]`, 1],
  [`query[[from index.paragraphs()]]`, 1],
  [`query[[from index.tables()]]`, 1],
  [`query[[from index.documents()]]`, 1],
  [`query[[from index.contentPages()]]`, 4],
  [`query[[from index.contentPages("project")]]`, 3],
  [`query[[from index.libraryPages()]]`, 1],
  [`query[[from index.libraryPages("project")]]`, 1],
  [`query[[from index.subPages("Projects/Alpha")]]`, 1],
  [`query[[from index.relations()]]`, 3],
  [`query[[from index.relations("link")]]`, 1],
  [`query[[from index.relations("at-mention")]]`, 1],
  [`query[[from index.links()]]`, 2],
  [`query[[from index.tag("link")]]`, 2],
  [`query[[from index.tags()]]`, 2],
  [`query[[from index.data()]]`, 2],
  [`query[[from index.data("vip")]]`, 1],
  [`query[[from index.aspiringPages()]]`, 1],
  [`query[[from index.ambiguousLinks()]]`, 1],
];

describe.each(TEST_ENGINES)(
  "index query parity on %s: engine rows equal the applyQuery oracle over the seeded objects",
  (engine) => {
    test("collection families: tag, objects, root_tag, contentPages, libraryPages, subPages, documents, aspiringPages, ambiguousLinks, tagRecords, relations, links, dataObjects", async () => {
      const h = await createHarness(engine);
      await seedRichCorpus(h);
      // Every collection goes through the index query door
      for (const collection of [
        h.index.objectsWithTag("page"),
        h.index.contentPages(),
        h.index.libraryPages(),
        h.index.subPages("Projects"),
        h.index.relations("link"),
        h.index.linkObjects(),
        h.index.dataObjects(),
        h.index.tagRecords(),
        h.index.aspiringPages(),
        h.index.ambiguousLinks(),
        h.index.rootTaggedObjects("task", "urgent"),
      ]) {
        expect(isIndexQueryCollection(collection)).toBe(true);
      }
      for (const [q, rows] of FAMILY_QUERIES) {
        expect((await h.expectSameUnordered(q)).length, q).toBe(rows);
      }
      expect(await h.index.countTag("task")).toBe(
        h.seeded().filter((o) => hasTag(o, "task")).length,
      );
      expect(await h.index.countTag("nonexistent")).toBe(0);
      expect(await h.index.tagNames()).toEqual(["contact", "project"]);
    });

    test("colliding (page, ref) objects, getObjectByRef, and root vs secondary deleteObject", async () => {
      const h = await createHarness(engine);
      await seedRichCorpus(h);
      const taskRows = async (source: string) =>
        (
          (await h.run(
            `query[[from t = ${source} order by t.ref select { ref = t.ref, name = t.name }]]`,
          )) as any[]
        ).sort((a, b) => (a.ref < b.ref ? -1 : 1));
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
        const expected =
          tag === "link"
            ? relationToLink(
                h.seeded().find((o) => o.tag === "relation" && o.ref === ref),
              )
            : h
                .seeded()
                .find(
                  (o) =>
                    o.tag === tag &&
                    o.ref === ref &&
                    (o.page ?? o.ref) === page,
                );
        expect(
          toParityComparable(await h.index.getObjectByRef(page, tag, ref)),
          `${tag} ${ref}`,
        ).toEqual(toParityComparable(expected));
      }
      // Secondary-tag delete on Projects/Alpha@10 ("urgent") leaves host task intact
      await h.index.deleteObject(
        "Projects/Alpha",
        "urgent",
        "Projects/Alpha@10",
      );
      expect(await taskRows(`index.tasks("urgent")`)).toEqual([
        { ref: "Projects/Alpha/Sub@5", name: "Write tests" },
      ]);
      expect(await taskRows(`index.tasks()`)).toEqual([
        { ref: "Projects/Alpha/Sub@5", name: "Write tests" },
        { ref: "Projects/Alpha@10", name: "Ship index engine" },
        { ref: "Projects/Beta@10", name: "Benchmarks" },
      ]);
      // Root-tag delete on colliding anchor @10 leaves task @10 intact
      await h.index.deleteObject(
        "Projects/Alpha",
        "anchor",
        "Projects/Alpha@10",
      );
      expect(
        await h.index.getObjectByRef(
          "Projects/Alpha",
          "anchor",
          "Projects/Alpha@10",
        ),
      ).toBeUndefined();
      expect(
        (
          await h.index.getObjectByRef(
            "Projects/Alpha",
            "task",
            "Projects/Alpha@10",
          )
        )?.name,
      ).toBe("Ship index engine");
      // Root-tag delete on Projects/Alpha/Sub@5 removes both "task" and secondary "urgent"
      await h.index.deleteObject(
        "Projects/Alpha/Sub",
        "task",
        "Projects/Alpha/Sub@5",
      );
      expect(await taskRows(`index.tag("urgent")`)).toEqual([]);
      expect(await taskRows(`index.tasks()`)).toEqual([
        { ref: "Projects/Alpha@10", name: "Ship index engine" },
        { ref: "Projects/Beta@10", name: "Benchmarks" },
      ]);
    });

    test("where predicates: and/or/not, ranges, startsWith, table.includes, nested dotted paths, row-invariants, and user functions", async () => {
      const h = await createHarness(engine, {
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

    test("strict ErrorBailout parity on nil and type mismatches in <, <=, >, >=, startsWith", async () => {
      const h = await createHarness(engine, {
        envExtras: {
          alwaysTrue: new LuaNativeJSFunction(() => true),
        },
      });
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

    test("order by: multi-key, nulls first/last, emoji UTF-16 ordering, Intl.Collator, and custom using", async () => {
      const h = await createHarness(engine, {
        envExtras: {
          revLenCmp: new LuaNativeJSFunction((a: string, b: string) => {
            return String(a).length < String(b).length;
          }),
        },
      });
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
      h.config.set("queryCollation", {
        enabled: true,
        locale: "en",
        options: { sensitivity: "base" },
      });
      await h.expectSameOrdered(
        `query[[from c = index.tag("card") order by c.label asc, c.ref asc select c.label]]`,
      );
    });

    test("group by, builtin & custom aggregates, overridden aggregates, and having", async () => {
      const customAgg = {
        initialize: () => 0,
        iterate: (acc: number, v: number) => acc + (v ?? 0) * 2,
        finish: (acc: number) => acc,
      };
      const h = await createHarness(engine, {
        configure: (cfg) => {
          cfg.set(["aggregates", "doubleSum"], customAgg);
        },
      });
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
      h.config.set(["aggregates", "sum"], {
        initialize: () => 100,
        iterate: (acc: number, v: number) => acc + (v ?? 0),
      });
      await h.expectSameUnordered(
        `query[[from p = index.pages() where p.priority ~= nil group by p.status select { status = key, s = sum(p.priority) }]]`,
      );
    });

    test("select, SLIQ_NULL normalization, distinct, limit, and offset", async () => {
      const h = await createHarness(engine);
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

    test("2-way joins (equi-join, array-containment, prefix-join, with order by / limit / residual)", async () => {
      const h = await createHarness(engine);
      await seedRichCorpus(h);

      // Array-containment join: table.includes(t.ilinks, p.name)
      await h.expectSameUnordered(
        `query[[from t = index.tasks(), p = index.pages("project") where not t.done and p.status == "active" and table.includes(t.ilinks, p.name) select { task = t.ref, project = p.name }]]`,
      );
      await h.expectSameOrdered(
        `query[[from t = index.tasks(), p = index.pages("project") where table.includes(t.ilinks, p.name) order by t.ref asc, p.name asc limit 3 select { task = t.ref, project = p.name }]]`,
      );

      // The first task has no due date, but a later row supplies the column.
      await h.expectSameOrdered(
        `query[[from t = index.tasks(), p = index.pages("project") where t.page == p.ref order by t.ref desc select { project = p.name, due = t.due } limit 1]]`,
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

    test("tag metatables (__index) in where, order by, select, and returned values", async () => {
      const h = await createHarness(engine, {
        configure: (cfg) => {
          const indexTbl = new LuaTable();
          void indexTbl.set("computedKind", "work-item");
          void indexTbl.set("priority", 99);
          const mt = new LuaTable();
          void mt.set("__index", indexTbl);
          cfg.set(["tags", "task", "metatable"], mt);
        },
      });
      await seedRichCorpus(h);
      // The stored priority wins over the metatable's
      expect(
        await h.run(
          `query[[from t = index.tasks() where t.computedKind == "work-item" and t.priority >= 1 order by t.ref asc select { ref = t.ref, kind = t.computedKind, pri = t.priority }]]`,
        ),
      ).toEqual([
        { ref: "Projects/Alpha/Sub@5", kind: "work-item", pri: 1 },
        { ref: "Projects/Alpha@10", kind: "work-item", pri: 2 },
        { ref: "Projects/Beta@10", kind: "work-item", pri: 1 },
      ]);
      // Raw objects returned by objectsWithTag retain metatable access
      const items = await h.index.objectsWithTag("task").query(
        {
          objectVariable: "t",
          where: parseExpressionString(`t.computedKind == "work-item"`),
        },
        h.env,
        h.sf,
        h.config,
      );
      expect(items.length).toBe(3);
      expect(items[0]).toBeInstanceOf(LuaTable);
      expect(items[0].metatable).toBe(
        h.config.get(["tags", "task", "metatable"], undefined),
      );
      // queryLuaObjects still returns plain JS objects without LuaTable wrapper
      const plain = await h.index.queryLuaObjects(h.env, "task", {});
      expect(plain.length).toBe(3);
      expect(plain[0]).not.toBeInstanceOf(LuaTable);
    });

    test("per-tag mustValidate / transform subsets, tag page decorations, overflow fields, clearFileIndex, and upserts", async () => {
      const h = await createHarness(engine, {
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
      const longSummaryA = "A".repeat(160);
      const longSummaryB = "B".repeat(160);
      const manyItems = Array.from({ length: 70 }, (_, i) => `item-${i}`);
      const refs = async (expr: string) =>
        ((await h.run(expr)) as any[]).map((r) => r.ref).sort();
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
      expect(await h.index.countTag("strictTag")).toBe(0);
      expect(await refs(`query[[from index.pages("project")]]`)).toEqual([
        "Mixed",
        "Second",
      ]);
      // The transform's own output: the rewritten object and the spawned one
      expect(
        await h.run(
          `query[[from d = index.tag("derived") select { ref = d.ref, name = d.name, transformed = d.transformed }]]`,
        ),
      ).toEqual([{ ref: "Mixed@10", name: "Base", transformed: true }]);
      expect(
        await h.run(
          `query[[from d = index.tag("note") select { ref = d.ref, name = d.name }]]`,
        ),
      ).toEqual([{ ref: "Mixed@10", name: "Base" }]);
      expect(
        await h.run(
          `query[[from d = index.tag("spawned") select { ref = d.ref, page = d.page, fromRef = d.fromRef }]]`,
        ),
      ).toEqual([
        { ref: "Mixed@10@spawn", page: "Mixed", fromRef: "Mixed@10" },
      ]);
      // Page decoration
      const mixed = await h.index.getObjectByRef("Mixed", "page", "Mixed");
      expect(mixed?.pageDecoration).toEqual({
        prefix: "P ",
        icon: "briefcase",
        cssClasses: ["proj"],
      });
      // Overflow fields (> 96 byte string & > 64 element array) work in where, order by, select
      expect(
        await h.expectSameUnordered(
          `query[[from p = index.pages() where p.summary == ${JSON.stringify(longSummaryA)} select p.name]]`,
        ),
      ).toEqual(["Mixed"]);
      expect(
        await h.expectSameOrdered(
          `query[[from p = index.pages() order by p.summary desc select p.name]]`,
        ),
      ).toEqual(["Second", "Mixed"]);
      expect(
        await h.expectSameUnordered(
          `query[[from p = index.pages() where table.includes(p.items, "item-69") select p.name]]`,
        ),
      ).toEqual(["Mixed"]);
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
      expect(
        await h.run(
          `query[[from t = index.tasks() select { ref = t.ref, name = t.name, done = t.done }]]`,
        ),
      ).toEqual([{ ref: "Mixed@5", name: "Added task", done: false }]);
      await h.index.clearFileIndex("Mixed.md");
      expect(
        await h.run(
          `query[[from p = index.pages() select { ref = p.ref, name = p.name }]]`,
        ),
      ).toEqual([{ ref: "Second", name: "Second" }]);
      expect(await h.run(`query[[from index.tasks()]]`)).toEqual([]);
    });

    /** Seeds a tag of `Things` objects whose `label` takes each of `values`. */
    const seedLabels = async (
      h: Harness,
      prefix: string,
      labels: Record<string, unknown[]>,
    ) => {
      for (const [tag, values] of Object.entries(labels)) {
        await h.seedPage(
          `${prefix}_${tag}`,
          values.map((label, i) => {
            const o: Record<string, unknown> = {
              ref: `${prefix}_${tag}@${i}`,
              tag,
              page: `${prefix}_${tag}`,
            };
            if (label !== undefined) o.label = label;
            return o as ObjectValue<any>;
          }),
        );
      }
    };

    test("anchored Lua patterns pushed as prefixes match plain Lua", async () => {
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
          "Ün",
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
      const h = await createHarness(engine);
      await seedLabels(h, "Things", labels);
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
        (_, lit) =>
          `p.label:sub(1, ${Math.max(lit.length - 1, 0)}) == "${lit}"`,
        // `init` and `plain` make no prefix test
        (pat) => `string.find(p.label, "^${pat}", 1, true)`,
        (pat) => `string.find(p.label, "^${pat}", 2)`,
      ];
      let errors = 0;
      for (const tag of Object.keys(labels)) {
        for (const [pat, lit] of literals) {
          for (const form of forms) {
            const q = `query[[from p = index.tag("${tag}") where ${form(pat, lit)} select p.ref]]`;
            const expected = await h.outcome(q, "oracle");
            expect(await h.outcome(q, "engine"), `${engine}: ${q}`).toEqual(
              expected,
            );
            if ("error" in expected) errors++;
          }
        }
      }
      // Non-strings and missing fields do throw in some forms.
      expect(errors).toBeGreaterThan(0);
    });

    test('a bare where tests Lua truthiness: 0 and "" are true, nil and false are false', async () => {
      const h = await createHarness(engine);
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
      const refs = async (where: string) => {
        const rows = await h.expectSameUnordered(
          `query[[from p = index.tag("truthy") where ${where} select p.ref]]`,
        );
        return rows.map((r: string) => r.split("@")[1]).sort();
      };
      expect(await refs(`p.x`)).toEqual(["empty", "text", "true", "zero"]);
      expect(await refs(`not p.x`)).toEqual(["false", "nil"]);
      // The CHANGELOG's recipe for the old JavaScript-truthiness behavior
      expect(await refs(`p.x and p.x ~= 0 and p.x ~= ""`)).toEqual([
        "text",
        "true",
      ]);
      // string.match(f, "^") returns "", which is true in Lua
      expect(await refs(`p.label:match("^")`)).toEqual([
        "empty",
        "false",
        "nil",
        "text",
        "true",
        "zero",
      ]);
      expect(await refs(`not p.label:match("^")`)).toEqual([]);
    });

    test('a bare match(f, "^") over numbers and missing fields agrees with plain Lua', async () => {
      const labels: Record<string, unknown[]> = {
        bareNums: [12, 0, 1.5],
        bareMissing: [undefined, undefined],
        bareMixed: ["", "x", 7, undefined],
      };
      const h = await createHarness(engine);
      await seedLabels(h, "Bare", labels);
      const wheres = [
        `string.match(p.label, "^")`,
        `not string.match(p.label, "^")`,
        `p.label:match("^")`,
        `string.find(p.label, "^")`,
        `string.match(p.label, "^") == ""`,
      ];
      const seen = { rows: 0, errors: 0 };
      for (const tag of Object.keys(labels)) {
        for (const where of wheres) {
          const q = `query[[from p = index.tag("${tag}") where ${where} select p.ref]]`;
          const expected = await h.outcome(q, "oracle");
          expect(await h.outcome(q, "engine"), `${engine}: ${q}`).toEqual(
            expected,
          );
          if ("error" in expected) seen.errors++;
          else seen.rows++;
        }
      }
      // Both outcomes occur: numbers match as strings, nil throws.
      expect(seen.rows).toBeGreaterThan(0);
      expect(seen.errors).toBeGreaterThan(0);
    });
  },
);
