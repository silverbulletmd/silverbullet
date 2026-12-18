import { decode, encode } from "@msgpack/msgpack";
import {
  decryptAesGcm,
  deriveGCMKeyFromCTR,
  encryptAesGcm,
  encryptStringDeterministic,
} from "@silverbulletmd/silverbullet/lib/crypto";
import { type IDBPDatabase, type IDBPObjectStore, openDB } from "idb";
import { cleanRefKey, type IndexEntry } from "./query_plan.ts";

// 3: snapshot sections are stored in packs of SECTIONS_PER_PACK.
// 4: replace/upsert WAL records no longer carry entries (see slimWalRecord).
// 5: each page's `page` objects are also kept on their own (HEADS_STORE).
export const INDEX_STORE_FORMAT_VERSION = 5;

/** How often a WAL read is retried when other writers keep moving the head. */
const WAL_READ_ATTEMPTS = 20;

const PAGES_STORE = "pages";
// Each page's `page` objects alone, written with its payload: a page list
// reads these instead of every page's whole payload (a few % of the bytes)
const HEADS_STORE = "page_heads";
const SECTIONS_STORE = "index_sections";
const WAL_STORE = "wal";
const META_STORE = "meta";
const META_KEY = "meta";
// Plaintext bookkeeping records (counters and random ids only, never page
// data), kept unencrypted so a readwrite transaction can check them without
// awaiting WebCrypto, which would auto-commit the transaction.
const HEAD_KEY = "head";
const SNAP_KEY = "snap";

// Page payloads are read with one `getAll` per run of wanted keys that sit
// next to each other in key order, instead of one `get` per page (see
// readRawPages).
/** Below this many pages, a read is one `get` per page. */
const RANGE_READ_MIN_PAGES = 16;
/**
 * A range read needs the span's keys first; when the span holds more than
 * this many keys per wanted page, the pages are read one `get` each.
 */
const RANGE_READ_MAX_KEYS_PER_PAGE = 4;
/** Unwanted records one `getAll` may read past before the run splits. */
const RANGE_READ_MAX_GAP = 2;
/**
 * Records per `getAll`. All of a read's requests are in flight at once, and
 * in Chromium many small `getAll`s finish sooner than one large one.
 */
const RANGE_READ_MAX_RUN = 16;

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

function newStoreId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function toStoreHead(raw: unknown): StoreHead {
  const r = raw as Partial<StoreHead> | undefined;
  return {
    gen: typeof r?.gen === "number" ? r.gen : 0,
    epoch: typeof r?.epoch === "string" ? r.epoch : "",
  };
}

function toSnapshotInfo(raw: unknown): SnapshotInfo {
  const r = raw as Partial<SnapshotInfo> | undefined;
  return {
    gen: typeof r?.gen === "number" ? r.gen : 0,
    sectionCount: typeof r?.sectionCount === "number" ? r.sectionCount : 0,
    lineage: typeof r?.lineage === "string" ? r.lineage : undefined,
  };
}

/** Plaintext snapshot info is authoritative over the encrypted meta copy. */
function withSnapshotInfo(
  meta: IndexStoreMeta | undefined,
  snap: SnapshotInfo,
): IndexStoreMeta | undefined {
  if (!meta) return undefined;
  return { ...meta, snapshotGen: snap.gen, sectionCount: snap.sectionCount };
}

function checkHead(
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
function checkCompactionGuard(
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
const DB_VERSION = 2;

const ENCODE_OPTIONS = { ignoreUndefined: true } as const;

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

/**
 * The WAL record as persisted. A replace or upsert changes a page's payload,
 * which is written to `pages` in the same transaction, so the record only
 * names the page: storing its entries again doubled every write and made
 * compaction delete that copy. On read it becomes a replace with the page's
 * payload at the head (see readPayloadsAtHead), which replays to the same
 * state at the head because every later op on that page is replayed after it.
 */
type StoredWalRecord =
  | { op: "replace_page"; page: string }
  | { op: "upsert_page_objects"; page: string }
  | Extract<WalRecord, { op: "clear_page" | "delete_object" }>;

function slimWalRecord(record: WalRecord): StoredWalRecord {
  switch (record.op) {
    case "replace_page":
    case "upsert_page_objects":
      return { op: record.op, page: record.page };
    default:
      return record;
  }
}

/** A page payload's `page` objects: what `getPageHeads` returns. */
export function pageHeadEntries(entries: IndexEntry[]): IndexEntry[] {
  return entries.filter((entry) => entry.object?.tag === "page");
}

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
    page: string,
    mode: "replace" | "upsert" | "clear" | "delete",
    entriesOrRef: IndexEntry[] | { tag: string; ref: string } | undefined,
    walGen: number,
    walRecord: WalRecord,
    epoch?: string,
  ): Promise<IndexEntry[] | undefined>;
  /** As `writePageMutation`, for consecutive `walGen`s starting at head + 1. */
  writeBatchReplace(
    items: { page: string; entries: IndexEntry[]; walGen: number }[],
    epoch?: string,
  ): Promise<void>;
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

export type IndexedDBStoreOptions = {
  /** Extractable AES-CTR CryptoKey matching `EncryptedKvPrimitives`. */
  encryptionKey?: CryptoKey;
};

export class SnapshotCorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotCorruptError";
  }
}

/**
 * Snapshot sections per IndexedDB record. Chromium keeps every value over
 * ~64 KB in its own blob file, so reading a 25k-page snapshot as ~400
 * one-section records spent ~70 ms on file reads alone; packs of 8
 * (~0.5 MiB) read 6x faster. A compaction rewrites a whole pack when any of
 * its sections is dirty.
 */
export const SECTIONS_PER_PACK = 8;

