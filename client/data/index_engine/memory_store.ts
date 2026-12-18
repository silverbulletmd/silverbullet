import {
  type ColdBootData,
  type CompactionGuard,
  checkCompactionGuard,
  checkHead,
  INDEX_STORE_FORMAT_VERSION,
  type IndexStore,
  type IndexStoreMeta,
  newStoreId,
  type SnapshotInfo,
  type StoreHead,
  type WalEntry,
  type WalRecord,
  withSnapshotInfo,
} from "./index_store.ts";
import { pageHeadEntries, resolveNextPageEntries } from "./page_entries.ts";
import type { IndexEntry } from "./query_plan.ts";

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
    record: WalRecord,
    walGen: number,
    epoch?: string,
  ): Promise<IndexEntry[] | undefined> {
    checkHead(this.head, walGen, epoch);
    const page = record.page;
    const resolved = await resolveNextPageEntries(
      record,
      async () => this.pages.get(page) ?? [],
    );
    const nextEntries = resolved ? structuredClone(resolved) : undefined;

    if (nextEntries !== undefined) {
      this.pages.set(page, nextEntries);
    } else {
      this.pages.delete(page);
    }
    this.wal.set(walGen, structuredClone(record));
    this.head = { gen: walGen, epoch: this.head.epoch };
    return nextEntries ? structuredClone(nextEntries) : undefined;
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
