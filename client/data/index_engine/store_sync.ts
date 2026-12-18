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
  estimateValueBytes,
  type PayloadLruCache,
} from "./payload_cache.ts";
import type { IndexChangeEvent, MutationResult } from "./query_plan.ts";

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
  isClosed(): boolean;
  readonly store: IndexStore;
  readonly lru: PayloadLruCache;
  /** Mutable generation bookkeeping, owned by the transport. */
  readonly state: {
    epoch: string;
    generation: number;
    walPendingCount: number;
    walPendingBytes: number;
  };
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
  if (host.isClosed()) return;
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
    if (
      msg.epoch === host.state.epoch &&
      msg.snapshotGen <= host.state.generation
    ) {
      host.state.walPendingCount = host.state.generation - msg.snapshotGen;
      host.state.walPendingBytes = 0;
    }
    return;
  }

  if (msg.epoch !== host.state.epoch) {
    await reloadSnapshotFromStore(host);
    return;
  }

  const localGen = host.state.generation;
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
    host.state.walPendingCount += 1;
    host.state.walPendingBytes += estimateValueBytes(msg.record);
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
  const localGen = host.state.generation;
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
  host.state.walPendingCount += walTail.length;
  host.state.walPendingBytes += estimateValueBytes(walTail);
  host.emitChanged({
    generation: host.state.generation,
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
  const before = { epoch: host.state.epoch, gen: host.state.generation };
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
    host.state.epoch === before.epoch &&
    host.state.generation === before.gen
  ) {
    return;
  }
  host.emitChanged({
    generation: host.state.generation,
    changedTags,
    remote: true,
    fullReload: true,
  });
}
