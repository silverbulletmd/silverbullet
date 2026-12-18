import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import {
  type IndexStore,
  type IndexStoreMeta,
  SnapshotCorruptError,
  type StoreHead,
  type WalEntry,
  type WalRecord,
} from "./index_store.ts";
import {
  applyWalRecordToLru,
  buildEntryLookup,
  estimateValueBytes,
  lookupEntry,
  type PayloadLruCache,
} from "./payload_cache.ts";
import type {
  DocLocator,
  IndexChangeEvent,
  IndexEntry,
  MutationResult,
} from "./query_plan.ts";

export type BroadcastChannelLike = {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage(data: unknown): void;
  close(): void;
};

export type IndexBroadcastMessage =
  | {
      senderId: string;
      kind: "mutation";
      epoch: string;
      generation: number;
      prevGeneration: number;
      record: WalRecord;
    }
  | {
      senderId: string;
      kind: "clear";
      generation: 0;
    }
  | {
      senderId: string;
      kind: "compacted";
      epoch: string;
      snapshotGen: number;
    };

/**
 * What the cross-tab sync functions need of their transport: the store, the
 * payload cache, and the generation bookkeeping a remote change updates.
 */
export type StoreSyncHost = {
  readonly closed: boolean;
  readonly store: IndexStore;
  readonly lru: PayloadLruCache;
  epoch: string;
  currentGeneration: number;
  walPendingCount: number;
  walPendingBytes: number;
  applyWalEntry(entry: WalEntry): MutationResult;
  emitChanged(event: IndexChangeEvent): void;
  rebuildEngine(cause: unknown): Promise<void>;
  recoverFromCorruptSnapshot(): Promise<void>;
  loadFromColdBootData(cold: {
    meta: IndexStoreMeta | undefined;
    sections: Uint8Array[];
    walTail: WalEntry[];
    head: StoreHead;
    lineage?: string;
  }): Promise<string[]>;
};

export async function handleBroadcastMessage(
  host: StoreSyncHost,
  msg: IndexBroadcastMessage,
): Promise<void> {
  if (host.closed) return;
  try {
    await applyBroadcastMessage(host, msg);
  } catch (err) {
    if (err instanceof WebAssembly.RuntimeError) {
      await host.rebuildEngine(err);
    } else if (err instanceof SnapshotCorruptError) {
      // This engine and the store disagree; the store is the truth.
      await reloadSnapshotFromStore(host);
    } else {
      throw err;
    }
  }
}

async function applyBroadcastMessage(
  host: StoreSyncHost,
  msg: IndexBroadcastMessage,
): Promise<void> {
  if (msg.kind === "clear") {
    // Reload rather than reset: the sender may already have written to the
    // wiped store, and the reload also picks up the store's new epoch.
    await reloadSnapshotFromStore(host);
    return;
  }

  if (msg.kind === "compacted") {
    // Another tab persisted a snapshot; WAL entries it covers no longer
    // count towards this tab's compaction threshold.
    if (msg.epoch === host.epoch && msg.snapshotGen <= host.currentGeneration) {
      host.walPendingCount = host.currentGeneration - msg.snapshotGen;
      host.walPendingBytes = 0;
    }
    return;
  }

  if (msg.epoch !== host.epoch) {
    await reloadSnapshotFromStore(host);
    return;
  }

  const localGen = host.currentGeneration;
  if (msg.generation <= localGen) {
    return;
  }

  if (msg.prevGeneration === localGen) {
    // Fast path: sequential delta applies purely in memory with zero IDB reads.
    const res = host.applyWalEntry({
      generation: msg.generation,
      record: msg.record,
    });
    applyWalRecordToLru(host.lru, msg.record);
    host.walPendingCount += 1;
    host.walPendingBytes += estimateValueBytes(msg.record);
    host.emitChanged({
      generation: res.generation,
      changedTags: res.changed_tags,
      remote: true,
    });
    return;
  }

  // Gap detected (`msg.generation > localGen + 1`): catch up from WAL or reload snapshot.
  await syncFromStore(host, msg.generation);
}

