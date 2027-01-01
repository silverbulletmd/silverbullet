import { sleep } from "@silverbulletmd/silverbullet/lib/async";
import type { FileMeta } from "@silverbulletmd/silverbullet/type/index";
import type { DataStore } from "../data/datastore.ts";
import type { EventHook } from "../plugos/hooks/event.ts";
import type {
  ReconcileRequest,
  ReconcileResponse,
} from "./http_space_primitives.ts";
import type { SpaceListing, SpacePrimitives } from "./space_primitives.ts";

export type ChangedFile = {
  name: string;
  isNew: boolean;
};

/**
 * Events exposed:
 * - file:changedBatch (ChangedFile[]): one aggregate event for multiple events
 * - file:changed (string, oldHash, newHash, ownWrite): dispatched from inside
 *   writeFile, before it returns, so ownWrite is a listener's only way to tell
 *   our own write from someone else's.
 * - file:deleted (string, "local" when this client deleted it)
 * - file:listed (FileMeta[])
 * - file:permissionChanged (string, perm): a listing found a file's
 *   permission changed (the file is also reindexed)
 * - file:initial: triggered in case of an initially empty snapshot, after the first set of events has gone out
 * - page:saved (string, FileMeta, created: boolean)
 * - page:deleted (string)
 * - folder:changed (string): a folder was created or deleted through here
 */
export class EventedSpacePrimitives implements SpacePrimitives {
  // Various operations may be going on at the same time, and we don't want to trigger events unnecessarily.
  // Therefore, we use this counter to track how many operations are in flight, and if so, we skip event triggering.
  private operationCount = 0;

  // When a fetchFileList is requested while operations are in flight, we defer it
  // so that synced changes are not missed.
  private deferredFetchFileList = false;

  // Concurrent fetchFileList calls share one underlying listing (single-flight);
  // during boot several subsystems request the list at nearly the same time.
  private inFlightFileList?: Promise<FileMeta[]>;

  private enabled = false;

  private spaceSnapshot: Record<string, number> = {};
  // Each listed file's permission, as last listed, kept with the snapshot: a
  // change (the user's role in the space, or in a space it mounts from)
  // leaves lastModified alone, and may happen while no tab is open
  private perms: Record<string, FileMeta["perm"]> = {};
  private snapshotChanged = false;

  constructor(
    private wrapped: SpacePrimitives,
    private eventHook: EventHook,
    private ds: DataStore,
    private snapshotKey = ["$spaceSnapshot"],
  ) {}

  async enable() {
    console.debug("Loading snapshot and enabling events");
    this.spaceSnapshot = (await this.ds.get(this.snapshotKey)) || {};
    this.perms = (await this.ds.get(this.permsKey())) || {};
    this.snapshotChanged = false;
    this.enabled = true;
  }

  public isSnapshotEmpty() {
    return Object.keys(this.spaceSnapshot).length === 0;
  }

  public getSnapshot() {
    return this.spaceSnapshot;
  }

  private updateInSnapshot(key: string, value: number) {
    const oldValue = this.spaceSnapshot[key];
    this.spaceSnapshot[key] = value;
    this.snapshotChanged = this.snapshotChanged || oldValue !== value;
  }

  private deleteFromSnapshot(key: string) {
    delete this.spaceSnapshot[key];
    this.snapshotChanged = true;
  }

  private permsKey(): string[] {
    return [...this.snapshotKey, "perms"];
  }

  private async saveSnapshot() {
    if (this.enabled && this.snapshotChanged) {
      await this.ds.set(this.snapshotKey, this.spaceSnapshot);
      await this.ds.set(this.permsKey(), this.perms);
      this.snapshotChanged = false;
    }
  }

  /**
   * Called when an operation completes. If a fetchFileList was deferred
   * because operations were in flight, trigger it now.
   */
  private checkDeferredFetchFileList() {
    if (this.deferredFetchFileList && this.operationCount === 0) {
      this.deferredFetchFileList = false;
      // Schedule on next tick to avoid reentrancy
      // Nobody awaits this listing, so a failure (e.g. while offline) must not
      // surface as an unhandled rejection; the next listing retries anyway.
      setTimeout(() => {
        this.fetchFileList().catch((e) => {
          console.warn("Deferred file listing failed:", e.message);
        });
      });
    }
  }

  /**
   * An overlapping read or probe skips event triggering, so a change it saw
   * would otherwise wait for the next periodic listing (a minute while the
   * realtime stream is healthy); a deferred listing picks it up once idle.
   */
  private deferIfChanged(path: string, lastModified: number) {
    if (this.spaceSnapshot[path] !== lastModified) {
      this.deferredFetchFileList = true;
    }
  }

  dispatchEvent(name: string, ...args: any[]): Promise<any[]> {
    if (!this.enabled) {
      return Promise.resolve([]);
    }
    return this.eventHook.dispatchEvent(name, ...args);
  }

