import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import {
  applyDeleteObjectToEntries,
  INDEX_STORE_FORMAT_VERSION,
  type IndexStore,
  type IndexStoreMeta,
  mergeUpsertEntries,
  SnapshotCorruptError,
  type WalEntry,
  type WalRecord,
} from "./idb_store.ts";
import {
  cleanRefKey,
  type DocLocator,
  type ExecuteOptions,
  type IndexChangeEvent,
  type IndexEntry,
  type IndexStats,
  type IndexTransport,
  type MutationResult,
  type QueryPlan,
  type QueryResponse,
} from "./query_plan.ts";

export type BroadcastChannelLike = {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage(data: unknown): void;
  close(): void;
};

export type LocalWasmTransportOptions = {
  maxCacheBytes?: number;
  desiredIndexVersion?: number;
  walCompactionThreshold?: number;
  walCompactionBytes?: number;
  autoCompact?: boolean;
  compactionIdleDelayMs?: number;
  wasmBytes?: Uint8Array | ArrayBuffer;
  wasmLoader?: () => Promise<Uint8Array | ArrayBuffer>;
  createBroadcastChannel?: (name: string) => BroadcastChannelLike;
};

export type CompactionResult = {
  compacted: boolean;
  sectionsWritten: number[];
  snapshotGen: number;
};

type WasmExports = {
  memory: WebAssembly.Memory;
  alloc: (len: number) => number;
  dealloc: (ptr: number, len: number) => void;
  last_result_ptr: () => number;
  last_result_len: () => number;
  reset: () => void;
  replace_pages_batch: (ptr: number, len: number) => number;
  upsert_page_objects: (ptr: number, len: number) => number;
  clear_page: (ptr: number, len: number) => number;
  delete_object: (ptr: number, len: number) => number;
  get_by_ref: (ptr: number, len: number) => number;
  execute_query: (ptr: number, len: number) => number;
  snapshot_section_count: () => number;
  dirty_sections: () => number;
  clear_dirty_sections: () => void;
  save_snapshot_section: (sectionIdx: number) => number;
  load_snapshot_section: (
    sectionIdx: number,
    ptr: number,
    len: number,
  ) => number;
  compact_if_needed: () => number;
  get_stats: () => number;
};

type WasmInstanceWrapper = {
  exports: WasmExports;
  readLastBytes: () => Uint8Array;
  readLastText: () => string;
  readLastJson: <T>() => T;
  callJson: <T>(
    fn: (ptr: number, len: number) => number,
    payload: unknown,
  ) => T;
  callStr: <T>(fn: (ptr: number, len: number) => number, value: string) => T;
  loadSnapshotSection: (sectionIdx: number, bytes: Uint8Array) => number;
  saveSnapshotSection: (sectionIdx: number) => Uint8Array;
};

type IndexBroadcastMessage =
  | {
      senderId: string;
      kind: "mutation";
      generation: number;
      prevGeneration: number;
      record: WalRecord;
    }
  | {
      senderId: string;
      kind: "clear";
      generation: 0;
    };

type CachedPage = {
  entries: IndexEntry[];
  byKey: Map<string, IndexEntry>;
  bytes: number;
};

const DEFAULT_DESIRED_INDEX_VERSION = 16;
const DEFAULT_WAL_COMPACTION_THRESHOLD = 200;
const DEFAULT_WAL_COMPACTION_BYTES = 1024 * 1024;
const DEFAULT_IDLE_COMPACTION_DELAY_MS = 100;
const DESKTOP_LRU_BYTES = 16 * 1024 * 1024;
const MOBILE_LRU_BYTES = 8 * 1024 * 1024;

let cachedDefaultModulePromise: Promise<WebAssembly.Module> | undefined;

export function defaultLruMaxBytes(): number {
  if (typeof navigator !== "undefined") {
    const ua = navigator.userAgent || "";
    const maxTouch =
      (navigator as { maxTouchPoints?: number }).maxTouchPoints ?? 0;
    if (
      /iPhone|iPad|iPod|Android|Mobile/i.test(ua) ||
      (ua.includes("Macintosh") && maxTouch > 1)
    ) {
      return MOBILE_LRU_BYTES;
    }
  }
  return DESKTOP_LRU_BYTES;
}

function estimateValueBytes(val: unknown, depth = 0): number {
  if (depth > 16) return 64;
  if (val === null || val === undefined) return 8;
  switch (typeof val) {
    case "boolean":
    case "number":
      return 8;
    case "string":
      return 24 + val.length * 2;
    case "object": {
      if (val instanceof Uint8Array || val instanceof ArrayBuffer) {
        return 32 + val.byteLength;
      }
      if (Array.isArray(val)) {
        let sum = 32;
        for (let i = 0; i < val.length; i++) {
          sum += estimateValueBytes(val[i], depth + 1);
        }
        return sum;
      }
      let sum = 48;
      for (const [k, v] of Object.entries(val)) {
        sum += 16 + k.length * 2 + estimateValueBytes(v, depth + 1);
      }
      return sum;
    }
    default:
      return 16;
  }
}

function buildEntryLookup(
  page: string,
  entries: IndexEntry[],
): Map<string, IndexEntry> {
  const byKey = new Map<string, IndexEntry>();
  for (const entry of entries) {
    if (!entry.object?.tag) continue;
    const fullRef = entry.object.ref ?? page;
    const key = `${entry.object.tag}\0${cleanRefKey(fullRef, page)}`;
    byKey.set(key, entry);
  }
  return byKey;
}