export async function syncFromStore(
  host: StoreSyncHost,
  targetGen?: number,
): Promise<void> {
  const localGen = host.currentGeneration;
  const meta = await host.store.getMeta();

  if (meta && meta.snapshotGen > localGen) {
    // WAL was compacted past our local generation; reload snapshot + WAL tail.
    await reloadSnapshotFromStore(host);
    return;
  }

  const walTail = await host.store.readWalAfter(localGen);
  const firstGen = walTail[0]?.generation;
  const lastGen = walTail.at(-1)?.generation ?? localGen;
  const hasMissingHead =
    walTail.length > 0 && firstGen !== undefined && firstGen > localGen + 1;
  const missingTarget = targetGen !== undefined && lastGen < targetGen;

  if (hasMissingHead || (walTail.length === 0 && missingTarget)) {
    // Compaction raced between `getMeta()` and `readWalAfter()`; perform atomic reload.
    await reloadSnapshotFromStore(host);
    return;
  }

  if (walTail.length === 0) {
    return;
  }

  const changedTags = new Set<string>();
  try {
    for (const entry of walTail) {
      const res = host.applyWalEntry(entry);
      applyWalRecordToLru(host.lru, entry.record);
      for (const t of res.changed_tags) changedTags.add(t);
    }
  } catch (err) {
    if (!(err instanceof SnapshotCorruptError)) throw err;
    await reloadSnapshotFromStore(host);
    return;
  }
  host.walPendingCount += walTail.length;
  host.walPendingBytes += estimateValueBytes(walTail);
  host.emitChanged({
    generation: host.currentGeneration,
    changedTags: [...changedTags],
    remote: true,
  });
}

/**
 * Replaces the engine's whole state with the store's and announces it as a
 * `fullReload`: changes the WAL tail doesn't list, such as those inside a
 * compacted snapshot or a wipe, are otherwise lost to listeners.
 */
export async function reloadSnapshotFromStore(
  host: StoreSyncHost,
  emit: "always" | "ifMoved" = "always",
): Promise<void> {
  const before = { epoch: host.epoch, gen: host.currentGeneration };
  host.lru.clear();
  let cold;
  try {
    cold = await host.store.readColdBootData();
  } catch (err) {
    if (err instanceof SnapshotCorruptError) {
      await host.recoverFromCorruptSnapshot();
      host.emitChanged({
        generation: 0,
        changedTags: [],
        remote: true,
        fullReload: true,
      });
      return;
    }
    throw err;
  }
  const changedTags = await host.loadFromColdBootData(cold);
  if (
    emit === "ifMoved" &&
    host.epoch === before.epoch &&
    host.currentGeneration === before.gen
  ) {
    return;
  }
  host.emitChanged({
    generation: host.currentGeneration,
    changedTags,
    remote: true,
    fullReload: true,
  });
}

/** Pages read from the store per batch when hydrating locators. */
const HYDRATE_BATCH_PAGES = 256;

export async function hydrateLocators(
  host: StoreSyncHost,
  locators: DocLocator[],
): Promise<ObjectValue[]> {
  if (locators.length === 0) return [];

  // Positions of each page's locators, so objects land in input order.
  const positions = new Map<string, number[]>();
  locators.forEach((loc, i) => {
    const at = positions.get(loc.page);
    if (at) at.push(i);
    else positions.set(loc.page, [i]);
  });
  const hydrated: (ObjectValue | undefined)[] = new Array(locators.length);
  const fill = (page: string, byKey: Map<string, IndexEntry>) => {
    for (const i of positions.get(page)!) {
      const entry = lookupEntry(page, byKey, locators[i]);
      if (entry) hydrated[i] = structuredClone(entry.object);
    }
  };

  const missPages: string[] = [];
  const headPages: string[] = [];
  for (const page of positions.keys()) {
    const cached = host.lru.get(page);
    if (cached) fill(page, cached.byKey);
    else if (positions.get(page)!.every((i) => locators[i].tag === "page"))
      headPages.push(page);
    else missPages.push(page);
  }

  // Only `page` objects wanted (a page list): read those alone, not the
  // whole payloads, which would also churn the cache. A page whose head
  // doesn't hold them all is read in full below.
  headPages.sort();
  for (let at = 0; at < headPages.length; at += HYDRATE_BATCH_PAGES) {
    const batch = headPages.slice(at, at + HYDRATE_BATCH_PAGES);
    const fetched = await host.store.getPageHeads(batch);
    for (const page of batch) {
      const byKey = buildEntryLookup(page, fetched.get(page) ?? []);
      if (
        positions.get(page)!.every((i) => lookupEntry(page, byKey, locators[i]))
      ) {
        fill(page, byKey);
      } else {
        missPages.push(page);
      }
    }
  }

  // Pages missing from the cache are read in batches, in key order, so
  // each batch is a few range reads (see readRawPages) and only one
  // batch's payloads beyond the cache are held at a time.
  missPages.sort();
  for (let at = 0; at < missPages.length; at += HYDRATE_BATCH_PAGES) {
    const batch = missPages.slice(at, at + HYDRATE_BATCH_PAGES);
    const genBefore = host.currentGeneration;
    const fetched = await host.store.getPages(batch);
    for (const page of batch) {
      const entries = fetched.get(page);
      if (!entries) continue;
      // A write during the read may have cached a newer payload; this
      // stale one still answers this call but doesn't replace it.
      fill(
        page,
        !host.closed && host.currentGeneration === genBefore
          ? host.lru.set(page, entries, true).byKey
          : buildEntryLookup(page, entries),
      );
    }
  }
  return hydrated.filter((obj) => obj !== undefined);
}
