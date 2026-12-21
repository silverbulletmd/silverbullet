import type { FileMeta } from "@silverbulletmd/silverbullet/type/index";
import { describe, expect, test } from "vitest";
import type { DataStore } from "../data/datastore.ts";
import type { EventHook } from "../plugos/hooks/event.ts";
import { CheckedSpacePrimitives } from "./checked_space_primitives.ts";
import { EventedSpacePrimitives } from "./evented_space_primitives.ts";
import { FilteredSpacePrimitives } from "./filtered_space_primitives.ts";
import type { SpacePrimitives } from "./space_primitives.ts";

function meta(name: string, lastModified: number): FileMeta {
  return {
    name,
    lastModified,
    created: lastModified,
    contentType: "text/markdown",
    size: 0,
    perm: "rw",
  };
}

function setup(lastModified = 2000) {
  const events: { name: string; args: unknown[] }[] = [];
  const wrapped = {
    readFile: async (path: string) => ({
      data: new Uint8Array(),
      meta: meta(path, lastModified),
    }),
    writeFile: async (path: string) => meta(path, lastModified),
    getFileMeta: async (path: string) => meta(path, lastModified),
  } as unknown as SpacePrimitives;
  const store = new Map<string, unknown>();
  const ds = {
    get: async (key: string[]) => store.get(key.join("/")),
    set: async (key: string[], value: unknown) => {
      store.set(key.join("/"), value);
    },
  } as unknown as DataStore;
  const eventHook = {
    dispatchEvent: async (name: string, ...args: unknown[]) => {
      events.push({ name, args });
      return [];
    },
  } as unknown as EventHook;
  const sp = new EventedSpacePrimitives(wrapped, eventHook, ds);
  return { sp, events };
}

const fileChanged = (events: { name: string; args: unknown[] }[]) =>
  events.filter((e) => e.name === "file:changed");

describe("EventedSpacePrimitives fetchFileList single-flight", () => {
  function listingSetup() {
    let listCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = setup();
    (base.sp as unknown as { wrapped: SpacePrimitives }).wrapped = {
      fetchFileList: async () => {
        listCalls++;
        await gate;
        return [meta("index.md", 2000)];
      },
    } as unknown as SpacePrimitives;
    return { ...base, release, listCalls: () => listCalls };
  }

  test("concurrent calls share one underlying listing", async () => {
    const { sp, release, listCalls } = listingSetup();
    await sp.enable();

    const [a, b] = [sp.fetchFileList(), sp.fetchFileList()];
    release();
    expect(await a).toEqual(await b);
    expect(listCalls()).toBe(1);
  });

  test("concurrent calls share one underlying listing before enable()", async () => {
    const { sp, release, listCalls } = listingSetup();

    const [a, b] = [sp.fetchFileList(), sp.fetchFileList()];
    release();
    expect(await a).toEqual(await b);
    expect(listCalls()).toBe(1);
  });

  test("a later call after completion fetches fresh", async () => {
    const { sp, release, listCalls } = listingSetup();
    await sp.enable();

    const first = sp.fetchFileList();
    release();
    await first;
    await sp.fetchFileList();
    expect(listCalls()).toBe(2);
  });
});

test("metadata probe options pass through the evented wrapper", async () => {
  const calls: unknown[][] = [];
  const { sp } = setup();
  (sp as unknown as { wrapped: SpacePrimitives }).wrapped = {
    getFileMeta: async (...args: unknown[]) => {
      calls.push(args);
      return meta("clip.mp4", 2000);
    },
  } as unknown as SpacePrimitives;
  await sp.getFileMeta("clip.mp4", true, "cheap");
  expect(calls).toEqual([["clip.mp4", true, "cheap"]]);
});

test("metadata probe options pass through checked and filtered wrappers", async () => {
  const calls: unknown[][] = [];
  const wrapped = {
    getFileMeta: async (...args: unknown[]) => {
      calls.push(args);
      return meta("clip.mp4", 2000);
    },
  } as unknown as SpacePrimitives;
  const checked = new CheckedSpacePrimitives(wrapped, false);
  const filtered = new FilteredSpacePrimitives(checked, () => true);
  await filtered.getFileMeta("clip.mp4", true, "cheap");
  expect(calls).toEqual([["clip.mp4", true, "cheap"]]);
});