function lookupEntry(
  page: string,
  byKey: Map<string, IndexEntry>,
  loc: DocLocator,
): IndexEntry | undefined {
  return (
    byKey.get(`${loc.tag}\0${cleanRefKey(loc.ref, page)}`) ??
    byKey.get(`${loc.tag}\0${loc.ref}`)
  );
}

class PayloadLruCache {
  private map = new Map<string, CachedPage>();
  private currentBytes = 0;

  constructor(private readonly maxBytes: number) {}

  bytes(): number {
    return this.currentBytes;
  }

  size(): number {
    return this.map.size;
  }

  has(page: string): boolean {
    return this.map.has(page);
  }

  get(page: string): CachedPage | undefined {
    const entry = this.map.get(page);
    if (!entry) return undefined;
    // Refresh MRU position.
    this.map.delete(page);
    this.map.set(page, entry);
    return entry;
  }

  set(page: string, entries: IndexEntry[]): CachedPage {
    const cloned = structuredClone(entries);
    const byKey = buildEntryLookup(page, cloned);
    const bytes = 64 + page.length * 2 + estimateValueBytes(cloned);
    const cached: CachedPage = { entries: cloned, byKey, bytes };

    const existing = this.map.get(page);
    if (existing) {
      this.currentBytes -= existing.bytes;
      this.map.delete(page);
    }

    if (bytes > this.maxBytes || this.maxBytes <= 0) {
      return cached;
    }

    while (this.currentBytes + bytes > this.maxBytes && this.map.size > 0) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey);
      this.map.delete(oldestKey);
      if (oldest) {
        this.currentBytes -= oldest.bytes;
      }
    }

    this.map.set(page, cached);
    this.currentBytes += bytes;
    return cached;
  }

  delete(page: string): void {
    const existing = this.map.get(page);
    if (!existing) return;
    this.currentBytes -= existing.bytes;
    this.map.delete(page);
  }

  clear(): void {
    this.map.clear();
    this.currentBytes = 0;
  }
}

async function loadDefaultWasmBytes(): Promise<Uint8Array> {
  if (typeof document !== "undefined" && typeof fetch === "function") {
    const url = new URL(".client/silverbullet_index.wasm", document.baseURI);
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(`Failed to fetch Wasm (${resp.status}): ${url}`);
    }
    return new Uint8Array(await resp.arrayBuffer());
  }
  if (typeof fetch === "function" && typeof location !== "undefined") {
    const url = new URL(".client/silverbullet_index.wasm", location.href);
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(`Failed to fetch Wasm (${resp.status}): ${url}`);
    }
    return new Uint8Array(await resp.arrayBuffer());
  }

  // Non-literal dynamic import keeps ESBuild browser bundles free of node:* shims.
  const fsModule = "node:fs/promises";
  const pathModule = "node:path";
  const { readFile } = (await import(
    /* @vite-ignore */ fsModule
  )) as typeof import("node:fs/promises");
  const { resolve } = (await import(
    /* @vite-ignore */ pathModule
  )) as typeof import("node:path");

  const candidates = [
    resolve(
      process.cwd(),
      "client_bundle/client/.client/silverbullet_index.wasm",
    ),
    resolve(process.cwd(), "dist/silverbullet_index.wasm"),
  ];
  let lastErr: unknown;
  for (const path of candidates) {
    try {
      return new Uint8Array(await readFile(path));
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `Could not load silverbullet_index.wasm from ${candidates.join(", ")}: ${String(lastErr)}`,
  );
}

async function getDefaultCompiledModule(): Promise<WebAssembly.Module> {
  if (!cachedDefaultModulePromise) {
    cachedDefaultModulePromise = loadDefaultWasmBytes()
      .then((bytes) => WebAssembly.compile(bytes as BufferSource))
      .catch((err) => {
        cachedDefaultModulePromise = undefined;
        throw err;
      });
  }
  return cachedDefaultModulePromise;
}

function wrapWasmInstance(instance: WebAssembly.Instance): WasmInstanceWrapper {
  const exports = instance.exports as unknown as WasmExports;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const writeBytes = (bytes: Uint8Array) => {
    const ptr = exports.alloc(bytes.length) >>> 0;
    if (bytes.length > 0) {
      new Uint8Array(exports.memory.buffer, ptr, bytes.length).set(bytes);
    }
    return { ptr, len: bytes.length };
  };

  const readLastBytes = () => {
    const ptr = exports.last_result_ptr() >>> 0;
    const len = exports.last_result_len() >>> 0;
    return new Uint8Array(exports.memory.buffer, ptr, len).slice();
  };

  const readLastText = () => decoder.decode(readLastBytes());

  const readLastJson = <T>() => JSON.parse(readLastText()) as T;

  const callBytes = <T>(
    fn: (ptr: number, len: number) => number,
    bytes: Uint8Array,
  ): T => {
    const { ptr, len } = writeBytes(bytes);
    try {
      const rc = fn(ptr, len);
      if (rc < 0) {
        throw new Error(`Wasm call failed (${rc}): ${readLastText()}`);
      }
      return readLastJson<T>();
    } finally {
      exports.dealloc(ptr, len);
    }
  };

  const callJson = <T>(
    fn: (ptr: number, len: number) => number,
    payload: unknown,
  ): T => callBytes<T>(fn, encoder.encode(JSON.stringify(payload)));

  const callStr = <T>(
    fn: (ptr: number, len: number) => number,
    value: string,
  ): T => callBytes<T>(fn, encoder.encode(value));

  const loadSnapshotSection = (
    sectionIdx: number,
    bytes: Uint8Array,
  ): number => {
    const { ptr, len } = writeBytes(bytes);
    try {
      const rc = exports.load_snapshot_section(sectionIdx, ptr, len);
      if (rc < 0) {
        throw new SnapshotCorruptError(readLastText());
      }
      return rc;
    } finally {
      exports.dealloc(ptr, len);
    }
  };

  const saveSnapshotSection = (sectionIdx: number): Uint8Array => {
    const rc = exports.save_snapshot_section(sectionIdx);
    if (rc < 0) {
      throw new Error(
        `save_snapshot_section(${sectionIdx}) failed: ${readLastText()}`,
      );
    }
    return readLastBytes();
  };

  return {
    exports,
    readLastBytes,
    readLastText,
    readLastJson,
    callJson,
    callStr,
    loadSnapshotSection,
    saveSnapshotSection,
  };
}

