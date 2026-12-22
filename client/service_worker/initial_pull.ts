import { randomUUID } from "@silverbulletmd/silverbullet/lib/crypto";
import type { FileMeta } from "@silverbulletmd/silverbullet/type/index";
import type { KV } from "@silverbulletmd/silverbullet/type/datastore";
import type { LocalKvPrimitives } from "../data/kv_primitives.ts";
import { baseEntry } from "../spaces/base_store.ts";
import {
  maxPullBytes,
  maxPullPaths,
  maxPullRequestBytes,
  pullBody,
  type PulledFile,
} from "../spaces/bulk_pull.ts";
import {
  fileEntries,
  folderEntry,
  parentFolders,
} from "../spaces/datastore_space_primitives.ts";
import type { PromiseQueue } from "@silverbulletmd/silverbullet/lib/async";
import type { DirtyQueue } from "./dirty_queue.ts";
import type { SyncEngine } from "./sync_engine.ts";
import {
  type InitialPullMarker,
  isMergeEligible,
  plugPriority,
  type SyncSnapshot,
} from "../spaces/sync.ts";

export const syncSnapshotKey = ["$sync", "snapshot"];
export const snapshotEntry = (snapshot: SyncSnapshot): KV => ({
  key: syncSnapshotKey,
  value: snapshot.toJSON(),
});
type Receipt = {
  path: string;
  time: number;
  revision: string;
  base: boolean;
};
/** One installed batch: its files and whether both sides listed folders. */
type BatchReceipt = { folders: boolean; entries: Receipt[] };
const prefix = (attempt: string) => ["$sync", "initial", attempt];

function* batches(files: FileMeta[]) {
  const encoder = new TextEncoder();
  const overhead = encoder.encode(pullBody([])).length;

  let paths: string[] = [];
  let payload = 0;
  let request = overhead;
  for (const { name, size } of files) {
    const bytes = encoder.encode(JSON.stringify(name)).length;
    if (
      size < 0 ||
      size > maxPullBytes ||
      overhead + bytes > maxPullRequestBytes
    )
      continue;
    if (
      paths.length === maxPullPaths ||
      payload + size > maxPullBytes ||
      request + bytes + 1 > maxPullRequestBytes
    ) {
      if (paths.length) yield paths;
      paths = [];
      payload = 0;
      request = overhead;
    }
    request += bytes + (paths.length ? 1 : 0);
    payload += size;
    paths.push(name);
  }
  if (paths.length) yield paths;
}

function apply(snapshot: SyncSnapshot, receipt: Receipt, folders: boolean) {
  const { path, time, revision, base } = receipt;
  snapshot.files.set(path, [time, time]);
  snapshot.remoteHashes.set(path, revision);
  if (base) snapshot.baseHashes.set(path, revision);
  else snapshot.baseHashes.delete(path);
  if (folders)
    for (const folder of parentFolders(path)) snapshot.folders.add(folder);
}

type Host = Pick<
  SyncEngine,
  "snapshot" | "owner" | "local" | "remote" | "isSyncCandidate" | "emit"
>;

function isReceipt(entry: any): entry is Receipt {
  return (
    typeof entry?.path === "string" &&
    !!entry.path &&
    Number.isSafeInteger(entry.time) &&
    typeof entry.revision === "string" &&
    /^[0-9a-f]{64}$/.test(entry.revision) &&
    typeof entry.base === "boolean"
  );
}

function isBatchReceipt(value: any): value is BatchReceipt {
  return (
    typeof value?.folders === "boolean" &&
    Array.isArray(value.entries) &&
    value.entries.length > 0 &&
    value.entries.every(isReceipt)
  );
}

/**
 * The first sync of an empty replica: downloads missing files in bulk, then
 * hands over to the ordinary comparison. While unfinished, the snapshot
 * carries an `InitialPullMarker` and each installed batch leaves a receipt
 * under `prefix(attempt)`, so a restart can resume without trusting files it
 * never finished installing.
 */
export class InitialPull {
  private keys: string[][] = [];
  private running = false;

  constructor(
    private engine: Host,
    private kv: LocalKvPrimitives,
    private dirty: DirtyQueue,
    private writes: PromiseQueue,
    private signal: AbortSignal,
  ) {}

  private get marker(): InitialPullMarker | undefined {
    return this.engine.snapshot.initialPull;
  }

  // Restore before the editor can persist a divergent base over a partial snapshot.
  async restore() {
    const marker = this.marker;
    if (marker === undefined) return;
    if (
      !this.engine.owner ||
      marker.version !== 1 ||
      marker.owner !== this.engine.owner ||
      typeof marker.attempt !== "string" ||
      !marker.attempt ||
      !["downloading", "reconciling"].includes(marker.phase)
    ) {
      throw new Error("Cannot resume initial sync for this space or account");
    }
    const rows: KV[] = [];
    for await (const row of this.kv.query({ prefix: prefix(marker.attempt) })) {
      this.keys.push(row.key);
      if (marker.phase === "downloading") rows.push(row);
    }
    if (!rows.length) return;
    const local = new Set(
      (await this.engine.local.fetchFileList()).map((f) => f.name),
    );
    // Encrypted keys sort by ciphertext. The latest receipt for a path wins.
    rows.sort((a, b) => Number(a.key[3]) - Number(b.key[3]));
    for (const [index, { key, value }] of rows.entries()) {
      if (Number(key[3]) !== index || !isBatchReceipt(value))
        throw new Error("Invalid initial sync receipt");
      // Missing bytes on restart cannot authorize a remote deletion.
      for (const entry of value.entries)
        if (local.has(entry.path))
          apply(this.engine.snapshot, entry, value.folders);
    }
  }

