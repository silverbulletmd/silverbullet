import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import {
  applyDeleteObjectToEntries,
  INDEX_STORE_FORMAT_VERSION,
  type IndexStore,
  type IndexStoreMeta,
  IndexWriteConflictError,
  mergeUpsertEntries,
  SnapshotConflictError,
  SnapshotCorruptError,
  type StoreHead,
  type WalEntry,
  type WalRecord,
} from "./idb_store.ts";
import {
  cleanRefKey,
  DESIRED_INDEX_VERSION,
  type DocLocator,
  type ExecuteOptions,
  type IndexChangeEvent,
  type IndexEntry,
  type IndexStats,
  type IndexTransport,
  type MutationResult,
  type QueryPlan,
  type QueryResponse,
  toWellFormed,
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

type CachedPage = {
  entries: IndexEntry[];
  byKey: Map<string, IndexEntry>;
  bytes: number;
};

const DEFAULT_WAL_COMPACTION_THRESHOLD = 200;
const DEFAULT_WAL_COMPACTION_BYTES = 1024 * 1024;
const DEFAULT_IDLE_COMPACTION_DELAY_MS = 100;
/** Store-head conflicts a single write retries before giving up. */
const MAX_WRITE_ATTEMPTS = 8;
/** Lineage conflicts a single compaction retries before giving up. */
const MAX_COMPACTION_ATTEMPTS = 3;
const DESKTOP_LRU_BYTES = 16 * 1024 * 1024;
const MOBILE_LRU_BYTES = 8 * 1024 * 1024;
/** Pages read from the store per batch when hydrating locators. */
const HYDRATE_BATCH_PAGES = 256;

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

  /**
   * Caches `entries` for `page`. They are cloned unless `owned`: entries just
   * read from the store are a fresh copy no one else holds.
   */
  set(page: string, entries: IndexEntry[], owned = false): CachedPage {
    const cloned = owned ? entries : structuredClone(entries);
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

// The build's service worker cache name (build/build_client.ts)
declare const __SB_CACHE_NAME__: string | undefined;

/**
 * The Wasm's URL. With the build's cache name it is the very URL the service
 * worker precaches, so on a first visit, before the worker controls the page,
 * the worker's install revalidates the browser's copy instead of downloading
 * it again.
 */
function wasmPath(): string {
  const path = ".client/silverbullet_index.wasm";
  return typeof __SB_CACHE_NAME__ === "string"
    ? `${path}?v=${__SB_CACHE_NAME__}`
    : path;
}

async function loadDefaultWasmBytes(): Promise<Uint8Array> {
  if (typeof document !== "undefined" && typeof fetch === "function") {
    const url = new URL(wasmPath(), document.baseURI);
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(`Failed to fetch Wasm (${resp.status}): ${url}`);
    }
    return new Uint8Array(await resp.arrayBuffer());
  }
  if (typeof fetch === "function" && typeof location !== "undefined") {
    const url = new URL(wasmPath(), location.href);
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(`Failed to fetch Wasm (${resp.status}): ${url}`);
    }
    return new Uint8Array(await resp.arrayBuffer());
  }

  // Non-literal dynamic import keeps ESBuild browser bundles free of node:* shims.
  const fsModule = "node:fs/promises";
  const pathModule = "node:path";
  // Typed by hand: this file is also checked without Node's types (Desktop).
  const { readFile } = (await import(/* @vite-ignore */ fsModule)) as {
    readFile(path: string): Promise<Uint8Array>;
  };
  const { resolve } = (await import(/* @vite-ignore */ pathModule)) as {
    resolve(...segments: string[]): string;
  };
  const cwd = (globalThis as { process?: { cwd(): string } }).process?.cwd();
  if (cwd === undefined) {
    throw new Error("No way to load silverbullet_index.wasm here");
  }

  const candidates = [
    resolve(cwd, "client_bundle/client/.client/silverbullet_index.wasm"),
    resolve(cwd, "dist/silverbullet_index.wasm"),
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

/**
 * The engine refused a call's input (it couldn't parse or accept it). Unlike a
 * `WebAssembly.RuntimeError`, the instance is unharmed and keeps its state.
 */
export class WasmInputError extends Error {}

function wellFormedReplacer(_key: string, value: unknown): unknown {
  if (typeof value === "string") return toWellFormed(value);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.some((k) => toWellFormed(k) !== k)) {
      return Object.fromEntries(
        keys.map((k) => [
          toWellFormed(k),
          (value as Record<string, unknown>)[k],
        ]),
      );
    }
  }
  return value;
}