function createInstanceId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `tab-${Math.random().toString(36).slice(2)}-${Date.now()}`;
}

export class LocalWasmTransport implements IndexTransport {
  private wasm?: WasmInstanceWrapper;
  private lru: PayloadLruCache;
  private readonly desiredIndexVersion: number;
  private readonly walCompactionThreshold: number;
  private readonly walCompactionBytes: number;
  private readonly autoCompact: boolean;
  private readonly compactionIdleDelayMs: number;
  private readonly instanceId = createInstanceId();

  private listeners = new Set<(event: IndexChangeEvent) => void>();
  private channel?: BroadcastChannel | BroadcastChannelLike;
  private writeQueue: Promise<void> = Promise.resolve();
  private closed = false;

  private currentGeneration = 0;
  private persistedSectionCount = 0;
  private lastSnapshotGen = 0;
  private walPendingCount = 0;
  private walPendingBytes = 0;
  private compactionTimer?: ReturnType<typeof setTimeout>;
  private compactionScheduled = false;
  private activeCompaction?: Promise<CompactionResult | undefined>;

  constructor(
    private readonly store: IndexStore,
    private readonly options: LocalWasmTransportOptions = {},
  ) {
    this.lru = new PayloadLruCache(
      options.maxCacheBytes ?? defaultLruMaxBytes(),
    );
    this.desiredIndexVersion =
      options.desiredIndexVersion ?? DEFAULT_DESIRED_INDEX_VERSION;
    this.walCompactionThreshold =
      options.walCompactionThreshold ?? DEFAULT_WAL_COMPACTION_THRESHOLD;
    this.walCompactionBytes =
      options.walCompactionBytes ?? DEFAULT_WAL_COMPACTION_BYTES;
    this.autoCompact = options.autoCompact ?? true;
    this.compactionIdleDelayMs =
      options.compactionIdleDelayMs ?? DEFAULT_IDLE_COMPACTION_DELAY_MS;
  }

  cacheBytes(): number {
    return this.lru.bytes();
  }

  cacheEntryCount(): number {
    return this.lru.size();
  }

  generation(): number {
    return this.currentGeneration;
  }

  getReindexLockName(): string {
    return `sb-reindex:${this.store.dbName}`;
  }

  getStats(): IndexStats {
    const wasm = this.requireWasm();
    wasm.exports.get_stats();
    return wasm.readLastJson<IndexStats>();
  }

  async init(): Promise<void> {
    if (this.closed) {
      throw new Error("LocalWasmTransport is closed");
    }
    await this.store.init();
    this.wasm = await this.instantiateWasm();
    this.wasm.exports.reset();
    this.lru.clear();

    await this.enqueueWrite(async () => {
      await this.coldBootFromStore();
    });

    this.setupBroadcastChannel();
  }

  private async instantiateWasm(): Promise<WasmInstanceWrapper> {
    if (this.options.wasmBytes) {
      const { instance } = await WebAssembly.instantiate(
        this.options.wasmBytes as BufferSource,
        {},
      );
      return wrapWasmInstance(instance);
    }
    if (this.options.wasmLoader) {
      const bytes = await this.options.wasmLoader();
      const { instance } = await WebAssembly.instantiate(
        bytes as BufferSource,
        {},
      );
      return wrapWasmInstance(instance);
    }
    const mod = await getDefaultCompiledModule();
    const instance = await WebAssembly.instantiate(mod, {});
    return wrapWasmInstance(instance);
  }

  private setupBroadcastChannel(): void {
    if (!this.store.isPersistent && !this.options.createBroadcastChannel) {
      return;
    }
    const channelName = `sb-index:${this.store.dbName}`;
    if (this.options.createBroadcastChannel) {
      this.channel = this.options.createBroadcastChannel(channelName);
    } else if (typeof BroadcastChannel !== "undefined") {
      this.channel = new BroadcastChannel(channelName);
    }
    if (!this.channel) return;

    this.channel.onmessage = (event: { data: unknown }) => {
      if (this.closed) return;
      const msg = event.data as IndexBroadcastMessage | undefined;
      if (!msg || msg.senderId === this.instanceId) return;
      void this.enqueueWrite(async () => {
        await this.handleBroadcastMessage(msg);
      }).catch((err) => {
        console.warn("[index] Failed to process broadcast message:", err);
      });
    };
  }

