import { hashSHA256 } from "@silverbulletmd/silverbullet/lib/crypto";
import { describe, expect, test, vi } from "vitest";
import { MemoryKvPrimitives } from "../data/memory_kv_primitives.ts";
import { DataStoreSpacePrimitives } from "../spaces/datastore_space_primitives.ts";
import type { HttpSpacePrimitives } from "../spaces/http_space_primitives.ts";
import { SpaceSync, SyncSnapshot } from "../spaces/sync.ts";
import { SyncEngine } from "./sync_engine.ts";

const encode = (s: string) => new TextEncoder().encode(s);

function setup() {
  const kv = new MemoryKvPrimitives();
  const local = new DataStoreSpacePrimitives(new MemoryKvPrimitives());
  const remote = new DataStoreSpacePrimitives(new MemoryKvPrimitives());
  // The engine only uses the SpacePrimitives surface of its remote
  const engine = new SyncEngine(
    kv,
    local,
    remote as unknown as HttpSpacePrimitives,
  );
  return { engine, kv, local, remote };
}

function waitForEvent(
  engine: SyncEngine,
  pred: (path: string, ops: number) => boolean,
  timeoutMs = 5000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("timed out waiting for fileSyncComplete")),
      timeoutMs,
    );
    engine.on({
      fileSyncComplete: (path, ops) => {
        if (pred(path, ops)) {
          clearTimeout(timer);
          resolve();
        }
      },
    });
  });
}

