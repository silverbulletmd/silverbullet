import { beforeEach, describe, expect, test, vi } from "vitest";

const index = {
  isAvailable: vi.fn<() => Promise<boolean>>(),
  queryLuaObjects: vi.fn<(tag: string, query: unknown) => Promise<unknown[]>>(),
};
const space = {
  readPage: vi.fn<(name: string) => Promise<string>>(),
  writePage: vi.fn<(name: string, text: string) => Promise<unknown>>(),
  listPages: vi.fn<() => Promise<unknown[]>>(),
  listDocuments: vi.fn<() => Promise<unknown[]>>(),
  listFolders: vi.fn<() => Promise<string[] | null>>(),
  listFiles: vi.fn<() => Promise<{ name: string }[]>>(),
  createFolder: vi.fn<(path: string) => Promise<void>>(),
  deleteFolder: vi.fn<(path: string) => Promise<void>>(),
  deleteFile: vi.fn<(name: string) => Promise<void>>(),
  fileExists: vi.fn<(name: string) => Promise<boolean>>(),
  writeDocument: vi.fn<(name: string, data: Uint8Array) => Promise<unknown>>(),
  deletePage: vi.fn<(name: string) => Promise<void>>(),
  deleteDocument: vi.fn<(name: string) => Promise<void>>(),
  listRevisions: vi.fn<(path: string, before?: string) => Promise<any>>(),
  getRevision:
    vi.fn<(path: string, rev: string, parent?: boolean) => Promise<string>>(),
  getRevisionDiff: vi.fn<(path: string, rev: string) => Promise<string>>(),
  getSpaceLog: vi.fn<(before?: string, q?: string) => Promise<any>>(),
};
const editor = {
  flashNotification: vi.fn<(msg: string, kind?: string) => Promise<void>>(),
  navigate: vi.fn<(ref: unknown) => Promise<void>>(),
  open: vi.fn<(ref: unknown) => Promise<void>>(),
  getCurrentPath: vi.fn<() => Promise<string>>(),
  getCurrentPage: vi.fn<() => Promise<string>>(),
  getRecentlyOpenedPages: vi.fn<() => Promise<{ name: string }[]>>(),
  getLastOpenedMap: vi.fn<() => Promise<Record<string, number>>>(),
  getViewableExtensions: vi.fn<() => Promise<string[]>>(),
  getDocumentCapabilities:
    vi.fn<
      (
        documents: Array<{
          name: string;
          extension: string;
          contentType: string;
          size: number;
        }>,
      ) => Promise<
        Array<{
          kind: "plug" | "text" | "media" | "external";
          editor?: string;
          reason?: string;
        }>
      >
    >(),
  getText: vi.fn<() => Promise<string>>(),
  prompt: vi.fn<(msg: string, def?: string) => Promise<string | undefined>>(),
  confirm: vi.fn<(msg: string) => Promise<boolean>>(),
  uploadFile: vi.fn<() => Promise<{ name: string; content: Uint8Array }>>(),
  getUiOption: vi.fn<(name: string) => Promise<unknown>>(),
  setText: vi.fn<(text: string, isolateHistory?: boolean) => Promise<void>>(),
};
const markdown = {
  parseMarkdown: vi.fn<(text: string) => Promise<unknown>>(),
};
const config = { get: vi.fn() };
const system = {
  getMode: vi.fn<() => Promise<string>>(),
  getConfig: vi.fn<(key: string, fallback: unknown) => Promise<unknown>>(),
  invokeFunction:
    vi.fn<(name: string, ...args: unknown[]) => Promise<unknown>>(),
};
const open = vi.fn<(name: string, opts?: unknown) => Promise<boolean>>();
const events = {
  dispatchEvent: vi.fn<(name: string, data: unknown) => Promise<unknown[]>>(),
};

vi.mock("@silverbulletmd/silverbullet/syscalls", () => ({
  index,
  space,
  config,
  events,
  editor,
  markdown,
  system,
}));
// Imported by builtins.ts only so a handler can reopen a view; unused here,
// and pulling in the real module would drag the whole panel plug along.
vi.mock("./navigator.ts", () => ({ open }));
// Counted so a test can tell whether Move up/down rebuild sibling indexes
// per row.
const treeIndexBuilt = vi.fn();
vi.mock(
  "@silverbulletmd/silverbullet/lib/tree_order",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@silverbulletmd/silverbullet/lib/tree_order")
      >();
    class CountedTreeIndex extends actual.TreeIndex {
      constructor(paths: Iterable<string>) {
        super(paths);
        treeIndexBuilt();
      }
    }
    return { ...actual, TreeIndex: CountedTreeIndex };
  },
);

const { builtinHandle, builtinMeta, setRevisionsAvailable, validateKeymaps } =
  await import("./builtins.ts");
const { EXPAND_ROW } = await import("./views/types.ts");
const { closePreview, currentPreview } = await import(
  "./views/revision_preview.ts"
);
const { pageScopes, spaceContents } = await import("./views/pages.ts");

beforeEach(() => {
  vi.clearAllMocks();
  space.fileExists.mockResolvedValue(false);
  space.listFolders.mockResolvedValue(null);
  system.getConfig.mockImplementation(async (_key, fallback) => fallback);
  system.getMode.mockResolvedValue("rw");
  editor.getUiOption.mockResolvedValue(false);
  editor.getCurrentPath.mockResolvedValue("Current.md");
  editor.getLastOpenedMap.mockResolvedValue({});
  editor.getViewableExtensions.mockResolvedValue([]);
  editor.getDocumentCapabilities.mockResolvedValue([]);
  setRevisionsAvailable(true);
  closePreview();
});

test("creating a document from the picker writes it before navigation", async () => {
  await builtinHandle("std.pages", "create", { phrase: "test.txt" });

  expect(space.writeDocument).toHaveBeenCalledWith(
    "test.txt",
    new Uint8Array(),
  );
  expect(editor.navigate).toHaveBeenCalledWith("test.txt");
  expect(space.writeDocument.mock.invocationCallOrder[0]).toBeLessThan(
    editor.navigate.mock.invocationCallOrder[0],
  );
});

test("creating a document does not overwrite one already present", async () => {
  space.fileExists.mockResolvedValue(true);

  await builtinHandle("std.pages", "create", { phrase: "test.txt" });

  expect(space.writeDocument).not.toHaveBeenCalled();
  expect(editor.navigate).toHaveBeenCalledWith("test.txt");
});

test("the revision views vanish entirely when revisions are unavailable", async () => {
  setRevisionsAvailable(false);

  for (const view of ["std.pageHistory", "std.spaceLog"]) {
    expect(builtinMeta(view)).toBeUndefined();
    expect(await builtinHandle(view, "rows", {})).toBeUndefined();
    expect(
      await builtinHandle(view, "select", { obj: { rev: "a".repeat(40) } }),
    ).toBeUndefined();
  }
  expect(builtinMeta("std.spaceTree")).toBeDefined();
});

test("history preview returns focus to the dock that opened it", async () => {
  space.getRevisionDiff.mockResolvedValue("@@ -1 +1 @@\n-old\n+new\n");
  await builtinHandle("std.pageHistory", "select", {
    obj: { name: "a".repeat(40), rev: "a".repeat(40), page: "note.md" },
    dock: "lhs",
  });
  expect(currentPreview()!.dock).toBe("lhs");

  await builtinHandle("std.spaceLog", "key", {
    key: " ",
    obj: {
      name: "b".repeat(40),
      rev: "b".repeat(40),
      file: "note.md",
    },
    dock: "bhs",
  });
  expect(currentPreview()!.dock).toBe("bhs");
});

