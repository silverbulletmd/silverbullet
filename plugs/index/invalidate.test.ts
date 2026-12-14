import { expect, test } from "vitest";
import { createMockSystem } from "../../plug-api/system_mock.ts";
import {
  collectPagesForAliases,
  collectPagesToReindex,
  flushPending,
  invalidateOnFileAppeared,
  invalidationSeq,
  noteIndexed,
} from "./invalidate.ts";
import type { AliasEntry } from "../../plug-api/lib/aliases.ts";
import { extractFrontMatter } from "./frontmatter.ts";
import { indexRelations } from "./relation.ts";

async function indexPage(name: string, text: string) {
  const { parseMarkdown } = await import(
    "../../client/markdown_parser/parser.ts"
  );
  const tree = parseMarkdown(text);
  const objects = await indexRelations(
    {
      ref: name,
      name,
      tag: "page",
      lastModified: "0",
      created: "0",
      perm: "rw",
    },
    {},
    tree,
    text,
  );
  await (globalThis as any).syscall("index.indexObjects", name, objects);
}

test("a page linking the deleted file is found via its resolved path", async () => {
  const { space } = createMockSystem();
  await space.writePage("docs/api/Auth", "");
  await space.writePage("Home", "See [[Auth]]");
  // The relation records the *resolved* target, docs/api/Auth.
  await indexPage("Home", "See [[Auth]]");

  // docs/api/Auth.md is deleted: no candidate lookup returns it anymore, so
  // only its own path leads back to the stale relation.
  await space.deletePage("docs/api/Auth");
  const pages = await collectPagesToReindex(["docs/api/Auth.md"]);
  expect(pages).toContain("Home");
});

test("a folder-to-folder move finds pages via the old resolved path", async () => {
  const { space } = createMockSystem();
  await space.writePage("fred/Zef Hemel", "");
  await space.writePage("Home", "By [[Zef Hemel]]");
  await indexPage("Home", "By [[Zef Hemel]]");

  // The move: old path gone, new path present. The bare link needs no rewrite
  // (that is the feature working), so only invalidation re-points the index.
  await space.deletePage("fred/Zef Hemel");
  await space.writePage("gred/Zef Hemel", "");
  const pages = await collectPagesToReindex([
    "fred/Zef Hemel.md",
    "gred/Zef Hemel.md",
  ]);
  expect(pages).toContain("Home");
});

test("a dangling link's page is found when its target appears", async () => {
  const { space } = createMockSystem();
  await space.writePage("Home", "See [[Auth]]");
  // Indexes an aspiring-page record for the dangling link.
  await indexPage("Home", "See [[Auth]]");

  await space.writePage("docs/api/Auth", "");
  const pages = await collectPagesToReindex(["docs/api/Auth.md"]);
  expect(pages).toContain("Home");
});

test("an unrelated file event re-indexes nothing", async () => {
  const { space } = createMockSystem();
  await space.writePage("docs/api/Auth", "");
  await space.writePage("Home", "See [[Auth]]");
  await indexPage("Home", "See [[Auth]]");

  await space.writePage("Elsewhere/Unrelated", "");
  const pages = await collectPagesToReindex(["Elsewhere/Unrelated.md"]);
  expect(pages.size).toBe(0);
});

test("a burst of file events scans the relations once", async () => {
  const { space } = createMockSystem();
  await space.writePage("Home", "See [[docs/A0]] and [[docs/A7]]");
  await indexPage("Home", "See [[docs/A0]] and [[docs/A7]]");

  // An eval run or a sync drops hundreds of files at once: one scan of every
  // relation per target froze the client for minutes.
  const paths: string[] = [];
  for (let i = 0; i < 50; i++) {
    await space.writePage(`docs/A${i}`, "");
    paths.push(`docs/A${i}.md`);
  }
  const syscall = (globalThis as any).syscall;
  let relationQueries = 0;
  (globalThis as any).syscall = (name: string, ...args: any[]) => {
    if (name === "index.queryLuaObjects" && args[0] === "relation") {
      relationQueries++;
    }
    return syscall(name, ...args);
  };
  try {
    const pages = await collectPagesToReindex(paths);
    expect(pages).toEqual(new Set(["Home"]));
    expect(relationQueries).toBe(1);
  } finally {
    (globalThis as any).syscall = syscall;
  }
});

async function queuedPaths(mq: {
  poll(queue: string, max: number): Promise<{ body: any }[]>;
}): Promise<string[]> {
  return (await mq.poll("indexQueue", 1000)).map((m) =>
    typeof m.body === "string" ? m.body : m.body.path,
  );
}

test("a fresh index doesn't re-queue pages indexed after their link targets appeared", async () => {
  const { space, mq } = createMockSystem();
  await space.writePage("docs/api/Auth", "");
  await space.writePage("Home", "See [[Auth]]");
  // The first listing reports every file as new, before anything is indexed.
  invalidateOnFileAppeared("docs/api/Auth.md", undefined);
  invalidateOnFileAppeared("Home.md", undefined);

  const seq = invalidationSeq();
  await indexPage("Home", "See [[Auth]]");
  noteIndexed("Home", seq);

  await flushPending();
  expect(await queuedPaths(mq)).toEqual([]);
});

