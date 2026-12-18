import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import { bench, describe, expect } from "vitest";
import { setClientConfig } from "../../client_core.ts";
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
import { InMemoryPayloadStore } from "./idb_store.ts";
import type { IndexEntry, IndexStats } from "./query_plan.ts";
import { LocalWasmTransport } from "./wasm_transport.ts";

const PAGE_COUNT = 25_000;
const BATCH_SIZE = 500;
const PROJECT_PAGE_COUNT = 1_000;

const MAX_GZIPPED_WASM_BYTES = 200 * 1024;
const MAX_COLD_BOOT_MS = 100;
const MAX_COLD_WASM_MEMORY_BYTES = 40 * 1024 * 1024;
const MAX_COLD_QUERY_MS = 10;

const WORKTREE_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const WASM_DIST_PATH = resolve(WORKTREE_ROOT, "dist/silverbullet_index.wasm");
const WASM_CLIENT_PATH = resolve(
  WORKTREE_ROOT,
  "client_bundle/client/.client/silverbullet_index.wasm",
);

const HUB_MENTIONS_PAGE = "Projects/Hub_Mentions";
const HUB_TASKS_PAGE = "Projects/Hub_Tasks";

const AREA_TAGS = ["engineering", "design", "operations", "research"] as const;
const STATUSES = ["active", "draft", "paused", "archived"] as const;
const TASK_TAGS = ["urgent", "work", "follow-up"] as const;
const OWNERS = [
  "Alice",
  "Bob",
  "Carol",
  "David",
  "Elena",
  "Frank",
  "Grace",
  "Henry",
  "Irene",
  "Jack",
  "Karen",
  "Liam",
] as const;
const TEAMS = ["core", "platform", "docs", "mobile", "infra"] as const;

type PageBatch = { page: string; entries: IndexEntry[] };

function pageNameFor(index: number): string {
  if (index === 0) return HUB_MENTIONS_PAGE;
  if (index === 1) return HUB_TASKS_PAGE;
  if (index < PROJECT_PAGE_COUNT) {
    return `Projects/Proj_${String(index).padStart(4, "0")}`;
  }
  const notebook = String(index % 40).padStart(2, "0");
  return `Notes/Notebook_${notebook}/Note_${String(index).padStart(5, "0")}`;
}

function makeIsoDate(index: number): string {
  const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  return new Date(baseMs + index * 60_000).toISOString();
}

function makeDueDate(index: number, taskSlot: number): string {
  // Put earliest 2025 due dates on a deterministic slice for top-20 `due` checks.
  if (index >= 2000 && index < 2040 && taskSlot === 0) {
    const day = String(((index - 2000) % 28) + 1).padStart(2, "0");
    const month = index < 2028 ? "01" : "02";
    return `2025-${month}-${day}`;
  }
  const month = String(((index + taskSlot) % 12) + 1).padStart(2, "0");
  const day = String(((index * 7 + taskSlot) % 28) + 1).padStart(2, "0");
  return `2026-${month}-${day}`;
}

function nonHubPageNameFor(index: number): string {
  const mapped = 2 + (index % (PAGE_COUNT - 2));
  return pageNameFor(mapped);
}