  private async coldBootFromStore(): Promise<void> {
    let cold;
    try {
      cold = await this.store.readColdBootData();
    } catch (err) {
      if (err instanceof SnapshotCorruptError) {
        console.warn(
          "[index] Corrupt index store on boot; resetting for clean rebuild:",
          err.message,
        );
        await this.recoverFromCorruptSnapshot();
        return;
      }
      throw err;
    }

    await this.loadFromColdBootData(cold);
  }

  private async loadFromColdBootData(cold: {
    meta: IndexStoreMeta | undefined;
    sections: Uint8Array[];
    walTail: WalEntry[];
  }): Promise<string[]> {
    const wasm = this.requireWasm();
    wasm.exports.reset();
    this.currentGeneration = 0;

    if (cold.meta && cold.meta.formatVersion !== INDEX_STORE_FORMAT_VERSION) {
      console.warn(
        `[index] Format version mismatch (found ${cold.meta.formatVersion}, expected ${INDEX_STORE_FORMAT_VERSION}); resetting`,
      );
      await this.recoverFromCorruptSnapshot();
      return [];
    }

    if (
      cold.meta &&
      cold.meta.snapshotGen > 0 &&
      cold.meta.sectionCount === 0
    ) {
      console.warn(
        "[index] Inconsistent snapshot metadata (snapshotGen > 0 with 0 sections); resetting",
      );
      await this.recoverFromCorruptSnapshot();
      return [];
    }

    try {
      if (cold.sections.length > 0) {
        const expectedCount = wasm.loadSnapshotSection(0, cold.sections[0]);
        if (expectedCount !== cold.sections.length) {
          throw new SnapshotCorruptError(
            `Snapshot section count mismatch: expected ${expectedCount}, found ${cold.sections.length}`,
          );
        }
        for (let i = 1; i < expectedCount; i++) {
          const count = wasm.loadSnapshotSection(i, cold.sections[i]);
          if (count !== expectedCount) {
            throw new SnapshotCorruptError(
              `Snapshot section ${i} count mismatch (${count} vs ${expectedCount})`,
            );
          }
        }
        this.currentGeneration = this.readWasmGeneration();
      }

      const changedTags = new Set<string>();
      for (const entry of cold.walTail) {
        const res = this.applyWalRecordToWasm(entry.record);
        this.currentGeneration = res.generation;
        for (const t of res.changed_tags) changedTags.add(t);
      }

      this.persistedSectionCount = cold.sections.length;
      this.lastSnapshotGen = cold.meta?.snapshotGen ?? 0;
      this.walPendingCount = cold.walTail.length;
      this.walPendingBytes = estimateValueBytes(cold.walTail);
      return [...changedTags];
    } catch (err) {
      console.warn(
        "[index] Snapshot or WAL replay failed; resetting for clean rebuild:",
        err,
      );
      await this.recoverFromCorruptSnapshot();
      return [];
    }
  }

  private async recoverFromCorruptSnapshot(): Promise<void> {
    const wasm = this.requireWasm();
    wasm.exports.reset();
    this.lru.clear();
    this.currentGeneration = 0;
    this.persistedSectionCount = 0;
    this.lastSnapshotGen = 0;
    this.walPendingCount = 0;
    this.walPendingBytes = 0;
    await this.store.clearCorruptSnapshots(true);
  }

  private readWasmGeneration(): number {
    const wasm = this.requireWasm();
    wasm.exports.get_stats();
    return wasm.readLastJson<IndexStats>().generation;
  }

  private requireWasm(): WasmInstanceWrapper {
    if (!this.wasm) {
      throw new Error("LocalWasmTransport not initialized; call init() first");
    }
    return this.wasm;
  }

  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(fn, fn);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async withReindexLock<T>(
    ifAvailable: boolean,
    fn: () => Promise<T | undefined>,
  ): Promise<T | undefined> {
    const locks =
      typeof navigator !== "undefined"
        ? (
            navigator as {
              locks?: {
                request?: (
                  name: string,
                  options: { ifAvailable?: boolean },
                  cb: (lock: unknown) => Promise<T | undefined>,
                ) => Promise<T | undefined>;
              };
            }
          ).locks
        : undefined;
    if (!locks?.request) {
      return fn();
    }
    try {
      return await locks.request(
        this.getReindexLockName(),
        { ifAvailable },
        async (lock) => {
          if (ifAvailable && !lock) {
            return undefined;
          }
          return fn();
        },
      );
    } catch (err) {
      // Plain HTTP LAN contexts may reject navigator.locks with SecurityError.
      if (
        err &&
        typeof err === "object" &&
        (err as { name?: unknown }).name === "SecurityError"
      ) {
        return fn();
      }
      throw err;
    }
  }

  async isAvailable(): Promise<boolean> {
    const meta = await this.store.getMeta();
    return meta?.indexVersion !== undefined;
  }

  async hasFullIndexCompleted(): Promise<boolean> {
    const meta = await this.store.getMeta();
    return (
      meta?.indexVersion !== undefined &&
      meta.indexVersion >= this.desiredIndexVersion
    );
  }

