import { sleep } from "@silverbulletmd/silverbullet/lib/async";
import { expect, test } from "vitest";
import { MemoryKvPrimitives } from "../data/memory_kv_primitives.ts";
import { DataStoreSpacePrimitives } from "./datastore_space_primitives.ts";
import { SpaceSync, SyncSnapshot } from "./sync.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (data: Uint8Array) => new TextDecoder().decode(data);

async function remotelyDeleted(
  commitSnapshot: (
    snapshot: SyncSnapshot,
    primary: DataStoreSpacePrimitives,
  ) => Promise<void>,
) {
  const primary = new DataStoreSpacePrimitives(new MemoryKvPrimitives());
  const secondary = new DataStoreSpacePrimitives(new MemoryKvPrimitives());
  const snapshot = new SyncSnapshot();
  for (const name of ["a.md", "b.md"]) {
    await secondary.writeFile(name, encode(name));
  }
  let armed = false;
  const sync = new SpaceSync(primary, secondary, {
    conflictResolver: SpaceSync.primaryConflictResolver,
    isSyncCandidate: () => true,
    commitSnapshot: async (s) => {
      if (armed) await commitSnapshot(s, primary);
    },
  });
  await sync.syncFiles(snapshot);
  armed = true;
  await secondary.deleteFile("a.md");
  await secondary.deleteFile("b.md");
  return { primary, secondary, snapshot, sync };
}

const names = async (space: DataStoreSpacePrimitives) =>
  (await space.fetchFileList()).map((f) => f.name).sort();

test("the snapshot forgets files durably before their local copies go", async () => {
  const commits: { recorded: string[]; local: string[] }[] = [];
  const { primary, snapshot, sync } = await remotelyDeleted(
    async (s, local) => {
      commits.push({
        recorded: [...s.files.keys()],
        local: await names(local),
      });
    },
  );

  await sync.syncFiles(snapshot);

  expect(commits).toEqual([{ recorded: [], local: ["a.md", "b.md"] }]);
  expect(await names(primary)).toEqual([]);
});

test("a snapshot that can't be saved keeps the local copies and the pending deletion", async () => {
  let fail = true;
  const { primary, secondary, snapshot, sync } = await remotelyDeleted(
    async () => {
      if (fail) throw new Error("storage full");
    },
  );

  await expect(sync.syncFiles(snapshot)).rejects.toThrow("storage full");
  expect(await names(primary)).toEqual(["a.md", "b.md"]);

  fail = false;
  await sync.syncFiles(snapshot);
  expect(await names(primary)).toEqual([]);
  expect(await names(secondary)).toEqual([]);
});

test("a local edit made while the snapshot is saved survives the deletion", async () => {
  const { primary, secondary, snapshot, sync } = await remotelyDeleted(
    async (_, local) => {
      await sleep(5);
      await local.writeFile("a.md", encode("edited"));
    },
  );

  await sync.syncFiles(snapshot);
  await sync.syncFiles(snapshot);

  expect(await names(secondary)).toEqual(["a.md"]);
  expect(decode((await primary.readFile("a.md")).data)).toBe("edited");
});

test("a single-file sync commits the snapshot first too", async () => {
  const recorded: boolean[] = [];
  const { primary, snapshot, sync } = await remotelyDeleted(async (s) => {
    recorded.push(s.files.has("a.md"));
  });

  await sync.syncSingleFile("a.md", snapshot);

  expect(recorded).toEqual([false]);
  expect(await names(primary)).toEqual(["b.md"]);
});

test("a local copy that can't be deleted stays a pending deletion", async () => {
  const { primary, secondary, snapshot, sync } = await remotelyDeleted(
    async () => {},
  );
  const deleteFile = primary.deleteFile.bind(primary);
  primary.deleteFile = async () => {
    throw new Error("storage busy");
  };
  await expect(sync.syncFiles(snapshot)).rejects.toThrow("storage busy");

  primary.deleteFile = deleteFile;
  await sync.syncFiles(snapshot);

  expect(await names(primary)).toEqual([]);
  expect(await names(secondary)).toEqual([]);
});
