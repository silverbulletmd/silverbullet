import "fake-indexeddb/auto";
import { hashSHA256 } from "@silverbulletmd/silverbullet/lib/crypto";
import { expect, test, vi } from "vitest";
import { IndexedDBKvPrimitives } from "../data/indexeddb_kv_primitives.ts";
import { MemoryKvPrimitives } from "../data/memory_kv_primitives.ts";
import { DataStoreSpacePrimitives } from "../spaces/datastore_space_primitives.ts";
import type { HttpSpacePrimitives } from "../spaces/http_space_primitives.ts";
import { SyncEngine } from "./sync_engine.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
async function setup(count = 2) {
  const kv = new IndexedDBKvPrimitives(crypto.randomUUID());
  await kv.init();
  const local = new DataStoreSpacePrimitives(kv);
  const remote = new DataStoreSpacePrimitives(new MemoryKvPrimitives());
  for (let i = 0; i < count; i++)
    await remote.writeFile("n/" + i + ".md", bytes("note"));
  const fetchPullListing = vi.fn(() => remote.fetchListing());
  const pullFiles = vi.fn<HttpSpacePrimitives["pullFiles"]>(async (paths) =>
    Promise.all(
      paths.map(async (path) => {
        const file = await remote.readFile(path);
        return {
          ...file,
          meta: { ...file.meta },
          revision: await hashSHA256(file.data),
        };
      }),
    ),
  );
  Object.assign(remote, { pullFiles, fetchPullListing });
  const start = async (owner = "reader") => {
    const engine = new SyncEngine(
      kv,
      local,
      remote as unknown as HttpSpacePrimitives,
      owner,
    );
    vi.spyOn(engine, "run").mockResolvedValue();
    await engine.start();
    return engine;
  };
  return { start, local, remote, pullFiles, fetchPullListing, kv };
}

test("restarts at missing files and never deletes files that were only requested", async () => {
  const { start, local, remote, pullFiles, kv } = await setup(513);
  const remove = vi.spyOn(remote, "deleteFile");
  const push = vi.spyOn(remote, "writeFile");
  const engine = await start();
  const synced = vi.fn();
  engine.on({ fileSynced: synced });
  const normal = pullFiles.getMockImplementation()!;
  pullFiles
    .mockImplementationOnce(normal)
    .mockRejectedValueOnce(new Error("offline"));
  await expect(engine.syncSpace()).rejects.toThrow("offline");
  expect(synced).toHaveBeenCalledTimes(512);
  expect(
    (await kv.batchGet([["$sync", "snapshot"]]))[0].initialPull?.phase,
  ).toBe("downloading");
  const first = pullFiles.mock.calls[0][0][0];
  await local.deleteFile(first);
  engine.stop();
  await expect(start("other")).rejects.toThrow("account");
  const resumed = await start();
  expect(resumed.snapshot.files.size).toBe(511);
  expect(await resumed.syncSpace()).toBe(2);
  expect(pullFiles.mock.calls[2][0]).toEqual([
    first,
    ...pullFiles.mock.calls[1][0],
  ]);
  expect(resumed.snapshot.files.size).toBe(513);
  expect(resumed.snapshot.folders.has("n")).toBe(true);
  expect(
    (await kv.batchGet([["$sync", "snapshot"]]))[0].initialPull,
  ).toBeUndefined();
  expect(await kv.countQuery({ prefix: ["$sync", "initial"] })).toBe(0);
  const hash = await hashSHA256(bytes("note"));
  expect((await kv.batchGet([["$sync", "base", hash]]))[0]).toEqual(
    bytes("note"),
  );
  expect(push).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  const warm = await start();
  await remote.writeFile("new.md", bytes("later"));
  await warm.syncSpace();
  expect(pullFiles).toHaveBeenCalledTimes(3);
  kv.close();
});

test("respects selection, prioritizes plugs and reconciles remote changes against actual installed revisions", async () => {
  const { start, local, remote, pullFiles } = await setup();
  await remote.writeFile("a.bin", bytes("doc"));
  await remote.writeFile("tool.plug.js", bytes("plug"));
  await remote.writeFile("ignore.md", bytes("ignored"));
  const engine = await start();
  engine.setSyncConfig({ syncDocuments: false, syncIgnore: "ignore.md" });
  const normal = pullFiles.getMockImplementation()!;
  pullFiles.mockImplementationOnce(async (paths, signal) => {
    const result = await normal(paths, signal);
    await remote.deleteFile("n/0.md");
    const old = await remote.getFileMeta("n/1.md");
    await remote.writeFile(old.name, bytes("changed"), {
      ...old,
      lastModified: old.lastModified + 10,
    });
    return result;
  });
  await engine.syncSpace();
  expect(pullFiles.mock.calls[0][0]).toEqual([
    "tool.plug.js",
    "n/0.md",
    "n/1.md",
  ]);
  expect((await local.readFile("n/1.md")).data).toEqual(bytes("changed"));
  await expect(local.readFile("n/0.md")).rejects.toThrow();
  expect(engine.snapshot.nonSyncedFiles.size).toBe(2);
});

