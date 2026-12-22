import type {
  FileMeta,
  PageMeta,
} from "@silverbulletmd/silverbullet/type/index";
import YAML from "js-yaml";
import { describe, expect, test } from "vitest";
import { parseMarkdown } from "../../client/markdown_parser/parser.ts";
import { CheckedSpacePrimitives } from "../../client/spaces/checked_space_primitives.ts";
import type {
  SpaceListing,
  SpacePrimitives,
} from "../../client/spaces/space_primitives.ts";
import { createMockSystem } from "../../plug-api/system_mock.ts";
import { indexPage } from "./indexer.ts";
import {
  batchRenameFiles,
  renameDocumentCommand,
  renameFolderCommand,
  renamePageCommand,
  renamePrefixCommand,
} from "./refactor.ts";
import { requalifyAfterSave } from "./requalify.ts";

async function indexPageForTest(
  name: string,
  text: string,
  perm: "ro" | "rw" = "rw",
) {
  const meta: PageMeta = {
    ref: name,
    tag: "page",
    name,
    perm,
    lastModified: "2026-08-18T00:00:00Z",
    created: "",
  };
  const tree = parseMarkdown(text);
  await indexPage({ name, tree, meta, text });
}

/** Indexes queued pages in the background, as the client's index queue
 * consumer does; `costMs` stands in for the time real indexing takes. */
function startIndexWorker(
  { mq, space }: ReturnType<typeof createMockSystem>,
  costMs = 0,
) {
  return mq.subscribe(
    "indexQueue",
    { batchSize: 10, pollInterval: 50 },
    async (messages) => {
      await new Promise((resolve) => setTimeout(resolve, costMs));
      for (const { body } of messages) {
        const path = typeof body === "string" ? body : body.path;
        if (!path.endsWith(".md")) continue;
        const name = path.slice(0, -3);
        try {
          await indexPageForTest(name, (await space.readPage(name)).text);
        } catch {
          // Deleted since it was queued
        }
      }
      await mq.batchAck(
        "indexQueue",
        messages.map((m) => m.id),
      );
    },
  );
}

test("cross-folder rename rewrites only the URL of relative markdown links", async () => {
  const { space, system } = createMockSystem();
  system.registerSyscalls([], {
    "editor.save": () => {},
    "editor.getCurrentPage": () => "Unrelated/Page",
    "editor.getCurrentPath": () => "Unrelated/Page",
    "editor.flashNotification": () => {},
    "editor.navigate": () => {},
  });

  const text =
    "See [the target](../Sub/Target) for details, [[Sub/Target]] and [abs](/Sub/Target).";
  await space.writePage("Old/Note", text);
  await indexPageForTest("Old/Note", text);

  const ok = await batchRenameFiles([["Old/Note.md", "Deep/Sub/Note.md"]]);
  expect(ok).toBe(true);

  const { text: newText } = await space.readPage("Deep/Sub/Note");
  expect(newText).toBe(
    "See [the target](../../Sub/Target) for details, [[Sub/Target]] and [abs](/Sub/Target).",
  );
});

test("moving a page rewrites links to its moved image and moves the image back with the page", async () => {
  const { space, system } = createMockSystem();
  system.registerSyscalls([], {
    "editor.save": () => {},
    "editor.getCurrentPage": () => "Unrelated/Page",
    "editor.getCurrentPath": () => "Unrelated/Page",
    "editor.flashNotification": () => {},
    "editor.navigate": () => {},
  });

  const original = "![[Inbox/photo.jpg]] and ![image](photo.jpg)";
  await space.writePage("Inbox/sample", original);
  await space.writeDocument("Inbox/photo.jpg", new Uint8Array([1, 2, 3]));
  await indexPageForTest("Inbox/sample", original);

  expect(
    await batchRenameFiles([["Inbox/sample.md", "Journal/2026/09/sample.md"]]),
  ).toBe(true);
  const moved = (await space.readPage("Journal/2026/09/sample")).text;
  expect(moved).toBe("![[Journal/2026/09/photo.jpg]] and ![image](photo.jpg)");
  expect(
    (await (globalThis as any).syscall("space.listDocuments")).map(
      (doc: { name: string }) => doc.name,
    ),
  ).toEqual(["Journal/2026/09/photo.jpg"]);

  await indexPageForTest("Journal/2026/09/sample", moved);
  expect(
    await batchRenameFiles([["Journal/2026/09/sample.md", "Inbox/sample.md"]]),
  ).toBe(true);
  expect((await space.readPage("Inbox/sample")).text).toBe(original);
  expect(
    (await (globalThis as any).syscall("space.listDocuments")).map(
      (doc: { name: string }) => doc.name,
    ),
  ).toEqual(["Inbox/photo.jpg"]);
});

test("cross-folder rename leaves an @mention's text byte-identical", async () => {
  const { space, system } = createMockSystem();
  system.registerSyscalls([], {
    "editor.save": () => {},
    "editor.getCurrentPage": () => "Unrelated/Page",
    "editor.getCurrentPath": () => "Unrelated/Page",
    "editor.flashNotification": () => {},
    "editor.navigate": () => {},
  });

  await (globalThis as any).syscall("index.indexObjects", "People/Pete Smith", [
    {
      ref: "People/Pete Smith",
      tag: "page",
      name: "People/Pete Smith",
      tags: ["recipient"],
      aliases: ["PeteSmith"],
    },
  ]);

  const text = "Hello @PeteSmith, how are you?";
  await space.writePage("Old/Note", text);
  await indexPageForTest("Old/Note", text);

  const ok = await batchRenameFiles([["Old/Note.md", "New/Note.md"]]);
  expect(ok).toBe(true);

  const { text: newText } = await space.readPage("New/Note");
  expect(newText).toBe(text);
});