/** Key of the record holding section `index`'s pack. */
export function sectionKey(index: number): string {
  return `pack-${String(Math.floor(index / SECTIONS_PER_PACK)).padStart(6, "0")}`;
}

function packKey(pack: number): string {
  return sectionKey(pack * SECTIONS_PER_PACK);
}

/** Sections in the pack whose first section is `start`, of `total` sections. */
function packLength(start: number, total: number): number {
  return Math.max(0, Math.min(SECTIONS_PER_PACK, total - start));
}

export function mergeUpsertEntries(
  existing: IndexEntry[],
  incoming: IndexEntry[],
  page: string,
): IndexEntry[] {
  const merged = existing.map((e) => ({
    object: e.object,
    indexed_tags: [...e.indexed_tags],
  }));
  for (const item of incoming) {
    if (!item.object?.tag) continue;
    const incomingRefKey = cleanRefKey(item.object.ref ?? page, page);
    const idx = merged.findIndex(
      (e) =>
        e.object.tag === item.object.tag &&
        cleanRefKey(e.object.ref ?? page, page) === incomingRefKey,
    );
    const copy: IndexEntry = {
      object: item.object,
      indexed_tags: [...item.indexed_tags],
    };
    if (idx >= 0) {
      merged[idx] = copy;
    } else {
      merged.push(copy);
    }
  }
  return merged;
}

export function applyDeleteObjectToEntries(
  existing: IndexEntry[],
  page: string,
  tag: string,
  ref: string,
): IndexEntry[] {
  const refKey = cleanRefKey(ref, page);
  const rootIdx = existing.findIndex(
    (e) =>
      e.object.tag === tag &&
      cleanRefKey(e.object.ref ?? page, page) === refKey,
  );
  if (rootIdx >= 0) {
    return existing.filter((_, i) => i !== rootIdx);
  }
  return existing.map((e) => {
    if (
      cleanRefKey(e.object.ref ?? page, page) === refKey &&
      e.indexed_tags.includes(tag)
    ) {
      return {
        object: e.object,
        indexed_tags: e.indexed_tags.filter((t) => t !== tag),
      };
    }
    return e;
  });
}

async function resolveNextPageEntries(
  page: string,
  mode: "replace" | "upsert" | "clear" | "delete",
  entriesOrRef: IndexEntry[] | { tag: string; ref: string } | undefined,
  getExisting: () => Promise<IndexEntry[]>,
): Promise<IndexEntry[] | undefined> {
  if (mode === "replace") {
    const entries = (entriesOrRef as IndexEntry[] | undefined) ?? [];
    return entries.length > 0 ? entries : undefined;
  }
  if (mode === "clear") {
    return undefined;
  }
  const existing = await getExisting();
  if (mode === "upsert") {
    const merged = mergeUpsertEntries(
      existing,
      (entriesOrRef as IndexEntry[] | undefined) ?? [],
      page,
    );
    return merged.length > 0 ? merged : undefined;
  }
  const target = entriesOrRef as { tag: string; ref: string };
  const updated = applyDeleteObjectToEntries(
    existing,
    page,
    target.tag,
    target.ref,
  );
  return updated.length > 0 ? updated : undefined;
}

function isRecoverableIdbError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return (
    name === "InvalidStateError" ||
    name === "AbortError" ||
    name === "UnknownError"
  );
}

function toUint8Array(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  throw new SnapshotCorruptError("Unexpected non-binary payload in store");
}

type PagesReadStore = Pick<
  IDBPObjectStore<unknown, string[], string, "readonly" | "readwrite">,
  "get" | "getAll" | "getAllKeys"
>;

/**
 * The raw payloads stored under `keys`, in the order of `keys` (undefined
 * where there is none), read in one transaction with as few requests as
 * possible. Wanted keys are sorted into key order (IndexedDB orders string
 * keys by code unit, as `Array.prototype.sort` does), the keys in their span
 * are read, and each run of wanted keys, with at most RANGE_READ_MAX_GAP
 * unwanted ones between two wanted ones and at most RANGE_READ_MAX_RUN
 * records in all, becomes one `getAll`. A sparse span, or a short
 * list, is read one `get` per key instead.
 */
export async function readRawPages(
  store: PagesReadStore,
  keys: string[],
): Promise<unknown[]> {
  const getEach = (ks: string[]) => Promise.all(ks.map((k) => store.get(k)));
  if (keys.length < RANGE_READ_MIN_PAGES) return getEach(keys);

  const sorted = [...new Set(keys)].sort();
  const wanted = new Set(sorted);
  const maxSpanKeys = sorted.length * RANGE_READ_MAX_KEYS_PER_PAGE;
  const spanKeys = (await store.getAllKeys(
    IDBKeyRange.bound(sorted[0], sorted[sorted.length - 1]),
    maxSpanKeys + 1,
  )) as string[];
  if (spanKeys.length > maxSpanKeys) return getEach(keys);

  // Runs as [first, last] indexes into spanKeys, both wanted.
  const runs: [number, number][] = [];
  let first = -1;
  let last = -1;
  for (let i = 0; i < spanKeys.length; i++) {
    if (wanted.has(spanKeys[i])) {
      if (first >= 0 && i - first >= RANGE_READ_MAX_RUN) {
        runs.push([first, last]);
        first = -1;
      }
      if (first < 0) first = i;
      last = i;
    } else if (first >= 0 && i - last > RANGE_READ_MAX_GAP) {
      runs.push([first, last]);
      first = -1;
    }
  }
  if (first >= 0) runs.push([first, last]);

  const byKey = new Map<string, unknown>();
  await Promise.all(
    runs.map(async ([from, to]) => {
      const values = await store.getAll(
        IDBKeyRange.bound(spanKeys[from], spanKeys[to]),
      );
      // A readonly transaction sees no writes, so a run holds exactly the
      // keys read above; anything else is read key by key.
      if (values.length !== to - from + 1) {
        const runKeys = spanKeys.slice(from, to + 1);
        const each = await getEach(runKeys);
        runKeys.forEach((k, i) => byKey.set(k, each[i]));
        return;
      }
      for (let i = from; i <= to; i++) {
        if (wanted.has(spanKeys[i])) byKey.set(spanKeys[i], values[i - from]);
      }
    }),
  );
  return keys.map((k) => byKey.get(k));
}