test("with an index, the rows are the indexed objects", async () => {
  index.isAvailable.mockResolvedValue(true);
  index.queryLuaObjects.mockImplementation((tag) =>
    Promise.resolve(
      tag === "page"
        ? [{ name: "Projects/Alpha", tag: "page", tags: ["work"] }]
        : [{ name: "assets/logo.png", tag: "document", extension: "png" }],
    ),
  );

  const rows = await spaceContents();

  expect(index.queryLuaObjects).toHaveBeenCalledTimes(2);
  expect(space.listPages).not.toHaveBeenCalled();
  expect(space.listDocuments).not.toHaveBeenCalled();
  expect(rows).toEqual([
    { name: "Projects/Alpha", tag: "page", tags: ["work"] },
    { name: "assets/logo.png", tag: "document", extension: "png" },
  ]);
});

test("pages are classified by location, not by the meta tag", () => {
  const tagged = { name: "Notes/T", tag: "page", tags: ["meta"] };
  const library = { name: "Library/X", tag: "page", tags: [] };
  const config = { name: "Library/Config", tag: "page", tags: [] };
  const legacyConfig = { name: "CONFIG", tag: "page", tags: [] };
  expect(pageScopes.pages(tagged)).toBe(true);
  expect(pageScopes.library(tagged)).toBe(false);
  expect(pageScopes.pages(library)).toBe(false);
  expect(pageScopes.library(library)).toBe(true);
  expect(pageScopes.library(config)).toBe(true);
  expect(pageScopes.library(legacyConfig)).toBe(false);
  expect(
    pageScopes.library({ ...library, pageDecoration: { hide: true } }),
  ).toBe(false);
});

test("picker segments put everything under Library/ in Library, whatever its kind", () => {
  const font = { name: "Library/acme/Fonts/Lora.ttf", tag: "document" };
  const logo = { name: "assets/logo.png", tag: "document" };
  expect(pageScopes.documents(logo)).toBe(true);
  expect(pageScopes.documents(font)).toBe(false);
  expect(pageScopes.library(font)).toBe(true);
  expect(pageScopes.pages(logo)).toBe(false);
  expect(
    pageScopes.documents({ ...logo, pageDecoration: { hide: true } }),
  ).toBe(false);
});

test("indexed space contents hide documents whose paths start with an underscore", async () => {
  index.isAvailable.mockResolvedValue(true);
  index.queryLuaObjects.mockImplementation((tag) =>
    Promise.resolve(
      tag === "page"
        ? []
        : [
            { name: "_private.txt", tag: "document" },
            { name: "visible.txt", tag: "document" },
            { name: "Folder/_nested.txt", tag: "document" },
          ],
    ),
  );

  expect((await spaceContents()).map((entry) => entry.name)).toEqual([
    "visible.txt",
    "Folder/_nested.txt",
  ]);
});

test("without one, the rows come from the space's own file listing", async () => {
  index.isAvailable.mockResolvedValue(false);
  space.listPages.mockResolvedValue([
    { name: "Projects/Alpha", lastModified: "2026-08-07" },
    { name: "Library/Std/Config", lastModified: "2026-08-01" },
  ]);
  space.listDocuments.mockResolvedValue([
    { name: "assets/logo.png", extension: "png" },
  ]);

  const rows = await spaceContents();

  // The index is not consulted at all -- it would answer with whatever
  // fraction of the space has been indexed so far, which is the trap.
  expect(index.queryLuaObjects).not.toHaveBeenCalled();
  expect(rows).toEqual([
    {
      name: "Projects/Alpha",
      lastModified: "2026-08-07",
      tag: "page",
      tags: [],
    },
    {
      name: "Library/Std/Config",
      lastModified: "2026-08-01",
      tag: "page",
      tags: [],
    },
    { name: "assets/logo.png", extension: "png", tag: "document" },
  ]);
});

test("the branch is re-evaluated per source run, so it upgrades on its own", async () => {
  index.isAvailable.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  space.listPages.mockResolvedValue([{ name: "Only", lastModified: "x" }]);
  space.listDocuments.mockResolvedValue([]);
  index.queryLuaObjects.mockResolvedValue([]);

  expect(await spaceContents()).toHaveLength(1);
  expect(await spaceContents()).toEqual([]);
  expect(space.listPages).toHaveBeenCalledTimes(1);
});

test("the page picker interleaves pages by their latest opened or modified time", async () => {
  index.isAvailable.mockResolvedValue(true);
  index.queryLuaObjects.mockImplementation((tag) => {
    if (tag !== "page") return Promise.resolve([]);
    return Promise.resolve([
      {
        name: "Opened recently",
        tag: "page",
        lastModified: "2026-09-01T10:00:00",
      },
      {
        name: "Modified most recently",
        tag: "page",
        lastModified: "2026-09-13T10:00:00",
      },
      {
        name: "Opened less recently",
        tag: "page",
        lastModified: "2026-09-02T10:00:00",
      },
    ]);
  });
  editor.getLastOpenedMap.mockResolvedValue({
    "Opened recently": Date.parse("2026-09-12T10:00:00"),
    "Opened less recently": Date.parse("2026-09-10T10:00:00"),
  });

  const dateParse = vi.spyOn(Date, "parse");
  try {
    const rows = (await builtinRows("std.pages")) as any[];

    expect(rows.map((row) => row.primary)).toEqual([
      "Modified most recently",
      "Opened recently",
      "Opened less recently",
    ]);
    expect(dateParse).toHaveBeenCalledTimes(3);
  } finally {
    dateParse.mockRestore();
  }
});

test("the page picker keeps the current page below activity-ordered pages", async () => {
  index.isAvailable.mockResolvedValue(true);
  index.queryLuaObjects.mockImplementation((tag) => {
    if (tag !== "page") return Promise.resolve([]);
    return Promise.resolve([
      {
        name: "Current",
        tag: "page",
        lastModified: "2026-09-13T10:00:00",
      },
      {
        name: "Other",
        tag: "page",
        lastModified: "2026-09-01T10:00:00",
      },
    ]);
  });
  editor.getLastOpenedMap.mockResolvedValue({
    Current: Date.parse("2026-09-13T11:00:00"),
  });

  const rows = (await builtinRows("std.pages")) as any[];

  expect(rows.map((row) => row.primary)).toEqual(["Other", "Current"]);
});

test("the page picker decorates documents from one batched capability decision", async () => {
  index.isAvailable.mockResolvedValue(true);
  index.queryLuaObjects.mockImplementation((tag) => {
    if (tag === "page") {
      return Promise.resolve([{ name: "Readable page", tag: "page" }]);
    }
    if (tag === "document") {
      return Promise.resolve([
        {
          name: "src/example.rs",
          tag: "document",
          extension: "rs",
          contentType: "text/rust",
          size: 120,
        },
        {
          name: "media/clip.mp3",
          tag: "document",
          extension: "mp3",
          contentType: "audio/mpeg",
          size: 4_096,
        },
        {
          name: "archive/data.bin",
          tag: "document",
          extension: "bin",
          contentType: "application/octet-stream",
          size: 800,
        },
      ]);
    }
    return Promise.resolve([]);
  });
  editor.getDocumentCapabilities.mockResolvedValue([
    { kind: "text" },
    { kind: "media" },
    { kind: "external", reason: "binary" },
  ]);

  const rows = (await builtinRows("std.pages")) as any[];

  expect(editor.getDocumentCapabilities).toHaveBeenCalledTimes(1);
  expect(editor.getDocumentCapabilities).toHaveBeenCalledWith([
    {
      name: "src/example.rs",
      extension: "rs",
      contentType: "text/rust",
      size: 120,
    },
    {
      name: "media/clip.mp3",
      extension: "mp3",
      contentType: "audio/mpeg",
      size: 4_096,
    },
    {
      name: "archive/data.bin",
      extension: "bin",
      contentType: "application/octet-stream",
      size: 800,
    },
  ]);
  expect(editor.getViewableExtensions).not.toHaveBeenCalled();
  expect(rows.map((row) => row.primary)).toEqual([
    "Readable page",
    "src/example.rs",
    "media/clip.mp3",
    "archive/data.bin",
  ]);
  expect(rows.slice(1).map((row) => row.decorations)).toEqual([
    [{ text: "RS", position: "right", cssClass: undefined }],
    [{ text: "MP3", position: "right", cssClass: undefined }],
    [{ text: "BIN", position: "right", cssClass: "sb-nav-chip-inactive" }],
  ]);
});

