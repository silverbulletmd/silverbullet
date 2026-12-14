import { decode, encode } from "@msgpack/msgpack";
import {
  decryptAesGcm,
  deriveGCMKeyFromCTR,
  encryptAesGcm,
  encryptStringDeterministic,
  exportKey,
  hashSHA256,
} from "@silverbulletmd/silverbullet/lib/crypto";
import { type IDBPDatabase, openDB } from "idb";
import { cleanRefKey, type IndexEntry } from "./query_plan.ts";

export const INDEX_STORE_FORMAT_VERSION = 1;

const PAGES_STORE = "pages";
const SECTIONS_STORE = "index_sections";
const WAL_STORE = "wal";
const META_STORE = "meta";
const META_KEY = "meta";
const DB_VERSION = 1;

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

export type ColdBootData = {
  meta: IndexStoreMeta | undefined;
  sections: Uint8Array[];
  walTail: WalEntry[];
};

export type IndexStore = {
  readonly dbName: string;
  readonly isPersistent: boolean;
  init(): Promise<void>;
  close(): Promise<void>;
  getMeta(): Promise<IndexStoreMeta | undefined>;
  setMeta(meta: IndexStoreMeta): Promise<void>;
  updateMeta(
    updater: (current: IndexStoreMeta | undefined) => IndexStoreMeta,
  ): Promise<IndexStoreMeta>;
  readColdBootData(): Promise<ColdBootData>;
  getPages(pages: string[]): Promise<Map<string, IndexEntry[]>>;
  writePageMutation(
    page: string,
    mode: "replace" | "upsert" | "clear" | "delete",
    entriesOrRef: IndexEntry[] | { tag: string; ref: string } | undefined,
    walGen: number,
    walRecord: WalRecord,
  ): Promise<IndexEntry[] | undefined>;
  writeBatchReplace(
    items: { page: string; entries: IndexEntry[]; walGen: number }[],
  ): Promise<void>;
  readWalAfter(generation: number): Promise<WalEntry[]>;
  writeCompactedSnapshot(
    dirtySections: { index: number; bytes: Uint8Array }[],
    totalSectionCount: number,
    snapshotGen: number,
    prevSectionCount?: number,
  ): Promise<void>;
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

export async function deriveIndexDbName(
  spaceFolderPath: string,
  baseURI: string,
  encryptionKey?: CryptoKey,
): Promise<string> {
  const keyPart = encryptionKey ? await exportKey(encryptionKey) : "";
  const spaceHash = await hashSHA256(
    `${spaceFolderPath}:${baseURI}:${keyPart}`,
  );
  return `sb_index_${spaceHash}`;
}

export function sectionKey(index: number): string {
  return `sec-${String(index).padStart(6, "0")}`;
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
    const raw = await this.withRecovery(async (db) => {
      const tx = db.transaction(META_STORE, "readonly");
      const [val] = await Promise.all([tx.store.get(META_KEY), tx.done]);
      return val;
    });
    return this.decodeValue<IndexStoreMeta>(raw);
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
  ): Promise<WalEntry[]> {
    const entries: WalEntry[] = await Promise.all(
      items.map(async ({ gen, raw }) => {
        let record: WalRecord | undefined;
        try {
          record = await this.decodeValue<WalRecord>(raw);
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
    const { rawMeta, secKeys, secVals, walKeys, walVals } =
      await this.withRecovery(async (db) => {
        const tx = db.transaction(
          [META_STORE, SECTIONS_STORE, WAL_STORE],
          "readonly",
        );
        const metaStore = tx.objectStore(META_STORE);
        const secStore = tx.objectStore(SECTIONS_STORE);
        const walStore = tx.objectStore(WAL_STORE);
        const [rawMetaVal, allSecKeys, allSecVals, allWalKeys, allWalVals] =
          await Promise.all([
            metaStore.get(META_KEY),
            secStore.getAllKeys(),
            secStore.getAll(),
            walStore.getAllKeys(),
            walStore.getAll(),
            tx.done,
          ]);
        return {
          rawMeta: rawMetaVal,
          secKeys: allSecKeys,
          secVals: allSecVals,
          walKeys: allWalKeys,
          walVals: allWalVals,
        };
      });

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

    if (meta && meta.formatVersion !== INDEX_STORE_FORMAT_VERSION) {
      return { meta, sections: [], walTail: [] };
    }

    const snapshotGen = meta?.snapshotGen ?? 0;
    const expectedSections = meta?.sectionCount ?? 0;
    const sections: Uint8Array[] = [];

    if (expectedSections > 0) {
      const secByKey = new Map<string, unknown>();
      for (let i = 0; i < secKeys.length; i++) {
        secByKey.set(String(secKeys[i]), secVals[i]);
      }
      for (let i = 0; i < expectedSections; i++) {
        const rawSec = secByKey.get(sectionKey(i));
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
    const walTail = await this.decodeWalEntries(walEntries);

    return { meta, sections, walTail };
  }

  async getPages(pages: string[]): Promise<Map<string, IndexEntry[]>> {
    const result = new Map<string, IndexEntry[]>();
    if (pages.length === 0) return result;

    const uniquePages = [...new Set(pages)];
    const encodedKeys = await Promise.all(
      uniquePages.map((p) => this.encodePageKey(p)),
    );

    const rawValues = await this.withRecovery(async (db) => {
      const tx = db.transaction(PAGES_STORE, "readonly");
      const [vals] = await Promise.all([
        Promise.all(encodedKeys.map((k) => tx.store.get(k))),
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
  ): Promise<IndexEntry[] | undefined> {
    const nextEntries = await resolveNextPageEntries(
      page,
      mode,
      entriesOrRef,
      async () => (await this.getPages([page])).get(page) ?? [],
    );

    // Prepare encrypted key/values before starting the IDB transaction so no
    // async WebCrypto calls await inside an open IDBTransaction (WebKit rule).
    const [encPageKey, encPageVal, encWalVal] = await Promise.all([
      this.encodePageKey(page),
      nextEntries !== undefined ? this.encodeValue(nextEntries) : undefined,
      this.encodeValue(walRecord),
    ]);

    await this.withRecovery(async (db) => {
      const tx = db.transaction([PAGES_STORE, WAL_STORE], "readwrite");
      const pagesStore = tx.objectStore(PAGES_STORE);
      const walStore = tx.objectStore(WAL_STORE);
      await Promise.all([
        nextEntries !== undefined
          ? pagesStore.put(encPageVal, encPageKey)
          : pagesStore.delete(encPageKey),
        walStore.put(encWalVal, walGen),
        tx.done,
      ]);
    });

    return nextEntries;
  }

  async writeBatchReplace(
    items: { page: string; entries: IndexEntry[]; walGen: number }[],
  ): Promise<void> {
    if (items.length === 0) return;

    const prepared = await Promise.all(
      items.map(async ({ page, entries, walGen }) => {
        const walRecord: WalRecord = {
          op: "replace_page",
          page,
          entries,
        };
        const [encKey, encVal, encWal] = await Promise.all([
          this.encodePageKey(page),
          entries.length > 0 ? this.encodeValue(entries) : undefined,
          this.encodeValue(walRecord),
        ]);
        return {
          encKey,
          encVal,
          hasEntries: entries.length > 0,
          walGen,
          encWal,
        };
      }),
    );

    await this.withRecovery(async (db) => {
      const tx = db.transaction([PAGES_STORE, WAL_STORE], "readwrite");
      const pagesStore = tx.objectStore(PAGES_STORE);
      const walStore = tx.objectStore(WAL_STORE);
      await Promise.all([
        ...prepared.map((p) =>
          p.hasEntries
            ? pagesStore.put(p.encVal, p.encKey)
            : pagesStore.delete(p.encKey),
        ),
        ...prepared.map((p) => walStore.put(p.encWal, p.walGen)),
        tx.done,
      ]);
    });
  }

  async readWalAfter(generation: number): Promise<WalEntry[]> {
    const range = IDBKeyRange.lowerBound(generation, true);
    const { keys, vals } = await this.withRecovery(async (db) => {
      const tx = db.transaction(WAL_STORE, "readonly");
      const [allKeys, allVals] = await Promise.all([
        tx.store.getAllKeys(range),
        tx.store.getAll(range),
        tx.done,
      ]);
      return { keys: allKeys, vals: allVals };
    });

    return this.decodeWalEntries(
      keys.map((k, idx) => ({ gen: Number(k), raw: vals[idx] })),
    );
  }

  async writeCompactedSnapshot(
    dirtySections: { index: number; bytes: Uint8Array }[],
    totalSectionCount: number,
    snapshotGen: number,
    prevSectionCount = 0,
  ): Promise<void> {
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
          key: sectionKey(index),
          value: await this.encodeSection(bytes),
        })),
      ),
    ]);

    const obsoleteKeys: string[] = [];
    for (let i = totalSectionCount; i < prevSectionCount; i++) {
      obsoleteKeys.push(sectionKey(i));
    }

    await this.withRecovery(async (db) => {
      const tx = db.transaction(
        [SECTIONS_STORE, WAL_STORE, META_STORE],
        "readwrite",
      );
      const secStore = tx.objectStore(SECTIONS_STORE);
      const walStore = tx.objectStore(WAL_STORE);
      const metaStore = tx.objectStore(META_STORE);

      await Promise.all([
        ...encodedSections.map((s) => secStore.put(s.value, s.key)),
        ...obsoleteKeys.map((k) => secStore.delete(k)),
        metaStore.put(encodedMeta, META_KEY),
        walStore.delete(IDBKeyRange.upperBound(snapshotGen, false)),
        tx.done,
      ]);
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
        tx.done,
      ]);
    });
  }

  async clearAll(): Promise<void> {
    await this.withRecovery(async (db) => {
      const tx = db.transaction(
        [PAGES_STORE, SECTIONS_STORE, WAL_STORE, META_STORE],
        "readwrite",
      );
      await Promise.all([
        tx.objectStore(PAGES_STORE).clear(),
        tx.objectStore(SECTIONS_STORE).clear(),
        tx.objectStore(WAL_STORE).clear(),
        tx.objectStore(META_STORE).clear(),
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

  constructor(readonly dbName = "ephemeral") {}

  async init(): Promise<void> {}

  async close(): Promise<void> {}

  async getMeta(): Promise<IndexStoreMeta | undefined> {
    return this.meta ? structuredClone(this.meta) : undefined;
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
    const snapshotGen = this.meta?.snapshotGen ?? 0;
    const sectionCount = this.meta?.sectionCount ?? 0;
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

  async writePageMutation(
    page: string,
    mode: "replace" | "upsert" | "clear" | "delete",
    entriesOrRef: IndexEntry[] | { tag: string; ref: string } | undefined,
    walGen: number,
    walRecord: WalRecord,
  ): Promise<IndexEntry[] | undefined> {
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
    return nextEntries ? structuredClone(nextEntries) : undefined;
  }

  async writeBatchReplace(
    items: { page: string; entries: IndexEntry[]; walGen: number }[],
  ): Promise<void> {
    for (const { page, entries, walGen } of items) {
      await this.writePageMutation(page, "replace", entries, walGen, {
        op: "replace_page",
        page,
        entries,
      });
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
  ): Promise<void> {
    for (const { index, bytes } of dirtySections) {
      this.sections.set(index, bytes.slice());
    }
    for (let i = totalSectionCount; i < prevSectionCount; i++) {
      this.sections.delete(i);
    }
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
  }

  async clearCorruptSnapshots(markReindexNeeded: boolean): Promise<void> {
    this.sections.clear();
    this.wal.clear();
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
  }
}