test("renaming a recipient page never touches pages that only @mention it", async () => {
  const { space, system } = createMockSystem();
  system.registerSyscalls([], {
    "editor.save": () => {},
    "editor.getCurrentPage": () => "Unrelated/Page",
    "editor.getCurrentPath": () => "Unrelated/Page",
    "editor.flashNotification": () => {},
    "editor.navigate": () => {},
  });

  const petePage = "---\ntags: recipient\n---\n\nPete's page.\n";
  await space.writePage("People/Pete Smith", petePage);
  await indexPageForTest("People/Pete Smith", petePage);

  const text = "Hello @PeteSmith, how are you?";
  await space.writePage("Notes", text);
  await indexPageForTest("Notes", text);

  // Mentions are documented as not rewritten on rename, so the mentioning
  // page must not even be written back byte-identically (mtime/sync churn).
  const writes: string[] = [];
  const origSyscall = (globalThis as any).syscall;
  (globalThis as any).syscall = (name: string, ...args: any[]) => {
    if (name === "space.writePage") writes.push(args[0]);
    return origSyscall(name, ...args);
  };
  try {
    const ok = await batchRenameFiles([
      ["People/Pete Smith.md", "People/Pete Jones.md"],
    ]);
    expect(ok).toBe(true);
  } finally {
    (globalThis as any).syscall = origSyscall;
  }

  const { text: newText } = await space.readPage("Notes");
  expect(newText).toBe(text);
  expect(writes).not.toContain("Notes");
});

test("renaming a page rewrites links inside frontmatter text", async () => {
  const { space, system } = createMockSystem();
  system.registerSyscalls([], {
    "editor.save": () => {},
    "editor.getCurrentPage": () => "Unrelated/Page",
    "editor.getCurrentPath": () => "Unrelated/Page",
    "editor.flashNotification": () => {},
    "editor.navigate": () => {},
  });

  await space.writePage("Person/Alice", "Alice");
  await indexPageForTest("Person/Alice", "Alice");
  const notes =
    '---\nnote: "ask [[Person/Alice]] and [[Person/Alice|her]] first"\nrefs:\n- "via [[Person/Alice]]"\n- plain [[Person/Alice]]\nsummary: plain [[Person/Alice]] too\n---\nBody\n';
  await space.writePage("Notes", notes);
  await indexPageForTest("Notes", notes);

  const ok = await batchRenameFiles([["Person/Alice.md", "People/Alice.md"]]);
  expect(ok).toBe(true);

  const { text } = await space.readPage("Notes");
  expect(text).toBe(
    '---\nnote: "ask [[People/Alice]] and [[People/Alice|her]] first"\nrefs:\n- "via [[People/Alice]]"\n- plain [[People/Alice]]\nsummary: plain [[People/Alice]] too\n---\nBody\n',
  );
});

async function renameAliceIn(page: string, newName: string): Promise<string> {
  const { space, system } = createMockSystem();
  system.registerSyscalls([], {
    "editor.save": () => {},
    "editor.getCurrentPage": () => "Unrelated/Page",
    "editor.getCurrentPath": () => "Unrelated/Page",
    "editor.flashNotification": () => {},
    "editor.navigate": () => {},
  });
  await space.writePage("Person/Alice", "Alice");
  await indexPageForTest("Person/Alice", "Alice");
  await space.writePage("Notes", page);
  await indexPageForTest("Notes", page);
  expect(await batchRenameFiles([["Person/Alice.md", `${newName}.md`]])).toBe(
    true,
  );
  return (await space.readPage("Notes")).text;
}

test("rename keeps a single-quoted frontmatter value valid when the new name has an apostrophe", async () => {
  const text = await renameAliceIn(
    "---\nnote: 'see [[Person/Alice]] first'\nref: '[[Person/Alice]]'\n---\nBody\n",
    "People/Alice's Notes",
  );
  expect(text).toBe(
    "---\nnote: 'see [[People/Alice''s Notes]] first'\nref: '[[People/Alice''s Notes]]'\n---\nBody\n",
  );
});

test("rename re-quotes a plain frontmatter value that the new name would break", async () => {
  const text = await renameAliceIn(
    "---\nsummary: plain [[Person/Alice]] and [[Person/Alice|her]] too\n---\nBody\n",
    "People/Meeting: Q3",
  );
  expect(text).toBe(
    '---\nsummary: "plain [[People/Meeting: Q3]] and [[People/Meeting: Q3|her]] too"\n---\nBody\n',
  );
});

test("rename keeps frontmatter list items valid", async () => {
  const text = await renameAliceIn(
    "---\nrefs:\n- 'via [[Person/Alice]]'\n- plain [[Person/Alice]]\n---\nBody\n",
    "People/Bob's Meeting: Q3",
  );
  expect(text).toBe(
    "---\nrefs:\n- 'via [[People/Bob''s Meeting: Q3]]'\n- \"plain [[People/Bob's Meeting: Q3]]\"\n---\nBody\n",
  );
});

test("rename leaves frontmatter values that stay valid byte-identical apart from the link", async () => {
  const text = await renameAliceIn(
    '---\nnote: "see [[Person/Alice]]"  # keep\nplain: x [[Person/Alice]]\nref: "[[Person/Alice]]"\n---\nBody\n',
    "People/Alice's Notes",
  );
  expect(text).toBe(
    '---\nnote: "see [[People/Alice\'s Notes]]"  # keep\nplain: x [[People/Alice\'s Notes]]\nref: "[[People/Alice\'s Notes]]"\n---\nBody\n',
  );
});

test("rename keeps a trailing comment when it re-quotes a value", async () => {
  const text = await renameAliceIn(
    "---\nplain: x [[Person/Alice]] # why\nsingle: 'see [[Person/Alice]]'   # keep\ndouble: \"[[Person/Alice]]\" # same\nlist:\n- plain [[Person/Alice]]  # item\n---\nBody\n",
    "People/Bob's Meeting: Q3",
  );
  expect(text).toBe(
    "---\nplain: \"x [[People/Bob's Meeting: Q3]]\" # why\nsingle: 'see [[People/Bob''s Meeting: Q3]]'   # keep\ndouble: \"[[People/Bob's Meeting: Q3]]\" # same\nlist:\n- \"plain [[People/Bob's Meeting: Q3]]\"  # item\n---\nBody\n",
  );
});