test("a throwing handler is flashed, not left as a rejection", async () => {
  // The Lua bridge runs every handler through `runHandler` (pcall +
  // flashNotification). The panel dispatches these fire-and-forget, so a
  // handler that escapes leaves a panel that silently did nothing -- or, for
  // a modal, one that vanished without acting.
  open.mockRejectedValue(new Error("slot is gone"));

  const result = await builtinHandle("std.tags", "select", {
    obj: { name: "work" },
    from: "std.pages",
  });

  expect(open).toHaveBeenCalledWith("std.pages", { phrase: "#work " });
  expect(editor.flashNotification).toHaveBeenCalledWith(
    "navigator onSelect: slot is gone",
    "error",
  );
  // Not `false`: the handler did not take the panel over, so the modal is
  // free to close rather than sitting there showing a list that did nothing.
  expect(result).toBeUndefined();
});

test("a handler that succeeds keeps its return value", async () => {
  open.mockResolvedValue(true);

  const result = await builtinHandle("std.tags", "select", {
    obj: { name: "work" },
    from: "std.pages",
  });

  // `false` is the documented "I took the panel over, don't close it".
  expect(result).toBe(false);
  expect(editor.flashNotification).not.toHaveBeenCalled();
});

function builtinRows(name: string, ctx?: { phrase: string }) {
  return builtinHandle(name, "rows", { ctx });
}

test("navigator:key runs std.spaceTree's Space entry: peek without closing the panel", async () => {
  const result = await builtinHandle("std.spaceTree", "key", {
    key: " ",
    obj: { name: "Alpha", ref: "Alpha" },
  });

  expect(editor.navigate).toHaveBeenCalledWith("Alpha");
  // A keymap entry has nothing analogous to onSelect's false-keeps-open
  // contract -- the panel's own keydown handler decides that, not the return
  // value -- so this is just "ran without throwing".
  expect(result).toBeUndefined();
});

test("navigator:key is a no-op for a view (or key) with no keymap entry", async () => {
  expect(
    await builtinHandle("std.pages", "key", { key: " ", obj: {} }),
  ).toBeUndefined();
  expect(
    await builtinHandle("std.spaceTree", "key", { key: "x", obj: {} }),
  ).toBeUndefined();
  expect(editor.navigate).not.toHaveBeenCalled();
});

test("a throwing keymap handler is flashed, not left as a rejection", async () => {
  editor.navigate.mockRejectedValueOnce(new Error("no such page"));

  const result = await builtinHandle("std.spaceTree", "key", {
    key: " ",
    obj: { name: "Gone", ref: "Gone" },
  });

  expect(editor.flashNotification).toHaveBeenCalledWith(
    "navigator keymap: no such page",
    "error",
  );
  expect(result).toBeUndefined();
});

test("validateKeymaps rejects a key reserved by built-in navigation", () => {
  expect(() =>
    validateKeymaps({ "test.view": { keymap: { ArrowDown: () => {} } } }),
  ).toThrow('"ArrowDown" is reserved');
});

function rowState(name: string, objs: unknown[]) {
  return builtinHandle(name, "rowState", { objs });
}

function runAction(
  index: number,
  obj: unknown,
  primary?: string,
  name = "std.spaceTree",
) {
  return builtinHandle(name, "action", { index, obj, primary });
}

/** A space tree action's 1-based index, by its label. */
function treeAction(label: string): number {
  const index = builtinMeta("std.spaceTree")!.actions!.findIndex(
    (a) => a.label === label,
  );
  if (index < 0) throw new Error(`No space tree action ${label}`);
  return index + 1;
}

/** The labels of the space tree actions a row's state offers. */
function offered(state: { actions: boolean[] }): string[] {
  return builtinMeta("std.spaceTree")!
    .actions!.filter((_, i) => state.actions[i])
    .map((a) => a.label);
}

/** Whether a row's state offers [Move up, Move down]. */
function moves(state: { actions: boolean[] }): boolean[] {
  return ["Move up", "Move down"].map(
    (label) => state.actions[treeAction(label) - 1],
  );
}

test("std.spaceTree sources the same content as the space picker, sorted by name", async () => {
  index.isAvailable.mockResolvedValue(true);
  index.queryLuaObjects.mockImplementation((tag) =>
    Promise.resolve(
      tag === "page"
        ? [
            { name: "Zeta", tag: "page" },
            { name: "Alpha", tag: "page" },
          ]
        : [{ name: "Alpha.png", tag: "document" }],
    ),
  );

  const rows = await builtinRows("std.spaceTree");

  expect((rows as any[]).map((r) => r.obj.name)).toEqual([
    "Alpha",
    "Alpha.png",
    "Zeta",
  ]);
});

test("std.spaceTree's ordering honors the space's queryCollation config, not raw codepoint order", async () => {
  index.isAvailable.mockResolvedValue(true);
  index.queryLuaObjects.mockImplementation((tag) =>
    Promise.resolve(
      tag === "page"
        ? [
            { name: "Zeta", tag: "page" },
            { name: "apple", tag: "page" },
          ]
        : [],
    ),
  );

  // Raw `<` puts "Zeta" (codepoint 90) before "apple" (97). This is exactly
  // the pair the query engine's own collation test uses for German (see
  // client/space_lua/query_collection.test.ts).
  config.get.mockResolvedValueOnce({ enabled: true, locale: "de" });
  const collatedRows = await builtinRows("std.spaceTree");
  expect((collatedRows as any[]).map((r) => r.obj.name)).toEqual([
    "apple",
    "Zeta",
  ]);

  config.get.mockResolvedValueOnce({ enabled: false });
  const codepointRows = await builtinRows("std.spaceTree");
  expect((codepointRows as any[]).map((r) => r.obj.name)).toEqual([
    "Zeta",
    "apple",
  ]);
});

test("std.spaceTree splits by location; only All shows hidden rows", async () => {
  const { spaceTreeSegments } = await import("./views/space_tree.ts");
  expect(spaceTreeSegments.map((s) => s.label)).toEqual([
    "Content",
    "Library",
    "All",
  ]);
  const where = (label: string) =>
    spaceTreeSegments.find((s) => s.label === label)!.where ?? (() => true);
  const font = { name: "Library/acme/Fonts/Lora/Lora.ttf", tag: "document" };
  const libraryPage = { name: "Library/acme/Fonts/Lora", tag: "page" };
  const logo = { name: "assets/logo.png", tag: "document" };
  const page = { name: "Notes", tag: "page" };
  const hidden = { name: "Drafts", tag: "page", isTreeHidden: true };
  const hiddenLibrary = { ...libraryPage, isTreeHidden: true };
  for (const obj of [logo, page]) {
    expect(where("Content")(obj as any), obj.name).toBe(true);
    expect(where("Library")(obj as any), obj.name).toBe(false);
  }
  for (const obj of [font, libraryPage]) {
    expect(where("Content")(obj as any), obj.name).toBe(false);
    expect(where("Library")(obj as any), obj.name).toBe(true);
  }
  for (const obj of [hidden, hiddenLibrary]) {
    expect(where("Content")(obj as any), obj.name).toBe(false);
    expect(where("Library")(obj as any), obj.name).toBe(false);
  }
  for (const obj of [font, libraryPage, logo, page, hidden, hiddenLibrary]) {
    expect(where("All")(obj as any), obj.name).toBe(true);
  }
});

test("std.spaceTree keeps hidden pages as flagged, dimmed rows", async () => {
  await spaceTreeWith(["Notes"], [], ["Drafts"]);
  const rows = (await builtinRows("std.spaceTree")) as any[];
  const drafts = rows.find((r) => r.obj.name === "Drafts");
  expect(drafts.obj.isTreeHidden).toBe(true);
  expect(drafts.cssClass).toBe("sb-nav-hidden");
  const notes = rows.find((r) => r.obj.name === "Notes");
  expect(notes.obj.isTreeHidden).toBeUndefined();
  expect(notes.cssClass).toBeUndefined();
});