  fetchFileList(): Promise<FileMeta[]> {
    if (this.inFlightFileList) {
      return this.inFlightFileList;
    }
    if (this.operationCount > 0) {
      // Some other operation (read, write, list, meta) is already going on
      // this will likely trigger events, so let's not worry about any of that and avoid race condition and inconsistent data.
      // We mark a deferred flag so the next operation completion will trigger a fetchFileList.
      console.debug(
        "deferredFetchFileList: skipping event triggering for fetchFileList.",
      );
      this.deferredFetchFileList = true;
      return this.wrapped.fetchFileList();
    }
    const listing = this.enabled
      ? this.fetchFileListAndDispatch()
      : this.wrapped.fetchFileList();
    this.inFlightFileList = listing;
    return listing.finally(() => {
      this.inFlightFileList = undefined;
    });
  }

  private async fetchFileListAndDispatch(): Promise<FileMeta[]> {
    this.operationCount++;
    try {
      const newFileList = await this.wrapped.fetchFileList();

      const deletedFiles = new Set<string>(Object.keys(this.spaceSnapshot));
      const changedFiles: ChangedFile[] = [];
      const changeEvents: Promise<unknown>[] = [];
      for (const meta of newFileList) {
        const oldHash = this.spaceSnapshot[meta.name];
        const newHash = meta.lastModified;
        this.updateInSnapshot(meta.name, newHash);
        const oldPerm = this.perms[meta.name];
        if (oldPerm !== meta.perm) {
          this.perms[meta.name] = meta.perm;
          this.snapshotChanged = true;
        }
        const permChanged = oldPerm !== undefined && oldPerm !== meta.perm;
        if (permChanged) {
          changeEvents.push(
            this.dispatchEvent("file:permissionChanged", meta.name, meta.perm),
          );
        }

        if (oldHash === undefined || oldHash !== newHash) {
          // Dispatched together rather than one by one: on a first listing
          // every file is new, and awaiting each event's plug round trip in
          // turn held up indexing by seconds.
          changeEvents.push(
            this.dispatchEvent("file:changed", meta.name, oldHash, newHash),
          );
          changedFiles.push({ name: meta.name, isNew: oldHash === undefined });
        } else if (permChanged) {
          // Reindexed for its new permission (the lock in the page tree)
          changedFiles.push({ name: meta.name, isNew: false });
        }
        deletedFiles.delete(meta.name);
      }
      if (changedFiles.length > 0) {
        console.debug(
          "Detected",
          changedFiles.length,
          "file change(s) during listing",
        );
      }
      await Promise.all(changeEvents);

      for (const deletedFile of deletedFiles) {
        this.deleteFromSnapshot(deletedFile);
        delete this.perms[deletedFile];
        await this.dispatchEvent("file:deleted", deletedFile);

        if (deletedFile.endsWith(".md")) {
          const pageName = deletedFile.substring(0, deletedFile.length - 3);
          await this.dispatchEvent("page:deleted", pageName);
        }
      }

      // Awaited before file:listed: the initial-index completion check
      // listens for file:listed and checks whether the index queue has
      // drained, so a listener enqueueing index work from this batch must
      // have committed by then.
      if (changedFiles.length > 0) {
        await this.dispatchEvent("file:changedBatch", changedFiles);
      }

      await this.dispatchEvent("file:listed", newFileList);
      return newFileList;
    } finally {
      await this.saveSnapshot();
      this.operationCount--;
    }
  }

  /**
   * Like fetchFileList(), but waits for any in-flight space operations to
   * settle first so that the snapshot-comparison path is always taken (never
   * the deferred early-return path). Use this when you need to guarantee that
   * file:changed events are dispatched for every on-disk change — for example
   * during a controlled "reboot to ready" sequence where another fetchFileList
   * may be in progress (e.g. the one kicked off at the end of
   * updatePageListCache()).
   */
  async fetchFileListWhenIdle(): Promise<FileMeta[]> {
    while (this.operationCount > 0) {
      await sleep(10);
    }
    return this.fetchFileList();
  }

  async readFile(path: string): Promise<{ data: Uint8Array; meta: FileMeta }> {
    if (!this.enabled) {
      return this.wrapped.readFile(path);
    }
    this.operationCount++;
    try {
      const data = await this.wrapped.readFile(path);
      if (this.operationCount === 1) {
        await this.triggerEventsAndCache(path, data.meta.lastModified);
      } else {
        this.deferIfChanged(path, data.meta.lastModified);
      }
      return data;
    } finally {
      this.operationCount--;
      this.checkDeferredFetchFileList();
    }
  }

  async writeFile(
    path: string,
    data: Uint8Array,
    meta?: FileMeta,
  ): Promise<FileMeta> {
    if (!this.enabled) {
      return this.wrapped.writeFile(path, data, meta);
    }

    this.operationCount++;
    // Whether this write brings the file into existence — a create or the
    // write half of a rename — as opposed to saving over an existing file.
    // Read before the write updates the snapshot.
    const created = this.spaceSnapshot[path] === undefined;
    try {
      const newMeta = await this.wrapped.writeFile(path, data, meta);
      if (this.operationCount === 1) {
        await this.triggerEventsAndCache(path, newMeta.lastModified, true);
      }
      if (path.endsWith(".md")) {
        const pageName = path.substring(0, path.length - 3);
        await this.dispatchEvent("page:saved", pageName, newMeta, created);
      }

      return newMeta;
    } finally {
      this.operationCount--;
      this.checkDeferredFetchFileList();
    }
  }

