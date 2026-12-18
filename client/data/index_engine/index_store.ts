import type { IndexEntry } from "./query_plan.ts";

// 3: snapshot sections are stored in packs of SECTIONS_PER_PACK.
// 4: replace/upsert WAL records no longer carry entries (see slimWalRecord).
// 5: each page's `page` objects are also kept on their own (HEADS_STORE).
export const INDEX_STORE_FORMAT_VERSION = 5;

/**
 * The store's write position, shared by every tab. `gen` is the generation of
 * the newest WAL record; `epoch` changes whenever the store is wiped, so a tab
 * that slept through a wipe never mistakes a re-grown counter for its own.
 */
export type StoreHead = { gen: number; epoch: string };

/** Which engine instance's physical layout the persisted sections hold. */
export type SnapshotInfo = {
  gen: number;
  sectionCount: number;
  lineage?: string;
};

export type CompactionGuard = {
  epoch: string;
  /**
   * Incremental write: only valid if the persisted sections are still exactly
   * the ones this engine last wrote or loaded. Omit for a full rewrite.
   */
  expected?: { lineage: string; gen: number };
};

/** The store's head moved since the caller last synced; catch up and retry. */
export class IndexWriteConflictError extends Error {
  constructor(readonly head: StoreHead) {
    super(`Index store head moved to ${head.gen} (epoch ${head.epoch})`);
    this.name = "IndexWriteConflictError";
  }
}

/**
 * A compaction would overwrite newer or foreign snapshot sections.
 * `lineage`: the persisted sections come from another engine layout, so only
 * a full rewrite is safe. `stale`: the store is ahead of the caller.
 */
export class SnapshotConflictError extends Error {
  constructor(readonly reason: "lineage" | "stale") {
    super(`Snapshot compaction conflict: ${reason}`);
    this.name = "SnapshotConflictError";
  }
}

export function newStoreId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function toStoreHead(raw: unknown): StoreHead {
  const r = raw as Partial<StoreHead> | undefined;
  return {
    gen: typeof r?.gen === "number" ? r.gen : 0,
    epoch: typeof r?.epoch === "string" ? r.epoch : "",
  };
}

export function toSnapshotInfo(raw: unknown): SnapshotInfo {
  const r = raw as Partial<SnapshotInfo> | undefined;
  return {
    gen: typeof r?.gen === "number" ? r.gen : 0,
    sectionCount: typeof r?.sectionCount === "number" ? r.sectionCount : 0,
    lineage: typeof r?.lineage === "string" ? r.lineage : undefined,
  };
}

/** Plaintext snapshot info is authoritative over the encrypted meta copy. */
export function withSnapshotInfo(
  meta: IndexStoreMeta | undefined,
  snap: SnapshotInfo,
): IndexStoreMeta | undefined {
  if (!meta) return undefined;
  return { ...meta, snapshotGen: snap.gen, sectionCount: snap.sectionCount };
}

export function checkHead(
  head: StoreHead,
  walGen: number,
  epoch: string | undefined,
): void {
  if (
    head.gen !== walGen - 1 ||
    (epoch !== undefined && head.epoch !== epoch)
  ) {
    throw new IndexWriteConflictError(head);
  }
}

/** Returns the lineage the store holds after a guarded compaction. */
export function checkCompactionGuard(
  snap: SnapshotInfo,
  head: StoreHead,
  snapshotGen: number,
  guard: CompactionGuard | undefined,
): string {
  if (!guard) return snap.lineage ?? newStoreId();
  if (head.epoch !== guard.epoch || snap.gen > snapshotGen) {
    throw new SnapshotConflictError("stale");
  }
  if (!guard.expected) return newStoreId();
  if (
    snap.lineage !== guard.expected.lineage ||
    snap.gen !== guard.expected.gen
  ) {
    throw new SnapshotConflictError("lineage");
  }
  return guard.expected.lineage;
}

export type IndexStoreMeta = {
  formatVersion: number;
  indexVersion?: number;
  snapshotGen: number;
  sectionCount: number;
  reindexInProgress: boolean;
};

export type WalRecord =
  | { op: "replace_page"; page: string; entries: IndexEntry[] }
  | { op: "upsert_page_objects"; page: string; entries: IndexEntry[] }
  | { op: "clear_page"; page: string }
  | { op: "delete_object"; page: string; tag: string; ref: string };

export type WalEntry = {
  generation: number;
  record: WalRecord;
};

export type ColdBootData = {
  meta: IndexStoreMeta | undefined;
  sections: Uint8Array[];
  walTail: WalEntry[];
  head: StoreHead;
  lineage?: string;
};

export type IndexStore = {
  readonly dbName: string;
  readonly isPersistent: boolean;
  init(): Promise<void>;
  close(): Promise<void>;
  getMeta(): Promise<IndexStoreMeta | undefined>;
  getHead(): Promise<StoreHead>;
  setMeta(meta: IndexStoreMeta): Promise<void>;
  updateMeta(
    updater: (current: IndexStoreMeta | undefined) => IndexStoreMeta,
  ): Promise<IndexStoreMeta>;
  readColdBootData(): Promise<ColdBootData>;
  getPages(pages: string[]): Promise<Map<string, IndexEntry[]>>;
  /** As `getPages`, but only each page's `page` objects (`pageHeadEntries`). */
  getPageHeads(pages: string[]): Promise<Map<string, IndexEntry[]>>;
  /**
   * Writes the page payload and WAL record `walGen` atomically, but only if
   * the store head is exactly `walGen - 1` (and in `epoch`, when given);
   * otherwise throws `IndexWriteConflictError` and writes nothing. This is
   * what serializes writers across tabs.
   */
  writePageMutation(
    record: WalRecord,
    walGen: number,
    epoch?: string,
  ): Promise<IndexEntry[] | undefined>;
  readWalAfter(generation: number): Promise<WalEntry[]>;
  /**
   * Persists snapshot sections and prunes the WAL up to `snapshotGen`.
   * With a `guard`, throws `SnapshotConflictError` instead of overwriting
   * newer or foreign sections. Returns the lineage now persisted.
   */
  writeCompactedSnapshot(
    dirtySections: { index: number; bytes: Uint8Array }[],
    totalSectionCount: number,
    snapshotGen: number,
    prevSectionCount?: number,
    guard?: CompactionGuard,
  ): Promise<string>;
  clearCorruptSnapshots(markReindexNeeded: boolean): Promise<void>;
  clearAll(): Promise<void>;
};

export class SnapshotCorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotCorruptError";
  }
}