  async markFullIndexComplete(): Promise<void> {
    await this.enqueueWrite(async () => {
      await this.store.updateMeta((cur) => ({
        formatVersion: INDEX_STORE_FORMAT_VERSION,
        indexVersion: this.desiredIndexVersion,
        snapshotGen: cur?.snapshotGen ?? this.lastSnapshotGen,
        sectionCount: cur?.sectionCount ?? this.persistedSectionCount,
        reindexInProgress: false,
      }));
    });
    if (
      this.autoCompact &&
      this.store.isPersistent &&
      this.walPendingCount > 0
    ) {
      this.scheduleCompaction();
    }
  }

  async markFullIndexIncomplete(): Promise<void> {
    await this.enqueueWrite(async () => {
      await this.store.updateMeta((cur) => ({
        formatVersion: INDEX_STORE_FORMAT_VERSION,
        indexVersion: undefined,
        snapshotGen: cur?.snapshotGen ?? this.lastSnapshotGen,
        sectionCount: cur?.sectionCount ?? this.persistedSectionCount,
        reindexInProgress: cur?.reindexInProgress ?? false,
      }));
    });
  }

  async markReindexInProgress(): Promise<void> {
    await this.enqueueWrite(async () => {
      await this.store.updateMeta((cur) => ({
        formatVersion: INDEX_STORE_FORMAT_VERSION,
        indexVersion: cur?.indexVersion,
        snapshotGen: cur?.snapshotGen ?? this.lastSnapshotGen,
        sectionCount: cur?.sectionCount ?? this.persistedSectionCount,
        reindexInProgress: true,
      }));
    });
  }

  async isReindexInProgress(): Promise<boolean> {
    const meta = await this.store.getMeta();
    return meta?.reindexInProgress === true;
  }

  async replacePage(
    page: string,
    entries: IndexEntry[],
  ): Promise<MutationResult> {
    return this.enqueueWrite(async () => {
      this.assertOpen();
      const wasm = this.requireWasm();
      const prevGeneration = this.currentGeneration;
      const res = wasm.callJson<MutationResult>(
        wasm.exports.replace_pages_batch,
        [{ page, entries }],
      );
      this.currentGeneration = res.generation;

      const record: WalRecord = { op: "replace_page", page, entries };
      await this.store.writePageMutation(
        page,
        "replace",
        entries,
        res.generation,
        record,
      );

      if (entries.length > 0) {
        this.lru.set(page, entries);
      } else {
        this.lru.delete(page);
      }

      this.recordMutationEffects(prevGeneration, res, record);
      return res;
    });
  }

  async replacePagesBatch(
    pages: { page: string; entries: IndexEntry[] }[],
  ): Promise<MutationResult> {
    return this.enqueueWrite(async () => {
      this.assertOpen();
      const wasm = this.requireWasm();
      if (pages.length === 0) {
        return { generation: this.currentGeneration, changed_tags: [] };
      }
      const startGen = this.currentGeneration;
      const res = wasm.callJson<MutationResult>(
        wasm.exports.replace_pages_batch,
        pages,
      );
      this.currentGeneration = res.generation;

      const walItems = pages.map((p, idx) => ({
        page: p.page,
        entries: p.entries,
        walGen: startGen + idx + 1,
      }));
      await this.store.writeBatchReplace(walItems);

      for (const p of pages) {
        if (p.entries.length > 0) {
          this.lru.set(p.page, p.entries);
        } else {
          this.lru.delete(p.page);
        }
      }

      // Broadcast each page step so peers track exact per-generation sequence.
      let batchBytes = 0;
      for (let i = 0; i < pages.length; i++) {
        const gen = startGen + i + 1;
        const record: WalRecord = {
          op: "replace_page",
          page: pages[i].page,
          entries: pages[i].entries,
        };
        batchBytes += estimateValueBytes(record);
        this.postBroadcast({
          senderId: this.instanceId,
          kind: "mutation",
          generation: gen,
          prevGeneration: gen - 1,
          record,
        });
      }

      this.walPendingCount += pages.length;
      this.walPendingBytes += batchBytes;
      if (
        this.autoCompact &&
        this.store.isPersistent &&
        (this.walPendingCount >= this.walCompactionThreshold ||
          this.walPendingBytes >= this.walCompactionBytes)
      ) {
        this.scheduleCompaction();
      }
      this.emitChanged({
        generation: res.generation,
        changedTags: res.changed_tags,
        remote: false,
      });
      return res;
    });
  }

  async upsertPageObjects(
    page: string,
    entries: IndexEntry[],
  ): Promise<MutationResult> {
    return this.enqueueWrite(async () => {
      this.assertOpen();
      const wasm = this.requireWasm();
      const prevGeneration = this.currentGeneration;
      const res = wasm.callJson<MutationResult>(
        wasm.exports.upsert_page_objects,
        { page, entries },
      );
      this.currentGeneration = res.generation;

      const record: WalRecord = { op: "upsert_page_objects", page, entries };
      const storedEntries = await this.store.writePageMutation(
        page,
        "upsert",
        entries,
        res.generation,
        record,
      );

      if (storedEntries && storedEntries.length > 0) {
        this.lru.set(page, storedEntries);
      } else {
        this.lru.delete(page);
      }

      this.recordMutationEffects(prevGeneration, res, record);
      return res;
    });
  }