describe("rename never corrupts a YAML block", () => {
  const body = "\nBody [[Person/Alice]]\n";
  const cases: [string, string][] = [
    ["a flow sequence", "refs: ['[[Person/Alice]]', 'x']"],
    ["a multi-line quoted scalar", "note: 'see [[Person/Alice]]\n  more'"],
    [
      "a plain scalar with a continuation line",
      "note: see [[Person/Alice]]\n  and more",
    ],
  ];
  for (const [name, yaml] of cases) {
    test(`${name} stays valid`, async () => {
      const text = await renameAliceIn(
        `---\n${yaml}\n---${body}`,
        "People/Bob's Meeting: Q3",
      );
      const m = /^---\n([\s\S]*)\n---/.exec(text)!;
      expect(YAML.load(m[1])).toEqual(YAML.load(yaml));
      // The rest of the page is still renamed
      expect(text.endsWith("Body [[People/Bob's Meeting: Q3]]\n")).toBe(true);
    });
  }
});

test("rename keeps data block values valid and leaves body text alone", async () => {
  const text = await renameAliceIn(
    "```#contact\nname: Bob\nnote: 'met [[Person/Alice]]'\n```\nnote: 'see [[Person/Alice]]'\n",
    "People/Alice's Notes",
  );
  expect(text).toBe(
    "```#contact\nname: Bob\nnote: 'met [[People/Alice''s Notes]]'\n```\nnote: 'see [[People/Alice's Notes]]'\n",
  );
});

test("moving a page to another folder keeps bare and suffix links pointing at it", async () => {
  const mock = createMockSystem();
  const { space, system, eventHook, spacePrimitives } = mock;
  await spacePrimitives.enable();
  const worker = startIndexWorker(mock);
  system.registerSyscalls([], {
    "editor.save": () => {},
    "editor.getCurrentPage": () => "Unrelated/Page",
    "editor.getCurrentPath": () => "Unrelated/Page",
    "editor.flashNotification": () => {},
    "editor.navigate": () => {},
  });
  // As in the index plug: a write that creates a page requalifies collisions
  eventHook.addLocalListener("page:saved", requalifyAfterSave);

  await space.writePage("Old/Group/Target", "# Target\n");
  const bare = "See [[Target]] and [[Group/Target]].";
  await space.writePage("Notes/Bare", bare);
  await indexPageForTest("Notes/Bare", bare);

  const ok = await batchRenameFiles([
    ["Old/Group/Target.md", "New/Group/Target.md"],
  ]);
  expect(ok).toBe(true);

  // The moved page keeps its name, so the brief moment both copies exist is
  // not a collision to requalify: the links must follow the page (written in
  // the default full-path format), never freeze onto the old one.
  expect((await space.readPage("Notes/Bare")).text).toBe(
    "See [[New/Group/Target]] and [[Group/Target]].",
  );
  worker.stop();
});

test("a rename that creates a real name collision still requalifies the other page's links", async () => {
  const mock = createMockSystem();
  const { space, system, eventHook, spacePrimitives } = mock;
  await spacePrimitives.enable();
  const worker = startIndexWorker(mock);
  system.registerSyscalls([], {
    "editor.save": () => {},
    "editor.getCurrentPage": () => "Unrelated/Page",
    "editor.getCurrentPath": () => "Unrelated/Page",
    "editor.flashNotification": () => {},
    "editor.navigate": () => {},
  });
  eventHook.addLocalListener("page:saved", requalifyAfterSave);

  await space.writePage("C/Notes", "# Notes\n");
  await space.writePage("A/Foo", "# Foo\n");
  const home = "See [[Notes]].";
  await space.writePage("Home", home);
  await indexPageForTest("Home", home);

  expect(await batchRenameFiles([["A/Foo.md", "B/Notes.md"]])).toBe(true);

  // B/Notes is new to the name, so links that meant C/Notes are qualified
  expect((await space.readPage("Home")).text).toBe("See [[C/Notes]].");
  worker.stop();
});

test("a rename waits for the index to catch up with files changed outside the editor", async () => {
  const mock = createMockSystem();
  const { space, system, eventHook, spacePrimitives, mq } = mock;
  await spacePrimitives.enable();
  system.registerSyscalls([], {
    "editor.save": () => {},
    "editor.getCurrentPage": () => "Unrelated/Page",
    "editor.getCurrentPath": () => "Unrelated/Page",
    "editor.flashNotification": () => {},
    "editor.navigate": () => {},
  });
  // As in the client: a listing that finds changed files queues them, and a
  // worker indexes them in the background
  eventHook.addLocalListener("file:changedBatch", (changed: any[]) =>
    mq.batchSend(
      "indexQueue",
      changed.map(({ name }) => ({ path: name })),
    ),
  );
  // Indexing a real batch of changes takes longer than a rename's lookup
  const worker = startIndexWorker(mock, 30);

  try {
    await space.writePage("Old/Target", "# Target\n");
    await space.fetchPageList();
    await mq.awaitEmptyQueue("indexQueue");

    // Written behind the editor's back (a git pull, another tool): only the
    // next file listing notices it
    const linking = "See [[Old/Target]].";
    await (spacePrimitives as any).wrapped.writeFile(
      "Notes/Linking.md",
      new TextEncoder().encode(linking),
    );

    expect(await batchRenameFiles([["Old/Target.md", "New/Target.md"]])).toBe(
      true,
    );
    expect((await space.readPage("Notes/Linking")).text).toBe(
      "See [[New/Target]].",
    );
  } finally {
    worker.stop();
  }
});