test("std.spaceTree's row state: icon per kind, and the action mask", async () => {
  const [folder, page, doc, image, locked, aspiring, dual] = (await rowState(
    "std.spaceTree",
    [
      { isFolder: true, name: "Projects" },
      { tag: "page", name: "Projects/Alpha", ref: "Projects/Alpha" },
      { tag: "document", name: "notes.txt", ref: "notes.txt" },
      { tag: "document", name: "logo.png", contentType: "image/png" },
      { tag: "page", name: "RO", ref: "RO", perm: "ro" },
      { tag: "page", name: "Ghost", isAspiring: true },
      { isFolder: true, tag: "page", name: "Projects", ref: "Projects" },
    ],
  )) as any[];

  expect(folder.icon).toBe("folder");
  expect(page.icon).toBe("file-text");
  expect(doc.icon).toBe("file");
  expect(image.icon).toBe("image");
  expect(locked.icon).toBe("lock");
  expect(aspiring.icon).toBe("file-plus");
  // A dual heads a folder but opens as a page, and takes the page's icon --
  // what marks it out as a dual is the row's own styling, not the icon.
  expect(dual.icon).toBe("file-text");

  // "New page here" and "Upload document here" only offer on folders.
  // "Delete" is for pages and documents; a page that also heads a folder
  // gets "Delete page" instead, and the other folder actions ("New folder
  // here", "Delete folder") need a server that keeps folders, which these
  // rows never asked about. Move up/down and Reset order need rows the tree
  // has listed and a saved order, and these were never listed. Set icon and
  // Hide from tree offer on anything but an aspiring page.
  const decorate = ["Set icon", "Hide from tree"];
  const inFolder = ["New page here", "Upload document here"];
  expect(offered(folder)).toEqual([...inFolder, "Rename", ...decorate]);
  expect(offered(page)).toEqual(["Rename", "Delete", ...decorate]);
  expect(offered(doc)).toEqual(["Rename", "Delete", ...decorate]);
  expect(offered(aspiring)).toEqual(["Rename", "Delete"]);
  expect(offered(dual)).toEqual([
    ...inFolder,
    "Rename",
    "Delete page",
    ...decorate,
  ]);
});

test("navigator:action New page here prompts, then navigates to the trimmed name", async () => {
  editor.prompt.mockResolvedValue("  Projects/Gamma  ");

  const result = await runAction(treeAction("New page here"), {
    name: "Projects",
    isFolder: true,
  });

  expect(editor.prompt).toHaveBeenCalledWith("New page name:", "Projects/");
  expect(editor.navigate).toHaveBeenCalledWith("Projects/Gamma");
  expect(result).toBeUndefined();
});

test("navigator:action New page here does nothing on Escape or an unedited prefill", async () => {
  editor.prompt.mockResolvedValueOnce(undefined);
  await runAction(treeAction("New page here"), {
    name: "Projects",
    isFolder: true,
  });
  editor.prompt.mockResolvedValueOnce("Projects/");
  await runAction(treeAction("New page here"), {
    name: "Projects",
    isFolder: true,
  });

  expect(editor.navigate).not.toHaveBeenCalled();
});

test("navigator:action Rename on a page runs the page rename command, no prompt", async () => {
  await runAction(treeAction("Rename"), {
    tag: "page",
    name: "Projects/Alpha",
  });

  expect(editor.prompt).not.toHaveBeenCalled();
  expect(system.invokeFunction).toHaveBeenCalledWith(
    "index.renamePageCommand",
    { oldPage: "Projects/Alpha", onUnwritableBacklinks: "ask" },
  );

  await runAction(treeAction("Rename"), { tag: "document", name: "notes.txt" });
  expect(system.invokeFunction).toHaveBeenCalledWith(
    "index.renameDocumentCommand",
    { oldDocument: "notes.txt", onUnwritableBacklinks: "ask" },
  );
});

test("navigator:action Rename on a folder prompts, then moves the folder and (if headed by a page) the page itself as one batch", async () => {
  editor.prompt.mockResolvedValue("Archive");

  await runAction(treeAction("Rename"), {
    isFolder: true,
    name: "Projects",
    ref: "Projects",
  });

  expect(system.invokeFunction).toHaveBeenCalledWith(
    "index.renameFolderCommand",
    {
      oldName: "Projects",
      newName: "Archive",
      withPage: true,
      onUnwritableBacklinks: "ask",
    },
  );
  expect(system.invokeFunction).toHaveBeenCalledTimes(1);
});

test("navigator:action Delete confirms via editor.confirm inside the handler, then deletes", async () => {
  editor.confirm.mockResolvedValue(true);

  await runAction(treeAction("Delete"), {
    tag: "page",
    name: "Weird",
    ref: "Weird",
  });

  expect(editor.confirm).toHaveBeenCalledWith("Delete Weird?");
  expect(space.deletePage).toHaveBeenCalledWith("Weird");
});

test("navigator:action Delete on the open page goes to the index page first, when nothing else was opened", async () => {
  editor.confirm.mockResolvedValue(true);
  editor.getCurrentPath.mockResolvedValue("Weird.md");
  editor.getRecentlyOpenedPages.mockResolvedValue([{ name: "Weird" }]);
  space.listPages.mockResolvedValue([{ name: "Weird" }]);

  await runAction(treeAction("Delete"), {
    tag: "page",
    name: "Weird",
    ref: "Weird",
  });

  expect(editor.navigate).toHaveBeenCalledWith("");
  expect(editor.navigate.mock.invocationCallOrder[0]).toBeLessThan(
    space.deletePage.mock.invocationCallOrder[0],
  );
});

test("navigator:action Delete does nothing when declined", async () => {
  editor.confirm.mockResolvedValue(false);

  await runAction(
    treeAction("Delete"),
    { tag: "document", name: "notes.txt" },
    "notes.txt",
  );

  expect(space.deleteDocument).not.toHaveBeenCalled();
});

test("navigator:action requireMode rw is blocked in read-only mode, before the action ever runs", async () => {
  system.getMode.mockResolvedValue("ro");

  const result = await runAction(treeAction("Rename"), {
    tag: "page",
    name: "Alpha",
  });

  expect(system.invokeFunction).not.toHaveBeenCalled();
  expect(editor.flashNotification).toHaveBeenCalledWith(
    "navigator: Rename is unavailable in read-only mode",
    "error",
  );
  expect(result).toBeUndefined();
});

test("navigator:action for an unknown index or view is a no-op", async () => {
  expect(await runAction(99, { name: "x" })).toBeUndefined();
  expect(
    await builtinHandle("std.tags", "action", { index: 1, obj: {} }),
  ).toBeUndefined();
});

test("navigator:move (drag-drop) renames a page through the same moveByRename path", async () => {
  await builtinHandle("std.spaceTree", "move", {
    obj: { tag: "page", name: "Alpha", ref: "Alpha" },
    newName: "Beta",
  });

  expect(system.invokeFunction).toHaveBeenCalledWith(
    "index.renamePageCommand",
    { oldPage: "Alpha", page: "Beta", onUnwritableBacklinks: "ask" },
  );
});

test("navigator:move moving a folder moves the folder, not a single page", async () => {
  await builtinHandle("std.spaceTree", "move", {
    obj: { isFolder: true, name: "Projects" },
    newName: "Archive",
  });

  expect(system.invokeFunction).toHaveBeenCalledWith(
    "index.renameFolderCommand",
    {
      oldName: "Projects",
      newName: "Archive",
      withPage: false,
      onUnwritableBacklinks: "ask",
    },
  );
  expect(system.invokeFunction).toHaveBeenCalledTimes(1);
});