function buildPageEntries(index: number): PageBatch {
  const page = pageNameFor(index);
  const isHub = index === 0 || index === 1;
  const isProject = !isHub && index < PROJECT_PAGE_COUNT;
  const pageTag = isProject ? "project" : AREA_TAGS[index % AREA_TAGS.length];
  const lastModified = makeIsoDate(index);
  const nextPage = nonHubPageNameFor(index + 1);
  const altPage = nonHubPageNameFor(index + 97);

  const entries: IndexEntry[] = [];

  // 1 page object
  const pageObj: ObjectValue<any> = {
    ref: page,
    tag: "page",
    name: page,
    tags: [pageTag],
    itags: ["page", pageTag],
    status:
      isProject && index < 40 ? "active" : STATUSES[index % STATUSES.length],
    priority: isProject && index < 40 ? 1 : (index % 5) + 1,
    lastModified,
    meta: {
      owner: OWNERS[index % OWNERS.length],
      team: TEAMS[index % TEAMS.length],
      tier: { rank: (index % 3) + 1 },
    },
    aliases: index % 10 === 0 ? [`Alias ${index}`] : [],
    ilinks: [nextPage, altPage],
    pageDecoration: { prefix: "N" },
  };
  entries.push({ object: pageObj, indexed_tags: ["page", pageTag] });

  // 3 tasks per page (75,000 tasks across 25k pages)
  for (let t = 0; t < 3; t++) {
    const pos = 100 + t * 50;
    const taskTag = TASK_TAGS[(index + t) % TASK_TAGS.length];
    const linksToHub = index >= 5000 && index < 5075 && t === 0;
    const done = linksToHub
      ? index >= 5050
      : isProject && index < 40 && t === 0
        ? false
        : (index + t) % 3 === 0;
    const ilinks = linksToHub
      ? [HUB_TASKS_PAGE, nextPage]
      : isProject
        ? [page, nextPage]
        : [nextPage];
    const taskObj: ObjectValue<any> = {
      ref: `${page}@${pos}`,
      tag: "task",
      page,
      name: `Task ${t} on ${page} involving ${OWNERS[(index + t) % OWNERS.length]}`,
      done,
      priority: ((index + t) % 5) + 1,
      due: makeDueDate(index, t),
      tags: [taskTag],
      itags: ["task", taskTag],
      ilinks,
    };
    entries.push({ object: taskObj, indexed_tags: ["task", taskTag] });
  }

  // 5 relations per page (125,000 relations across 25k pages)
  for (let r = 0; r < 5; r++) {
    const pos = 300 + r * 40;
    const linksToMentionsHub = index >= 10_000 && index < 10_060 && r === 0;
    const to = linksToMentionsHub
      ? HUB_MENTIONS_PAGE
      : nonHubPageNameFor(index + r * 13 + 1);
    const relObj: ObjectValue<any> = {
      ref: `${page}@${pos}`,
      tag: "relation",
      page,
      kind: "link",
      from: page,
      fromTag: "page",
      to,
      toTag: "page",
      range: [pos, pos + 24],
      snippet: `Reference to [[${to}]] in section ${r}`,
      pageLastModified: lastModified,
      itags: ["relation"],
    };
    entries.push({ object: relObj, indexed_tags: ["relation"] });
  }

  // 4 list items per page (100,000 items across 25k pages)
  for (let it = 0; it < 4; it++) {
    const pos = 600 + it * 30;
    const itemObj: ObjectValue<any> = {
      ref: `${page}@${pos}`,
      tag: "item",
      page,
      name: `Bullet item ${it} for ${page}`,
      tags: [],
      itags: ["item"],
      ilinks: it === 0 ? [nextPage] : [],
    };
    entries.push({ object: itemObj, indexed_tags: ["item"] });
  }

  // 1 header + 1 paragraph per page (25,000 headers + 25,000 paragraphs -> 375,000 objects total)
  entries.push({
    object: {
      ref: `${page}@800`,
      tag: "header",
      page,
      name: `Overview ${index % 100}`,
      level: 2,
      itags: ["header"],
    },
    indexed_tags: ["header"],
  });

  entries.push({
    object: {
      ref: `${page}@850`,
      tag: "paragraph",
      page,
      text: `Summary notes for ${page} owned by ${OWNERS[index % OWNERS.length]}.`,
      tags: [],
      itags: ["paragraph"],
    },
    indexed_tags: ["paragraph"],
  });

  return { page, entries };
}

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
    relations: new LuaNativeJSFunction((kind?: string) =>
      objectIndex.relations(kind),
    ),
    links: new LuaNativeJSFunction(() => objectIndex.linkObjects()),
    data: new LuaNativeJSFunction((tagName?: string) =>
      objectIndex.dataObjects(tagName),
    ),
  });
}

function createObjectIndexHarness(transport: LocalWasmTransport): {
  objectIndex: ObjectIndex;
  env: LuaEnv;
  config: Config;
} {
  const ds = new DataStore(new MemoryKvPrimitives());
  const eventHook = new EventHook();
  const mq = new DataStoreMQ(ds, eventHook);
  const config = new Config();
  const objectIndex = new ObjectIndex(ds, config, eventHook, mq, transport);
  const std = luaBuildStandardEnv();
  const env = new LuaEnv(std);
  env.setLocal("index", buildIndexLuaTable(objectIndex));
  return { objectIndex, env, config };
}