test("moving a folder of interlinked pages updates every link, however slow indexing is", async () => {
  const mock = createMockSystem();
  const { space, system, eventHook, spacePrimitives, mq } = mock;
  await spacePrimitives.enable();
  system.registerSyscalls([], {
    "editor.save": () => {},
    "editor.getCurrentPage": () => "Unrelated/Page",
    "editor.getCurrentPath": () => "Unrelated/Page",
    "editor.flashNotification": () => {},
    "editor.showProgress": () => {},
    "editor.navigate": () => {},
  });
  eventHook.addLocalListener("file:changedBatch", (changed: any[]) =>
    mq.batchSend(
      "indexQueue",
      changed.map(({ name }) => ({ path: name })),
    ),
  );
  eventHook.addLocalListener("page:saved", requalifyAfterSave);
  const worker = startIndexWorker(mock, 20);

  try {
    const pages: Record<string, string> = {
      "Proj/Alpha": "To [[Proj/Beta]] and [gamma](Sub/Gamma).",
      "Proj/Beta": "Back to [[Proj/Alpha]] and [[Proj/Sub/Gamma]].",
      "Proj/Sub/Gamma": "Up to [alpha](../Alpha) and [[Proj/Beta]].",
      Home: "See [[Proj/Alpha]], [[Proj/Sub/Gamma]] and [b](Proj/Beta).",
    };
    for (const [name, text] of Object.entries(pages)) {
      await space.writePage(name, text);
    }
    await mq.awaitEmptyQueue("indexQueue");

    expect(
      await batchRenameFiles([
        ["Proj/Alpha.md", "Archive/Proj/Alpha.md"],
        ["Proj/Beta.md", "Archive/Proj/Beta.md"],
        ["Proj/Sub/Gamma.md", "Archive/Proj/Sub/Gamma.md"],
      ]),
    ).toBe(true);

    expect((await space.readPage("Archive/Proj/Alpha")).text).toBe(
      "To [[Archive/Proj/Beta]] and [gamma](Sub/Gamma).",
    );
    expect((await space.readPage("Archive/Proj/Beta")).text).toBe(
      "Back to [[Archive/Proj/Alpha]] and [[Archive/Proj/Sub/Gamma]].",
    );
    expect((await space.readPage("Archive/Proj/Sub/Gamma")).text).toBe(
      "Up to [alpha](../Alpha) and [[Archive/Proj/Beta]].",
    );
    expect((await space.readPage("Home")).text).toBe(
      "See [[Archive/Proj/Alpha]], [[Archive/Proj/Sub/Gamma]] and [b](Archive/Proj/Beta).",
    );
    expect(
      (await (globalThis as any).syscall("space.listPages"))
        .map((page: { name: string }) => page.name)
        .filter((name: string) => name.startsWith("Proj/")),
    ).toEqual([]);
  } finally {
    worker.stop();
  }
});

test("moving a folder asks once, and moves nothing when declined", async () => {
  const { space, system } = createMockSystem();
  const confirmations: string[] = [];
  let answer = false;
  system.registerSyscalls([], {
    "editor.save": () => {},
    "editor.getCurrentPage": () => "Unrelated/Page",
    "editor.getCurrentPath": () => "Unrelated/Page",
    "editor.flashNotification": () => {},
    "editor.showProgress": () => {},
    "editor.navigate": () => {},
    "editor.confirm": (_ctx: unknown, message: string) => {
      confirmations.push(message);
      return answer;
    },
  });
  await space.writePage("Proj", "# Proj\n");
  await space.writePage("Proj/One", "# One\n");
  await space.writePage("Proj/Deep/Two", "# Two\n");
  await space.writeDocument("Proj/file.pdf", new Uint8Array([1]));
  const pageNames = async () =>
    (await (globalThis as any).syscall("space.listPages"))
      .map((page: { name: string }) => page.name)
      .sort();

  expect(
    await renameFolderCommand({
      oldName: "Proj",
      newName: "Archive/Proj",
      withPage: true,
    }),
  ).toBe(false);
  expect(await pageNames()).toEqual(["Proj", "Proj/Deep/Two", "Proj/One"]);

  answer = true;
  expect(
    await renameFolderCommand({
      oldName: "Proj",
      newName: "Archive/Proj",
      withPage: true,
    }),
  ).toBe(true);
  expect(await pageNames()).toEqual([
    "Archive/Proj",
    "Archive/Proj/Deep/Two",
    "Archive/Proj/One",
  ]);
  expect(confirmations).toEqual([
    'Move "Proj" to "Archive/Proj"? This moves 3 pages and 1 document and updates links to them.',
    'Move "Proj" to "Archive/Proj"? This moves 3 pages and 1 document and updates links to them.',
  ]);
});

test("moving a folder takes its empty folders along", async () => {
  const { space, system, spacePrimitives, clientMock } = createMockSystem();
  clientMock.bootConfig.folders = true;
  system.registerSyscalls([], {
    "editor.save": () => {},
    "editor.getCurrentPage": () => "Unrelated/Page",
    "editor.getCurrentPath": () => "Unrelated/Page",
    "editor.flashNotification": () => {},
    "editor.showProgress": () => {},
    "editor.navigate": () => {},
    "editor.confirm": () => true,
  });
  await space.writePage("Proj/One", "# One\n");
  await spacePrimitives.createFolder("Proj/Empty/Deeper");

  expect(
    await renameFolderCommand({ oldName: "Proj", newName: "Archive/Proj" }),
  ).toBe(true);
  expect((await spacePrimitives.fetchListing()).folders!.sort()).toEqual([
    "Archive",
    "Archive/Proj",
    "Archive/Proj/Empty",
    "Archive/Proj/Empty/Deeper",
  ]);
});

test("renamePageCommand reports a rename batchRenameFiles refused", async () => {
  const { space, system } = createMockSystem();
  const flashes: string[] = [];
  system.registerSyscalls([], {
    "editor.save": () => {},
    "editor.getCurrentPage": () => "Unrelated/Page",
    "editor.getCurrentPath": () => "Unrelated/Page",
    "editor.flashNotification": (_ctx: unknown, msg: string) => {
      flashes.push(msg);
    },
    "editor.navigate": () => {},
  });
  await space.writePage("a", "A");
  await space.writePage("Taken", "T");
  expect(await renamePageCommand({ oldPage: "a", page: "Taken" })).toBe(false);
  expect(flashes).toEqual([
    "Taken.md already exists, cannot rename to existing file.",
  ]);
  expect(await renamePageCommand({ oldPage: "a", page: "Free" })).toBe(true);
});