test("a page indexed before its link target appeared is re-queued", async () => {
  const { space, mq } = createMockSystem();
  await space.writePage("Home", "See [[Auth]]");
  const seq = invalidationSeq();
  await indexPage("Home", "See [[Auth]]");
  noteIndexed("Home", seq);

  await space.writePage("docs/api/Auth", "");
  invalidateOnFileAppeared("docs/api/Auth.md", undefined);
  await flushPending();
  expect(await queuedPaths(mq)).toEqual(["Home.md"]);
});

test("a page whose indexing didn't finish is still re-queued", async () => {
  const { space, mq } = createMockSystem();
  await space.writePage("Home", "See [[Auth]]");
  await indexPage("Home", "See [[Auth]]");
  await space.writePage("docs/api/Auth", "");
  invalidateOnFileAppeared("docs/api/Auth.md", undefined);

  // Started after the file appeared, but never reported as indexed (it threw)
  invalidationSeq();
  await flushPending();
  expect(await queuedPaths(mq)).toEqual(["Home.md"]);
});

const planAliasEntry = {
  alias: "Old Plan.md",
  page: "Projects/Plan.md",
} as AliasEntry;

async function declareAlias(page: string, alias: string) {
  await (globalThis as any).syscall("index.indexObjects", page, [
    { tag: "page-alias", ref: `${page}@0`, page, name: `${alias}.md` },
  ]);
}

test("an added alias re-queues aspiring links it now reaches, once", async () => {
  const { space } = createMockSystem();
  await space.writePage("Projects/Plan", "");
  await indexPage("Notes/Foo", "See [[old plan]]");
  await indexPage("Notes/Baz", "See [[Something Else]]");

  const changes = new Map([["Projects/Plan", [planAliasEntry]]]);
  expect(await collectPagesForAliases(changes)).toEqual(new Set(["Notes/Foo"]));

  // Once Notes/Foo is re-indexed it resolves through the alias, and saving
  // Projects/Plan again re-queues nothing.
  await declareAlias("Projects/Plan", "Old Plan");
  await (globalThis as any).syscall("index.clearFileIndex", "Notes/Foo.md");
  await indexPage("Notes/Foo", "See [[old plan]]");
  expect(await collectPagesForAliases(changes)).toEqual(new Set());
});

test("a removed alias re-queues the links that resolved through it", async () => {
  const { space } = createMockSystem();
  await space.writePage("Projects/Plan", "");
  await declareAlias("Projects/Plan", "Old Plan");
  await indexPage("Notes/Bar", "See [[Old Plan]] and [[Projects/Plan]]");

  const kept = new Map([["Projects/Plan", [planAliasEntry]]]);
  expect(await collectPagesForAliases(kept)).toEqual(new Set());
  const removed = new Map([["Projects/Plan", [] as AliasEntry[]]]);
  expect(await collectPagesForAliases(removed)).toEqual(new Set(["Notes/Bar"]));
});

test("a page never re-queues itself for links to its own alias", async () => {
  const { space } = createMockSystem();
  await space.writePage("Projects/Plan", "");
  const { parseMarkdown } = await import(
    "../../client/markdown_parser/parser.ts"
  );
  const text = "---\naliases: [Old Plan]\n---\nSee [[Old Plan]]\n";
  const tree = parseMarkdown(text);
  // Indexing clears the page's own page-alias objects first, so only its
  // frontmatter can tell the link where to go.
  const objects = await indexRelations(
    {
      ref: "Projects/Plan",
      name: "Projects/Plan",
      tag: "page",
      lastModified: "0",
      created: "0",
      perm: "rw",
    },
    extractFrontMatter(tree),
    tree,
    text,
  );
  expect(objects.filter((o: any) => o.tag === "aspiring-page")).toEqual([]);
  const link = objects.find((o: any) => o.tag === "relation") as any;
  expect(link.to).toBe("Projects/Plan");
  expect(link.toAlias).toBe("Old Plan");
  await (globalThis as any).syscall(
    "index.indexObjects",
    "Projects/Plan",
    objects,
  );
  const changes = new Map([["Projects/Plan", [planAliasEntry]]]);
  expect(await collectPagesForAliases(changes)).toEqual(new Set());
});

test("a page taking over an alias's name re-queues links that used the alias", async () => {
  const { space } = createMockSystem();
  await space.writePage("Projects/Plan", "");
  await declareAlias("Projects/Plan", "Old Plan");
  await indexPage("Notes/Bar", "See [[Old Plan]]");
  await space.writePage("Old Plan", "");
  expect(await collectPagesToReindex(["Old Plan.md"])).toEqual(
    new Set(["Notes/Bar"]),
  );
});