async function evalBenchQuery(
  ast: ReturnType<typeof parseExpressionString>,
  env: LuaEnv,
  config: Config,
): Promise<number> {
  setClientConfig(config);
  const res = await evalExpression(
    ast,
    env,
    LuaStackFrame.createWithGlobalEnv(env),
  );
  if (res instanceof LuaTable) {
    return res.length;
  }
  return Array.isArray(res) ? res.length : 0;
}

const AST_LINKED_MENTIONS = parseExpressionString(`query[[
  from r = index.relations()
  where r.page ~= "${HUB_MENTIONS_PAGE}"
    and r.to == "${HUB_MENTIONS_PAGE}"
    and r.kind ~= "co-mention"
  order by r.pageLastModified desc
]]`);

const AST_LINKED_TASKS = parseExpressionString(`query[[
  from t = index.tasks()
  where not t.done and table.includes(t.ilinks, "${HUB_TASKS_PAGE}")
  order by t.page
]]`);

const AST_TWO_WAY_JOIN = parseExpressionString(`query[[
  from t = index.tasks(), p = index.pages("project")
  where table.includes(t.ilinks, p.name)
    and not t.done
    and p.status == "active"
    and p.priority == 1
  limit 50
]]`);

const AST_TOP20_DUE = parseExpressionString(`query[[
  from t = index.tasks()
  where not t.done
  order by t.due
  limit 20
]]`);

// An anchored Lua pattern with no magic is a prefix test.
const AST_PREFIX_FIND = parseExpressionString(`query[[
  from p = index.pages()
  where string.find(p.name, "^Projects/Proj_00")
]]`);

const AST_PREFIX_STARTS_WITH = parseExpressionString(`query[[
  from p = index.pages()
  where p.name:startsWith("Projects/Proj_00")
]]`);

// --- Setup 25,000-page corpus and measure cold-start + cold-query targets ---

const distWasmBytes = readFileSync(WASM_DIST_PATH);
const distWasmGzipBytes = gzipSync(distWasmBytes);
const clientWasmBytes = readFileSync(WASM_CLIENT_PATH);
const clientWasmGzipBytes = gzipSync(clientWasmBytes);

expect(distWasmGzipBytes.byteLength).toBeLessThanOrEqual(
  MAX_GZIPPED_WASM_BYTES,
);
expect(clientWasmGzipBytes.byteLength).toBeLessThanOrEqual(
  MAX_GZIPPED_WASM_BYTES,
);

const store = new InMemoryPayloadStore("bench-25k");
const seedTransport = new LocalWasmTransport(store, {
  autoCompact: false,
  wasmBytes: distWasmBytes,
});
await seedTransport.init();

console.error("[bench] seeding 25,000 pages...");
const buildStart = performance.now();
for (let start = 0; start < PAGE_COUNT; start += BATCH_SIZE) {
  const end = Math.min(start + BATCH_SIZE, PAGE_COUNT);
  const batch: PageBatch[] = [];
  for (let i = start; i < end; i++) {
    batch.push(buildPageEntries(i));
  }
  await seedTransport.replacePagesBatch(batch);
}
const seedElapsedMs = performance.now() - buildStart;
console.error(
  `[bench] seeded in ${seedElapsedMs.toFixed(1)} ms; compacting...`,
);

const compactStart = performance.now();
const compactRes = await seedTransport.compact();
const compactElapsedMs = performance.now() - compactStart;
console.error(`[bench] compacted in ${compactElapsedMs.toFixed(1)} ms`);
await seedTransport.markFullIndexComplete();
await seedTransport.close();

expect(compactRes.compacted).toBe(true);

const coldBootSamplesMs: number[] = [];
let coldWasmMemoryBytes = 0;
// After edits too: the first append after a cold boot used to double the
// forward columns, pinning ~17 MiB more linear memory for the session.
let editedWasmMemoryBytes = 0;
let coldStats: IndexStats | undefined;

