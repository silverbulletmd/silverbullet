// Test helper: builds an ObjectIndex over the KV scan or the Wasm engine, so
// one suite can run against both with `describe.each(TEST_ENGINES)`.
import type { EventHookT } from "@silverbulletmd/silverbullet/type/manifest";
import type { ClientCore } from "../../client_core.ts";
import { Config } from "../../config.ts";
import { EventHook } from "../../plugos/hooks/event.ts";
import { indexSyscalls } from "../../plugos/syscalls/index.ts";
import { type SyscallDefinition, System } from "../../plugos/system.ts";
import { LuaNativeJSFunction, LuaTable } from "../../space_lua/runtime.ts";
import { DataStore } from "../datastore.ts";
import { MemoryKvPrimitives } from "../memory_kv_primitives.ts";
import { DataStoreMQ } from "../mq.datastore.ts";
import { ObjectIndex } from "../object_index.ts";
import { InMemoryPayloadStore } from "./memory_store.ts";
import type { IndexTransport } from "./query_plan.ts";
import { LocalWasmTransport } from "./wasm_transport.ts";

export type TestIndexEngine = "kv" | "wasm";

export const TEST_ENGINES: TestIndexEngine[] = ["kv", "wasm"];

/**
 * What an engine can do. The KV engine scans every row, so it never pushes a
 * plan; tests asserting a pushed plan run for engines with `pushdown` only.
 */
export const ENGINE_CAPS: Record<TestIndexEngine, { pushdown: boolean }> = {
  kv: { pushdown: false },
  wasm: { pushdown: true },
};

// Indexes sharing a DataStore stand for windows sharing one browser profile,
// so their Wasm transports share one payload store.
const sharedStores = new WeakMap<DataStore, InMemoryPayloadStore>();

/**
 * The transport for an ObjectIndex over `ds`: undefined (ObjectIndex's own
 * KV default) or a Wasm transport that has finished `init()`.
 */
export async function testTransport(
  engine: TestIndexEngine,
  ds: DataStore,
): Promise<IndexTransport | undefined> {
  if (engine === "kv") return undefined;
  let store = sharedStores.get(ds);
  if (!store) {
    store = new InMemoryPayloadStore(`object-index-test-${Math.random()}`);
    sharedStores.set(ds, store);
  }
  const transport = new LocalWasmTransport(store);
  await transport.init();
  return transport;
}

export type TestIndex = {
  index: ObjectIndex;
  ds: DataStore;
  eventHook: EventHook;
  mq: DataStoreMQ;
  config: Config;
};

/** An ObjectIndex on `engine`; pass `ds`, `eventHook`, `mq` or `config` to share them with another index. */
export async function createTestIndex(
  engine: TestIndexEngine,
  parts: Partial<Omit<TestIndex, "index">> = {},
): Promise<TestIndex> {
  const ds = parts.ds ?? new DataStore(new MemoryKvPrimitives());
  const eventHook = parts.eventHook ?? new EventHook();
  // Deferred tag notifications can fire even in tests without listeners.
  if (!parts.eventHook) new System<EventHookT>(undefined).addHook(eventHook);
  const mq = parts.mq ?? new DataStoreMQ(ds, eventHook);
  const config = parts.config ?? new Config();
  const index = new ObjectIndex(
    ds,
    config,
    eventHook,
    mq,
    await testTransport(engine, ds),
  );
  return { index, ds, eventHook, mq, config };
}

/**
 * `index.<name>` as a space exposes it: the collection-factory syscalls of
 * `indexSyscalls`, bound to `objectIndex`.
 */
export function indexLuaTable(objectIndex: ObjectIndex): LuaTable {
  const table = new LuaTable();
  const syscalls = indexSyscalls(objectIndex, {} as ClientCore) as Record<
    string,
    SyscallDefinition
  >;
  for (const [key, def] of Object.entries(syscalls)) {
    if (!def.collectionFactory) continue;
    const name = key.replace(/^index\./, "");
    void table.rawSet(
      name,
      new LuaNativeJSFunction({
        kind: "syscall",
        name: `index.${name}`,
        collectionFactory: true,
        callback: (...args: any[]) => def.callback({} as any, ...args),
      }),
    );
  }
  return table;
}