test("the server's read-only folders pass through checked and filtered wrappers", async () => {
  const wrapped = {
    fetchListing: async () => ({
      files: [meta("Shared/Plan.md", 1)],
      folders: ["Shared"],
      readOnlyFolders: ["Shared"],
    }),
  } as unknown as SpacePrimitives;
  const filtered = new FilteredSpacePrimitives(
    new CheckedSpacePrimitives(wrapped, false),
    () => true,
  );
  expect((await filtered.fetchListing()).readOnlyFolders).toEqual(["Shared"]);
});

// file:changedBatch aggregates a dispatch cascade's file:changed events into
// one event so listeners can act on the whole set at once (e.g. a single
// index-queue batch send). It is dispatched and awaited BEFORE file:listed —
// the initial-index completion check listens for file:listed and must observe
// the queued batch, or a cold boot marks the index complete while empty.
//
// Each entry carries `isNew`: this client has never seen the file, so it has
// no index entries to clear. The indexer relies on that to skip a per-file
// store scan across a fresh install's initial index.
describe("EventedSpacePrimitives file:changedBatch", () => {
  function listingSetup(files: FileMeta[]) {
    const base = setup();
    (base.sp as unknown as { wrapped: SpacePrimitives }).wrapped = {
      fetchFileList: async () => files,
      writeFile: async (path: string) => meta(path, 999),
    } as unknown as SpacePrimitives;
    return base;
  }

  test("a listing dispatches one awaited batch of all changed files, before file:listed", async () => {
    const { sp, events } = listingSetup([
      meta("a.md", 100),
      meta("b.md", 200),
      meta("c.png", 300),
    ]);
    await sp.enable();
    await sp.fetchFileList();

    const names = events.map((e) => e.name);
    const batchAt = names.indexOf("file:changedBatch");
    expect(batchAt).toBeGreaterThan(-1);
    expect(batchAt).toBeLessThan(names.indexOf("file:listed"));
    expect(events[batchAt].args).toEqual([
      [
        { name: "a.md", isNew: true },
        { name: "b.md", isNew: true },
        { name: "c.png", isNew: true },
      ],
    ]);
  });

  test("a file already in the snapshot is reported as changed, not new", async () => {
    const files = [meta("a.md", 100), meta("b.md", 200)];
    const { sp, events } = listingSetup(files);
    await sp.enable();
    await sp.fetchFileList();
    files[0] = meta("a.md", 101);
    await sp.fetchFileList();

    const batches = events.filter((e) => e.name === "file:changedBatch");
    expect(batches).toHaveLength(2);
    expect(batches[1].args).toEqual([[{ name: "a.md", isNew: false }]]);
  });

  test("a listing with no changes dispatches no batch", async () => {
    const { sp, events } = listingSetup([meta("a.md", 100)]);
    await sp.enable();
    await sp.fetchFileList();
    await sp.fetchFileList();

    const batches = events.filter((e) => e.name === "file:changedBatch");
    expect(batches).toHaveLength(1);
  });

  test("a write dispatches a single-file batch", async () => {
    const { sp, events } = listingSetup([]);
    await sp.enable();
    await sp.writeFile("d.md", new Uint8Array());

    const batches = events.filter((e) => e.name === "file:changedBatch");
    expect(batches).toHaveLength(1);
    expect(batches[0].args).toEqual([[{ name: "d.md", isNew: true }]]);
  });

  test("a write to a file already in the snapshot is not new", async () => {
    const { sp, events } = listingSetup([meta("d.md", 100)]);
    await sp.enable();
    await sp.fetchFileList();
    await sp.writeFile("d.md", new Uint8Array());

    const batches = events.filter((e) => e.name === "file:changedBatch");
    expect(batches[batches.length - 1].args).toEqual([
      [{ name: "d.md", isNew: false }],
    ]);
  });
});

// file:changed fires from inside writeFile, before it returns, so ownWrite is
// a listener's only way to tell its own write from somebody else's.
describe("EventedSpacePrimitives file:changed ownWrite flag", () => {
  test("a write of our own is flagged as such", async () => {
    const { sp, events } = setup();
    await sp.enable();

    await sp.writeFile("index.md", new Uint8Array());

    expect(fileChanged(events).map((e) => e.args)).toEqual([
      ["index.md", undefined, 2000, true],
    ]);
  });

  test("a change merely observed by a metadata probe is not", async () => {
    const { sp, events } = setup();
    await sp.enable();

    await sp.getFileMeta("index.md");

    expect(fileChanged(events).map((e) => e.args)).toEqual([
      ["index.md", undefined, 2000, false],
    ]);
  });

  test("a change merely observed by a read is not", async () => {
    const { sp, events } = setup();
    await sp.enable();

    await sp.readFile("index.md");

    expect(fileChanged(events).map((e) => e.args)).toEqual([
      ["index.md", undefined, 2000, false],
    ]);
  });
});

