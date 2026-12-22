import type { LocalKvPrimitives, KvQueryOptions } from "./kv_primitives.ts";
import { type IDBPDatabase, openDB } from "idb";

import type { KV, KvKey } from "../../plug-api/types/datastore.ts";

const sep = "\0";
const objectStoreName = "data";

/**
 * Per-session counters of IndexedDB traffic, for boot/perf analysis. Exposed
 * as globalThis.sbIdbStats (also inside the service worker's context).
 */
export const idbStats = {
  batchGetCalls: 0,
  keysRequested: 0,
  scans: 0,
  rowsScanned: 0,
  writes: 0,
};
(globalThis as any).sbIdbStats = idbStats;

export class IndexedDBKvPrimitives implements LocalKvPrimitives {
  db!: IDBPDatabase<any>;

  constructor(private dbName: string) {}

  async init() {
    this.db = await openDB(this.dbName, 1, {
      blocking: () => this.db.close(),
      upgrade: (db) => {
        db.createObjectStore(objectStoreName);
      },
    });
  }

  async clear(): Promise<void> {
    const objectStoreNames = this.db.objectStoreNames;

    const tx = this.db.transaction(objectStoreNames, "readwrite");

    const clearPromises = Array.from(objectStoreNames).map((storeName) =>
      tx.objectStore(storeName).clear(),
    );

    await Promise.all(clearPromises);

    await tx.done;
  }

  batchGet(keys: KvKey[]): Promise<any[]> {
    idbStats.batchGetCalls++;
    idbStats.keysRequested += keys.length;
    const tx = this.db.transaction(objectStoreName, "readonly");
    return Promise.all(keys.map((key) => tx.store.get(this.buildKey(key))));
  }

  async batchSet(entries: KV[]): Promise<void> {
    return this.batchInsert([], entries, () => {});
  }

  async batchInsert(inserts: KV[], entries: KV[], guard: () => void) {
    guard();
    idbStats.writes += inserts.length + entries.length;
    const tx = this.db.transaction(objectStoreName, "readwrite");
    await Promise.all([
      ...inserts.map(({ key, value }) =>
        tx.store.add(value, this.buildKey(key)),
      ),
      ...entries.map(({ key, value }) =>
        tx.store.put(value, this.buildKey(key)),
      ),
      tx.done,
    ]);
  }

  async batchDelete(keys: KvKey[]): Promise<void> {
    const tx = this.db.transaction(objectStoreName, "readwrite");
    await Promise.all([
      ...keys.map((key) => tx.store.delete(this.buildKey(key))),
      tx.done,
    ]);
  }

  // Important IndexedDB limitation: no asynchronous processing can happen
  // in the body of the for await: https://stackoverflow.com/a/51898463
  async *query({ prefix }: KvQueryOptions): AsyncIterableIterator<KV> {
    idbStats.scans++;
    const tx = this.db.transaction(objectStoreName, "readonly");
    prefix = prefix || [];
    for await (const entry of tx.store.iterate(
      IDBKeyRange.bound(
        this.buildKey([...prefix, ""]),
        this.buildKey([...prefix, "\uffff"]),
      ),
    )) {
      idbStats.rowsScanned++;
      yield { key: this.extractKey(entry.key), value: entry.value };
    }
  }

  countQuery({ prefix }: KvQueryOptions): Promise<number> {
    const tx = this.db.transaction(objectStoreName, "readonly");
    prefix = prefix || [];
    return tx.store.count(
      IDBKeyRange.bound(
        this.buildKey([...prefix, ""]),
        this.buildKey([...prefix, "\uffff"]),
      ),
    );
  }

  close() {
    this.db.close();
  }

  private buildKey(key: KvKey): string {
    for (const k of key) {
      if (typeof k !== "string") {
        throw new Error(`Key needs to consists of strings: ${key}`);
      }
      if (k.includes(sep)) {
        throw new Error(`Key cannot contain ${sep}`);
      }
    }
    return key.join(sep);
  }

  private extractKey(key: string): KvKey {
    return key.split(sep);
  }
}