async function coldBootOnce(): Promise<{
  transport: LocalWasmTransport;
  bootMs: number;
}> {
  const t = new LocalWasmTransport(store, {
    autoCompact: false,
    wasmBytes: distWasmBytes,
  });
  const t0 = performance.now();
  await t.init();
  const bootMs = performance.now() - t0;
  return { transport: t, bootMs };
}

// Measure cold boot + cold E2E queries with completely empty LRU cache for each query.
async function measureColdQuery(
  label: string,
  ast: ReturnType<typeof parseExpressionString>,
): Promise<{ ms: number; count: number; bootMs: number }> {
  console.error(`[bench] cold query start: ${label}`);
  const { transport, bootMs } = await coldBootOnce();
  coldBootSamplesMs.push(bootMs);
  coldWasmMemoryBytes = transport.wasmMemoryBytes();
  coldStats = transport.getStats();

  expect(transport.cacheEntryCount()).toBe(0);
  const { objectIndex, env, config } = createObjectIndexHarness(transport);
  const t0 = performance.now();
  const count = await evalBenchQuery(ast, env, config);
  const ms = performance.now() - t0;
  console.error(
    `[bench] cold query done: ${label} -> ${count} rows in ${ms.toFixed(2)} ms`,
  );
  for (let i = 0; i < 50; i++) {
    const { page, entries } = buildPageEntries(3000 + i);
    await transport.replacePage(page, entries);
  }
  editedWasmMemoryBytes = transport.wasmMemoryBytes();
  await objectIndex.close();
  return { ms, count, bootMs };
}

const coldMentions = await measureColdQuery(
  "Linked Mentions",
  AST_LINKED_MENTIONS,
);
const coldLinkedTasks = await measureColdQuery(
  "Linked Tasks",
  AST_LINKED_TASKS,
);
const coldJoin = await measureColdQuery("2-Way Join", AST_TWO_WAY_JOIN);
const coldTop20Due = await measureColdQuery("Top-20 Due", AST_TOP20_DUE);

const medianColdBootMs =
  [...coldBootSamplesMs].sort((a, b) => a - b)[
    Math.floor(coldBootSamplesMs.length / 2)
  ] ?? 0;

console.log(
  [
    "",
    "=== 25k-Page / 375k-Object Wasm Index Benchmark Summary ===",
    `Wasm dist size      : ${(distWasmBytes.byteLength / 1024).toFixed(1)} KB raw, ${(distWasmGzipBytes.byteLength / 1024).toFixed(1)} KB gzipped (limit <= 200.0 KB)`,
    `Wasm client size    : ${(clientWasmBytes.byteLength / 1024).toFixed(1)} KB raw, ${(clientWasmGzipBytes.byteLength / 1024).toFixed(1)} KB gzipped`,
    `Corpus build        : ${coldStats?.pages ?? 0} pages, ${coldStats?.live_docs ?? 0} docs, ${coldStats?.unique_strings ?? 0} unique strings, ${coldStats?.fields ?? 0} fields`,
    `Seed + Compact      : ${seedElapsedMs.toFixed(1)} ms seed, ${compactElapsedMs.toFixed(1)} ms compact (${compactRes.sectionsWritten.length} sections)`,
    `Cold boot (median)  : ${medianColdBootMs.toFixed(2)} ms (samples: ${coldBootSamplesMs.map((n) => n.toFixed(2)).join(", ")} ms; target < ${MAX_COLD_BOOT_MS} ms)`,
    `Cold Wasm linear RAM: ${(coldWasmMemoryBytes / (1024 * 1024)).toFixed(2)} MiB (${coldWasmMemoryBytes} bytes; target <= 40.00 MiB)`,
    `Wasm RAM, 50 edits  : ${(editedWasmMemoryBytes / (1024 * 1024)).toFixed(2)} MiB (target <= 40.00 MiB)`,
    `Engine byte stats   : bitmap=${((coldStats?.bitmap_bytes ?? 0) / (1024 * 1024)).toFixed(2)} MiB, forward=${((coldStats?.forward_bytes ?? 0) / (1024 * 1024)).toFixed(2)} MiB, strings=${((coldStats?.string_bytes ?? 0) / (1024 * 1024)).toFixed(2)} MiB`,
    `Cold Linked Mentions: ${coldMentions.ms.toFixed(2)} ms (${coldMentions.count} rows; target < ${MAX_COLD_QUERY_MS} ms)`,
    `Cold Linked Tasks   : ${coldLinkedTasks.ms.toFixed(2)} ms (${coldLinkedTasks.count} rows; target < ${MAX_COLD_QUERY_MS} ms)`,
    `Cold 2-Way Join     : ${coldJoin.ms.toFixed(2)} ms (${coldJoin.count} rows; target < ${MAX_COLD_QUERY_MS} ms)`,
    `Cold Top-20 Due     : ${coldTop20Due.ms.toFixed(2)} ms (${coldTop20Due.count} rows; target < ${MAX_COLD_QUERY_MS} ms)`,
    "===========================================================",
    "",
  ].join("\n"),
);