  async clearPage(page: string): Promise<MutationResult> {
    return this.enqueueWrite(async () => {
      this.assertOpen();
      const wasm = this.requireWasm();
      const prevGeneration = this.currentGeneration;
      const res = wasm.callStr<MutationResult>(wasm.exports.clear_page, page);
      this.currentGeneration = res.generation;

      const record: WalRecord = { op: "clear_page", page };
      await this.store.writePageMutation(
        page,
        "clear",
        undefined,
        res.generation,
        record,
      );
      this.lru.delete(page);

      this.recordMutationEffects(prevGeneration, res, record);
      return res;
    });
  }

  async deleteObject(
    page: string,
    tag: string,
    ref: string,
  ): Promise<MutationResult> {
    return this.enqueueWrite(async () => {
      this.assertOpen();
      const wasm = this.requireWasm();
      const prevGeneration = this.currentGeneration;
      const res = wasm.callJson<MutationResult>(wasm.exports.delete_object, {
        page,
        tag,
        ref,
      });
      this.currentGeneration = res.generation;

      const record: WalRecord = { op: "delete_object", page, tag, ref };
      const updated = await this.store.writePageMutation(
        page,
        "delete",
        { tag, ref },
        res.generation,
        record,
      );
      if (updated && updated.length > 0) {
        this.lru.set(page, updated);
      } else {
        this.lru.delete(page);
      }

      this.recordMutationEffects(prevGeneration, res, record);
      return res;
    });
  }

  private recordMutationEffects(
    prevGeneration: number,
    res: MutationResult,
    record: WalRecord,
  ): void {
    this.walPendingCount += 1;
    this.walPendingBytes += estimateValueBytes(record);
    if (
      this.autoCompact &&
      this.store.isPersistent &&
      (this.walPendingCount >= this.walCompactionThreshold ||
        this.walPendingBytes >= this.walCompactionBytes)
    ) {
      this.scheduleCompaction();
    }
    this.postBroadcast({
      senderId: this.instanceId,
      kind: "mutation",
      generation: res.generation,
      prevGeneration,
      record,
    });
    this.emitChanged({
      generation: res.generation,
      changedTags: res.changed_tags,
      remote: false,
    });
  }

  private scheduleCompaction(): void {
    if (this.compactionScheduled || this.closed) return;
    this.compactionScheduled = true;
    this.compactionTimer = setTimeout(() => {
      this.compactionScheduled = false;
      this.compactionTimer = undefined;
      if (this.closed) return;
      const p = this.runCompaction(true)
        .catch((err) => {
          console.warn("[index] Idle WAL compaction failed:", err);
          return undefined;
        })
        .finally(() => {
          if (this.activeCompaction === p) {
            this.activeCompaction = undefined;
          }
        });
      this.activeCompaction = p;
    }, this.compactionIdleDelayMs);
  }

  compact(): Promise<CompactionResult> {
    const p = this.runCompaction(false).finally(() => {
      if (this.activeCompaction === p) {
        this.activeCompaction = undefined;
      }
    });
    this.activeCompaction = p;
    return p.then(
      (res) =>
        res ?? {
          compacted: false,
          sectionsWritten: [],
          snapshotGen: this.lastSnapshotGen,
        },
    );
  }

  private runCompaction(
    ifAvailableLock: boolean,
  ): Promise<CompactionResult | undefined> {
    return this.withReindexLock(ifAvailableLock, () =>
      this.enqueueWrite(async () => {
        if (this.closed) {
          return {
            compacted: false,
            sectionsWritten: [],
            snapshotGen: this.lastSnapshotGen,
          };
        }
        const wasm = this.requireWasm();
        wasm.exports.compact_if_needed();

        const totalSections = wasm.exports.snapshot_section_count() >>> 0;
        wasm.exports.dirty_sections();
        const dirty = wasm.readLastJson<number[]>();

        const toWriteSet = new Set<number>(dirty);
        for (let idx = this.persistedSectionCount; idx < totalSections; idx++) {
          toWriteSet.add(idx);
        }
        const sectionsWritten = [...toWriteSet].sort((a, b) => a - b);

        if (
          sectionsWritten.length === 0 &&
          this.walPendingCount === 0 &&
          this.currentGeneration === this.lastSnapshotGen
        ) {
          return {
            compacted: false,
            sectionsWritten: [],
            snapshotGen: this.lastSnapshotGen,
          };
        }

        // No-op mutations bump engine generation without dirtying any section.
        // Persist section 0 (`SEC_META_POOL`) so its header matches `snapshotGen`
        // on next cold boot; otherwise WAL entries up to `snapshotGen` would be lost.
        if (
          sectionsWritten.length === 0 &&
          this.currentGeneration !== this.lastSnapshotGen
        ) {
          sectionsWritten.push(0);
        }

        const dirtySections = sectionsWritten.map((index) => ({
          index,
          bytes: wasm.saveSnapshotSection(index),
        }));

        const snapshotGen = this.currentGeneration;
        await this.store.writeCompactedSnapshot(
          dirtySections,
          totalSections,
          snapshotGen,
          this.persistedSectionCount,
        );
        wasm.exports.clear_dirty_sections();

        this.persistedSectionCount = totalSections;
        this.lastSnapshotGen = snapshotGen;
        this.walPendingCount = 0;
        this.walPendingBytes = 0;

        return {
          compacted: true,
          sectionsWritten,
          snapshotGen,
        };
      }),
    );
  }

