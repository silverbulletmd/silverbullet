// Test helper: which index engine `object_index.test.ts` runs against.
// `object_index.wasm.test.ts` switches it to Wasm before loading that file,
// so the same tests cover both transports.
import type { DataStore } from "../datastore.ts";
import { InMemoryPayloadStore } from "./memory_store.ts";
import type { IndexTransport } from "./query_plan.ts";
import { LocalWasmTransport } from "./wasm_transport.ts";

export type TestIndexEngine = "kv" | "wasm";

let engine: TestIndexEngine = "kv";

export function setTestIndexEngine(next: TestIndexEngine): void {
  engine = next;
}

export function testIndexEngine(): TestIndexEngine {
  return engine;
}

const SYNC_METHODS = new Set<PropertyKey>([
  "generation",
  "onChanged",
  "getReindexLockName",
]);

// Indexes sharing a DataStore stand for windows sharing one browser profile,
// so their Wasm transports share one payload store.
const sharedStores = new WeakMap<DataStore, InMemoryPayloadStore>();

/**
 * The transport for an ObjectIndex over `ds`: undefined (ObjectIndex's own
 * KV default) or a Wasm transport. Its async methods wait for `init()`, so
 * tests build indexes synchronously as they do on KV.
 */
export function testTransport(ds: DataStore): IndexTransport | undefined {
  if (engine === "kv") return undefined;
  let store = sharedStores.get(ds);
  if (!store) {
    store = new InMemoryPayloadStore(`object-index-test-${Math.random()}`);
    sharedStores.set(ds, store);
  }
  const transport = new LocalWasmTransport(store);
  const ready = transport.init();
  return new Proxy(transport, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key === "init") return () => ready;
      if (SYNC_METHODS.has(key)) return value.bind(target);
      return async (...args: unknown[]) => {
        await ready;
        return value.apply(target, args);
      };
    },
  });
}