expect(coldStats?.pages).toBe(PAGE_COUNT);
expect(coldStats?.live_docs).toBe(PAGE_COUNT * 15);
expect(coldMentions.count).toBe(60);
expect(coldLinkedTasks.count).toBe(50);
expect(coldJoin.count).toBe(50);
expect(coldTop20Due.count).toBe(20);

expect(medianColdBootMs).toBeLessThan(MAX_COLD_BOOT_MS);
expect(coldWasmMemoryBytes).toBeLessThanOrEqual(MAX_COLD_WASM_MEMORY_BYTES);
expect(editedWasmMemoryBytes).toBeLessThanOrEqual(MAX_COLD_WASM_MEMORY_BYTES);
expect(coldMentions.ms).toBeLessThan(MAX_COLD_QUERY_MS);
expect(coldLinkedTasks.ms).toBeLessThan(MAX_COLD_QUERY_MS);
expect(coldJoin.ms).toBeLessThan(MAX_COLD_QUERY_MS);
expect(coldTop20Due.ms).toBeLessThan(MAX_COLD_QUERY_MS);

// Warm steady-state transport for Vitest bench iterations.
const warmTransport = new LocalWasmTransport(store, {
  autoCompact: false,
  wasmBytes: distWasmBytes,
});
await warmTransport.init();
const warmHarness = createObjectIndexHarness(warmTransport);

// Pages 2..99 are `Projects/Proj_00NN`.
expect(
  await evalBenchQuery(AST_PREFIX_FIND, warmHarness.env, warmHarness.config),
).toBe(98);
expect(
  await evalBenchQuery(
    AST_PREFIX_STARTS_WITH,
    warmHarness.env,
    warmHarness.config,
  ),
).toBe(98);

describe("25k-Page / 375k-Object Wasm Index Benchmarks", () => {
  bench(
    "cold boot from snapshot (25k pages / 375k docs)",
    async () => {
      const { transport } = await coldBootOnce();
      await transport.close();
    },
    { iterations: 10, warmupIterations: 2 },
  );

  bench("warm E2E: Linked Mentions (relations to hub)", async () => {
    await evalBenchQuery(
      AST_LINKED_MENTIONS,
      warmHarness.env,
      warmHarness.config,
    );
  });

  bench("warm E2E: Linked Tasks (done == false + ilinks)", async () => {
    await evalBenchQuery(AST_LINKED_TASKS, warmHarness.env, warmHarness.config);
  });

  bench(
    "warm E2E: 2-way join (tasks x pages('project') limit 50)",
    async () => {
      await evalBenchQuery(
        AST_TWO_WAY_JOIN,
        warmHarness.env,
        warmHarness.config,
      );
    },
  );

  bench("warm E2E: Top-20 due tasks (order by due limit 20)", async () => {
    await evalBenchQuery(AST_TOP20_DUE, warmHarness.env, warmHarness.config);
  });

  bench(
    'warm E2E: prefix via string.find(p.name, "^Projects/Proj_00")',
    async () => {
      await evalBenchQuery(
        AST_PREFIX_FIND,
        warmHarness.env,
        warmHarness.config,
      );
    },
  );

  bench(
    'warm E2E: prefix via p.name:startsWith("Projects/Proj_00")',
    async () => {
      await evalBenchQuery(
        AST_PREFIX_STARTS_WITH,
        warmHarness.env,
        warmHarness.config,
      );
    },
  );
});