/**
 * Space files as the server keeps them on a case-insensitive file system
 * (macOS, Windows): one file per name whatever the casing. A write re-cases
 * the file, the listing shows its one true casing, and a delete addressed to
 * another casing does nothing (it would destroy the re-cased file). Reads and
 * metadata still answer for any casing, as the file system does.
 */
class CaseInsensitivePrimitives implements SpacePrimitives {
  constructor(private inner: SpacePrimitives) {}
  private async actual(path: string): Promise<string | undefined> {
    const lower = path.toLowerCase();
    return (await this.inner.fetchFileList()).find(
      (f) => f.name.toLowerCase() === lower,
    )?.name;
  }
  fetchFileList(): Promise<FileMeta[]> {
    return this.inner.fetchFileList();
  }
  fetchListing(): Promise<SpaceListing> {
    return this.inner.fetchListing();
  }
  async getFileMeta(path: string): Promise<FileMeta> {
    const meta = await this.inner.getFileMeta(
      (await this.actual(path)) ?? path,
    );
    return { ...meta, name: path };
  }
  async readFile(path: string) {
    const { data, meta } = await this.inner.readFile(
      (await this.actual(path)) ?? path,
    );
    return { data, meta: { ...meta, name: path } };
  }
  async writeFile(path: string, data: Uint8Array, meta?: FileMeta) {
    const actual = await this.actual(path);
    if (actual !== undefined && actual !== path) {
      await this.inner.deleteFile(actual);
    }
    // A later modification time, as a real write gets
    await new Promise((resolve) => setTimeout(resolve, 2));
    return this.inner.writeFile(path, data, meta);
  }
  async deleteFile(path: string) {
    const actual = await this.actual(path);
    if (actual !== undefined && actual !== path) return;
    return this.inner.deleteFile(path);
  }
  createFolder(path: string) {
    return this.inner.createFolder(path);
  }
  deleteFolder(path: string, opts?: { recursive?: boolean }) {
    return this.inner.deleteFolder(path, opts);
  }
}

test("a case-only rename on a case-insensitive space leaves no page under the old casing", async () => {
  const mock = createMockSystem();
  const { space, system, eventHook, spacePrimitives, mq, objectIndex } = mock;
  const evented = spacePrimitives as any;
  evented.wrapped = new CaseInsensitivePrimitives(evented.wrapped);
  await spacePrimitives.enable();
  system.registerSyscalls([], {
    "editor.save": () => {},
    "editor.getCurrentPage": () => "Unrelated/Page",
    "editor.getCurrentPath": () => "Unrelated/Page",
    "editor.flashNotification": () => {},
    "editor.navigate": () => {},
  });
  // As in the client: changed files are queued and indexed in the background
  const queued: string[] = [];
  eventHook.addLocalListener("file:changedBatch", (changed: any[]) => {
    queued.push(...changed.map(({ name }) => name));
    return mq.batchSend(
      "indexQueue",
      changed.map(({ name }) => ({ path: name })),
    );
  });
  const worker = startIndexWorker(mock);
  try {
    await space.writePage("gamma", "Gamma.\n");
    await space.fetchPageList();
    await mq.awaitEmptyQueue("indexQueue");
    expect(
      await objectIndex.getObjectByRef("gamma", "page", "gamma"),
    ).toBeTruthy();
    queued.length = 0;

    expect(await renamePageCommand({ oldPage: "gamma", page: "Gamma" })).toBe(
      true,
    );
    await mq.awaitEmptyQueue("indexQueue");
    // The old casing still reads (the file system aliases it), so anything
    // that touches it after the move, a probe before deleting it say,
    // registers it as a new file, and indexing that brings the page back. In
    // the client that entry then outlives every later listing.
    expect(queued).toEqual(["Gamma.md"]);
    expect(
      await objectIndex.getObjectByRef("gamma", "page", "gamma"),
    ).toBeFalsy();
    expect(
      await objectIndex.getObjectByRef("Gamma", "page", "Gamma"),
    ).toBeTruthy();
    expect((await space.fetchPageList()).map((p) => p.name)).toEqual(["Gamma"]);
  } finally {
    worker.stop();
  }
});

/** Space files where writing or deleting chosen paths fails, as a full disk or a locked file would. */
class FailingPrimitives implements SpacePrimitives {
  constructor(
    private inner: SpacePrimitives,
    private failWrites: Set<string>,
    private failDeletes: Set<string>,
  ) {}
  fetchFileList(): Promise<FileMeta[]> {
    return this.inner.fetchFileList();
  }
  fetchListing(): Promise<SpaceListing> {
    return this.inner.fetchListing();
  }
  getFileMeta(path: string): Promise<FileMeta> {
    return this.inner.getFileMeta(path);
  }
  readFile(path: string) {
    return this.inner.readFile(path);
  }
  writeFile(path: string, data: Uint8Array, meta?: FileMeta) {
    if (this.failWrites.has(path)) {
      return Promise.reject(new Error("disk full"));
    }
    return this.inner.writeFile(path, data, meta);
  }
  deleteFile(path: string) {
    if (this.failDeletes.has(path)) {
      return Promise.reject(new Error("file is locked"));
    }
    return this.inner.deleteFile(path);
  }
  createFolder(path: string) {
    return this.inner.createFolder(path);
  }
  deleteFolder(path: string, opts?: { recursive?: boolean }) {
    return this.inner.deleteFolder(path, opts);
  }
}