test("reorder is refused in read-only mode", async () => {
  const { spaceTreeView } = await import("./views/space_tree.ts");
  const onReorder = vi.spyOn(spaceTreeView, "onReorder");
  system.getMode.mockResolvedValue("ro");

  const result = await builtinHandle("std.spaceTree", "reorder", {
    req: { folder: "", name: "B", anchor: "A", position: "before" },
  });

  expect(onReorder).not.toHaveBeenCalled();
  expect(editor.flashNotification).toHaveBeenCalledWith(
    "navigator: Reorder is unavailable in read-only mode",
    "error",
  );
  expect(result).toBeUndefined();
  onReorder.mockRestore();
});

test("reorder passes the request to the view's onReorder", async () => {
  const { spaceTreeView } = await import("./views/space_tree.ts");
  const onReorder = vi
    .spyOn(spaceTreeView, "onReorder")
    .mockResolvedValue(undefined);
  const req = { folder: "", name: "B", anchor: "A", position: "before" };

  await builtinHandle("std.spaceTree", "reorder", { req });

  expect(onReorder).toHaveBeenCalledWith(req);
  expect(builtinMeta("std.spaceTree")!.hasReorder).toBe(true);
  expect(builtinMeta("std.tags")!.hasReorder).toBe(false);
  onReorder.mockRestore();
});

test("Move up/Move down/Reset order are rw-only", () => {
  const actions = builtinMeta("std.spaceTree")!.actions!;
  for (const label of ["Move up", "Move down", "Reset order"]) {
    expect(actions.find((a) => a.label === label)?.requireMode, label).toBe(
      "rw",
    );
  }
});

test("Move up/Move down offer only where there is a sibling to pass, and move before/after it", async () => {
  await resetTreeOrder();
  index.isAvailable.mockResolvedValue(true);
  index.queryLuaObjects.mockImplementation((tag) =>
    Promise.resolve(
      tag === "page"
        ? [
            { name: "A", tag: "page" },
            { name: "B", tag: "page" },
            { name: "C", tag: "page" },
          ]
        : [],
    ),
  );
  space.readPage.mockRejectedValue(new Error("not found"));
  await builtinRows("std.spaceTree");

  const [a, b, c] = (await rowState("std.spaceTree", [
    { tag: "page", name: "A" },
    { tag: "page", name: "B" },
    { tag: "page", name: "C" },
  ])) as any[];
  expect(moves(a)).toEqual([false, true]);
  expect(moves(b)).toEqual([true, true]);
  expect(moves(c)).toEqual([true, false]);

  // Move up on B: before A.
  await runAction(treeAction("Move up"), { tag: "page", name: "B" });
  expect(space.writePage.mock.calls[0][1]).toContain("* B\n* A\n* C\n");
  // Move down on B (order now B, A, C after the write): after A.
  await builtinRows("std.spaceTree");
  space.writePage.mockClear();
  await runAction(treeAction("Move down"), { tag: "page", name: "B" });
  expect(space.writePage.mock.calls[0][1]).toContain("* A\n* B\n* C\n");
});

test("Move up/Move down availability is a lookup, not a rescan per row", async () => {
  await resetTreeOrder();
  index.isAvailable.mockResolvedValue(true);
  // 5,000 rows in 50 folders of 100.
  const names: string[] = [];
  for (let f = 0; f < 50; f++) {
    for (let p = 0; p < 100; p++) names.push(`F${f}/P${p}`);
  }
  index.queryLuaObjects.mockImplementation((tag) =>
    Promise.resolve(
      tag === "page" ? names.map((name) => ({ name, tag: "page" })) : [],
    ),
  );
  space.readPage.mockRejectedValue(new Error("not found"));
  await builtinRows("std.spaceTree");

  const objs = [
    ...names.map((name) => ({ tag: "page", name })),
    { name: "F0", isFolder: true },
    { name: "F9", isFolder: true },
  ];
  treeIndexBuilt.mockClear();
  const states = (await rowState("std.spaceTree", objs)) as any[];
  // Scanning every row for each row's siblings is quadratic: at 25k pages
  // that is seconds per refresh. Availability must come from a lookup, with
  // at most one index per segment.
  expect(treeIndexBuilt.mock.calls.length).toBeLessThanOrEqual(1);
  // Folder-aware: siblings are within a folder, folders count as siblings.
  const at = (name: string) => states[objs.findIndex((o) => o.name === name)];
  expect(moves(at("F0/P0"))).toEqual([false, true]);
  expect(moves(at("F0/P99"))).toEqual([true, false]);
  expect(moves(at("F7/P50"))).toEqual([true, true]);
  expect(moves(at("F0"))).toEqual([false, true]);
  // Plain (uncollated) order puts F9 last at the root.
  expect(moves(at("F9"))).toEqual([true, false]);
});

// A write primes the order cache, which outlives the test that wrote it.
async function resetTreeOrder() {
  const { primeTreeOrder } = await import("./views/space_tree_order.ts");
  primeTreeOrder(new Map(), new Map());
  // A write checks what exists against the file list: the indexed objects.
  space.listPages.mockImplementation(() => index.queryLuaObjects("page", {}));
  space.listDocuments.mockImplementation(() =>
    index.queryLuaObjects("document", {}),
  );
}

async function spaceTreeWith(
  pages: string[],
  documents: string[] = [],
  hiddenPages: string[] = [],
) {
  await resetTreeOrder();
  index.isAvailable.mockResolvedValue(true);
  index.queryLuaObjects.mockImplementation((tag) =>
    Promise.resolve(
      tag === "page"
        ? [
            ...pages.map((name) => ({ name, tag: "page" })),
            ...hiddenPages.map((name) => ({
              name,
              tag: "page",
              pageDecoration: { hide: true },
            })),
          ]
        : documents.map((name) => ({ name, tag: "document" })),
    ),
  );
  space.readPage.mockRejectedValue(new Error("not found"));
  return builtinRows("std.spaceTree");
}

test("std.spaceTree takes icon and hide from the order page's attributes", async () => {
  await resetTreeOrder();
  index.isAvailable.mockResolvedValue(true);
  const pages = ["Docs", "Docs/A", "Fixtures/X", "Fixtures/Y", "Notes"];
  index.queryLuaObjects.mockImplementation((tag) =>
    Promise.resolve(
      tag === "page"
        ? [
            ...pages.map((name) => ({ name, tag: "page" })),
            {
              name: "Library/Space Tree Outline",
              tag: "page",
              lastModified: "attrs-1",
            },
          ]
        : [],
    ),
  );
  space.readPage.mockResolvedValue(
    "* Notes\n* Docs [icon: book-open]\n  * Group [icon: layers]\n* Fixtures [hide: true]\n",
  );

  const rows = (await builtinRows("std.spaceTree")) as any[];
  const hidden = rows.filter((r) => r.obj.isTreeHidden).map((r) => r.obj.name);
  expect(hidden).toEqual(["Fixtures/X", "Fixtures/Y"]);
  expect(rows.map((r) => r.obj.name)).toEqual(
    expect.arrayContaining(["Notes", "Docs", "Docs/A"]),
  );

  const [docs, group, notes] = (await rowState("std.spaceTree", [
    { tag: "page", name: "Docs", ref: "Docs" },
    { isFolder: true, name: "Docs/Group" },
    { tag: "page", name: "Notes", ref: "Notes" },
  ])) as any[];
  expect(docs.icon).toBe("book-open");
  expect(group.icon).toBe("layers");
  expect(notes.icon).toBe("file-text");
});