  abandon() {
    if (this.marker) this.marker.phase = "reconciling";
  }

  // Logout can request a full sync independently of the worker loop.
  async run(compare: () => Promise<number>): Promise<number> {
    if (this.running) return -1;
    this.running = true;
    try {
      const count =
        this.marker?.phase === "reconciling" ? 0 : await this.download();
      this.signal.throwIfAborted();
      if (this.marker) await this.writes.runInQueue(() => this.foldReceipts());
      this.signal.throwIfAborted();
      const compared = await compare();
      return compared === -1 ? -1 : count + compared;
    } finally {
      this.running = false;
    }
  }

  private async foldReceipts() {
    this.signal.throwIfAborted();
    this.abandon();
    await this.kv.batchSet([snapshotEntry(this.engine.snapshot)]);
    if (this.keys.length) await this.kv.batchDelete(this.keys);
    this.keys = [];
  }

  private async begin() {
    // An editor can declare a divergent base while discovery is in flight.
    // Its snapshot already owns the key, so use normal reconciliation.
    const { snapshot, owner } = this.engine;
    if (snapshot.baseHashes.size || !owner) return;
    const marker: InitialPullMarker = {
      version: 1,
      attempt: randomUUID(),
      phase: "downloading",
      owner,
    };
    // Another writer may have established a baseline since the empty-store
    // check. Claim the snapshot key without replacing that baseline.
    snapshot.initialPull = marker;
    try {
      await this.kv.batchInsert([snapshotEntry(snapshot)], [], () =>
        this.signal.throwIfAborted(),
      );
    } catch (e) {
      snapshot.initialPull = undefined;
      throw e;
    }
  }

  private eligible(path: string) {
    const { snapshot } = this.engine;
    return (
      !snapshot.files.has(path) &&
      !snapshot.baseHashes.has(path) &&
      !this.dirty.hasLocalChange(path) &&
      this.engine.isSyncCandidate(path)
    );
  }

  private async download() {
    if (typeof ReadableStream === "undefined") return 0;
    const { remote, local, snapshot } = this.engine;
    const primary = await local.fetchListing();
    if (!this.marker && (primary.files.length || primary.folders?.length))
      return 0;
    const secondary = await remote.fetchPullListing();
    if (!secondary) return 0;
    const present = new Set(primary.files.map((f) => f.name));
    const files = secondary.files
      .filter((f) => !present.has(f.name) && this.eligible(f.name))
      .sort((a, b) => plugPriority(a.name, b.name));
    let done = 0;
    for (const paths of batches(files)) {
      this.signal.throwIfAborted();
      if (!this.marker) await this.writes.runInQueue(() => this.begin());
      if (this.marker?.phase !== "downloading") break;
      const result = await remote.pullFiles(paths, this.signal);
      this.signal.throwIfAborted();
      if (!result || this.marker.phase !== "downloading") break;
      const installed = await this.installBatch(
        result,
        !!primary.folders && !!secondary.folders,
      );
      this.signal.throwIfAborted();
      for (const { meta } of installed)
        void this.engine.emit("fileSynced", meta.name);
      done += installed.length;
      void this.engine.emit(
        "syncProgress",
        { filesProcessed: done, totalFiles: files.length },
        snapshot,
      );
    }
    return done;
  }

  private async installBatch(
    files: PulledFile[],
    folders: boolean,
  ): Promise<PulledFile[]> {
    // A racing local save aborts the whole batch. Retry only still-missing
    // paths once and leave further collisions to the ordinary comparison.
    const pending = files.filter((f) => this.eligible(f.meta.name));
    if (await this.tryInstall(pending, folders)) return pending;
    const present = new Set(
      (await this.engine.local.fetchFileList()).map((f) => f.name),
    );
    const retry = pending.filter(
      (f) => !present.has(f.meta.name) && this.eligible(f.meta.name),
    );
    return (await this.tryInstall(retry, folders)) ? retry : [];
  }

  /** False when a racing writer already created one of the files. */
  private async tryInstall(files: PulledFile[], folders: boolean) {
    if (!files.length) return true;
    try {
      await this.writes.runInQueue(() => this.install(files, folders));
      return true;
    } catch (e) {
      if (e instanceof DOMException && e.name === "ConstraintError")
        return false;
      throw e;
    }
  }

  private async install(files: PulledFile[], folders: boolean) {
    const inserts: KV[] = [];
    const shared: KV[] = [];
    const entries: Receipt[] = [];
    const parents = new Set<string>();
    for (const { meta, data, revision } of files) {
      const path = meta.name;
      const base = isMergeEligible(path, data.length);
      inserts.push(...fileEntries(meta, data));
      if (base) shared.push(baseEntry(revision, data));
      for (const folder of parentFolders(path)) parents.add(folder);
      entries.push({ path, revision, time: meta.lastModified, base });
    }
    for (const folder of parents) shared.push(folderEntry(folder));
    const key = [
      ...prefix(this.marker!.attempt),
      String(this.keys.length).padStart(10, "0"),
    ];
    const receipt: BatchReceipt = { folders, entries };
    inserts.push({ key, value: receipt });
    await this.kv.batchInsert(inserts, shared, () => {
      this.signal.throwIfAborted();
      if (
        this.marker?.phase !== "downloading" ||
        entries.some(({ path }) => this.dirty.hasLocalChange(path))
      )
        throw new DOMException("Initial sync changed", "AbortError");
    });
    this.keys.push(key);
    for (const entry of entries) apply(this.engine.snapshot, entry, folders);
  }
}