test("a batch move that fails for some files moves the rest and keeps links to the ones left behind", async () => {
  const mock = createMockSystem();
  const { space, system, spacePrimitives } = mock;
  const evented = spacePrimitives as any;
  evented.wrapped = new FailingPrimitives(
    evented.wrapped,
    new Set(["Archive/Proj/Beta.md"]),
    new Set(["Proj/Gamma.md"]),
  );
  await spacePrimitives.enable();
  const flashes: { msg: string; type?: string }[] = [];
  system.registerSyscalls([], {
    "editor.save": () => {},
    "editor.getCurrentPage": () => "Unrelated/Page",
    "editor.getCurrentPath": () => "Unrelated/Page",
    "editor.flashNotification": (_ctx: unknown, msg: string, type?: string) => {
      flashes.push({ msg, type });
    },
    "editor.showProgress": () => {},
    "editor.hideProgress": () => {},
    "editor.navigate": () => {},
  });
  const worker = startIndexWorker(mock);
  try {
    for (const name of ["Proj/Alpha", "Proj/Beta", "Proj/Gamma"]) {
      await space.writePage(name, `# ${name}\n`);
    }
    const home = "See [[Proj/Alpha]], [[Proj/Beta]] and [[Proj/Gamma]].";
    await space.writePage("Home", home);
    await indexPageForTest("Home", home);

    expect(
      await batchRenameFiles([
        ["Proj/Alpha.md", "Archive/Proj/Alpha.md"],
        ["Proj/Beta.md", "Archive/Proj/Beta.md"],
        ["Proj/Gamma.md", "Archive/Proj/Gamma.md"],
      ]),
    ).toBe(false);

    const names = (await space.fetchPageList()).map((p) => p.name).sort();
    // Alpha moved; Beta's copy never landed, so its original stays; Gamma's
    // copy landed but the original could not go, so both remain
    expect(names).toEqual([
      "Archive/Proj/Alpha",
      "Archive/Proj/Gamma",
      "Home",
      "Proj/Beta",
      "Proj/Gamma",
    ]);
    expect((await space.readPage("Proj/Beta")).text).toBe("# Proj/Beta\n");
    // Only the link to the file that moved follows it
    expect((await space.readPage("Home")).text).toBe(
      "See [[Archive/Proj/Alpha]], [[Proj/Beta]] and [[Proj/Gamma]].",
    );
    const errors = flashes.filter((f) => f.type === "error").map((f) => f.msg);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("Could not rename 2 files");
    expect(errors[0]).toContain("Proj/Beta: disk full");
    expect(errors[0]).toContain(
      "Proj/Gamma: copied to Archive/Proj/Gamma.md, but the original could not be removed: file is locked",
    );
  } finally {
    worker.stop();
  }
});