  private applyWalRecordToWasm(record: WalRecord): MutationResult {
    const wasm = this.requireWasm();
    switch (record.op) {
      case "replace_page":
        return wasm.callJson<MutationResult>(wasm.exports.replace_pages_batch, [
          { page: record.page, entries: record.entries },
        ]);
      case "upsert_page_objects":
        return wasm.callJson<MutationResult>(wasm.exports.upsert_page_objects, {
          page: record.page,
          entries: record.entries,
        });
      case "clear_page":
        return wasm.callStr<MutationResult>(
          wasm.exports.clear_page,
          record.page,
        );
      case "delete_object":
        return wasm.callJson<MutationResult>(wasm.exports.delete_object, {
          page: record.page,
          tag: record.tag,
          ref: record.ref,
        });
    }
  }

  private applyWalRecordToLru(record: WalRecord): void {
    switch (record.op) {
      case "replace_page":
        if (record.entries.length > 0) {
          this.lru.set(record.page, record.entries);
        } else {
          this.lru.delete(record.page);
        }
        break;
      case "clear_page":
        this.lru.delete(record.page);
        break;
      case "upsert_page_objects": {
        const cached = this.lru.get(record.page);
        if (cached) {
          const merged = mergeUpsertEntries(
            cached.entries,
            record.entries,
            record.page,
          );
          if (merged.length > 0) {
            this.lru.set(record.page, merged);
          } else {
            this.lru.delete(record.page);
          }
        }
        break;
      }
      case "delete_object": {
        const cached = this.lru.get(record.page);
        if (cached) {
          const updated = applyDeleteObjectToEntries(
            cached.entries,
            record.page,
            record.tag,
            record.ref,
          );
          if (updated.length > 0) {
            this.lru.set(record.page, updated);
          } else {
            this.lru.delete(record.page);
          }
        }
        break;
      }
    }
  }

  private async handleBroadcastMessage(
    msg: IndexBroadcastMessage,
  ): Promise<void> {
    if (this.closed) return;
    if (msg.kind === "clear") {
      const wasm = this.requireWasm();
      wasm.exports.reset();
      this.lru.clear();
      this.currentGeneration = 0;
      this.persistedSectionCount = 0;
      this.lastSnapshotGen = 0;
      this.walPendingCount = 0;
      this.walPendingBytes = 0;
      this.emitChanged({
        generation: 0,
        changedTags: [],
        remote: true,
        fullReload: true,
      });
      return;
    }

    const localGen = this.currentGeneration;
    if (msg.generation <= localGen) {
      return;
    }

    if (msg.prevGeneration === localGen) {
      // Fast path: sequential delta applies purely in memory with zero IDB reads.
      const res = this.applyWalRecordToWasm(msg.record);
      this.currentGeneration = res.generation;
      this.applyWalRecordToLru(msg.record);
      this.walPendingCount += 1;
      this.walPendingBytes += estimateValueBytes(msg.record);
      this.emitChanged({
        generation: res.generation,
        changedTags: res.changed_tags,
        remote: true,
      });
      return;
    }

    // Gap detected (`msg.generation > localGen + 1`): catch up from WAL or reload snapshot.
    await this.syncFromStore(msg.generation);
  }

  private async syncFromStore(targetGen?: number): Promise<void> {
    const localGen = this.currentGeneration;
    const meta = await this.store.getMeta();

    if (meta && meta.snapshotGen > localGen) {
      // WAL was compacted past our local generation; reload snapshot + WAL tail.
      await this.reloadSnapshotFromStore();
      return;
    }

    const walTail = await this.store.readWalAfter(localGen);
    const firstGen = walTail[0]?.generation;
    const lastGen = walTail.at(-1)?.generation ?? localGen;
    const hasMissingHead =
      walTail.length > 0 && firstGen !== undefined && firstGen > localGen + 1;
    const missingTarget = targetGen !== undefined && lastGen < targetGen;

    if (hasMissingHead || (walTail.length === 0 && missingTarget)) {
      // Compaction raced between `getMeta()` and `readWalAfter()`; perform atomic reload.
      await this.reloadSnapshotFromStore();
      return;
    }

    if (walTail.length === 0) {
      return;
    }

    const changedTags = new Set<string>();
    for (const entry of walTail) {
      const res = this.applyWalRecordToWasm(entry.record);
      this.currentGeneration = res.generation;
      this.applyWalRecordToLru(entry.record);
      for (const t of res.changed_tags) changedTags.add(t);
    }
    this.walPendingCount += walTail.length;
    this.walPendingBytes += estimateValueBytes(walTail);
    this.emitChanged({
      generation: this.currentGeneration,
      changedTags: [...changedTags],
      remote: true,
    });
  }

  private async reloadSnapshotFromStore(): Promise<void> {
    this.lru.clear();
    let cold;
    try {
      cold = await this.store.readColdBootData();
    } catch (err) {
      if (err instanceof SnapshotCorruptError) {
        await this.recoverFromCorruptSnapshot();
        this.emitChanged({
          generation: 0,
          changedTags: [],
          remote: true,
          fullReload: true,
        });
        return;
      }
      throw err;
    }
    const changedTags = await this.loadFromColdBootData(cold);
    this.emitChanged({
      generation: this.currentGeneration,
      changedTags,
      remote: true,
      fullReload: true,
    });
  }

