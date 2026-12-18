import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import {
  INDEX_STORE_FORMAT_VERSION,
  type IndexStore,
  type IndexStoreMeta,
  IndexWriteConflictError,
  SnapshotConflictError,
  SnapshotCorruptError,
  type StoreHead,
  type WalEntry,
  type WalRecord,
} from "./index_store.ts";
import {
  defaultLruMaxBytes,
  estimateValueBytes,
  PayloadLruCache,
} from "./payload_cache.ts";
import { hydrateLocators } from "./payload_hydrate.ts";
import {
  DESIRED_INDEX_VERSION,
  type DocLocator,
  type IndexChangeEvent,
  type IndexEntry,
  type IndexTransport,
  type MutationResult,
  type QueryPlan,
  type QueryResponse,
} from "./query_plan.ts";
import {
  type BroadcastChannelLike,
  handleBroadcastMessage,
  type IndexBroadcastMessage,
  reloadSnapshotFromStore,
  type StoreSyncHost,
  syncFromStore,
} from "./store_sync.ts";
import {
  createInstanceId,
  getDefaultCompiledModule,
  WasmInputError,
  type WasmInstanceWrapper,
  wrapWasmInstance,
} from "./wasm_module.ts";

import {
  type CompactionResult,
  DEFAULT_IDLE_COMPACTION_DELAY_MS,
  DEFAULT_WAL_COMPACTION_BYTES,
  DEFAULT_WAL_COMPACTION_THRESHOLD,
  type IndexStats,
  type LocalWasmTransportOptions,
  MAX_COMPACTION_ATTEMPTS,
  MAX_WRITE_ATTEMPTS,
} from "./wasm_transport_config.ts";

export class LocalWasmTransport implements IndexTransport {
  readonly pushdown = true;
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