describe("rename with read-only backlinks", () => {
  type Seen = {
    chooses: any[];
    confirms: string[];
    flashes: [string, string][];
  };

  /** A space with `Old Plan`, a read-only `Shared/Roadmap` and a writable
   * `Notes/Foo` both linking to it. `answer` is what `editor.choose` returns;
   * `null` makes the dialog fail the test if it is ever shown. */
  async function setup(
    answer: string | undefined | null,
    confirmAnswer = true,
  ) {
    const mock = createMockSystem();
    const seen: Seen = { chooses: [], confirms: [], flashes: [] };
    mock.system.registerSyscalls([], {
      "editor.save": () => {},
      "editor.getCurrentPage": () => "Unrelated/Page",
      "editor.getCurrentPath": () => "Unrelated/Page",
      "editor.flashNotification": (
        _ctx: unknown,
        msg: string,
        type = "info",
      ) => {
        seen.flashes.push([msg, type]);
      },
      "editor.showProgress": () => {},
      "editor.hideProgress": () => {},
      "editor.navigate": () => {},
      "editor.confirm": (_ctx: unknown, message: string) => {
        seen.confirms.push(message);
        return confirmAnswer;
      },
      "editor.choose": (_ctx: unknown, options: any) => {
        if (answer === null)
          throw new Error("editor.choose must not be called");
        seen.chooses.push(options);
        return answer;
      },
    });
    return { ...mock, seen };
  }

  async function writePage(
    mock: ReturnType<typeof createMockSystem>,
    name: string,
    text: string,
    perm: "ro" | "rw" = "rw",
  ) {
    if (perm === "ro") {
      await mock.spacePrimitives.writeFile(
        `${name}.md`,
        new TextEncoder().encode(text),
        { perm: "ro" } as FileMeta,
      );
    } else {
      await mock.space.writePage(name, text);
    }
    await indexPageForTest(name, text, perm);
  }

  async function seedPlan(mock: ReturnType<typeof createMockSystem>) {
    await writePage(mock, "Old Plan", "# Plan\n");
    await writePage(mock, "Shared/Roadmap", "See [[Old Plan]].", "ro");
    await writePage(mock, "Notes/Foo", "Also [[Old Plan]].");
  }

  async function aliasesOf(
    mock: ReturnType<typeof createMockSystem>,
    name: string,
  ): Promise<unknown> {
    const { text } = await mock.space.readPage(name);
    const m = text.match(/^---\n([\s\S]*?)\n---/);
    return m ? (YAML.load(m[1]) as any)?.aliases : undefined;
  }

  async function pageNames(): Promise<string[]> {
    return (await (globalThis as any).syscall("space.listPages"))
      .map((page: { name: string }) => page.name)
      .sort();
  }

  test("no read-only backlinks: renames without asking", async () => {
    const mock = await setup(null);
    await writePage(mock, "Old Plan", "# Plan\n");
    await writePage(mock, "Notes/Foo", "Also [[Old Plan]].");
    expect(
      await renamePageCommand({
        oldPage: "Old Plan",
        page: "Projects/Plan",
        onUnwritableBacklinks: "ask",
      }),
    ).toBe(true);
    expect((await mock.space.readPage("Notes/Foo")).text).toBe(
      "Also [[Projects/Plan]].",
    );
    expect(mock.seen.chooses).toEqual([]);
  });

  test("ask + alias: the read-only page is untouched and the renamed page gains the old name in aliases", async () => {
    const mock = await setup("alias");
    await seedPlan(mock);
    expect(
      await renamePageCommand({
        oldPage: "Old Plan",
        page: "Projects/Plan",
        onUnwritableBacklinks: "ask",
      }),
    ).toBe(true);
    expect(mock.seen.chooses).toHaveLength(1);
    expect(mock.seen.chooses[0].title).toBe('Rename "Old Plan"');
    expect(mock.seen.chooses[0].message).toContain("* [[Shared/Roadmap]]");
    expect((await mock.space.readPage("Shared/Roadmap")).text).toBe(
      "See [[Old Plan]].",
    );
    expect((await mock.space.readPage("Notes/Foo")).text).toBe(
      "Also [[Projects/Plan]].",
    );
    expect(await aliasesOf(mock, "Projects/Plan")).toEqual(["Old Plan"]);
    expect((await mock.space.readPage("Projects/Plan")).text).toMatch(
      /\n---\n# Plan\n$/,
    );
    expect(mock.seen.flashes).toEqual([
      [
        'Renamed Old Plan to Projects/Plan, updated 1 backlinks, kept "Old Plan" as an alias',
        "info",
      ],
    ]);
  });

  test("a dismissed dialog renames nothing and returns false", async () => {
    const mock = await setup(undefined);
    await seedPlan(mock);
    expect(
      await renamePageCommand({
        oldPage: "Old Plan",
        page: "Projects/Plan",
        onUnwritableBacklinks: "ask",
      }),
    ).toBe(false);
    expect(await pageNames()).toEqual([
      "Notes/Foo",
      "Old Plan",
      "Shared/Roadmap",
    ]);
    expect((await mock.space.readPage("Notes/Foo")).text).toBe(
      "Also [[Old Plan]].",
    );
  });

  test("a scripted rename (no option) never prompts and behaves as ignore", async () => {
    const mock = await setup(null);
    await seedPlan(mock);
    expect(await batchRenameFiles([["Old Plan.md", "Projects/Plan.md"]])).toBe(
      true,
    );
    expect((await mock.space.readPage("Shared/Roadmap")).text).toBe(
      "See [[Old Plan]].",
    );
    expect((await mock.space.readPage("Notes/Foo")).text).toBe(
      "Also [[Projects/Plan]].",
    );
    expect(await aliasesOf(mock, "Projects/Plan")).toBeUndefined();
    expect(mock.seen.flashes.filter(([, type]) => type === "error")).toEqual(
      [],
    );
  });

  test("onUnwritableBacklinks: cancel returns false without changes", async () => {
    const mock = await setup(null);
    await seedPlan(mock);
    expect(
      await batchRenameFiles([["Old Plan.md", "Projects/Plan.md"]], {
        onUnwritableBacklinks: "cancel",
      }),
    ).toBe(false);
    expect(await pageNames()).toEqual([
      "Notes/Foo",
      "Old Plan",
      "Shared/Roadmap",
    ]);
    expect(mock.seen.flashes[0][0]).toContain("1 read-only page");
  });

  test("a folder move with read-only backlinks shows one dialog: the alias dialog with the move summary, and no editor.confirm", async () => {
    const mock = await setup("alias");
    await writePage(mock, "Proj/One", "# One\n");
    await writePage(mock, "Shared/Roadmap", "See [[Proj/One]].", "ro");
    expect(
      await renameFolderCommand({
        oldName: "Proj",
        newName: "Archive/Proj",
        onUnwritableBacklinks: "ask",
      }),
    ).toBe(true);
    expect(mock.seen.confirms).toEqual([]);
    expect(mock.seen.chooses).toHaveLength(1);
    expect(mock.seen.chooses[0].message).toMatch(
      /^Move "Proj" to "Archive\/Proj"\? This moves 1 page and updates links to them\.\n\n/,
    );
    expect(await aliasesOf(mock, "Archive/Proj/One")).toEqual(["Proj/One"]);
  });

  test("a folder move without read-only backlinks shows only editor.confirm", async () => {
    const mock = await setup(null);
    await writePage(mock, "Proj/One", "# One\n");
    await writePage(mock, "Notes/Foo", "See [[Proj/One]].");
    expect(
      await renameFolderCommand({
        oldName: "Proj",
        newName: "Archive/Proj",
        onUnwritableBacklinks: "ask",
      }),
    ).toBe(true);
    expect(mock.seen.confirms).toEqual([
      'Move "Proj" to "Archive/Proj"? This moves 1 page and updates links to them.',
    ]);
    expect(mock.seen.chooses).toEqual([]);
  });

  test("existing aliases are kept and the old name is not duplicated", async () => {
    const mock = await setup("alias");
    await writePage(mock, "A", "---\naliases: [Other]\n---\nBody\n");
    await writePage(mock, "Notes/Link A", "[[A]]", "ro");

    // Re-indexes every page as the index queue would after a rename: the
    // renamed page first, so links resolve through its new aliases.
    const reindex = async (current: string) => {
      await (globalThis as any).syscall(
        "index.clearFileIndex",
        current === "A" ? "B.md" : "A.md",
      );
      const pages: [string, "ro" | "rw"][] = [
        [current, "rw"],
        ["Notes/Link A", "ro"],
        ["Notes/Link B", "ro"],
      ];
      for (const [name, perm] of pages) {
        await (globalThis as any).syscall("index.clearFileIndex", `${name}.md`);
        try {
          await indexPageForTest(
            name,
            (await mock.space.readPage(name)).text,
            perm,
          );
        } catch {
          // Not created yet
        }
      }
    };

    await batchRenameFiles([["A.md", "B.md"]], {
      onUnwritableBacklinks: "ask",
    });
    expect(await aliasesOf(mock, "B")).toEqual(["Other", "A"]);
    await writePage(mock, "Notes/Link B", "[[B]]", "ro");
    await reindex("B");

    await batchRenameFiles([["B.md", "A.md"]], {
      onUnwritableBacklinks: "ask",
    });
    expect(await aliasesOf(mock, "A")).toEqual(["Other", "B"]);
    await reindex("A");

    await batchRenameFiles([["A.md", "B.md"]], {
      onUnwritableBacklinks: "ask",
    });
    expect(await aliasesOf(mock, "B")).toEqual(["Other", "A"]);
    expect(mock.seen.chooses).toHaveLength(3);
  });

  test("alias links are not counted in updated backlinks", async () => {
    const mock = await setup(null);
    await writePage(mock, "Projects/Plan", "---\naliases: [Old Plan]\n---\n");
    await writePage(mock, "Notes/Foo", "[[Old Plan]] and [[Projects/Plan]]");
    expect(
      await batchRenameFiles([["Projects/Plan.md", "Projects/Plan 2026.md"]]),
    ).toBe(true);
    expect((await mock.space.readPage("Notes/Foo")).text).toBe(
      "[[Old Plan]] and [[Projects/Plan 2026]]",
    );
    expect(mock.seen.flashes).toEqual([
      [
        "Renamed Projects/Plan to Projects/Plan 2026, updated 1 backlinks",
        "info",
      ],
    ]);
  });
});