  async getByRef(
    page: string,
    tag: string,
    ref: string,
  ): Promise<ObjectValue | undefined> {
    this.assertOpen();
    await this.writeQueue.catch(() => {});
    const wasm = this.requireWasm();
    const locator = wasm.callJson<DocLocator | null>(wasm.exports.get_by_ref, {
      page,
      tag,
      ref,
    });
    if (!locator) return undefined;
    const [obj] = await this.hydrateLocators([locator]);
    return obj;
  }

  async execute(
    plan: QueryPlan,
    opts?: ExecuteOptions,
  ): Promise<QueryResponse> {
    this.assertOpen();
    await this.writeQueue.catch(() => {});
    if (
      opts?.minGeneration !== undefined &&
      this.currentGeneration < opts.minGeneration
    ) {
      await this.enqueueWrite(async () => {
        if (this.currentGeneration < opts.minGeneration!) {
          await this.syncFromStore(opts.minGeneration);
        }
      });
    }
    const wasm = this.requireWasm();
    return wasm.callJson<QueryResponse>(wasm.exports.execute_query, plan);
  }

  async hydrateLocators(locators: DocLocator[]): Promise<ObjectValue[]> {
    this.assertOpen();
    if (locators.length === 0) return [];

    // Keep a call-local map so large batches still resolve even if entries
    // exceed the configured LRU byte budget and get evicted immediately.
    const resolved = new Map<string, Map<string, IndexEntry>>();
    const missPages: string[] = [];
    const seenPages = new Set<string>();

    for (const loc of locators) {
      if (seenPages.has(loc.page)) continue;
      seenPages.add(loc.page);
      const cached = this.lru.get(loc.page);
      if (cached) {
        resolved.set(loc.page, cached.byKey);
      } else {
        missPages.push(loc.page);
      }
    }

    if (missPages.length > 0) {
      const genBefore = this.currentGeneration;
      const fetched = await this.store.getPages(missPages);
      for (const page of missPages) {
        const entries = fetched.get(page);
        if (entries) {
          if (!this.closed && this.currentGeneration === genBefore) {
            const cached = this.lru.set(page, entries);
            resolved.set(page, cached.byKey);
          } else {
            resolved.set(page, buildEntryLookup(page, entries));
          }
        }
      }
    }

    const hydrated: ObjectValue[] = [];
    for (const loc of locators) {
      const byKey = resolved.get(loc.page);
      if (!byKey) continue;
      const entry = lookupEntry(loc.page, byKey, loc);
      if (entry) {
        hydrated.push(structuredClone(entry.object));
      }
    }
    return hydrated;
  }

  async clearAll(): Promise<void> {
    await this.enqueueWrite(async () => {
      this.assertOpen();
      if (this.compactionTimer !== undefined) {
        clearTimeout(this.compactionTimer);
        this.compactionTimer = undefined;
      }
      this.compactionScheduled = false;
      const wasm = this.requireWasm();
      wasm.exports.reset();
      this.lru.clear();
      await this.store.clearAll();
      this.currentGeneration = 0;
      this.persistedSectionCount = 0;
      this.lastSnapshotGen = 0;
      this.walPendingCount = 0;
      this.walPendingBytes = 0;

      this.postBroadcast({
        senderId: this.instanceId,
        kind: "clear",
        generation: 0,
      });
      this.emitChanged({
        generation: 0,
        changedTags: [],
        remote: false,
        fullReload: true,
      });
    });
  }

  async countTag(tag: string): Promise<number> {
    const resp = await this.execute({
      kind: "single",
      pred: { kind: "tag", tag },
      count_only: true,
    });
    if (resp.kind !== "count") {
      return 0;
    }
    return resp.count + resp.overflow_candidates.length;
  }

  async tagNames(): Promise<string[]> {
    const resp = await this.execute({
      kind: "single",
      pred: {
        kind: "and",
        preds: [
          { kind: "tag", tag: "tag" },
          { kind: "root_tag", tag: "tag" },
        ],
      },
      project: [{ alias: "name", field: "name" }],
      distinct: true,
    });

    const names = new Set<string>();
    if (resp.kind === "projected") {
      for (const row of resp.rows) {
        if (typeof row.name === "string") {
          names.add(row.name);
        }
      }
      if (resp.overflow_candidates.length > 0) {
        const extra = await this.hydrateLocators(resp.overflow_candidates);
        for (const obj of extra) {
          if (typeof obj.name === "string") {
            names.add(obj.name);
          }
        }
      }
    } else if (resp.kind === "overflow_bailout") {
      const hydrated = await this.hydrateLocators(resp.docs);
      for (const obj of hydrated) {
        if (typeof obj.name === "string") {
          names.add(obj.name);
        }
      }
    }

    return [...names].sort((a, b) => a.localeCompare(b));
  }

  onChanged(listener: (event: IndexChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChanged(event: IndexChangeEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private postBroadcast(msg: IndexBroadcastMessage): void {
    this.channel?.postMessage(msg);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("LocalWasmTransport is closed");
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.compactionTimer !== undefined) {
      clearTimeout(this.compactionTimer);
      this.compactionTimer = undefined;
    }
    this.compactionScheduled = false;
    await this.activeCompaction?.catch(() => {});
    await this.writeQueue.catch(() => {});
    this.channel?.close();
    this.channel = undefined;
    this.listeners.clear();
    this.lru.clear();
    await this.store.close();
  }
}