test("Unhide in tree offers only on a row with its own [hide: true], and removes it", async () => {
  await resetTreeOrder();
  index.isAvailable.mockResolvedValue(true);
  index.queryLuaObjects.mockImplementation((tag) =>
    Promise.resolve(
      tag === "page"
        ? ["Notes", "Fixtures/X", "Library/Space Tree Outline"].map((name) => ({
            name,
            tag: "page",
          }))
        : [],
    ),
  );
  space.readPage.mockResolvedValue("* Notes\n* Fixtures [hide: true]\n");
  await builtinRows("std.spaceTree");

  const [folder, child, notes] = (await rowState("std.spaceTree", [
    { isFolder: true, name: "Fixtures" },
    { tag: "page", name: "Fixtures/X", ref: "Fixtures/X", isTreeHidden: true },
    { tag: "page", name: "Notes", ref: "Notes" },
  ])) as any[];
  expect(offered(folder)).toContain("Unhide in tree");
  expect(offered(folder)).not.toContain("Hide from tree");
  // Hidden by its folder: unhiding is done on the folder.
  expect(offered(child)).not.toContain("Unhide in tree");
  expect(offered(notes)).not.toContain("Unhide in tree");

  await runAction(treeAction("Unhide in tree"), {
    isFolder: true,
    name: "Fixtures",
  });
  expect(space.writePage.mock.calls[0][1]).toMatch(/\* Notes\n\* Fixtures\n$/);
});

function moveUp(name: string, segment: string) {
  return builtinHandle("std.spaceTree", "action", {
    index: treeAction("Move up"),
    obj: { tag: "page", name },
    segment,
  });
}

test("Move up skips a sibling the active segment hides (Content hides Library)", async () => {
  await spaceTreeWith(["Journal", "Meetings", "Library/X"]);

  await moveUp("Meetings", "Content");

  // Anchored on Journal, not the invisible Library; Library stays after Journal.
  expect(space.writePage.mock.calls[0][1]).toContain(
    "* Meetings\n* Journal\n* Library\n",
  );
});

test("Move up skips a hidden page in the Content segment", async () => {
  await spaceTreeWith(["Journal", "Meetings"], [], ["Kite"]);

  await moveUp("Meetings", "Content");

  expect(space.writePage.mock.calls[0][1]).toContain(
    "* Meetings\n* Journal\n* Kite\n",
  );
});

test("Move up with no visible neighbour in the segment writes nothing", async () => {
  await spaceTreeWith(["Meetings", "Library/X"]);

  // Nor is it offered: in its own segment (Content) Meetings has nothing above.
  const [state] = (await rowState("std.spaceTree", [
    { tag: "page", name: "Meetings" },
  ])) as any[];
  expect(moves(state)).toEqual([false, false]);

  await moveUp("Meetings", "Content");

  expect(space.writePage).not.toHaveBeenCalled();
});

test("Move down in a segment counts a folder visible through its children", async () => {
  await spaceTreeWith(["Alpha", "Projects/x"], [], ["Beta"]);

  await builtinHandle("std.spaceTree", "action", {
    index: treeAction("Move down"),
    obj: { tag: "page", name: "Alpha" },
    segment: "Content",
  });

  // Past Projects (shown in Content through its page), not the hidden Beta.
  expect(space.writePage.mock.calls[0][1]).toContain(
    "* Beta\n* Projects\n* Alpha\n",
  );
});

test("navigator:move is a no-op for a view with no onMove", async () => {
  const result = await builtinHandle("std.tags", "move", {
    obj: {},
    newName: "x",
  });
  expect(result).toBeUndefined();
  expect(system.invokeFunction).not.toHaveBeenCalled();
});

test("std.pageHistory lists revisions newest-first with an uncommitted pseudo-entry", async () => {
  editor.getCurrentPath.mockResolvedValue("Projects/Alpha.md");
  space.listRevisions.mockResolvedValue({
    mode: "managed",
    uncommitted: true,
    more: false,
    revisions: [
      {
        rev: "b".repeat(40),
        timestamp: 2000,
        author: "bob",
        message: "edit",
        added: 12,
        removed: 3,
      },
      { rev: "a".repeat(40), timestamp: 1000, author: "alice", message: "add" },
    ],
  });
  const rows = await builtinRows("std.pageHistory");
  expect((rows as any[])[0].obj.name).toBe("@uncommitted");
  expect((rows as any[])[0].primary).toBe("Uncommitted changes");
  expect((rows as any[])[1].obj.rev).toBe("b".repeat(40));
  expect((rows as any[])[1].primary).toBe("bob");
  expect((rows as any[])[1].description).toBeUndefined();
  expect((rows as any[])[1].decorations).toEqual([
    { text: "+12 −3", position: "right" },
    { text: expect.any(String), title: expect.any(String), position: "right" },
  ]);
  expect((rows as any[])[2].decorations).toEqual([
    { text: expect.any(String), title: expect.any(String), position: "right" },
  ]);
  const timeDecoration = (rows as any[])[1].decorations[1];
  expect(timeDecoration.text).toMatch(/ago$|^(yesterday|now)$/);
  expect(timeDecoration.title).toMatch(
    /^[A-Za-z]{3} \d{1,2}, \d{4} \d{2}:\d{2}$/,
  );
  expect(space.listRevisions).toHaveBeenCalledWith(
    "Projects/Alpha.md",
    undefined,
  );
});

test("std.pageHistory surfaces an unreachable server as an error, not emptiness", async () => {
  editor.getCurrentPath.mockResolvedValue("note.md");
  space.listRevisions.mockRejectedValue(
    Object.assign(new Error("Revisions request failed: 502"), { status: 502 }),
  );
  const result = await builtinRows("std.pageHistory");
  expect((result as any).error).toMatch(/offline/i);
});

test("std.pageHistory reports a disabled space distinctly from an empty one", async () => {
  editor.getCurrentPath.mockResolvedValue("note.md");
  space.listRevisions.mockResolvedValue({
    mode: "disabled",
    uncommitted: false,
    more: false,
    revisions: [],
  });
  // A setting, not a failure: a neutral notice rather than an error
  const result = await builtinRows("std.pageHistory");
  expect((result as any).error).toBeUndefined();
  expect((result as any).notice.title).toMatch(/history is off/i);

  space.listRevisions.mockResolvedValue({
    mode: "managed",
    uncommitted: false,
    more: false,
    revisions: [],
  });
  expect(await builtinRows("std.pageHistory")).toEqual([]);
});

test("std.spaceLog surfaces an unreachable server as an error", async () => {
  space.getSpaceLog.mockRejectedValue(
    Object.assign(new Error("Revisions request failed: 502"), { status: 502 }),
  );
  const result = await builtinRows("std.spaceLog");
  expect((result as any).error).toMatch(/offline/i);
});

test("std.spaceLog forwards the typed phrase to the server", async () => {
  space.getSpaceLog.mockResolvedValue({
    mode: "managed",
    more: false,
    uncommitted: [],
    commits: [],
  });
  await builtinRows("std.spaceLog", { phrase: "Claude" });
  expect(space.getSpaceLog).toHaveBeenCalledWith(undefined, "Claude");
});

test("std.spaceLog nests touched files under their commit", async () => {
  space.getSpaceLog.mockResolvedValue({
    mode: "managed",
    more: false,
    commits: [
      {
        rev: "c".repeat(40),
        timestamp: 3000,
        author: "alice",
        message: "add stuff",
        added: 20,
        removed: 5,
        files: [
          { path: "index.md", status: "modified" },
          { path: "Projects/Alpha.md", status: "modified" },
        ],
      },
    ],
  });
  const rows = await builtinRows("std.spaceLog");
  expect((rows as any[])[0].obj.name).toBe("c".repeat(40));
  expect((rows as any[])[0].primary).toBe("add stuff");
  expect((rows as any[])[0].description).toBeUndefined();
  expect((rows as any[])[0].decorations).toEqual([
    { text: "alice", position: "right" },
    { text: "+20 −5", position: "right" },
    { text: expect.any(String), title: expect.any(String), position: "right" },
  ]);
  expect((rows as any[])[1].obj.name).toBe(`${"c".repeat(40)}/index.md`);
  expect((rows as any[])[1].primary).toBe("index.md");
  expect((rows as any[])[1].decorations).toBeUndefined();
  expect((rows as any[])[2].obj.name).toBe(
    `${"c".repeat(40)}/Projects∕Alpha.md`,
  );
});

