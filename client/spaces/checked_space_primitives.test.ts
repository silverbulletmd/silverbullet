import { expect, test } from "vitest";
import { MemoryKvPrimitives } from "../data/memory_kv_primitives.ts";
import { CheckedSpacePrimitives } from "./checked_space_primitives.ts";
import { DataStoreSpacePrimitives } from "./datastore_space_primitives.ts";

test("folders are created where a page by that name could live", async () => {
  const inner = new DataStoreSpacePrimitives(new MemoryKvPrimitives());
  const space = new CheckedSpacePrimitives(inner, false);

  await space.createFolder("Notes/Ideas");
  expect((await inner.fetchListing()).folders!.sort()).toEqual([
    "Notes",
    "Notes/Ideas",
  ]);
  for (const bad of [".hidden", "Notes/../Up", "Notes//Double", ""]) {
    expect(() => space.createFolder(bad), bad).toThrow("not writable");
  }
});

test("a read-only space refuses folder changes", () => {
  const space = new CheckedSpacePrimitives(
    new DataStoreSpacePrimitives(new MemoryKvPrimitives()),
    true,
  );
  expect(() => space.createFolder("Notes")).toThrow("not writable");
  expect(() => space.deleteFolder("Notes")).toThrow("read-only");
});

/**
 * A space whose listing reports `readOnly` as its read-only folders, and
 * counts how often it was listed in `readOnly.listings`.
 */
function withReadOnlyFolders(readOnly: {
  folders: string[] | undefined;
  listings?: number;
}) {
  const inner = new DataStoreSpacePrimitives(new MemoryKvPrimitives());
  const wrapped = Object.create(inner) as DataStoreSpacePrimitives;
  wrapped.fetchListing = async () => {
    readOnly.listings = (readOnly.listings ?? 0) + 1;
    return {
      ...(await inner.fetchListing()),
      readOnlyFolders: readOnly.folders,
    };
  };
  return new CheckedSpacePrimitives(wrapped, false);
}

const text = new TextEncoder().encode("hello");

test("refuses_writes_in_listed_read_only_folders", async () => {
  const space = withReadOnlyFolders({ folders: ["Library"] });
  await space.fetchListing();

  await expect(space.writeFile("Library/a.md", text)).rejects.toThrow(
    "not writable",
  );
  await expect(space.writeFile("Journal/a.md", text)).resolves.toBeDefined();
  await expect(space.deleteFile("Library/a.md")).rejects.toThrow(
    "not writable",
  );
  await expect(space.createFolder("Library/Sub")).rejects.toThrow(
    "not writable",
  );
  await expect(space.deleteFolder("Library")).rejects.toThrow("read-only");
  // A parent, or the root, holds the locked folder
  const nested = withReadOnlyFolders({ folders: ["Notes/Team"] });
  await nested.fetchListing();
  await expect(nested.deleteFolder("Notes")).rejects.toThrow("read-only");
  await expect(nested.deleteFolder("")).rejects.toThrow("read-only");
  // A sibling isn't refused here: it reaches the space, where it doesn't exist
  await expect(nested.deleteFolder("Notes/Other")).rejects.toThrow("Not found");

  expect(space.readOnlyFolderFor("Library/Sub/x.md")).toBe("Library");
  expect(space.readOnlyFolderFor("Library.md")).toBeUndefined();
  expect(space.readOnlyFolderFor("Library More/x.md")).toBeUndefined();
});

test("a whole read-only space is listed as the root folder", async () => {
  const space = withReadOnlyFolders({ folders: [""] });
  await space.fetchListing();
  expect(space.readOnlyFolderFor("Journal/a.md")).toBe("");
  await expect(space.writeFile("Journal/a.md", text)).rejects.toThrow(
    "not writable",
  );
});

test("forgets_folders_when_listing_drops_them", async () => {
  const readOnly = { folders: ["Library"] };
  const space = withReadOnlyFolders(readOnly);
  await space.fetchListing();
  await expect(space.writeFile("Library/a.md", text)).rejects.toThrow();

  readOnly.folders = [];
  await space.fetchListing();
  expect(space.readOnlyFolderFor("Library/a.md")).toBeUndefined();
  await expect(space.writeFile("Library/a.md", text)).resolves.toBeDefined();
});

test("refresh_read_only_folders_primes_the_cache", async () => {
  const space = withReadOnlyFolders({ folders: ["Library"] });
  expect(space.readOnlyFolderFor("Library/a.md")).toBeUndefined();
  await space.refreshReadOnlyFolders();
  expect(space.readOnlyFolderFor("Library/a.md")).toBe("Library");
});

test("stale_read_only_folder_is_rechecked_before_refusing", async () => {
  const readOnly = { folders: ["Library"], listings: 0 };
  const space = withReadOnlyFolders(readOnly);
  await space.fetchListing();

  // The rule goes away on the server; no listing has passed through since
  readOnly.folders = [];
  await expect(space.writeFile("Library/a.md", text)).resolves.toBeDefined();
  expect(space.readOnlyFolderFor("Library/a.md")).toBeUndefined();

  readOnly.folders = ["Library"];
  await space.fetchListing();
  readOnly.folders = [];
  await expect(space.createFolder("Library/Sub")).resolves.toBeUndefined();

  readOnly.folders = ["Library"];
  await space.fetchListing();
  readOnly.folders = [];
  await expect(space.deleteFolder("Library/Sub")).resolves.toBeUndefined();

  // A rule still in place is refused after one recheck
  readOnly.folders = ["Library"];
  await space.fetchListing();
  const before = readOnly.listings;
  await expect(space.writeFile("Library/b.md", text)).rejects.toThrow(
    "not writable",
  );
  expect(readOnly.listings).toBe(before + 1);
});

test("writes_outside_read_only_folders_list_nothing", async () => {
  const readOnly = { folders: ["Library"], listings: 0 };
  const space = withReadOnlyFolders(readOnly);
  await space.fetchListing();
  await space.writeFile("Journal/a.md", text);
  await space.createFolder("Journal/Week");
  expect(readOnly.listings).toBe(1);
});

test("an_existing_files_own_perm_wins_over_a_covering_folder", async () => {
  const readOnly: { folders: string[] | undefined } = { folders: [] };
  const space = withReadOnlyFolders(readOnly);
  // A local-only file, and one the server marked read-only
  await space.writeFile("Library/draft.md", text, { perm: "rw" } as any);
  await space.writeFile("Library/locked.md", text, { perm: "ro" } as any);

  readOnly.folders = ["Library"];
  await space.fetchListing();
  await expect(
    space.writeFile("Library/draft.md", text),
  ).resolves.toBeDefined();
  await expect(space.writeFile("Library/locked.md", text)).rejects.toThrow(
    "not writable",
  );
  // A path that doesn't exist yet follows the folder
  await expect(space.writeFile("Library/new.md", text)).rejects.toThrow(
    "not writable",
  );
});

test("a_listing_without_read_only_folders_keeps_the_known_ones", async () => {
  // An unsynced service worker doesn't know the server's folders yet
  const readOnly: { folders: string[] | undefined } = { folders: ["Library"] };
  const space = withReadOnlyFolders(readOnly);
  await space.fetchListing();

  readOnly.folders = undefined;
  await space.fetchListing();
  expect(space.readOnlyFolderFor("Library/a.md")).toBe("Library");
  await expect(space.writeFile("Library/a.md", text)).rejects.toThrow(
    "not writable",
  );

  // Known to be none: forgotten
  readOnly.folders = [];
  await space.fetchListing();
  expect(space.readOnlyFolderFor("Library/a.md")).toBeUndefined();
});