describe("SyncEngine dirty queue", () => {
  test("requestFileSync syncs a locally written file", async () => {
    const { engine, local, remote } = setup();
    await local.writeFile("note.md", encode("hello"));
    await engine.start();
    const done = waitForEvent(engine, (p, ops) => p === "note.md" && ops >= 0);
    engine.requestFileSync("note.md", { type: "local" });
    await done;
    const { data } = await remote.readFile("note.md");
    expect(new TextDecoder().decode(data)).toBe("hello");
    engine.stop();
  });

  test("requestFileSync pushes a local deletion", async () => {
    const { engine, local, remote } = setup();
    await local.writeFile("note.md", encode("hello"));
    await engine.start();
    // Start's own full sync may get there first, leaving nothing to do here
    const pushed = waitForEvent(
      engine,
      (p, ops) => p === "note.md" && ops >= 0,
    );
    engine.requestFileSync("note.md", { type: "local" });
    await pushed;
    await remote.getFileMeta("note.md");

    await local.deleteFile("note.md");
    const deleted = waitForEvent(
      engine,
      (p, ops) => p === "note.md" && ops > 0,
    );
    engine.requestFileSync("note.md", { type: "local" });
    await deleted;
    await expect(remote.getFileMeta("note.md")).rejects.toThrow();
    engine.stop();
  });

  test("local echo is suppressed but still resolves waiters", async () => {
    const { engine, local } = setup();
    await engine.start();
    const meta = await local.writeFile("note.md", encode("hello"));
    // Fake a snapshot that already recorded this exact local write
    engine.snapshot.files.set("note.md", [meta.lastModified, 12345]);
    engine.snapshot.remoteHashes.set(
      "note.md",
      await hashSHA256(encode("hello")),
    );
    const done = waitForEvent(engine, (p, ops) => p === "note.md" && ops === 0);
    engine.requestFileSync("note.md", { type: "local" });
    await done; // suppressed -> fileSyncComplete(path, 0)
    engine.stop();
  });

  // The same setup with different bytes behind the same timestamp: an echo is
  // decided by content, so this one is real work (finding #4).
  test("a same-millisecond local write is not mistaken for an echo", async () => {
    const { engine, local, remote } = setup();
    await engine.start();
    const meta = await local.writeFile("note.md", encode("edited"));
    engine.snapshot.files.set("note.md", [meta.lastModified, 12345]);
    engine.snapshot.remoteHashes.set(
      "note.md",
      await hashSHA256(encode("synced")),
    );
    await remote.writeFile("note.md", encode("synced"), {
      ...meta,
      name: "note.md",
      lastModified: 12345,
    });

    const done = waitForEvent(engine, (p, ops) => p === "note.md" && ops > 0);
    engine.requestFileSync("note.md", { type: "local" });
    await done;
    expect(
      new TextDecoder().decode((await remote.readFile("note.md")).data),
    ).toBe("edited");
    engine.stop();
  });

  test("remote echo is suppressed without any remote access", async () => {
    const { engine } = setup();
    await engine.start();
    engine.snapshot.files.set("note.md", [100, 200]);
    const done = waitForEvent(engine, (p, ops) => p === "note.md" && ops === 0);
    engine.requestFileSync("note.md", { type: "remote", lastModified: 200 });
    await done;
    engine.stop();
  });

  test("realtime health TTL", () => {
    const { engine } = setup();
    expect(engine.isRealtimeHealthy()).toBe(false);
    engine.notifyRealtimeStatus(true);
    expect(engine.isRealtimeHealthy()).toBe(true);
    engine.notifyRealtimeStatus(false);
    expect(engine.isRealtimeHealthy()).toBe(false);
  });

  test("realtime health decays when the heartbeat stops", () => {
    vi.useFakeTimers();
    try {
      const { engine } = setup();
      engine.notifyRealtimeStatus(true);

      // Refreshed well inside the TTL: a live stream keeps reporting.
      vi.advanceTimersByTime(30_000);
      expect(engine.isRealtimeHealthy()).toBe(true);
      engine.notifyRealtimeStatus(true);

      // Then the reports stop -- a half-open connection delivers nothing, so
      // nothing refreshes this and it must expire on its own.
      vi.advanceTimersByTime(44_000);
      expect(engine.isRealtimeHealthy()).toBe(true);
      vi.advanceTimersByTime(2_000);
      expect(engine.isRealtimeHealthy()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test("requestSpaceSync triggers a full cycle", async () => {
    const { engine, local, remote } = setup();
    await engine.start();
    await local.writeFile("a.md", encode("a"));
    const done = new Promise<void>((resolve) => {
      engine.on({
        spaceSyncComplete: (ops) => {
          if (ops > 0) resolve();
        },
      });
    });
    engine.requestSpaceSync();
    await done;
    const { data } = await remote.readFile("a.md");
    expect(new TextDecoder().decode(data)).toBe("a");
    engine.stop();
  });
});

describe("SyncEngine read-only folders", () => {
  test("a restarted engine reports the last known read-only folders before its first full sync", async () => {
    const { engine, kv, local, remote } = setup();
    const snapshot = new SyncSnapshot();
    snapshot.readOnlyFolders = ["Shared"];
    await engine.saveSnapshot(snapshot);

    // Offline: the first full sync never lists the server
    vi.spyOn(remote, "fetchListing").mockReturnValue(new Promise(() => {}));
    vi.spyOn(remote, "fetchFileList").mockReturnValue(new Promise(() => {}));
    const restarted = new SyncEngine(
      kv,
      local,
      remote as unknown as HttpSpacePrimitives,
    );
    await restarted.start();
    expect(restarted.readOnlyFolders).toEqual(["Shared"]);
    restarted.stop();
  });
});

describe("SyncEngine bundled library conflicts", () => {
  test.each(["Library/Std.md", "Library/Std/Config.md"])(
    "%s converges to the read-only server version without recreating conflict copies",
    async (path) => {
      const { engine, local, remote } = setup();
      const snapshot = new SyncSnapshot();
      const sync = new SpaceSync(local, remote, {
        conflictResolver: engine.stdLibAwareConflictResolver.bind(engine),
        isSyncCandidate: () => true,
        commitSnapshot: async () => {},
      });
      await local.writeFile(path, encode("old bundled page"));
      const meta = await remote.writeFile(path, encode("new bundled page"));
      await remote.writeFile(path, encode("new bundled page"), {
        ...meta,
        perm: "ro",
      });
      const copy = `${path.slice(0, -3)}.conflicted-${(await hashSHA256(encode("new bundled page"))).slice(0, 8)}.md`;
      const localCopy = await local.writeFile(copy, encode("new bundled page"));
      const remoteCopy = await remote.writeFile(
        copy,
        encode("new bundled page"),
      );
      snapshot.files.set(copy, [
        localCopy.lastModified,
        remoteCopy.lastModified,
      ]);
      const write = remote.writeFile.bind(remote);
      const writes = vi
        .spyOn(remote, "writeFile")
        .mockImplementation(async (name, data, suggestedMeta) => {
          if (name === path) throw new Error("Cannot write file: read-only");
          return write(name, data, suggestedMeta);
        });

      await local.deleteFile(copy);
      await sync.syncSingleFile(copy, snapshot);
      await expect(sync.syncSingleFile(path, snapshot)).resolves.toBe(1);
      expect((await local.readFile(path)).data).toEqual(
        encode("new bundled page"),
      );
      expect((await local.getFileMeta(path)).perm).toBe("ro");
      expect(writes).not.toHaveBeenCalled();
      expect(await sync.syncFiles(snapshot)).toBe(0);
      expect((await local.fetchFileList()).map((file) => file.name)).toEqual([
        path,
      ]);
      expect((await remote.fetchFileList()).map((file) => file.name)).toEqual([
        path,
      ]);
    },
  );

  test.each([
    "Library/Repository/Std.md",
    "Library/StdCustom.md",
    "Library/Std.conflicted-example.md",
  ])(
    "%s preserves editable local content and does not resurrect a deleted conflict copy",
    async (path) => {
      const { engine, local, remote } = setup();
      const snapshot = new SyncSnapshot();
      const sync = new SpaceSync(local, remote, {
        conflictResolver: engine.stdLibAwareConflictResolver.bind(engine),
        isSyncCandidate: () => true,
        commitSnapshot: async () => {},
      });
      await local.writeFile(path, encode("local configuration"));
      await remote.writeFile(path, encode("remote configuration"));
      await sync.syncSingleFile(path, snapshot);
      expect((await remote.readFile(path)).data).toEqual(
        encode("local configuration"),
      );
      const copy = (await local.fetchFileList()).find(
        (file) => file.name !== path,
      )!;
      expect((await local.readFile(copy.name)).data).toEqual(
        encode("remote configuration"),
      );
      await local.deleteFile(copy.name);
      await sync.syncSingleFile(copy.name, snapshot);
      expect(await sync.syncFiles(snapshot)).toBe(0);
      expect((await remote.fetchFileList()).map((file) => file.name)).toEqual([
        path,
      ]);
    },
  );
});

test("local copies of remotely deleted files outlive the saved snapshot entry", async () => {
  const { engine, kv, local, remote } = setup();
  await remote.writeFile("note.md", encode("hello"));
  const synced = waitForEvent(engine, (p) => p === "note.md");
  await engine.start();
  engine.requestFileSync("note.md", { type: "any" });
  await synced;
  await local.getFileMeta("note.md");

  const recordedAtDelete: boolean[] = [];
  const deleteFile = local.deleteFile.bind(local);
  local.deleteFile = async (path) => {
    const [stored] = await kv.batchGet([["$sync", "snapshot"]]);
    recordedAtDelete.push(SyncSnapshot.fromJSON(stored).files.has(path));
    await deleteFile(path);
  };
  await remote.deleteFile("note.md");
  const deleted = waitForEvent(engine, (p, ops) => p === "note.md" && ops > 0);
  engine.requestFileSync("note.md", { type: "any" });
  await deleted;

  expect(recordedAtDelete).toEqual([false]);
  engine.stop();
});
