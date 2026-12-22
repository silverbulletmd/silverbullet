import { expect, test } from "vitest";
import { parseMarkdown } from "../../client/markdown_parser/parser.ts";
import { createMockSystem } from "../../plug-api/system_mock.ts";
import type { PageMeta } from "@silverbulletmd/silverbullet/type/index";
import { indexPage } from "./page.ts";
import { extractFrontMatter } from "./frontmatter.ts";

const testPage = `
---
hello: attribute
---
[hello2: 12]

# Hello world!

`.trim();

test("Test page indexing", async () => {
  createMockSystem();
  const tree = parseMarkdown(testPage);
  const frontmatter = extractFrontMatter(tree);

  const pageMeta: PageMeta = {
    ref: "test",
    name: "test",
    tag: "page",
    created: "",
    lastModified: "",
    perm: "rw",
  };

  const [pm] = await indexPage(pageMeta, frontmatter, tree);
  expect(pm.hello).toEqual("attribute");
  expect(pm.hello2).toEqual(12);
  expect(pm.itags).toEqual(["page"]);
});

test("frontmatter $ref anchor record carries pageLastModified", async () => {
  createMockSystem();
  const tree = parseMarkdown(`---\n$ref: today\n---\n\nSome text.\n`);
  const frontmatter = extractFrontMatter(tree);

  const pageMeta: PageMeta = {
    ref: "Journal",
    name: "Journal",
    tag: "page",
    created: "",
    lastModified: "2026-07-03T09:00:00Z",
    perm: "rw",
  };

  const results = await indexPage(pageMeta, frontmatter, tree);
  const anchor = results.find((o: any) => o.tag === "anchor");
  expect(anchor).toMatchObject({
    tag: "anchor",
    ref: "today",
    page: "Journal",
    hostTag: "page",
    pageLastModified: "2026-07-03T09:00:00Z",
  });
  // Page-level anchors have no host range, so there is nothing to snippet.
  expect((anchor as any).snippet).toBeUndefined();
});

function metaFor(name: string): PageMeta {
  return {
    ref: name,
    name,
    tag: "page",
    created: "",
    lastModified: "",
    perm: "rw",
  };
}

test("indexing a page emits page-alias objects and normalizes aliases", async () => {
  createMockSystem();
  const text = `---\naliases:\n- Old Plan\n- 429\n- Old Plan\n---\nBody.\n`;
  const tree = parseMarkdown(text);
  const results = await indexPage(
    metaFor("Projects/Plan"),
    extractFrontMatter(tree),
    tree,
  );
  const page = results.find((o: any) => o.tag === "page");
  expect(page!.aliases).toEqual(["Old Plan", "429"]);
  const aliasObjects = results.filter((o: any) => o.tag === "page-alias");
  expect(aliasObjects).toEqual([
    {
      tag: "page-alias",
      ref: "Projects/Plan@0",
      page: "Projects/Plan",
      name: "Old Plan",
    },
    {
      tag: "page-alias",
      ref: "Projects/Plan@1",
      page: "Projects/Plan",
      name: "429",
    },
  ]);
});

test("meta pages emit no page-alias objects", async () => {
  createMockSystem();
  const text = `---\ntags: meta/template/slash\naliases:\n- callout\n---\nBody.\n`;
  const tree = parseMarkdown(text);
  const results = await indexPage(
    metaFor("Library/Callout"),
    extractFrontMatter(tree),
    tree,
  );
  expect(results.filter((o: any) => o.tag === "page-alias")).toEqual([]);
  // The page keeps its aliases for the picker and slash menu.
  const page = results.find((o: any) => o.tag === "page");
  expect(page!.aliases).toEqual(["callout"]);
});

test("indexing a page clears aspiring-page objects named by its aliases", async () => {
  createMockSystem();
  const syscall = (globalThis as any).syscall;
  await syscall("index.indexObjects", "Notes/Foo", [
    {
      ref: "Notes/Foo@4",
      tag: "aspiring-page",
      page: "Notes/Foo",
      pos: 4,
      name: "Old Plan",
    },
    {
      ref: "Notes/Foo@20",
      tag: "aspiring-page",
      page: "Notes/Foo",
      pos: 20,
      name: "Unrelated",
    },
  ]);
  const text = `---\naliases: [Old Plan]\n---\nBody.\n`;
  const tree = parseMarkdown(text);
  await indexPage(metaFor("Projects/Plan"), extractFrontMatter(tree), tree);
  const remaining = await syscall("index.queryLuaObjects", "aspiring-page", {});
  expect(remaining.map((o: any) => o.name)).toEqual(["Unrelated"]);
});