export class IndexedDBStore implements IndexStore {
  readonly isPersistent = true;
  private keyKey?: CryptoKey;
  private dataKey?: CryptoKey;
  private db?: IDBPDatabase;
  private openPromise?: Promise<IDBPDatabase>;
  private closed = false;
  private initialized = false;
  private cleanupListeners?: () => void;

  constructor(
    readonly dbName: string,
    options?: IndexedDBStoreOptions,
  ) {
    this.keyKey = options?.encryptionKey;
  }

  async init(): Promise<void> {
    if (this.closed) {
      throw new Error("IndexedDBStore is closed");
    }
    if (this.keyKey && !this.dataKey) {
      this.dataKey = await deriveGCMKeyFromCTR(this.keyKey);
    }
    await this.ensureOpen();
    if (!this.initialized) {
      this.initialized = true;
      this.attachBrowserLifecycleListeners();
    }
  }

  getRawDb(): IDBPDatabase | undefined {
    return this.db;
  }

  private attachBrowserLifecycleListeners(): void {
    const cleanups: Array<() => void> = [];
    if (
      typeof document !== "undefined" &&
      typeof document.addEventListener === "function"
    ) {
      const onVis = () => {
        if (document.visibilityState === "visible" && !this.closed) {
          void this.checkHealth().catch(() => {});
        }
      };
      document.addEventListener("visibilitychange", onVis);
      cleanups.push(() =>
        document.removeEventListener("visibilitychange", onVis),
      );
    }
    if (
      typeof window !== "undefined" &&
      typeof window.addEventListener === "function"
    ) {
      const onPageShow = () => {
        if (!this.closed) {
          void this.checkHealth().catch(() => {});
        }
      };
      window.addEventListener("pageshow", onPageShow);
      cleanups.push(() => window.removeEventListener("pageshow", onPageShow));
    }
    this.cleanupListeners = () => {
      for (const fn of cleanups) fn();
    };
  }

  async checkHealth(): Promise<void> {
    if (this.closed) return;
    await this.withRecovery(async (db) => {
      const tx = db.transaction(META_STORE, "readonly");
      await Promise.all([tx.store.get(META_KEY), tx.done]);
    });
  }

  private async ensureOpen(): Promise<IDBPDatabase> {
    if (this.closed) {
      throw new Error("IndexedDBStore is closed");
    }
    if (this.db) {
      return this.db;
    }
    if (!this.openPromise) {
      this.openPromise = this.openDatabase().finally(() => {
        this.openPromise = undefined;
      });
    }
    return this.openPromise;
  }

  private async openDatabase(): Promise<IDBPDatabase> {
    const opened = await openDB(this.dbName, DB_VERSION, {
      upgrade: (db) => {
        if (!db.objectStoreNames.contains(PAGES_STORE)) {
          db.createObjectStore(PAGES_STORE);
        }
        if (!db.objectStoreNames.contains(HEADS_STORE)) {
          db.createObjectStore(HEADS_STORE);
        }
        if (!db.objectStoreNames.contains(SECTIONS_STORE)) {
          db.createObjectStore(SECTIONS_STORE);
        }
        if (!db.objectStoreNames.contains(WAL_STORE)) {
          db.createObjectStore(WAL_STORE);
        }
        if (!db.objectStoreNames.contains(META_STORE)) {
          db.createObjectStore(META_STORE);
        }
      },
      blocking: () => {
        try {
          opened.close();
        } catch {
          // Ignore close errors during version upgrade handoff.
        }
        if (this.db === opened) {
          this.db = undefined;
        }
      },
      terminated: () => {
        // WebKit can terminate an IDB connection after app suspension.
        if (this.db === opened) {
          this.db = undefined;
        }
      },
    });
    if (this.closed) {
      opened.close();
      throw new Error("IndexedDBStore is closed");
    }
    this.db = opened;
    return opened;
  }

  private async reopenDb(failedDb: IDBPDatabase): Promise<void> {
    if (this.db === failedDb) {
      try {
        this.db.close();
      } catch {
        // Already closed or wedged.
      }
      this.db = undefined;
    }
    await this.ensureOpen();
  }

  private async withRecovery<T>(
    fn: (db: IDBPDatabase) => Promise<T>,
  ): Promise<T> {
    let db = await this.ensureOpen();
    try {
      return await fn(db);
    } catch (err) {
      if (isRecoverableIdbError(err) && !this.closed) {
        await this.reopenDb(db);
        db = await this.ensureOpen();
        return await fn(db);
      }
      throw err;
    }
  }

  private async encodePageKey(page: string): Promise<string> {
    if (this.keyKey) {
      return encryptStringDeterministic(this.keyKey, page);
    }
    return page;
  }

  private async encodeValue<T>(value: T): Promise<unknown> {
    if (this.dataKey) {
      return encryptAesGcm(this.dataKey, encode(value, ENCODE_OPTIONS));
    }
    return value;
  }

  private async decodeValue<T>(raw: unknown): Promise<T | undefined> {
    if (raw === undefined) {
      return undefined;
    }
    if (this.dataKey) {
      const plaintext = await decryptAesGcm(this.dataKey, toUint8Array(raw));
      return decode(plaintext) as T;
    }
    return raw as T;
  }

  private async encodeSection(bytes: Uint8Array): Promise<Uint8Array> {
    if (this.dataKey) {
      return encryptAesGcm(this.dataKey, bytes);
    }
    return bytes;
  }