test("a stopped worker cannot publish an in-flight batch", async () => {
  const { start, pullFiles, local } = await setup();
  const engine = await start();
  const normal = pullFiles.getMockImplementation()!;
  pullFiles.mockImplementationOnce(async (paths, signal) => {
    const result = await normal(paths, signal);
    engine.stop();
    return result;
  });
  await expect(engine.syncSpace()).rejects.toThrow();
  expect(await local.fetchFileList()).toEqual([]);
});

test("incompatible bulk responses fall back once and a failed comparison stays incomplete", async () => {
  const { start, pullFiles, remote, kv } = await setup();
  const engine = await start();
  pullFiles.mockImplementationOnce(async () => {
    vi.spyOn(remote, "fetchListing").mockRejectedValueOnce(
      new Error("offline"),
    );
    return null;
  });
  await expect(engine.syncSpace()).rejects.toThrow("offline");
  expect(
    (await kv.batchGet([["$sync", "snapshot"]]))[0].initialPull?.phase,
  ).toBe("reconciling");
  const resumed = await start();
  await resumed.syncSpace();
  expect(pullFiles).toHaveBeenCalledTimes(1);
  expect(resumed.snapshot.files.size).toBe(2);
});

test("when a local save wins the insert race only other paths get bulk baselines", async () => {
  const { start, local, pullFiles } = await setup();
  const engine = await start();
  const normal = pullFiles.getMockImplementation()!;
  pullFiles.mockImplementationOnce(async (paths, signal) => {
    const result = await normal(paths, signal);
    await local.writeFile("n/0.md", bytes("local"));
    return result;
  });
  const synced = vi.fn();
  engine.on({ fileSynced: synced });
  await engine.syncSpace();
  expect((await local.readFile("n/0.md")).data).toEqual(bytes("local"));
  expect(synced).toHaveBeenCalledWith("n/1.md");
  expect(synced).not.toHaveBeenCalledWith("n/0.md");
});

test("an existing empty snapshot keeps ordinary sync", async () => {
  const { start, pullFiles, fetchPullListing, kv } = await setup();
  await kv.batchSet([{ key: ["$sync", "snapshot"], value: { files: {} } }]);
  const engine = await start();
  await engine.syncSpace();
  expect(pullFiles).not.toHaveBeenCalled();
  expect(fetchPullListing).not.toHaveBeenCalled();
  expect(engine.snapshot.files.size).toBe(2);
});

test("bootstrap stays exclusive and start returns while the first batch is in flight", async () => {
  const { kv, local, remote, pullFiles } = await setup();
  const engine = new SyncEngine(
    kv,
    local,
    remote as unknown as HttpSpacePrimitives,
    "reader",
  );
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const done = Promise.withResolvers<number>();
  const normal = pullFiles.getMockImplementation()!;
  pullFiles.mockImplementationOnce(async (paths, signal) => {
    started.resolve();
    await release.promise;
    return normal(paths, signal);
  });
  engine.on({ spaceSyncComplete: (ops) => done.resolve(ops) });
  await engine.start();
  await started.promise;
  try {
    expect(await engine.syncSpace()).toBe(-1);
    expect(await engine.syncSingleFile("n/0.md")).toBe(-1);
    expect(pullFiles).toHaveBeenCalledTimes(1);
  } finally {
    release.resolve();
  }
  expect(await done.promise).toBe(2);
  expect(
    (await kv.batchGet([["$sync", "snapshot"]]))[0].initialPull,
  ).toBeUndefined();
  engine.stop();
});

test("a config change during download prevents installation under the old policy", async () => {
  const { start, local, pullFiles } = await setup();
  const engine = await start();
  const normal = pullFiles.getMockImplementation()!;
  pullFiles.mockImplementationOnce(async (paths, signal) => {
    const result = await normal(paths, signal);
    engine.setSyncConfig({ syncIgnore: "n/0.md" });
    return result;
  });
  await engine.syncSpace();
  expect((await local.fetchFileList()).map((m) => m.name)).toEqual(["n/1.md"]);
});

test("an interrupted batch's receipt restores its files and folders", async () => {
  const { kv, local, start, pullFiles } = await setup();
  const file = await local.writeFile("n/0.md", bytes("note"));
  await kv.batchSet([
    {
      key: ["$sync", "snapshot"],
      value: {
        initialPull: {
          version: 1,
          owner: "reader",
          attempt: "previous",
          phase: "downloading",
        },
      },
    },
    {
      key: ["$sync", "initial", "previous", "0000000000"],
      value: {
        folders: true,
        entries: [
          {
            path: file.name,
            time: file.lastModified,
            revision: await hashSHA256(bytes("note")),
            base: true,
          },
        ],
      },
    },
  ]);
  const engine = await start();
  expect(engine.snapshot.folders.has("n")).toBe(true);
  await engine.syncSpace();
  expect(pullFiles.mock.calls[0][0]).toEqual(["n/1.md"]);
});

test("a divergent base persisted during discovery stops the first batch from claiming the snapshot", async () => {
  const { start, fetchPullListing, pullFiles, remote } = await setup();
  const engine = await start();
  fetchPullListing.mockImplementationOnce(async () => {
    await engine.declareDivergentBase("other.md", "original");
    return remote.fetchListing();
  });
  await engine.syncSpace();
  expect(pullFiles).not.toHaveBeenCalled();
  expect(engine.snapshot.files.size).toBe(2);
});