/**
 * JSON for the engine. Lua strings can hold lone UTF-16 surrogates (say, a
 * `string.sub` that cuts an emoji in half). `JSON.stringify` escapes those as
 * `\udXXX`, which the engine's JSON parser rejects, so they become U+FFFD,
 * in values and keys alike. Paired surrogates are emitted as raw characters,
 * so JSON without a `\ud` escape is already fine and takes the fast path.
 */
export function wellFormedJson(payload: unknown): string {
  const json = JSON.stringify(payload);
  if (json === undefined || !json.includes("\\ud")) return json;
  return JSON.stringify(payload, wellFormedReplacer);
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
        throw new WasmInputError(`Wasm call failed (${rc}): ${readLastText()}`);
      }
      return readLastJson<T>();
    } finally {
      exports.dealloc(ptr, len);
    }
  };

  const callJson = <T>(
    fn: (ptr: number, len: number) => number,
    payload: unknown,
  ): T => callBytes<T>(fn, encoder.encode(wellFormedJson(payload)));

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
  /** The store epoch this engine's state belongs to (see `StoreHead`). */
  private epoch = "";
  /** Layout id of the persisted sections this engine loaded or last wrote. */
  private lineage?: string;
  /** Set once the engine trapped and could not be rebuilt from the store. */
  private failure?: unknown;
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
      options.desiredIndexVersion ?? DESIRED_INDEX_VERSION;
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

  wasmMemoryBytes(): number {
    return this.requireWasm().exports.memory.buffer.byteLength;
  }

  private initialized?: Promise<void>;

  /** Loads the engine from the store; later calls share the first one's work. */
  init(): Promise<void> {
    this.initialized ??= this.initOnce();
    return this.initialized;
  }

  private async initOnce(): Promise<void> {
    if (this.closed) {
      throw new Error("LocalWasmTransport is closed");
    }
    // Compile the module while the store opens and the snapshot is read: they
    // don't depend on each other, and on Safari each takes tens of ms. Both
    // promises are awaited below; the no-op catches only stop an early
    // rejection from being reported as unhandled while the other is pending.
    const wasmReady = this.instantiateWasm();
    wasmReady.catch(() => {});
    await this.store.init();
    const coldRead = this.store.readColdBootData();
    coldRead.catch(() => {});
    this.wasm = await wasmReady;
    this.wasm.exports.reset();
    this.lru.clear();

    await this.enqueueWrite(async () => {
      await this.coldBootFromStore(coldRead);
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

  private async coldBootFromStore(
    prefetched?: ReturnType<IndexStore["readColdBootData"]>,
  ): Promise<void> {
    let cold;
    try {
      cold = await (prefetched ?? this.store.readColdBootData());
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
    head: StoreHead;
    lineage?: string;
  }): Promise<string[]> {
    const wasm = this.requireWasm();
    wasm.exports.reset();
    this.currentGeneration = 0;
    this.epoch = cold.head.epoch;
    this.lineage = undefined;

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
        const snapshotGen = cold.meta?.snapshotGen ?? 0;
        if (this.currentGeneration !== snapshotGen) {
          throw new SnapshotCorruptError(
            `Snapshot sections are at generation ${this.currentGeneration}, metadata says ${snapshotGen}`,
          );
        }
      }

      const changedTags = new Set<string>();
      for (const entry of cold.walTail) {
        const res = this.applyWalEntry(entry);
        for (const t of res.changed_tags) changedTags.add(t);
      }
      if (this.currentGeneration !== cold.head.gen) {
        throw new SnapshotCorruptError(
          `WAL ends at generation ${this.currentGeneration}, store head is ${cold.head.gen}`,
        );
      }

      this.lineage = cold.sections.length > 0 ? cold.lineage : undefined;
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
    this.lineage = undefined;
    this.persistedSectionCount = 0;
    this.lastSnapshotGen = 0;
    this.walPendingCount = 0;
    this.walPendingBytes = 0;
    await this.store.clearCorruptSnapshots(true);
    this.epoch = (await this.store.getHead()).epoch;
  }

  /**
   * Applies a WAL entry that must be the very next generation. A gap means
   * this engine and the store disagree, which `loadFromColdBootData` and
   * `syncFromStore` turn into a clean reload.
   */
  private applyWalEntry(entry: WalEntry): MutationResult {
    if (entry.generation !== this.currentGeneration + 1) {
      throw new SnapshotCorruptError(
        `WAL gap: expected generation ${this.currentGeneration + 1}, found ${entry.generation}`,
      );
    }
    const res = this.applyWalRecordToWasm(entry.record);
    if (res.generation !== entry.generation) {
      throw new SnapshotCorruptError(
        `Engine generation ${res.generation} after applying WAL generation ${entry.generation}`,
      );
    }
    this.currentGeneration = res.generation;
    return res;
  }

  /**
   * Runs one guarded store write at the next generation, catching up with
   * other tabs' writes and retrying whenever the store head moved. Writing to
   * the store before touching the engine means a failed write leaves both
   * unchanged, and two tabs can never claim the same generation.
   */
  private async commitToStore<T>(
    write: (firstGen: number) => Promise<T>,
  ): Promise<{ firstGen: number; value: T }> {
    for (let attempt = 1; ; attempt++) {
      const firstGen = this.currentGeneration + 1;
      try {
        const value = await write(firstGen);
        return { firstGen, value };
      } catch (err) {
        if (
          !(err instanceof IndexWriteConflictError) ||
          attempt >= MAX_WRITE_ATTEMPTS
        ) {
          throw err;
        }
        await this.catchUpWithStore(err.head);
      }
    }
  }

  private async catchUpWithStore(head: StoreHead): Promise<void> {
    if (head.epoch !== this.epoch || head.gen < this.currentGeneration) {
      // The store was wiped (or reset) behind this engine's back.
      await this.reloadSnapshotFromStore();
    } else {
      await this.syncFromStore(head.gen);
    }
  }

  /**
   * Applies records this tab just committed at `firstGen..`. The engine was
   * at `firstGen - 1`, so its generations must line up; if not, rebuild from
   * the store, which already holds the records.
   */
  private async applyCommitted(
    records: WalRecord[],
    firstGen: number,
    apply: () => MutationResult,
  ): Promise<MutationResult> {
    const expected = firstGen + records.length - 1;
    let res: MutationResult;
    try {
      res = apply();
    } catch (err) {
      if (!(err instanceof WebAssembly.RuntimeError)) throw err;
      await this.rebuildEngine(err);
      return { generation: this.currentGeneration, changed_tags: [] };
    }
    if (res.generation !== expected) {
      console.error(
        `[index] Engine generation ${res.generation} after commit, expected ${expected}; reloading from store`,
      );
      await this.reloadSnapshotFromStore();
      return { generation: this.currentGeneration, changed_tags: [] };
    }
    this.currentGeneration = res.generation;
    return res;
  }

  /**
   * A Wasm trap leaves the instance in an undefined state. The store is the
   * source of truth, so start a fresh instance and cold boot from it. If that
   * traps too, the engine is unusable: every later call fails loudly.
   */
  private async rebuildEngine(cause: unknown): Promise<void> {
    console.error("[index] Wasm engine trapped; rebuilding from store", cause);
    try {
      this.wasm = await this.instantiateWasm();
      this.wasm.exports.reset();
      this.lru.clear();
      await this.coldBootFromStore();
      this.emitChanged({
        generation: this.currentGeneration,
        changedTags: [],
        remote: false,
        fullReload: true,
      });
    } catch (err) {
      this.failure = err;
      console.error("[index] Rebuilding the Wasm engine failed", err);
      throw err;
    }
  }

  private readWasmGeneration(): number {
    const wasm = this.requireWasm();
    wasm.exports.get_stats();
    return wasm.readLastJson<IndexStats>().generation;
  }

  private requireWasm(): WasmInstanceWrapper {
    if (this.failure !== undefined) {
      throw new Error("Wasm index engine failed and could not be rebuilt", {
        cause: this.failure,
      });
    }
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
      const record: WalRecord = { op: "replace_page", page, entries };
      const { firstGen } = await this.commitToStore((gen) =>
        this.store.writePageMutation(
          page,
          "replace",
          entries,
          gen,
          record,
          this.epoch,
        ),
      );
      const res = await this.applyCommitted([record], firstGen, () =>
        this.applyWalRecordToWasm(record),
      );

      if (entries.length > 0) {
        this.lru.set(page, entries);
      } else {
        this.lru.delete(page);
      }

      this.recordMutationEffects(firstGen - 1, res, record);
      return res;
    });
  }

  async replacePagesBatch(
    pages: { page: string; entries: IndexEntry[] }[],
  ): Promise<MutationResult> {
    return this.enqueueWrite(async () => {
      this.assertOpen();
      if (pages.length === 0) {
        return { generation: this.currentGeneration, changed_tags: [] };
      }
      const records: WalRecord[] = pages.map((p) => ({
        op: "replace_page",
        page: p.page,
        entries: p.entries,
      }));
      const { firstGen } = await this.commitToStore((gen) =>
        this.store.writeBatchReplace(
          pages.map((p, idx) => ({
            page: p.page,
            entries: p.entries,
            walGen: gen + idx,
          })),
          this.epoch,
        ),
      );
      const res = await this.applyCommitted(records, firstGen, () => {
        const wasm = this.requireWasm();
        try {
          return wasm.callJson<MutationResult>(
            wasm.exports.replace_pages_batch,
            pages,
          );
        } catch (err) {
          if (!(err instanceof WasmInputError)) throw err;
          // The engine applies nothing from a batch it refuses, so apply the
          // pages one by one and let applyWalRecordToWasm drop the bad ones.
          const changed = new Set<string>();
          let generation = this.currentGeneration;
          for (const record of records) {
            const one = this.applyWalRecordToWasm(record);
            generation = one.generation;
            for (const t of one.changed_tags) changed.add(t);
          }
          return { generation, changed_tags: [...changed] };
        }
      });

      for (const p of pages) {
        if (p.entries.length > 0) {
          this.lru.set(p.page, p.entries);
        } else {
          this.lru.delete(p.page);
        }
      }

      // Broadcast each page step so peers track exact per-generation sequence.
      let batchBytes = 0;
      for (let i = 0; i < records.length; i++) {
        const gen = firstGen + i;
        batchBytes += estimateValueBytes(records[i]);
        this.postBroadcast({
          senderId: this.instanceId,
          kind: "mutation",
          epoch: this.epoch,
          generation: gen,
          prevGeneration: gen - 1,
          record: records[i],
        });
      }

      this.walPendingCount += pages.length;
      this.walPendingBytes += batchBytes;
      this.maybeScheduleCompaction();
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
      const record: WalRecord = { op: "upsert_page_objects", page, entries };
      const { firstGen, value: storedEntries } = await this.commitToStore(
        (gen) =>
          this.store.writePageMutation(
            page,
            "upsert",
            entries,
            gen,
            record,
            this.epoch,
          ),
      );
      const res = await this.applyCommitted([record], firstGen, () =>
        this.applyWalRecordToWasm(record),
      );

      if (storedEntries && storedEntries.length > 0) {
        this.lru.set(page, storedEntries);
      } else {
        this.lru.delete(page);
      }

      this.recordMutationEffects(firstGen - 1, res, record);
      return res;
    });
  }

  async clearPage(page: string): Promise<MutationResult> {
    return this.enqueueWrite(async () => {
      this.assertOpen();
      const record: WalRecord = { op: "clear_page", page };
      const { firstGen } = await this.commitToStore((gen) =>
        this.store.writePageMutation(
          page,
          "clear",
          undefined,
          gen,
          record,
          this.epoch,
        ),
      );
      const res = await this.applyCommitted([record], firstGen, () =>
        this.applyWalRecordToWasm(record),
      );
      this.lru.delete(page);

      this.recordMutationEffects(firstGen - 1, res, record);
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
      const record: WalRecord = { op: "delete_object", page, tag, ref };
      const { firstGen, value: updated } = await this.commitToStore((gen) =>
        this.store.writePageMutation(
          page,
          "delete",
          { tag, ref },
          gen,
          record,
          this.epoch,
        ),
      );
      const res = await this.applyCommitted([record], firstGen, () =>
        this.applyWalRecordToWasm(record),
      );
      if (updated && updated.length > 0) {
        this.lru.set(page, updated);
      } else {
        this.lru.delete(page);
      }

      this.recordMutationEffects(firstGen - 1, res, record);
      return res;
    });
  }

  private maybeScheduleCompaction(): void {
    if (
      this.autoCompact &&
      this.store.isPersistent &&
      (this.walPendingCount >= this.walCompactionThreshold ||
        this.walPendingBytes >= this.walCompactionBytes)
    ) {
      this.scheduleCompaction();
    }
  }

  private recordMutationEffects(
    prevGeneration: number,
    res: MutationResult,
    record: WalRecord,
  ): void {
    this.walPendingCount += 1;
    this.walPendingBytes += estimateValueBytes(record);
    this.maybeScheduleCompaction();
    this.postBroadcast({
      senderId: this.instanceId,
      kind: "mutation",
      epoch: this.epoch,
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
        for (let attempt = 1; ; attempt++) {
          if (this.closed) return this.notCompacted();
          try {
            return await this.compactOnce();
          } catch (err) {
            if (!(err instanceof SnapshotConflictError)) throw err;
            // `stale`: another tab is ahead and its snapshot already covers
            // ours. Out of retries: leave it to the next idle compaction.
            if (err.reason === "stale" || attempt >= MAX_COMPACTION_ATTEMPTS) {
              return this.notCompacted();
            }
            // The persisted sections are another engine's layout. Adopt it
            // (rebuilt from that snapshot + WAL tail) so the next attempt
            // is a cheap incremental write, not a full one. The store may be
            // ahead of this tab, whose broadcasts for the skipped generations
            // will then be ignored, so announce the reload unless it was a
            // pure layout change.
            await this.reloadSnapshotFromStore("ifMoved");
          }
        }
      }),
    );
  }

  private notCompacted(): CompactionResult {
    return {
      compacted: false,
      sectionsWritten: [],
      snapshotGen: this.lastSnapshotGen,
    };
  }

  private async compactOnce(): Promise<CompactionResult> {
    const wasm = this.requireWasm();
    wasm.exports.compact_if_needed();

    const totalSections = wasm.exports.snapshot_section_count() >>> 0;
    wasm.exports.dirty_sections();
    const dirty = wasm.readLastJson<number[]>();

    // Without a known lineage the persisted sections (if any) are not this
    // engine's layout, so only a full rewrite is safe.
    const full = this.lineage === undefined;
    const toWriteSet = new Set<number>(dirty);
    const firstNew = full ? 0 : this.persistedSectionCount;
    for (let idx = firstNew; idx < totalSections; idx++) {
      toWriteSet.add(idx);
    }
    const sectionsWritten = [...toWriteSet].sort((a, b) => a - b);

    if (
      sectionsWritten.length === 0 &&
      this.walPendingCount === 0 &&
      this.currentGeneration === this.lastSnapshotGen
    ) {
      return this.notCompacted();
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
    const lineage = await this.store.writeCompactedSnapshot(
      dirtySections,
      totalSections,
      snapshotGen,
      this.persistedSectionCount,
      {
        epoch: this.epoch,
        expected: this.lineage
          ? { lineage: this.lineage, gen: this.lastSnapshotGen }
          : undefined,
      },
    );
    wasm.exports.clear_dirty_sections();

    this.lineage = lineage;
    this.persistedSectionCount = totalSections;
    this.lastSnapshotGen = snapshotGen;
    this.walPendingCount = 0;
    this.walPendingBytes = 0;
    this.postBroadcast({
      senderId: this.instanceId,
      kind: "compacted",
      epoch: this.epoch,
      snapshotGen,
    });

    return {
      compacted: true,
      sectionsWritten,
      snapshotGen,
    };
  }

  /**
   * Applies one record to the engine. The store already holds it, so if the
   * engine refuses it, it must not stop every later write (they all replay
   * it first) or wipe the index on reload (the reindex would write it
   * again). Instead the record's page is dropped from the engine, which
   * still takes up the record's generation, the same way on every replay and
   * in every tab. The page comes back the next time it is indexed.
   */
  private applyWalRecordToWasm(record: WalRecord): MutationResult {
    try {
      return this.sendWalRecordToWasm(record);
    } catch (err) {
      if (!(err instanceof WasmInputError)) throw err;
      console.error(
        `[index] The engine refused the ${record.op} record for page "${record.page}"; dropping the page from the index until it is indexed again:`,
        err.message,
      );
      const wasm = this.requireWasm();
      return wasm.callStr<MutationResult>(wasm.exports.clear_page, record.page);
    }
  }

  private sendWalRecordToWasm(record: WalRecord): MutationResult {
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
    try {
      await this.applyBroadcastMessage(msg);
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        await this.rebuildEngine(err);
      } else if (err instanceof SnapshotCorruptError) {
        // This engine and the store disagree; the store is the truth.
        await this.reloadSnapshotFromStore();
      } else {
        throw err;
      }
    }
  }

  private async applyBroadcastMessage(
    msg: IndexBroadcastMessage,
  ): Promise<void> {
    if (msg.kind === "clear") {
      // Reload rather than reset: the sender may already have written to the
      // wiped store, and the reload also picks up the store's new epoch.
      await this.reloadSnapshotFromStore();
      return;
    }

    if (msg.kind === "compacted") {
      // Another tab persisted a snapshot; WAL entries it covers no longer
      // count towards this tab's compaction threshold.
      if (
        msg.epoch === this.epoch &&
        msg.snapshotGen <= this.currentGeneration
      ) {
        this.walPendingCount = this.currentGeneration - msg.snapshotGen;
        this.walPendingBytes = 0;
      }
      return;
    }

    if (msg.epoch !== this.epoch) {
      await this.reloadSnapshotFromStore();
      return;
    }

    const localGen = this.currentGeneration;
    if (msg.generation <= localGen) {
      return;
    }

    if (msg.prevGeneration === localGen) {
      // Fast path: sequential delta applies purely in memory with zero IDB reads.
      const res = this.applyWalEntry({
        generation: msg.generation,
        record: msg.record,
      });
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
    try {
      for (const entry of walTail) {
        const res = this.applyWalEntry(entry);
        this.applyWalRecordToLru(entry.record);
        for (const t of res.changed_tags) changedTags.add(t);
      }
    } catch (err) {
      if (!(err instanceof SnapshotCorruptError)) throw err;
      await this.reloadSnapshotFromStore();
      return;
    }
    this.walPendingCount += walTail.length;
    this.walPendingBytes += estimateValueBytes(walTail);
    this.emitChanged({
      generation: this.currentGeneration,
      changedTags: [...changedTags],
      remote: true,
    });
  }

  /**
   * Replaces the engine's whole state with the store's and announces it as a
   * `fullReload`: changes the WAL tail doesn't list, such as those inside a
   * compacted snapshot or a wipe, are otherwise lost to listeners.
   */
  private async reloadSnapshotFromStore(
    emit: "always" | "ifMoved" = "always",
  ): Promise<void> {
    const before = { epoch: this.epoch, gen: this.currentGeneration };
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
    if (
      emit === "ifMoved" &&
      this.epoch === before.epoch &&
      this.currentGeneration === before.gen
    ) {
      return;
    }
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
    const locator = await this.queryEngine((wasm) =>
      wasm.callJson<DocLocator | null>(wasm.exports.get_by_ref, {
        page,
        tag,
        ref,
      }),
    );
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
    return this.queryEngine((wasm) =>
      wasm.callJson<QueryResponse>(wasm.exports.execute_query, plan),
    );
  }

  /** Runs a read against the engine, rebuilding it once if it traps. */
  private async queryEngine<T>(
    read: (wasm: WasmInstanceWrapper) => T,
  ): Promise<T> {
    const wasm = this.requireWasm();
    try {
      return read(wasm);
    } catch (err) {
      if (!(err instanceof WebAssembly.RuntimeError)) throw err;
      await this.enqueueWrite(async () => {
        // Concurrent reads may all trap on the same instance; rebuild once.
        if (this.wasm === wasm) await this.rebuildEngine(err);
      });
      return read(this.requireWasm());
    }
  }

  async hydrateLocators(locators: DocLocator[]): Promise<ObjectValue[]> {
    this.assertOpen();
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
      const cached = this.lru.get(page);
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
      const fetched = await this.store.getPageHeads(batch);
      for (const page of batch) {
        const byKey = buildEntryLookup(page, fetched.get(page) ?? []);
        if (
          positions
            .get(page)!
            .every((i) => lookupEntry(page, byKey, locators[i]))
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
      const genBefore = this.currentGeneration;
      const fetched = await this.store.getPages(batch);
      for (const page of batch) {
        const entries = fetched.get(page);
        if (!entries) continue;
        // A write during the read may have cached a newer payload; this
        // stale one still answers this call but doesn't replace it.
        fill(
          page,
          !this.closed && this.currentGeneration === genBefore
            ? this.lru.set(page, entries, true).byKey
            : buildEntryLookup(page, entries),
        );
      }
    }
    return hydrated.filter((obj) => obj !== undefined);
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
      this.epoch = (await this.store.getHead()).epoch;
      this.currentGeneration = 0;
      this.lineage = undefined;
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

  catchUp(): Promise<void> {
    return this.enqueueWrite(async () => {
      if (this.closed || !this.wasm || this.failure) return;
      const head = await this.store.getHead();
      if (head.epoch !== this.epoch || head.gen !== this.currentGeneration) {
        await this.catchUpWithStore(head);
      }
    });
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