test("std.pageHistory select previews a color-coded diff by default", async () => {
  space.getRevisionDiff.mockResolvedValue(
    "@@ -1,2 +1,2 @@\n-old line < b\n+new line\n context\n",
  );
  const obj = {
    name: "a".repeat(40),
    rev: "a".repeat(40),
    page: "note.md",
    author: "alice",
    message: "add stuff",
    timestamp: 2000,
    added: 12,
    removed: 3,
  };

  const selectResult = await builtinHandle("std.pageHistory", "select", {
    obj,
  });

  expect(space.getRevisionDiff).toHaveBeenCalledWith("note.md", "a".repeat(40));
  // The diff is enough on its own: the full content isn't fetched up front.
  expect(space.getRevision).not.toHaveBeenCalled();
  const preview = currentPreview()!;
  // Header: page @ short-rev — author · time · diff; message on its own line.
  expect(preview.header).toContain("note.md @ aaaaaaaa");
  expect(preview.header).toContain("alice");
  expect(preview.header).toContain("+12 −3");
  expect(preview.message).toBe("add stuff");
  expect(preview.path).toBe("note.md");
  expect(preview.rev).toBe("a".repeat(40));
  // Each line classed by its leading character; a context line gets none, so
  // it renders without a class attribute rather than an empty one.
  expect(preview.diff).toEqual([
    { text: "@@ -1,2 +1,2 @@", cssClass: "sb-revision-diff-hunk" },
    { text: "-old line < b", cssClass: "sb-revision-diff-del" },
    { text: "+new line", cssClass: "sb-revision-diff-add" },
    { text: " context", cssClass: undefined },
  ]);
  // A click open takes focus, so Escape works without clicking in first.
  expect(preview.focus).toBe(true);
  expect(selectResult).toBe(false);
});

test("std.pageHistory's preview offers Restore, and not in read-only mode", async () => {
  space.getRevisionDiff.mockResolvedValue("@@ -1 +1 @@\n-old\n+new\n");
  const obj = { name: "a".repeat(40), rev: "a".repeat(40), page: "note.md" };

  await builtinHandle("std.pageHistory", "select", { obj });
  expect(currentPreview()!.canRestore).toBe(true);

  system.getMode.mockResolvedValue("ro");
  await builtinHandle("std.pageHistory", "select", { obj });
  const preview = currentPreview()!;
  expect(preview.canRestore).toBe(false);
  expect(preview.diff).toHaveLength(3);
});

test("std.pageHistory's Space-key peek previews without stealing focus from the dock", async () => {
  space.getRevisionDiff.mockResolvedValue("@@ -1 +1 @@\n-old\n+new\n");
  const obj = { name: "a".repeat(40), rev: "a".repeat(40), page: "note.md" };

  const keyResult = await builtinHandle("std.pageHistory", "key", {
    key: " ",
    obj,
  });

  // Unlike `select`, a peek must not move focus into the panel -- doing so
  // would break arrow-key navigation in the dock.
  expect(currentPreview()!.focus).toBe(false);
  expect(keyResult).toBe(false);
});

test("std.spaceLog heads the log with an uncommitted pseudo-commit", async () => {
  space.getSpaceLog.mockResolvedValue({
    mode: "managed",
    more: false,
    uncommitted: [
      { path: "index.md", status: "modified" },
      { path: "Projects/Alpha.md", status: "added" },
    ],
    commits: [
      {
        rev: "c".repeat(40),
        timestamp: 1000,
        author: "alice",
        message: "add stuff",
        added: 1,
        removed: 0,
        files: [{ path: "index.md", status: "modified" }],
      },
    ],
  });

  const rows = (await builtinRows("std.spaceLog")) as any[];

  expect(rows[0].primary).toBe("Uncommitted changes");
  expect(rows[0].decorations).toBeUndefined();
  expect(rows[0].obj.rev).toBe("@uncommitted");
  expect(rows[1].primary).toBe("index.md");
  expect(rows[2].primary).toBe("Projects/Alpha.md");
  expect(rows[3].primary).toBe("add stuff");

  // Selecting one previews the working-tree change -- no revision to ask for,
  // and nothing to restore.
  space.getRevisionDiff.mockResolvedValue("@@ -1 +1 @@\n-old\n+new\n");
  const result = await builtinHandle("std.spaceLog", "select", {
    obj: rows[1].obj,
  });

  expect(space.getRevisionDiff).toHaveBeenCalledWith("index.md");
  const preview = currentPreview()!;
  expect(preview.header).toBe("index.md — uncommitted");
  expect(preview.canRestore).toBe(false);
  // No revision means no full-content pane to toggle to either.
  expect(preview.rev).toBeUndefined();
  expect(result).toBe(false);
});

test("std.spaceLog previews a page child row and expands a bare commit row", async () => {
  space.getRevisionDiff.mockResolvedValue("@@ -1 +1 @@\n-old\n+new\n");
  const fileResult = await builtinHandle("std.spaceLog", "select", {
    obj: {
      name: `${"c".repeat(40)}/Projects∕Alpha.md`,
      rev: "c".repeat(40),
      file: "Projects/Alpha.md",
      author: "alice",
      message: "add stuff",
      timestamp: 2000,
    },
  });
  expect(space.getRevisionDiff).toHaveBeenCalledWith(
    "Projects/Alpha.md",
    "c".repeat(40),
  );
  expect(currentPreview()!.header).toContain("Projects/Alpha.md @ cccccccc");
  expect(currentPreview()!.header).toContain("alice");
  expect(currentPreview()!.canRestore).toBe(true);
  expect(editor.navigate).not.toHaveBeenCalled();
  expect(fileResult).toBe(false);

  // An attachment has no diff worth showing and nothing text-restorable.
  closePreview();
  const assetResult = await builtinHandle("std.spaceLog", "select", {
    obj: {
      name: `${"c".repeat(40)}/logo.png`,
      rev: "c".repeat(40),
      file: "logo.png",
    },
  });
  expect(assetResult).toBe(false);
  expect(currentPreview()).toBeUndefined();

  editor.navigate.mockClear();
  const commitResult = await builtinHandle("std.spaceLog", "select", {
    obj: { name: "c".repeat(40), rev: "c".repeat(40) },
  });
  expect(editor.navigate).not.toHaveBeenCalled();
  // Not `false`: the panel opens the row up rather than just staying put.
  expect(commitResult).toBe(EXPAND_ROW);
});

test("std.pageHistory offers Load more and appends the next page", async () => {
  editor.getCurrentPath.mockResolvedValue("note.md");
  space.listRevisions.mockResolvedValueOnce({
    mode: "managed",
    uncommitted: false,
    more: true,
    revisions: [
      { rev: "a".repeat(40), timestamp: 3000, author: "alice", message: "m3" },
    ],
  });
  let rows = (await builtinRows("std.pageHistory")) as any[];
  expect(rows.at(-1).obj.name).toBe("@more");
  expect(rows.at(-1).primary).toBe("Load more…");

  space.listRevisions.mockResolvedValueOnce({
    mode: "managed",
    uncommitted: false,
    more: false,
    revisions: [
      { rev: "b".repeat(40), timestamp: 2000, author: "bob", message: "m2" },
    ],
  });
  await builtinHandle("std.pageHistory", "select", {
    obj: { name: "@more", page: "note.md" },
  });
  expect(space.listRevisions).toHaveBeenLastCalledWith(
    "note.md",
    "a".repeat(40),
  );

  rows = (await builtinRows("std.pageHistory")) as any[];
  expect(rows.map((r) => r.obj.rev)).toEqual(["a".repeat(40), "b".repeat(40)]);
  expect(rows.some((r) => r.obj.name === "@more")).toBe(false);
});