  /**
   * Generation bookkeeping shared with the cross-tab sync (`StoreSyncHost`).
   * `epoch` is the store epoch this engine's state belongs to (see `StoreHead`).
   */
  private readonly sync = {
    epoch: "",
    generation: 0,
    walPendingCount: 0,
    walPendingBytes: 0,
  };
  private readonly syncHost: StoreSyncHost;
  /** Layout id of the persisted sections this engine loaded or last wrote. */
  private lineage?: string;
  /** Set once the engine trapped and could not be rebuilt from the store. */
  private failure?: unknown;
  private persistedSectionCount = 0;
  private lastSnapshotGen = 0;
  /**
   * A save clears the engine's dirty flags before the store write, so after
   * a failed write the store misses those sections: rewrite them all.
   */
  private fullSaveNeeded = false;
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
    this.syncHost = {
      store,
      lru: this.lru,
      state: this.sync,
      isClosed: () => this.closed,
      applyWalEntry: (entry) => this.applyWalEntry(entry),
      emitChanged: (event) => this.emitChanged(event),
      rebuildEngine: (cause) => this.rebuildEngine(cause),
      recoverFromCorruptSnapshot: () => this.recoverFromCorruptSnapshot(),
      loadFromColdBootData: (cold) => this.loadFromColdBootData(cold),
    };
  }

  // `cacheBytes` to `wasmMemoryBytes` are for tests and the bench, which use
  // this concrete class; they are not part of `IndexTransport`.
  cacheBytes(): number {
    return this.lru.bytes();
  }

  cacheEntryCount(): number {
    return this.lru.size();
  }

  generation(): number {
    return this.sync.generation;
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
        await handleBroadcastMessage(this.syncHost, msg);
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
    this.sync.generation = 0;
    this.sync.epoch = cold.head.epoch;
    this.lineage = undefined;
    this.fullSaveNeeded = false;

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
        wasm.loadSnapshot(cold.sections);
        this.sync.generation = this.readWasmGeneration();
        const snapshotGen = cold.meta?.snapshotGen ?? 0;
        if (this.sync.generation !== snapshotGen) {
          throw new SnapshotCorruptError(
            `Snapshot sections are at generation ${this.sync.generation}, metadata says ${snapshotGen}`,
          );
        }
      }

      const changedTags = new Set<string>();
      for (const entry of cold.walTail) {
        const res = this.applyWalEntry(entry);
        for (const t of res.changed_tags) changedTags.add(t);
      }
      if (this.sync.generation !== cold.head.gen) {
        throw new SnapshotCorruptError(
          `WAL ends at generation ${this.sync.generation}, store head is ${cold.head.gen}`,
        );
      }

      this.lineage = cold.sections.length > 0 ? cold.lineage : undefined;
      this.persistedSectionCount = cold.sections.length;
      this.lastSnapshotGen = cold.meta?.snapshotGen ?? 0;
      this.sync.walPendingCount = cold.walTail.length;
      this.sync.walPendingBytes = estimateValueBytes(cold.walTail);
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
    this.sync.generation = 0;
    this.lineage = undefined;
    this.persistedSectionCount = 0;
    this.lastSnapshotGen = 0;
    this.sync.walPendingCount = 0;
    this.sync.walPendingBytes = 0;
    await this.store.clearCorruptSnapshots(true);
    this.sync.epoch = (await this.store.getHead()).epoch;
  }

  /**
   * Applies a WAL entry that must be the very next generation. A gap means
   * this engine and the store disagree, which `loadFromColdBootData` and
   * `syncFromStore` turn into a clean reload.
   */
  private applyWalEntry(entry: WalEntry): MutationResult {
    if (entry.generation !== this.sync.generation + 1) {
      throw new SnapshotCorruptError(
        `WAL gap: expected generation ${this.sync.generation + 1}, found ${entry.generation}`,
      );
    }
    const res = this.applyWalRecordToWasm(entry.record);
    if (res.generation !== entry.generation) {
      throw new SnapshotCorruptError(
        `Engine generation ${res.generation} after applying WAL generation ${entry.generation}`,
      );
    }
    this.sync.generation = res.generation;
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
      const firstGen = this.sync.generation + 1;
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
    if (head.epoch !== this.sync.epoch || head.gen < this.sync.generation) {
      // The store was wiped (or reset) behind this engine's back.
      await reloadSnapshotFromStore(this.syncHost);
    } else {
      await syncFromStore(this.syncHost, head.gen);
    }
  }

  /**
   * Applies the record this tab just committed at `expected`. The engine was
   * at `expected - 1`, so its generations must line up; if not, rebuild from
   * the store, which already holds the record.
   */
  private async applyCommitted(
    record: WalRecord,
    expected: number,
  ): Promise<MutationResult> {
    let res: MutationResult;
    try {
      res = this.applyWalRecordToWasm(record);
    } catch (err) {
      if (!(err instanceof WebAssembly.RuntimeError)) throw err;
      await this.rebuildEngine(err);
      return { generation: this.sync.generation, changed_tags: [] };
    }
    if (res.generation !== expected) {
      console.error(
        `[index] Engine generation ${res.generation} after commit, expected ${expected}; reloading from store`,
      );
      await reloadSnapshotFromStore(this.syncHost);
      return { generation: this.sync.generation, changed_tags: [] };
    }
    this.sync.generation = res.generation;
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
        generation: this.sync.generation,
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
      this.sync.walPendingCount > 0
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

  upsertPageObjects(
    page: string,
    entries: IndexEntry[],
  ): Promise<MutationResult> {
    return this.mutate({ op: "upsert_page_objects", page, entries });
  }

  clearPage(page: string): Promise<MutationResult> {
    return this.mutate({ op: "clear_page", page });
  }

  deleteObject(
    page: string,
    tag: string,
    ref: string,
  ): Promise<MutationResult> {
    return this.mutate({ op: "delete_object", page, tag, ref });
  }

  /**
   * Commits `record` to the store, applies it to the engine, mirrors the
   * page's new payload into the LRU, then broadcasts and emits the change.
   */
  private mutate(record: WalRecord): Promise<MutationResult> {
    return this.enqueueWrite(async () => {
      this.assertOpen();
      const { firstGen, value: next } = await this.commitToStore((gen) =>
        this.store.writePageMutation(record, gen, this.sync.epoch),
      );
      const res = await this.applyCommitted(record, firstGen);
      if (next?.length) {
        this.lru.set(record.page, next);
      } else {
        this.lru.delete(record.page);
      }
      this.sync.walPendingCount += 1;
      this.sync.walPendingBytes += estimateValueBytes(record);
      this.maybeScheduleCompaction();
      this.postBroadcast({
        senderId: this.instanceId,
        kind: "mutation",
        epoch: this.sync.epoch,
        generation: res.generation,
        prevGeneration: firstGen - 1,
        record,
      });
      this.emitChanged({
        generation: res.generation,
        changedTags: res.changed_tags,
        remote: false,
      });
      return res;
    });
  }

  private maybeScheduleCompaction(): void {
    if (
      this.autoCompact &&
      this.store.isPersistent &&
      (this.sync.walPendingCount >= this.walCompactionThreshold ||
        this.sync.walPendingBytes >= this.walCompactionBytes)
    ) {
      this.scheduleCompaction();
    }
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
            await reloadSnapshotFromStore(this.syncHost, "ifMoved");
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
    // Without a known lineage the persisted sections (if any) are not this
    // engine's layout, so only a full rewrite is safe.
    const dirtySections = wasm.saveSnapshot(
      this.lineage === undefined || this.fullSaveNeeded,
    );
    const totalSections = wasm.exports.section_count() >>> 0;
    const sectionsWritten = dirtySections.map((s) => s.index);

    if (
      sectionsWritten.length === 0 &&
      this.sync.walPendingCount === 0 &&
      this.sync.generation === this.lastSnapshotGen
    ) {
      return this.notCompacted();
    }

    const snapshotGen = this.sync.generation;
    let lineage: string;
    try {
      lineage = await this.store.writeCompactedSnapshot(
        dirtySections,
        totalSections,
        snapshotGen,
        this.persistedSectionCount,
        {
          epoch: this.sync.epoch,
          expected: this.lineage
            ? { lineage: this.lineage, gen: this.lastSnapshotGen }
            : undefined,
        },
      );
    } catch (err) {
      this.fullSaveNeeded = true;
      throw err;
    }
    this.fullSaveNeeded = false;

    this.lineage = lineage;
    this.persistedSectionCount = totalSections;
    this.lastSnapshotGen = snapshotGen;
    this.sync.walPendingCount = 0;
    this.sync.walPendingBytes = 0;
    this.postBroadcast({
      senderId: this.instanceId,
      kind: "compacted",
      epoch: this.sync.epoch,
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
      return this.sendWalRecordToWasm({ op: "clear_page", page: record.page });
    }
  }

  private sendWalRecordToWasm(record: WalRecord): MutationResult {
    const wasm = this.requireWasm();
    return wasm.callJson<MutationResult>(wasm.exports.apply, [record]);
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

  async execute(plan: QueryPlan): Promise<QueryResponse> {
    this.assertOpen();
    await this.writeQueue.catch(() => {});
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
    return hydrateLocators(
      this.store,
      this.lru,
      () => this.sync.generation,
      () => this.closed,
      locators,
    );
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
      this.sync.epoch = (await this.store.getHead()).epoch;
      this.sync.generation = 0;
      this.lineage = undefined;
      this.persistedSectionCount = 0;
      this.lastSnapshotGen = 0;
      this.sync.walPendingCount = 0;
      this.sync.walPendingBytes = 0;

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
      if (head.epoch !== this.sync.epoch || head.gen !== this.sync.generation) {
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
