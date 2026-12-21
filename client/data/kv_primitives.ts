import type { KV, KvKey } from "../../plug-api/types/datastore.ts";

export type KvQueryOptions = {
  prefix?: KvKey;
};

export type KvPrimitives = {
  batchGet(keys: KvKey[]): Promise<(any | undefined)[]>;

  batchSet(entries: KV[]): Promise<void>;

  batchDelete(keys: KvKey[]): Promise<void>;

  query<T = any>(options: KvQueryOptions): AsyncIterableIterator<KV<T>>;

  /**
   * A more efficient way to do counts
   */
  countQuery(options: KvQueryOptions): Promise<number>;

  // Completely clear all data from this datastore
  clear(): Promise<void>;

  close(): void;
};

export type LocalKvPrimitives = KvPrimitives & {
  // A collision on any new key must also roll back the shared entries.
  // Run guard synchronously after preparation, immediately before opening
  // the transaction. Only the insert itself can rule out a racing writer.
  batchInsert(inserts: KV[], shared: KV[], guard: () => void): Promise<void>;
};