/**
 * A mock system whose space locks `Library/` for this user, as the server
 * reports it: the listing names the folder read-only and the files in it
 * carry `perm: "ro"`. Writes and deletes that reach the space are recorded.
 */
async function lockedLibrarySystem(
  pages: Record<string, string>,
  documents: string[] = [],
) {
  const mock = createMockSystem();
  const { space, system } = mock;
  const flashes: string[] = [];
  const confirms: string[] = [];
  system.registerSyscalls([], {
    "editor.save": () => {},
    "editor.getCurrentPage": () => "Unrelated/Page",
    "editor.getCurrentPath": () => "Unrelated/Page",
    "editor.flashNotification": (_ctx: unknown, msg: string) => {
      flashes.push(msg);
    },
    "editor.confirm": (_ctx: unknown, msg: string) => {
      confirms.push(msg);
      return true;
    },
    "editor.navigate": () => {},
  });
  for (const [name, text] of Object.entries(pages)) {
    await space.writePage(name, text);
    await indexPageForTest(
      name,
      text,
      name.startsWith("Library/") ? "ro" : "rw",
    );
  }

  for (const name of documents) {
    await space.writeDocument(name, new Uint8Array([1, 2, 3]));
  }

  const evented = mock.spacePrimitives as any;
  const inner: SpacePrimitives = evented.wrapped;
  const writes: string[] = [];
  const metaLookups: string[] = [];
  const markLocked = (files: FileMeta[]): FileMeta[] =>
    files.map((file) =>
      file.name.startsWith("Library/") ? { ...file, perm: "ro" } : file,
    );
  const locked = new Proxy(inner, {
    get(target: any, prop) {
      if (prop === "fetchListing") {
        return async () => {
          const listing: SpaceListing = await target.fetchListing();
          return {
            ...listing,
            files: markLocked(listing.files),
            readOnlyFolders: ["Library"],
          };
        };
      }
      if (prop === "fetchFileList") {
        return async () => markLocked(await target.fetchFileList());
      }
      if (prop === "getFileMeta") {
        return (path: string, ...rest: unknown[]) => {
          metaLookups.push(path);
          return target.getFileMeta(path, ...rest);
        };
      }
      if (prop === "writeFile" || prop === "deleteFile") {
        return (path: string, ...rest: unknown[]) => {
          writes.push(`${String(prop)} ${path}`);
          return target[prop](path, ...rest);
        };
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as SpacePrimitives;
  const checked = new CheckedSpacePrimitives(locked, false);
  await checked.fetchListing();
  evented.wrapped = checked;
  return { space, flashes, confirms, writes, metaLookups };
}

test("rename_into_locked_folder_writes_nothing", async () => {
  const { space, writes } = await lockedLibrarySystem({
    "Journal/Note": "A note",
    Index: "See [[Journal/Note]]",
  });

  expect(
    await renamePageCommand({ oldPage: "Journal/Note", page: "Library/Note" }),
  ).toBe(false);
  expect(writes).toEqual([]);
  expect((await space.readPage("Journal/Note")).text).toBe("A note");
  // Its links still point where the page still is
  expect((await space.readPage("Index")).text).toBe("See [[Journal/Note]]");
});

test("rename_out_of_locked_folder_writes_nothing", async () => {
  const { space, flashes, confirms, writes, metaLookups } =
    await lockedLibrarySystem(
      {
        "Library/Guide": "A guide",
        "Library/Guide/Part": "A part",
        Index: "See [[Library/Guide]]",
      },
      ["Library/x.pdf"],
    );

  expect(
    await renamePageCommand({
      oldPage: "Library/Guide",
      page: "Journal/Guide",
    }),
  ).toBe(false);
  expect(flashes).toEqual([
    "You can only read Library/Guide, so it can't be renamed",
  ]);

  expect(
    await renameFolderCommand({ oldName: "Library", newName: "Archive" }),
  ).toBe(false);
  // Refused before the user is asked to confirm a move that can't happen
  expect(confirms).toEqual([]);

  expect(
    await renamePrefixCommand({ oldPrefix: "Library/", newPrefix: "Archive/" }),
  ).toBe(false);
  expect(flashes.at(-1)).toMatch(/^You can only read Library\//);

  await renameDocumentCommand({
    oldDocument: "Library/x.pdf",
    document: "Journal/x.pdf",
  });
  expect(flashes.at(-1)).toBe(
    "You can only read Library/x.pdf, so it can't be renamed",
  );

  // Refused before the user is asked to confirm a move that can't happen
  expect(confirms).toEqual([]);
  expect(writes).toEqual([]);
  // The listing carries each file's permission: no file is probed for it
  expect(metaLookups.filter((path) => path.startsWith("Library/"))).toEqual([]);
  expect((await space.readPage("Library/Guide")).text).toBe("A guide");
  expect((await space.readPage("Index")).text).toBe("See [[Library/Guide]]");
});

test("renaming updates every linking page across concurrent writes", async () => {
  const { space, system } = createMockSystem();
  system.registerSyscalls([], {
    "editor.save": () => {},
    "editor.getCurrentPage": () => "Unrelated/Page",
    "editor.getCurrentPath": () => "Unrelated/Page",
    "editor.flashNotification": () => {},
    "editor.navigate": () => {},
  });
  await space.writePage("Target", "Target page");
  await indexPageForTest("Target", "Target page");
  const links = Array.from({ length: 12 }, (_, i) => `Link${i}`);
  for (const name of links) {
    const text = `See [[Target]] (${name})`;
    await space.writePage(name, text);
    await indexPageForTest(name, text);
  }

  expect(await batchRenameFiles([["Target.md", "Moved.md"]])).toBe(true);
  for (const name of links) {
    expect((await space.readPage(name)).text).toBe(`See [[Moved]] (${name})`);
  }
});