  async writeFileStream(
    path: string,
    data: Blob,
    meta?: FileMeta,
  ): Promise<FileMeta> {
    const write = () =>
      this.wrapped.writeFileStream
        ? this.wrapped.writeFileStream(path, data, meta)
        : data
            .arrayBuffer()
            .then((buf) =>
              this.wrapped.writeFile(path, new Uint8Array(buf), meta),
            );
    if (!this.enabled) {
      return write();
    }

    this.operationCount++;
    const created = this.spaceSnapshot[path] === undefined;
    try {
      const newMeta = await write();
      if (this.operationCount === 1) {
        await this.triggerEventsAndCache(path, newMeta.lastModified, true);
      }
      if (path.endsWith(".md")) {
        const pageName = path.substring(0, path.length - 3);
        await this.dispatchEvent("page:saved", pageName, newMeta, created);
      }

      return newMeta;
    } finally {
      this.operationCount--;
      this.checkDeferredFetchFileList();
    }
  }

  /**
   * A writeFile whose content the backend merges with what it holds (see
   * SpacePrimitives.reconcile), firing the same events as one. The revision
   * it reports is the merged one, so that is what lands in the snapshot.
   */
  async reconcile(
    path: string,
    req: ReconcileRequest,
  ): Promise<ReconcileResponse | null> {
    if (!this.wrapped.reconcile) {
      return null;
    }
    if (!this.enabled) {
      return this.wrapped.reconcile(path, req);
    }

    this.operationCount++;
    const created = this.spaceSnapshot[path] === undefined;
    try {
      const response = await this.wrapped.reconcile(path, req);
      if (!response || response.status === "retry") {
        return response;
      }
      const { lastModified, size } = response.revision;
      if (this.operationCount === 1) {
        await this.triggerEventsAndCache(path, lastModified, true);
      }
      if (path.endsWith(".md")) {
        const newMeta: FileMeta = {
          name: path,
          created: lastModified,
          lastModified,
          contentType: "text/markdown",
          size,
          perm: "rw",
        };
        const pageName = path.substring(0, path.length - 3);
        await this.dispatchEvent("page:saved", pageName, newMeta, created);
      }
      return response;
    } finally {
      this.operationCount--;
      this.checkDeferredFetchFileList();
    }
  }

  /**
   * @param name
   * @param newHash
   * @param ownWrite
   * @return whether something changed in the snapshot
   */
  async triggerEventsAndCache(name: string, newHash: number, ownWrite = false) {
    const oldHash = this.spaceSnapshot[name];
    if (oldHash !== newHash) {
      await this.dispatchEvent(
        "file:changed",
        name,
        oldHash,
        newHash,
        ownWrite,
      );
      await this.dispatchEvent("file:changedBatch", [
        { name, isNew: oldHash === undefined },
      ]);
    }
    this.updateInSnapshot(name, newHash);
    await this.saveSnapshot();
  }

  async getFileMeta(
    path: string,
    observing?: boolean,
    mode?: "cheap",
  ): Promise<FileMeta> {
    if (!this.enabled) {
      return this.wrapped.getFileMeta(path, observing, mode);
    }

    this.operationCount++;
    try {
      const newMeta = await this.wrapped.getFileMeta(path, observing, mode);
      if (this.operationCount === 1) {
        await this.triggerEventsAndCache(path, newMeta.lastModified);
      } else {
        this.deferIfChanged(path, newMeta.lastModified);
      }
      return newMeta;
    } finally {
      this.operationCount--;
      this.checkDeferredFetchFileList();
    }
  }

  fetchListing(): Promise<SpaceListing> {
    return this.wrapped.fetchListing();
  }

  async createFolder(path: string): Promise<void> {
    await this.wrapped.createFolder(path);
    await this.dispatchEvent("folder:changed", path);
  }

  async deleteFolder(
    path: string,
    opts?: { recursive?: boolean },
  ): Promise<void> {
    await this.wrapped.deleteFolder(path, opts);
    if (opts?.recursive) {
      // The listing's diff against the snapshot sends the deletion events
      // for every file that went with the folder
      await this.fetchFileList();
    }
    await this.dispatchEvent("folder:changed", path);
  }

  async deleteFile(path: string): Promise<void> {
    if (!this.enabled) {
      return this.wrapped.deleteFile(path);
    }

    this.operationCount++;
    try {
      if (path.endsWith(".md")) {
        const pageName = path.substring(0, path.length - 3);
        await this.dispatchEvent("page:deleted", pageName);
      }
      await this.wrapped.deleteFile(path);
      this.deleteFromSnapshot(path);
      // "local": this client deleted it, as opposed to a listing noticing
      // someone else did (which an editor with the file open must act on).
      await this.dispatchEvent("file:deleted", path, "local");
    } finally {
      await this.saveSnapshot();
      this.operationCount--;
      this.checkDeferredFetchFileList();
    }
  }
}