  private async decodeSection(raw: unknown): Promise<Uint8Array> {
    const bytes = toUint8Array(raw);
    if (this.dataKey) {
      return decryptAesGcm(this.dataKey, bytes);
    }
    return bytes;
  }

  async getMeta(): Promise<IndexStoreMeta | undefined> {
    const { raw, snapRaw } = await this.withRecovery(async (db) => {
      const tx = db.transaction(META_STORE, "readonly");
      const [val, snapVal] = await Promise.all([
        tx.store.get(META_KEY),
        tx.store.get(SNAP_KEY),
        tx.done,
      ]);
      return { raw: val, snapRaw: snapVal };
    });
    return withSnapshotInfo(
      await this.decodeValue<IndexStoreMeta>(raw),
      toSnapshotInfo(snapRaw),
    );
  }

  async getHead(): Promise<StoreHead> {
    const raw = await this.withRecovery(async (db) => {
      const tx = db.transaction(META_STORE, "readonly");
      const [val] = await Promise.all([tx.store.get(HEAD_KEY), tx.done]);
      return val;
    });
    return toStoreHead(raw);
  }

  async setMeta(meta: IndexStoreMeta): Promise<void> {
    const encoded = await this.encodeValue(meta);
    await this.withRecovery(async (db) => {
      const tx = db.transaction(META_STORE, "readwrite");
      await Promise.all([tx.store.put(encoded, META_KEY), tx.done]);
    });
  }

  async updateMeta(
    updater: (current: IndexStoreMeta | undefined) => IndexStoreMeta,
  ): Promise<IndexStoreMeta> {
    const current = await this.getMeta();
    const next = updater(current);
    await this.setMeta(next);
    return next;
  }