test("std.spaceLog offers Load more and appends the next page, keyed on the cursor commit", async () => {
  space.getSpaceLog.mockResolvedValueOnce({
    mode: "managed",
    more: true,
    uncommitted: [],
    commits: [
      {
        rev: "c".repeat(40),
        timestamp: 3000,
        author: "alice",
        message: "m3",
        files: [{ path: "note.md", status: "modified" }],
      },
    ],
  });
  let rows = (await builtinRows("std.spaceLog")) as any[];
  expect(rows.at(-1).obj.name).toBe("@more");
  expect(rows.at(-1).primary).toBe("Load more…");

  space.getSpaceLog.mockResolvedValueOnce({
    mode: "managed",
    more: false,
    uncommitted: [],
    commits: [
      {
        rev: "d".repeat(40),
        timestamp: 2000,
        author: "bob",
        message: "m2",
        files: [],
      },
    ],
  });
  await builtinHandle("std.spaceLog", "select", {
    obj: { name: "@more" },
  });
  expect(space.getSpaceLog).toHaveBeenLastCalledWith("c".repeat(40), undefined);

  rows = (await builtinRows("std.spaceLog")) as any[];
  expect(rows.map((r) => r.obj.rev)).toEqual([
    "c".repeat(40),
    "c".repeat(40),
    "d".repeat(40),
  ]);
  expect(rows.some((r) => r.obj.name === "@more")).toBe(false);
});

test("read members retain Git views while revision history stays hidden", () => {
  setRevisionsAvailable(false, true);
  expect(builtinMeta("std.pageHistory")).toBeUndefined();
  expect(builtinMeta("std.spaceLog")).toBeUndefined();
  expect(builtinMeta("std.gitStatus")?.title).toBe("Git status");
  expect(builtinMeta("std.gitConflicts")?.title).toBe("Git conflicts");
});

describe("std.spaceTree folders", () => {
  const NEW_FOLDER = treeAction("New folder here");
  const DELETE_FOLDER = treeAction("Delete folder");

  test("empty folders from the server become folder rows", async () => {
    space.listFolders.mockResolvedValue(["Projects", "Archive"]);
    const rows = (await spaceTreeWith(["Projects/Plan"])) as any[];
    expect(
      rows.map((r) => [r.obj.name, r.obj.isFolder ?? false]),
    ).toContainEqual(["Archive", true]);
    expect(rows.some((r) => r.obj.name === "Projects")).toBe(false);
  });

  test("a create phrase ending in / makes a folder, when the server keeps them", async () => {
    space.listFolders.mockResolvedValue([]);
    await spaceTreeWith(["index"]);
    await builtinHandle("std.spaceTree", "create", { phrase: "Projects/New/" });
    expect(space.createFolder).toHaveBeenCalledWith("Projects/New");
    expect(editor.navigate).not.toHaveBeenCalled();
  });

  test("a create phrase ending in / explains itself on an older server", async () => {
    space.listFolders.mockResolvedValue(null);
    await spaceTreeWith(["index"]);
    await builtinHandle("std.spaceTree", "create", { phrase: "Projects/" });
    expect(space.createFolder).not.toHaveBeenCalled();
    expect(editor.flashNotification).toHaveBeenCalledWith(
      expect.stringContaining("empty folders"),
      "error",
    );
  });

  test("New folder here prompts under the folder", async () => {
    space.listFolders.mockResolvedValue([]);
    await spaceTreeWith(["Projects/Plan"]);
    editor.prompt.mockResolvedValue("Projects/Archive/");
    await runAction(NEW_FOLDER, { name: "Projects", isFolder: true });
    expect(editor.prompt).toHaveBeenCalledWith("New folder name:", "Projects/");
    expect(space.createFolder).toHaveBeenCalledWith("Projects/Archive");
  });

  test("Delete folder asks, then deletes it and everything in it at once", async () => {
    space.listFolders.mockResolvedValue(["Projects", "Projects/Old", "Other"]);
    await spaceTreeWith(["Projects/Plan"]);
    space.listFiles.mockResolvedValue([
      { name: "Projects/Plan.md" },
      { name: "Projects/Old/logo.png" },
      { name: "Projects.md" },
    ]);
    editor.confirm.mockResolvedValue(true);

    await runAction(DELETE_FOLDER, {
      name: "Projects",
      ref: "Projects",
      isFolder: true,
    });

    expect(editor.confirm).toHaveBeenCalledWith(
      "Delete Projects and the 1 page and 1 document in it?",
      { destructive: true },
    );
    expect(space.deleteFolder.mock.calls).toEqual([
      ["Projects", { recursive: true }],
    ]);
    expect(space.deleteFile).not.toHaveBeenCalled();
  });

  test("Delete folder moves the editor off a page inside it first", async () => {
    space.listFolders.mockResolvedValue(["Projects"]);
    await spaceTreeWith(["Projects/Plan", "Journal", "Projects/Old"]);
    space.listFiles.mockResolvedValue([{ name: "Projects/Plan.md" }]);
    editor.confirm.mockResolvedValue(true);
    editor.getCurrentPath.mockResolvedValue("Projects/Plan.md");
    editor.getRecentlyOpenedPages.mockResolvedValue([
      { name: "Projects/Old" },
      { name: "Gone" },
      { name: "Journal" },
    ]);
    space.listPages.mockResolvedValue([
      { name: "Projects/Plan" },
      { name: "Projects/Old" },
      { name: "Journal" },
    ]);
    const order: string[] = [];
    editor.navigate.mockImplementation(async (to) => {
      order.push(`navigate ${to}`);
    });
    space.deleteFolder.mockImplementation(async (name) => {
      order.push(`delete ${name}`);
    });

    await runAction(DELETE_FOLDER, { name: "Projects", isFolder: true });

    expect(order).toEqual(["navigate Journal", "delete Projects"]);
  });

  test("Delete folder leaves the editor alone when it shows something else", async () => {
    space.listFolders.mockResolvedValue(["Projects"]);
    await spaceTreeWith(["Projects/Plan"]);
    space.listFiles.mockResolvedValue([{ name: "Projects/Plan.md" }]);
    editor.confirm.mockResolvedValue(true);
    editor.getCurrentPath.mockResolvedValue("Projects.md");

    await runAction(DELETE_FOLDER, { name: "Projects", isFolder: true });

    expect(editor.navigate).not.toHaveBeenCalled();
    expect(space.deleteFolder).toHaveBeenCalled();
  });

  test("Delete folder on an empty folder doesn't ask", async () => {
    space.listFolders.mockResolvedValue(["Empty"]);
    await spaceTreeWith([]);
    space.listFiles.mockResolvedValue([]);

    await runAction(DELETE_FOLDER, { name: "Empty", isFolder: true });

    expect(editor.confirm).not.toHaveBeenCalled();
    expect(space.deleteFolder).toHaveBeenCalledWith("Empty", {
      recursive: true,
    });
  });
});

describe("std.spaceTree upload", () => {
  test('hands the folder to the editor\'s upload, the top of the space as ""', async () => {
    await runAction(treeAction("Upload document here"), {
      name: "Projects",
      isFolder: true,
    });
    await runAction(treeAction("Upload document here"), {
      name: "",
      isFolder: true,
    });

    expect(system.invokeFunction.mock.calls).toEqual([
      ["editor.uploadFileTo", "Projects"],
      ["editor.uploadFileTo", ""],
    ]);
  });
});

describe("std.spaceTree root actions", () => {
  test("only creating and uploading are offered on the top of the space", () => {
    expect(
      (builtinMeta("std.spaceTree")?.actions ?? [])
        .filter((action) => action.root)
        .map((action) => action.label),
    ).toEqual(["New page here", "New folder here", "Upload document here"]);
  });
});

describe("lazy revision views", () => {
  test("eager metadata matches loaded view definitions", async () => {
    setRevisionsAvailable(true, true);
    for (const name of [
      "std.pageHistory",
      "std.spaceLog",
      "std.recentChanges",
      "std.gitStatus",
      "std.gitConflicts",
    ]) {
      const eager = builtinMeta(name);
      expect(eager).toBeDefined();
      await builtinHandle(name, "rowState", { objs: [] });
      const loaded = builtinMeta(name);
      expect(loaded).toEqual(eager);
    }
  });
});