// The realtime stream probes each changed file; a probe that overlaps another
// operation (say the indexer reading the previous file) skips its events.
describe("EventedSpacePrimitives overlapping probes", () => {
  test("a change seen by an overlapping probe is picked up by a deferred listing", async () => {
    const { sp, events } = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let listings = 0;
    (sp as unknown as { wrapped: SpacePrimitives }).wrapped = {
      readFile: async (path: string) => {
        await gate;
        return { data: new Uint8Array(), meta: meta(path, 1000) };
      },
      getFileMeta: async (path: string) => meta(path, 2000),
      fetchFileList: async () => {
        listings++;
        return [meta("a.md", 1000), meta("b.md", 2000)];
      },
    } as unknown as SpacePrimitives;
    await sp.enable();

    const read = sp.readFile("a.md");
    await sp.getFileMeta("b.md");
    expect(fileChanged(events).map((e) => e.args[0])).not.toContain("b.md");

    release();
    await read;
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(listings).toBe(1);
    expect(fileChanged(events).map((e) => e.args[0])).toContain("b.md");
  });

  test("an overlapping probe of an unchanged file defers nothing", async () => {
    const { sp } = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let listings = 0;
    (sp as unknown as { wrapped: SpacePrimitives }).wrapped = {
      readFile: async (path: string) => {
        await gate;
        return { data: new Uint8Array(), meta: meta(path, 1000) };
      },
      getFileMeta: async (path: string) => meta(path, 2000),
      fetchFileList: async () => {
        listings++;
        return [];
      },
    } as unknown as SpacePrimitives;
    await sp.enable();
    await sp.getFileMeta("b.md");

    const read = sp.readFile("a.md");
    await sp.getFileMeta("b.md");
    release();
    await read;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(listings).toBe(0);
  });
});

describe("EventedSpacePrimitives permission changes", () => {
  function listingSetup(files: FileMeta[]) {
    const base = setup();
    (base.sp as unknown as { wrapped: SpacePrimitives }).wrapped = {
      fetchFileList: async () => files,
    } as unknown as SpacePrimitives;
    return base;
  }

  test("a file whose permission changed is reindexed and announced, both ways", async () => {
    const files = [meta("Shared/Plan.md", 100), meta("Other.md", 100)];
    const { sp, events } = listingSetup(files);
    await sp.enable();
    await sp.fetchFileList();
    events.length = 0;

    files[0] = { ...meta("Shared/Plan.md", 100), perm: "ro" };
    await sp.fetchFileList();
    expect(events.filter((e) => e.name === "file:permissionChanged")).toEqual([
      { name: "file:permissionChanged", args: ["Shared/Plan.md", "ro"] },
    ]);
    expect(
      events.filter((e) => e.name === "file:changedBatch").map((e) => e.args),
    ).toEqual([[[{ name: "Shared/Plan.md", isNew: false }]]]);

    events.length = 0;
    await sp.fetchFileList();
    expect(events.map((e) => e.name)).not.toContain("file:permissionChanged");

    files[0] = meta("Shared/Plan.md", 100);
    await sp.fetchFileList();
    expect(events.filter((e) => e.name === "file:permissionChanged")).toEqual([
      { name: "file:permissionChanged", args: ["Shared/Plan.md", "rw"] },
    ]);
  });
});

describe("EventedSpacePrimitives permission changes across sessions", () => {
  test("a permission that changed while no tab was open is noticed on the next listing", async () => {
    const files = [meta("Shared/Plan.md", 100)];
    const { sp, events } = setup();
    const wrapped = {
      fetchFileList: async () => files,
    } as unknown as SpacePrimitives;
    (sp as unknown as { wrapped: SpacePrimitives }).wrapped = wrapped;
    await sp.enable();
    await sp.fetchFileList();

    // The next session, sharing the same store
    files[0] = { ...meta("Shared/Plan.md", 100), perm: "ro" };
    const ds = (sp as unknown as { ds: DataStore }).ds;
    const eventHook = (sp as unknown as { eventHook: EventHook }).eventHook;
    const next = new EventedSpacePrimitives(wrapped, eventHook, ds);
    await next.enable();
    events.length = 0;
    await next.fetchFileList();
    expect(
      events.filter((e) => e.name === "file:changedBatch").map((e) => e.args),
    ).toEqual([[[{ name: "Shared/Plan.md", isNew: false }]]]);
  });
});