  private async decodeWalEntries(
    items: { gen: number; raw: unknown }[],
  ): Promise<{ generation: number; record: StoredWalRecord }[]> {
    const entries = await Promise.all(
      items.map(async ({ gen, raw }) => {
        let record: StoredWalRecord | undefined;
        try {
          record = await this.decodeValue<StoredWalRecord>(raw);
        } catch (err) {
          throw new SnapshotCorruptError(
            `Failed to decode WAL entry at gen ${gen}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (!record) {
          throw new SnapshotCorruptError(`Missing WAL payload at gen ${gen}`);
        }
        return { generation: gen, record };
      }),
    );
    entries.sort((a, b) => a.generation - b.generation);
    return entries;
  }

  async readColdBootData(): Promise<ColdBootData> {
    for (let attempt = 0; attempt < WAL_READ_ATTEMPTS; attempt++) {
      const { stored, ...cold } = await this.readColdBootDataOnce();
      const walTail = await this.resolveWal(stored, cold.head);
      if (walTail) return { ...cold, walTail };
    }
    throw new Error(
      "Index store kept changing while reading the WAL; giving up",
    );
  }

  private async readColdBootDataOnce(): Promise<
    Omit<ColdBootData, "walTail"> & {
      stored: { generation: number; record: StoredWalRecord }[];
    }
  > {
    const { rawMeta, rawHead, rawSnap, secKeys, secVals, walKeys, walVals } =
      await this.withRecovery(async (db) => {
        const tx = db.transaction(
          [META_STORE, SECTIONS_STORE, WAL_STORE],
          "readonly",
        );
        const metaStore = tx.objectStore(META_STORE);
        const secStore = tx.objectStore(SECTIONS_STORE);
        const walStore = tx.objectStore(WAL_STORE);
        tx.done.catch(() => {});
        const rawSnapVal = await metaStore.get(SNAP_KEY);
        // Only the tail after the snapshot: compaction range-deletes the
        // WAL, and Chromium's LevelDB keeps those deletions as tombstones a
        // full scan has to step over (20-30 ms after a big reindex).
        const walRange = IDBKeyRange.lowerBound(
          toSnapshotInfo(rawSnapVal).gen,
          true,
        );
        const [
          rawMetaVal,
          rawHeadVal,
          allSecKeys,
          allSecVals,
          allWalKeys,
          allWalVals,
        ] = await Promise.all([
          metaStore.get(META_KEY),
          metaStore.get(HEAD_KEY),
          secStore.getAllKeys(),
          secStore.getAll(),
          walStore.getAllKeys(walRange),
          walStore.getAll(walRange),
          tx.done,
        ]);
        return {
          rawMeta: rawMetaVal,
          rawHead: rawHeadVal,
          rawSnap: rawSnapVal,
          secKeys: allSecKeys,
          secVals: allSecVals,
          walKeys: allWalKeys,
          walVals: allWalVals,
        };
      });
    const head = toStoreHead(rawHead);
    const snap = toSnapshotInfo(rawSnap);

    let meta: IndexStoreMeta | undefined;
    if (rawMeta !== undefined) {
      try {
        meta = await this.decodeValue<IndexStoreMeta>(rawMeta);
      } catch (err) {
        throw new SnapshotCorruptError(
          `Failed to decode index metadata: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    meta = withSnapshotInfo(meta, snap);
    if (meta && meta.formatVersion !== INDEX_STORE_FORMAT_VERSION) {
      return { meta, sections: [], stored: [], head };
    }

    const snapshotGen = snap.gen;
    const expectedSections = snap.sectionCount;
    const sections: Uint8Array[] = [];

    if (expectedSections > 0) {
      const secByKey = new Map<string, unknown>();
      for (let i = 0; i < secKeys.length; i++) {
        secByKey.set(String(secKeys[i]), secVals[i]);
      }
      for (let i = 0; i < expectedSections; i++) {
        const pack = secByKey.get(sectionKey(i));
        const rawSec = Array.isArray(pack)
          ? pack[i % SECTIONS_PER_PACK]
          : undefined;
        if (rawSec === undefined) {
          throw new SnapshotCorruptError(`Missing snapshot section ${i}`);
        }
        try {
          sections.push(await this.decodeSection(rawSec));
        } catch (err) {
          throw new SnapshotCorruptError(
            `Failed to decode snapshot section ${i}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    const walEntries: { gen: number; raw: unknown }[] = [];
    for (let i = 0; i < walKeys.length; i++) {
      const gen = Number(walKeys[i]);
      if (Number.isFinite(gen) && gen > snapshotGen) {
        walEntries.push({ gen, raw: walVals[i] });
      }
    }
    const stored = await this.decodeWalEntries(walEntries);

    return { meta, sections, stored, head, lineage: snap.lineage };
  }

  /**
   * Turn stored WAL records back into replayable ones. Returns undefined when
   * the head moved since the WAL was read: the payloads would then be ahead of
   * the tail, so the caller reads the WAL again.
   */
  private async resolveWal(
    stored: { generation: number; record: StoredWalRecord }[],
    head: StoreHead,
  ): Promise<WalEntry[] | undefined> {
    const pages = new Set<string>();
    for (const { record } of stored) {
      if (record.op === "replace_page" || record.op === "upsert_page_objects") {
        pages.add(record.page);
      }
    }
    const payloads =
      pages.size === 0
        ? new Map<string, IndexEntry[]>()
        : await this.readPayloadsAtHead([...pages], head);
    if (!payloads) return undefined;
    return stored.map(({ generation, record }): WalEntry => {
      if (record.op === "replace_page" || record.op === "upsert_page_objects") {
        return {
          generation,
          record: {
            op: "replace_page",
            page: record.page,
            entries: payloads.get(record.page) ?? [],
          },
        };
      }
      return { generation, record };
    });
  }

  /** Payloads of `pages`, or undefined if the store head is no longer `head`. */
  private async readPayloadsAtHead(
    pages: string[],
    head: StoreHead,
  ): Promise<Map<string, IndexEntry[]> | undefined> {
    const encodedKeys = await Promise.all(
      pages.map((p) => this.encodePageKey(p)),
    );
    const { rawHead, rawValues } = await this.withRecovery(async (db) => {
      const tx = db.transaction([PAGES_STORE, META_STORE], "readonly");
      const pagesStore = tx.objectStore(PAGES_STORE);
      const [headVal, vals] = await Promise.all([
        tx.objectStore(META_STORE).get(HEAD_KEY),
        readRawPages(pagesStore, encodedKeys),
        tx.done,
      ]);
      return { rawHead: headVal, rawValues: vals };
    });
    const now = toStoreHead(rawHead);
    if (now.gen !== head.gen || now.epoch !== head.epoch) return undefined;
    let decoded: (IndexEntry[] | undefined)[];
    try {
      decoded = await Promise.all(
        rawValues.map((raw) => this.decodeValue<IndexEntry[]>(raw)),
      );
    } catch (err) {
      throw new SnapshotCorruptError(
        `Failed to decode a page payload the WAL refers to: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const result = new Map<string, IndexEntry[]>();
    pages.forEach((page, i) => {
      const entries = decoded[i];
      if (entries !== undefined) result.set(page, entries);
    });
    return result;
  }

  getPages(pages: string[]): Promise<Map<string, IndexEntry[]>> {
    return this.readPageRecords(PAGES_STORE, pages);
  }

  getPageHeads(pages: string[]): Promise<Map<string, IndexEntry[]>> {
    return this.readPageRecords(HEADS_STORE, pages);
  }

  private async readPageRecords(
    storeName: typeof PAGES_STORE | typeof HEADS_STORE,
    pages: string[],
  ): Promise<Map<string, IndexEntry[]>> {
    const result = new Map<string, IndexEntry[]>();
    if (pages.length === 0) return result;

    const uniquePages = [...new Set(pages)];
    const encodedKeys = await Promise.all(
      uniquePages.map((p) => this.encodePageKey(p)),
    );

    const rawValues = await this.withRecovery(async (db) => {
      const tx = db.transaction(storeName, "readonly");
      const [vals] = await Promise.all([
        readRawPages(tx.store, encodedKeys),
        tx.done,
      ]);
      return vals;
    });

    const decoded = await Promise.all(
      rawValues.map((raw) => this.decodeValue<IndexEntry[]>(raw)),
    );
    for (let i = 0; i < uniquePages.length; i++) {
      const entries = decoded[i];
      if (entries !== undefined) {
        result.set(uniquePages[i], entries);
      }
    }
    return result;
  }

  async writePageMutation(
    page: string,
    mode: "replace" | "upsert" | "clear" | "delete",
    entriesOrRef: IndexEntry[] | { tag: string; ref: string } | undefined,
    walGen: number,
    walRecord: WalRecord,
    epoch?: string,
  ): Promise<IndexEntry[] | undefined> {
    const nextEntries = await resolveNextPageEntries(
      page,
      mode,
      entriesOrRef,
      async () => (await this.getPages([page])).get(page) ?? [],
    );

    // Prepare encrypted key/values before starting the IDB transaction so no
    // async WebCrypto calls await inside an open IDBTransaction (WebKit rule).
    const heads = nextEntries && pageHeadEntries(nextEntries);
    const [encPageKey, encPageVal, encHeadsVal, encWalVal] = await Promise.all([
      this.encodePageKey(page),
      nextEntries !== undefined ? this.encodeValue(nextEntries) : undefined,
      heads?.length ? this.encodeValue(heads) : undefined,
      this.encodeValue(slimWalRecord(walRecord)),
    ]);

    // The payload read above happened before this transaction, but the head
    // check makes that safe: head is monotonic within an epoch, so if it is
    // still `walGen - 1` here, no other writer touched the page in between.
    await this.withRecovery(async (db) => {
      const tx = db.transaction(
        [PAGES_STORE, HEADS_STORE, WAL_STORE, META_STORE],
        "readwrite",
      );
      const pagesStore = tx.objectStore(PAGES_STORE);
      const headsStore = tx.objectStore(HEADS_STORE);
      const walStore = tx.objectStore(WAL_STORE);
      const metaStore = tx.objectStore(META_STORE);
      const head = toStoreHead(await metaStore.get(HEAD_KEY));
      try {
        checkHead(head, walGen, epoch);
      } catch (err) {
        await tx.done;
        throw err;
      }
      await Promise.all([
        nextEntries !== undefined
          ? pagesStore.put(encPageVal, encPageKey)
          : pagesStore.delete(encPageKey),
        encHeadsVal !== undefined
          ? headsStore.put(encHeadsVal, encPageKey)
          : headsStore.delete(encPageKey),
        walStore.put(encWalVal, walGen),
        metaStore.put({ gen: walGen, epoch: head.epoch }, HEAD_KEY),
        tx.done,
      ]);
    });

    return nextEntries;
  }

  async writeBatchReplace(
    items: { page: string; entries: IndexEntry[]; walGen: number }[],
    epoch?: string,
  ): Promise<void> {
    if (items.length === 0) return;
    const firstGen = items[0].walGen;
    const lastGen = items[items.length - 1].walGen;

    const prepared = await Promise.all(
      items.map(async ({ page, entries, walGen }) => {
        const walRecord: StoredWalRecord = { op: "replace_page", page };
        const heads = pageHeadEntries(entries);
        const [encKey, encVal, encHeads, encWal] = await Promise.all([
          this.encodePageKey(page),
          entries.length > 0 ? this.encodeValue(entries) : undefined,
          heads.length > 0 ? this.encodeValue(heads) : undefined,
          this.encodeValue(walRecord),
        ]);
        return {
          encKey,
          encVal,
          hasEntries: entries.length > 0,
          encHeads,
          walGen,
          encWal,
        };
      }),
    );

    await this.withRecovery(async (db) => {
      const tx = db.transaction(
        [PAGES_STORE, HEADS_STORE, WAL_STORE, META_STORE],
        "readwrite",
      );
      const pagesStore = tx.objectStore(PAGES_STORE);
      const headsStore = tx.objectStore(HEADS_STORE);
      const walStore = tx.objectStore(WAL_STORE);
      const metaStore = tx.objectStore(META_STORE);
      const head = toStoreHead(await metaStore.get(HEAD_KEY));
      try {
        checkHead(head, firstGen, epoch);
      } catch (err) {
        await tx.done;
        throw err;
      }
      await Promise.all([
        metaStore.put({ gen: lastGen, epoch: head.epoch }, HEAD_KEY),
        ...prepared.map((p) =>
          p.hasEntries
            ? pagesStore.put(p.encVal, p.encKey)
            : pagesStore.delete(p.encKey),
        ),
        ...prepared.map((p) =>
          p.encHeads !== undefined
            ? headsStore.put(p.encHeads, p.encKey)
            : headsStore.delete(p.encKey),
        ),
        ...prepared.map((p) => walStore.put(p.encWal, p.walGen)),
        tx.done,
      ]);
    });
  }

  async readWalAfter(generation: number): Promise<WalEntry[]> {
    const range = IDBKeyRange.lowerBound(generation, true);
    for (let attempt = 0; attempt < WAL_READ_ATTEMPTS; attempt++) {
      const { keys, vals, rawHead } = await this.withRecovery(async (db) => {
        const tx = db.transaction([WAL_STORE, META_STORE], "readonly");
        const walStore = tx.objectStore(WAL_STORE);
        const [allKeys, allVals, headVal] = await Promise.all([
          walStore.getAllKeys(range),
          walStore.getAll(range),
          tx.objectStore(META_STORE).get(HEAD_KEY),
          tx.done,
        ]);
        return { keys: allKeys, vals: allVals, rawHead: headVal };
      });
      const stored = await this.decodeWalEntries(
        keys.map((k, idx) => ({ gen: Number(k), raw: vals[idx] })),
      );
      const resolved = await this.resolveWal(stored, toStoreHead(rawHead));
      if (resolved) return resolved;
    }
    throw new Error(
      "Index store kept changing while reading the WAL; giving up",
    );
  }

  async writeCompactedSnapshot(
    dirtySections: { index: number; bytes: Uint8Array }[],
    totalSectionCount: number,
    snapshotGen: number,
    prevSectionCount = 0,
    guard?: CompactionGuard,
  ): Promise<string> {
    const curMeta = await this.getMeta();
    const nextMeta: IndexStoreMeta = {
      formatVersion: INDEX_STORE_FORMAT_VERSION,
      indexVersion: curMeta?.indexVersion,
      snapshotGen,
      sectionCount: totalSectionCount,
      reindexInProgress: curMeta?.reindexInProgress ?? false,
    };

    const [encodedMeta, encodedSections] = await Promise.all([
      this.encodeValue(nextMeta),
      Promise.all(
        dirtySections.map(async ({ index, bytes }) => ({
          index,
          value: await this.encodeSection(bytes),
        })),
      ),
    ]);

    return await this.withRecovery(async (db) => {
      const tx = db.transaction(
        [SECTIONS_STORE, WAL_STORE, META_STORE],
        "readwrite",
      );
      const secStore = tx.objectStore(SECTIONS_STORE);
      const walStore = tx.objectStore(WAL_STORE);
      const metaStore = tx.objectStore(META_STORE);
      const [rawSnap, rawHead] = await Promise.all([
        metaStore.get(SNAP_KEY),
        metaStore.get(HEAD_KEY),
      ]);
      const snap = toSnapshotInfo(rawSnap);
      let lineage: string;
      try {
        lineage = checkCompactionGuard(
          snap,
          toStoreHead(rawHead),
          snapshotGen,
          guard,
        );
      } catch (err) {
        await tx.done;
        throw err;
      }

      const prevCount = Math.max(prevSectionCount, snap.sectionCount);
      const total = totalSectionCount;
      // Packs to rewrite: those with a dirty section, and the last pack when
      // the section count shrinks into it.
      const touched = new Map<number, Map<number, unknown>>();
      for (const { index, value } of encodedSections) {
        const pack = Math.floor(index / SECTIONS_PER_PACK);
        if (!touched.has(pack)) touched.set(pack, new Map());
        touched.get(pack)!.set(index % SECTIONS_PER_PACK, value);
      }
      if (total > 0 && total < prevCount && total % SECTIONS_PER_PACK !== 0) {
        const last = Math.floor((total - 1) / SECTIONS_PER_PACK);
        if (!touched.has(last)) touched.set(last, new Map());
      }
      const packPuts: { key: string; value: unknown[] }[] = [];
      for (const [pack, updates] of touched) {
        const start = pack * SECTIONS_PER_PACK;
        const len = packLength(start, total);
        if (len === 0) continue;
        let existing: unknown[] = [];
        if (updates.size < len) {
          const old = await secStore.get(packKey(pack));
          existing = Array.isArray(old) ? old : [];
        }
        const value: unknown[] = [];
        for (let j = 0; j < len; j++) {
          const v = updates.has(j) ? updates.get(j) : existing[j];
          if (v === undefined) {
            // The persisted packs don't hold this engine's layout after all:
            // the caller reloads them and retries.
            tx.done.catch(() => {});
            tx.abort();
            throw new SnapshotConflictError("lineage");
          }
          value.push(v);
        }
        packPuts.push({ key: packKey(pack), value });
      }
      const obsoleteKeys: string[] = [];
      const firstObsoletePack = Math.ceil(total / SECTIONS_PER_PACK);
      const prevPacks = Math.ceil(prevCount / SECTIONS_PER_PACK);
      for (let pack = firstObsoletePack; pack < prevPacks; pack++) {
        obsoleteKeys.push(packKey(pack));
      }
      const nextSnap: SnapshotInfo = {
        gen: snapshotGen,
        sectionCount: totalSectionCount,
        lineage,
      };

      await Promise.all([
        ...packPuts.map((p) => secStore.put(p.value, p.key)),
        ...obsoleteKeys.map((k) => secStore.delete(k)),
        metaStore.put(encodedMeta, META_KEY),
        metaStore.put(nextSnap, SNAP_KEY),
        walStore.delete(IDBKeyRange.upperBound(snapshotGen, false)),
        tx.done,
      ]);
      return lineage;
    });
  }

  async clearCorruptSnapshots(markReindexNeeded: boolean): Promise<void> {
    let prevMeta: IndexStoreMeta | undefined;
    try {
      prevMeta = await this.getMeta();
    } catch {
      // Metadata itself may be corrupt; discard it cleanly.
      prevMeta = undefined;
    }

    const resetMeta: IndexStoreMeta = {
      formatVersion: INDEX_STORE_FORMAT_VERSION,
      indexVersion: undefined,
      snapshotGen: 0,
      sectionCount: 0,
      reindexInProgress: markReindexNeeded
        ? true
        : (prevMeta?.reindexInProgress ?? false),
    };
    const encodedMeta = await this.encodeValue(resetMeta);

    await this.withRecovery(async (db) => {
      const tx = db.transaction(
        [SECTIONS_STORE, WAL_STORE, META_STORE],
        "readwrite",
      );
      await Promise.all([
        tx.objectStore(SECTIONS_STORE).clear(),
        tx.objectStore(WAL_STORE).clear(),
        tx.objectStore(META_STORE).put(encodedMeta, META_KEY),
        tx.objectStore(META_STORE).put({ gen: 0, sectionCount: 0 }, SNAP_KEY),
        tx
          .objectStore(META_STORE)
          .put({ gen: 0, epoch: newStoreId() }, HEAD_KEY),
        tx.done,
      ]);
    });
  }

  async clearAll(): Promise<void> {
    await this.withRecovery(async (db) => {
      const tx = db.transaction(
        [PAGES_STORE, HEADS_STORE, SECTIONS_STORE, WAL_STORE, META_STORE],
        "readwrite",
      );
      await Promise.all([
        tx.objectStore(PAGES_STORE).clear(),
        tx.objectStore(HEADS_STORE).clear(),
        tx.objectStore(SECTIONS_STORE).clear(),
        tx.objectStore(WAL_STORE).clear(),
        tx.objectStore(META_STORE).clear(),
        // Requests run in order: the fresh epoch lands after the clear.
        tx
          .objectStore(META_STORE)
          .put({ gen: 0, epoch: newStoreId() }, HEAD_KEY),
        tx.done,
      ]);
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.cleanupListeners?.();
    this.cleanupListeners = undefined;
    if (this.openPromise) {
      try {
        const opened = await this.openPromise;
        opened.close();
      } catch {
        // Ignore open failure on close.
      }
      this.openPromise = undefined;
    }
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // Ignore already-closed handle.
      }
      this.db = undefined;
    }
  }
}

export class InMemoryPayloadStore implements IndexStore {
  readonly isPersistent = false;
  private pages = new Map<string, IndexEntry[]>();
  private sections = new Map<number, Uint8Array>();
  private wal = new Map<number, WalRecord>();
  private meta?: IndexStoreMeta;
  private head: StoreHead = { gen: 0, epoch: "" };
  private snap: SnapshotInfo = { gen: 0, sectionCount: 0 };

  constructor(readonly dbName = "ephemeral") {}

  async init(): Promise<void> {}

  async close(): Promise<void> {}

  async getMeta(): Promise<IndexStoreMeta | undefined> {
    return withSnapshotInfo(
      this.meta ? structuredClone(this.meta) : undefined,
      this.snap,
    );
  }

  async getHead(): Promise<StoreHead> {
    return { ...this.head };
  }

  async setMeta(meta: IndexStoreMeta): Promise<void> {
    this.meta = structuredClone(meta);
  }

  async updateMeta(
    updater: (current: IndexStoreMeta | undefined) => IndexStoreMeta,
  ): Promise<IndexStoreMeta> {
    const next = updater(this.meta ? structuredClone(this.meta) : undefined);
    this.meta = structuredClone(next);
    return structuredClone(next);
  }

  async readColdBootData(): Promise<ColdBootData> {
    const snapshotGen = this.snap.gen;
    const sectionCount = this.snap.sectionCount;
    const sections: Uint8Array[] = [];
    for (let i = 0; i < sectionCount; i++) {
      const bytes = this.sections.get(i);
      if (bytes) {
        sections.push(bytes.slice());
      }
    }
    const walTail = await this.readWalAfter(snapshotGen);
    return {
      meta: await this.getMeta(),
      sections,
      walTail,
      head: { ...this.head },
      lineage: this.snap.lineage,
    };
  }

  async getPages(pages: string[]): Promise<Map<string, IndexEntry[]>> {
    const out = new Map<string, IndexEntry[]>();
    for (const page of pages) {
      const entries = this.pages.get(page);
      if (entries !== undefined) {
        out.set(page, structuredClone(entries));
      }
    }
    return out;
  }

  async getPageHeads(pages: string[]): Promise<Map<string, IndexEntry[]>> {
    const out = new Map<string, IndexEntry[]>();
    for (const page of pages) {
      const heads = pageHeadEntries(this.pages.get(page) ?? []);
      if (heads.length > 0) out.set(page, structuredClone(heads));
    }
    return out;
  }

  async writePageMutation(
    page: string,
    mode: "replace" | "upsert" | "clear" | "delete",
    entriesOrRef: IndexEntry[] | { tag: string; ref: string } | undefined,
    walGen: number,
    walRecord: WalRecord,
    epoch?: string,
  ): Promise<IndexEntry[] | undefined> {
    checkHead(this.head, walGen, epoch);
    const resolved = await resolveNextPageEntries(
      page,
      mode,
      entriesOrRef,
      async () => this.pages.get(page) ?? [],
    );
    const nextEntries = resolved ? structuredClone(resolved) : undefined;

    if (nextEntries !== undefined) {
      this.pages.set(page, nextEntries);
    } else {
      this.pages.delete(page);
    }
    this.wal.set(walGen, structuredClone(walRecord));
    this.head = { gen: walGen, epoch: this.head.epoch };
    return nextEntries ? structuredClone(nextEntries) : undefined;
  }

  async writeBatchReplace(
    items: { page: string; entries: IndexEntry[]; walGen: number }[],
    epoch?: string,
  ): Promise<void> {
    if (items.length === 0) return;
    checkHead(this.head, items[0].walGen, epoch);
    for (const { page, entries, walGen } of items) {
      await this.writePageMutation(
        page,
        "replace",
        entries,
        walGen,
        { op: "replace_page", page, entries },
        epoch,
      );
    }
  }

  async readWalAfter(generation: number): Promise<WalEntry[]> {
    const out: WalEntry[] = [];
    for (const [gen, record] of this.wal.entries()) {
      if (gen > generation) {
        out.push({ generation: gen, record: structuredClone(record) });
      }
    }
    out.sort((a, b) => a.generation - b.generation);
    return out;
  }

  async writeCompactedSnapshot(
    dirtySections: { index: number; bytes: Uint8Array }[],
    totalSectionCount: number,
    snapshotGen: number,
    prevSectionCount = 0,
    guard?: CompactionGuard,
  ): Promise<string> {
    const lineage = checkCompactionGuard(
      this.snap,
      this.head,
      snapshotGen,
      guard,
    );
    for (const { index, bytes } of dirtySections) {
      this.sections.set(index, bytes.slice());
    }
    const prevCount = Math.max(prevSectionCount, this.snap.sectionCount);
    for (let i = totalSectionCount; i < prevCount; i++) {
      this.sections.delete(i);
    }
    this.snap = { gen: snapshotGen, sectionCount: totalSectionCount, lineage };
    this.meta = {
      formatVersion: INDEX_STORE_FORMAT_VERSION,
      indexVersion: this.meta?.indexVersion,
      snapshotGen,
      sectionCount: totalSectionCount,
      reindexInProgress: this.meta?.reindexInProgress ?? false,
    };
    for (const gen of [...this.wal.keys()]) {
      if (gen <= snapshotGen) {
        this.wal.delete(gen);
      }
    }
    return lineage;
  }

  async clearCorruptSnapshots(markReindexNeeded: boolean): Promise<void> {
    this.sections.clear();
    this.wal.clear();
    this.snap = { gen: 0, sectionCount: 0 };
    this.head = { gen: 0, epoch: newStoreId() };
    this.meta = {
      formatVersion: INDEX_STORE_FORMAT_VERSION,
      indexVersion: undefined,
      snapshotGen: 0,
      sectionCount: 0,
      reindexInProgress: markReindexNeeded
        ? true
        : (this.meta?.reindexInProgress ?? false),
    };
  }

  async clearAll(): Promise<void> {
    this.pages.clear();
    this.sections.clear();
    this.wal.clear();
    this.meta = undefined;
    this.snap = { gen: 0, sectionCount: 0 };
    this.head = { gen: 0, epoch: newStoreId() };
  }
}
