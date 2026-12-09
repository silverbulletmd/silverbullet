import type { PageMeta } from "@silverbulletmd/silverbullet/type/index";
import { afterEach, expect, test, vi } from "vitest";
import { parseMarkdown } from "../../client/markdown_parser/parser.ts";
import { createMockSystem } from "../../plug-api/system_mock.ts";
import { indexData } from "./data.ts";
import { extractFrontMatter } from "./frontmatter.ts";
import { indexMarkdown, indexPage } from "./indexer.ts";
import { indexRelations, scanYamlValues } from "./relation.ts";

function pageMeta(name = "Test"): PageMeta {
  return {
    ref: name,
    name,
    tag: "page",
    created: "",
    lastModified: "2026-05-19T00:00:00Z",
    perm: "rw",
  };
}

test("emits no records for an empty page", async () => {
  createMockSystem();
  const text = "";
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta(), fm, tree, text);
  expect(objects).toEqual([]);
});

test("body wikilink emits a mention relation rooted at the page", async () => {
  const { space } = createMockSystem();
  await space.writePage("Target", "");

  const text = "Hello [[Target]] world.";
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Source"), fm, tree, text);

  const relations = objects.filter((o) => o.tag === "relation");
  expect(relations).toHaveLength(1);
  const [r] = relations;
  expect(r.kind).toEqual("mention");
  expect(r.from).toEqual("Source");
  expect(r.fromTag).toEqual("page");
  expect(r.to).toEqual("Target");
  expect(r.type).toBeUndefined();
  expect(r.alias).toBeUndefined();
  expect(r.range).toEqual([text.indexOf("[["), text.indexOf("]]") + 2]);
  expect(text.substring(r.range![0], r.range![1])).toEqual("[[Target]]");
});

test("body wikilink with alias preserves alias", async () => {
  const { space } = createMockSystem();
  await space.writePage("Target", "");

  const text = "See [[Target|the target]].";
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Source"), fm, tree, text);

  const r = objects.find((o) => o.tag === "relation");
  expect(r).toBeDefined();
  expect(r!.alias).toEqual("the target");
});

test("local markdown link emits mention relation", async () => {
  const { space } = createMockSystem();
  await space.writePage("Target", "");

  const text = "See [the target](Target.md).";
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Source"), fm, tree, text);

  const r = objects.find((o) => o.tag === "relation");
  expect(r).toBeDefined();
  expect(r!.kind).toEqual("mention");
  expect(r!.to).toEqual("Target");
  expect(r!.alias).toEqual("the target");
});

test.each(["https://example.com", "<https://example.com>"])(
  "external markdown link %s emits url relation",
  async (url) => {
    createMockSystem();
    const text = `Go to [home](${url}).`;
    const tree = parseMarkdown(text);
    const fm = extractFrontMatter(tree);
    const objects = await indexRelations(pageMeta("Source"), fm, tree, text);

    const r = objects.find(
      (o) => o.tag === "relation" && o.to === "https://example.com",
    );
    expect(r).toBeDefined();
    expect(r!.kind).toEqual("mention");
    expect(r!.toTag).toEqual("url");
  },
);

test("frontmatter scalar wikilink emits typed attribute relation", async () => {
  const { space } = createMockSystem();
  await space.writePage("Jack", "");

  const text = `---
spouse: "[[Jack]]"
---
Body.`;
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Linda"), fm, tree, text);

  const r = objects.find((o) => o.tag === "relation" && o.kind === "spouse");
  expect(r).toBeDefined();
  expect(r!.to).toEqual("Jack");
  expect(r!.from).toEqual("Linda");
  expect(r!.range).toBeDefined();
  expect(text.substring(r!.range![0], r!.range![0] + 2)).toEqual("[[");
});

test("links inside frontmatter text are relations too", async () => {
  const { space } = createMockSystem();
  await space.writePage("A", "");
  await space.writePage("B", "");
  await space.writePage("C", "");

  const text = `---
note: "see [[A]] and [[B|bee]]"
refs:
- "read [[C]] first"
- plain text
todo: "check [[$t1]] today"
---
Body.`;
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Notes"), fm, tree, text);
  const rel = (kind: string) =>
    objects.filter((o) => o.tag === "relation" && o.kind === kind);

  const notes = rel("note");
  expect(notes.map((r) => [r.to, r.alias ?? null])).toEqual([
    ["A", null],
    ["B", "bee"],
  ]);
  expect(notes.map((r) => text.substring(r.range![0], r.range![1]))).toEqual([
    "[[A]]",
    "[[B|bee]]",
  ]);

  const refs = rel("refs");
  expect(refs.map((r) => r.to)).toEqual(["C"]);
  expect(text.substring(refs[0].range![0], refs[0].range![1])).toBe("[[C]]");

  const todo = rel("todo");
  expect(todo.map((r) => [r.to, r.toTag])).toEqual([["t1", "anchor"]]);
  expect(text.substring(todo[0].range![0], todo[0].range![1])).toBe("[[$t1]]");
});

test("links in plain and escaped frontmatter text are relations, nested keys only as exact links", async () => {
  const { space } = createMockSystem();
  for (const p of ["A", "B", "C", "D", "E"]) await space.writePage(p, "");

  const text = `---
summary: plain words [[A]]
refs:
  - First [[B]]
quote: "say \\"hi\\" to [[C]]"
meta:
  author: see [[D]]
  editor: "[[E]]"
---
Body.`;
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Notes"), fm, tree, text);
  const rels = objects.filter((o) => o.tag === "relation");
  const pick = (kind: string) =>
    rels
      .filter((r) => r.kind === kind)
      .map((r) => [r.to, text.substring(r.range![0], r.range![1])]);

  expect(pick("summary")).toEqual([["A", "[[A]]"]]);
  expect(pick("refs")).toEqual([["B", "[[B]]"]]);
  expect(pick("quote")).toEqual([["C", "[[C]]"]]);
  // A nested key keeps the old rule: only a value that is exactly one link
  expect(pick("author")).toEqual([]);
  expect(pick("editor")).toEqual([["E", "[[E]]"]]);
});

test("frontmatter list of wikilinks emits one relation per item", async () => {
  const { space } = createMockSystem();
  await space.writePage("Person/Bob", "");
  await space.writePage("Person/Carol", "");

  for (const body of [
    `members:\n- "[[Person/Bob]]"\n- "[[Person/Carol]]"`,
    `members:\n  - "[[Person/Bob]]"\n  - "[[Person/Carol]]"`,
    `members: ["[[Person/Bob]]", "[[Person/Carol]]"]`,
  ]) {
    const text = `---\n${body}\n---\nBody.`;
    const tree = parseMarkdown(text);
    const fm = extractFrontMatter(tree);
    const objects = await indexRelations(pageMeta("Team"), fm, tree, text);
    const members = objects.filter(
      (o) => o.tag === "relation" && o.kind === "members",
    );
    expect(members.map((r) => r.to).sort(), `for: ${body}`).toEqual([
      "Person/Bob",
      "Person/Carol",
    ]);
    // Each entry gets its own splice-able range pointing at its own link.
    for (const r of members) {
      expect(text.substring(r.range![0], r.range![1])).toEqual(`[[${r.to}]]`);
    }
    expect(new Set(members.map((r) => r.ref)).size).toEqual(2);
  }
});

test("frontmatter list entries don't leak into the next key", async () => {
  const { space } = createMockSystem();
  await space.writePage("A", "");
  await space.writePage("B", "");
  await space.writePage("C", "");

  const text = `---
editors:
- "[[A]]"
- "[[B]]"
publisher: "[[C]]"
---
Body.`;
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("P"), fm, tree, text);

  const byKind = (kind: string) =>
    objects
      .filter((o) => o.tag === "relation" && o.kind === kind)
      .map((r) => r.to)
      .sort();
  expect(byKind("editors")).toEqual(["A", "B"]);
  expect(byKind("publisher")).toEqual(["C"]);
});

test("inline attribute with wikilink value emits typed attribute relation", async () => {
  const { space } = createMockSystem();
  await space.writePage("Jack", "");

  const text = `Some text [spouse: "[[Jack]]"] more.`;
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Linda"), fm, tree, text);

  const r = objects.find((o) => o.tag === "relation" && o.kind === "spouse");
  expect(r).toBeDefined();
  expect(r!.to).toEqual("Jack");
  expect(r!.range).toBeDefined();
  expect(text.substring(r!.range![0], r!.range![0] + 2)).toEqual("[[");
});

test("inline attribute without a wikilink emits no relation", async () => {
  createMockSystem();
  const text = `Note [color: "red"] here.`;
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("X"), fm, tree, text);

  expect(
    objects.filter((o) => o.tag === "relation" && o.kind === "color"),
  ).toHaveLength(0);
});

test("mention to a markdown page has toTag=page", async () => {
  const { space } = createMockSystem();
  await space.writePage("Target", "");

  const text = "Hello [[Target]].";
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Src"), fm, tree, text);

  const r = objects.find((o) => o.tag === "relation" && o.kind === "mention");
  expect(r!.toTag).toEqual("page");
});

test("url relation has toTag=url", async () => {
  createMockSystem();
  const text = "[link](https://example.com)";
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Src"), fm, tree, text);

  const r = objects.find((o) => o.tag === "relation" && o.toTag === "url");
  expect(r).toBeDefined();
  expect(r!.kind).toEqual("mention");
  expect(r!.toTag).toEqual("url");
});

test("two refs in same item emit co-mention edges in both directions", async () => {
  const { space } = createMockSystem();
  await space.writePage("Linda", "");
  await space.writePage("Jack", "");

  const text = "* [[Linda]] talks to [[Jack]]";
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Diary"), fm, tree, text);

  const coments = objects.filter(
    (o) => o.tag === "relation" && o.kind === "co-mention",
  );
  expect(coments).toHaveLength(2);
  const pairs = new Set(coments.map((r) => `${r.from}->${r.to}`));
  expect(pairs.has("Linda->Jack")).toBe(true);
  expect(pairs.has("Jack->Linda")).toBe(true);
  expect(coments[0].via).toMatch(/^Diary@\d+$/);
});

test("nested-child refs co-mention with parent item", async () => {
  const { space } = createMockSystem();
  await space.writePage("A", "");
  await space.writePage("B", "");

  const text = "* [[A]]\n  * [[B]]\n";
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Page"), fm, tree, text);

  const coments = objects.filter(
    (o) => o.tag === "relation" && o.kind === "co-mention",
  );
  expect(coments).toHaveLength(2);
});

test("two refs in same paragraph (no list) emit co-mention", async () => {
  const { space } = createMockSystem();
  await space.writePage("A", "");
  await space.writePage("B", "");

  const text = "Both [[A]] and [[B]] went hiking.\n";
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Page"), fm, tree, text);

  const coments = objects.filter(
    (o) => o.tag === "relation" && o.kind === "co-mention",
  );
  expect(coments).toHaveLength(2);
});

test("two refs in different paragraphs emit no co-mention", async () => {
  const { space } = createMockSystem();
  await space.writePage("A", "");
  await space.writePage("B", "");

  const text = "First [[A]].\n\nSecond [[B]].\n";
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Page"), fm, tree, text);

  const coments = objects.filter(
    (o) => o.tag === "relation" && o.kind === "co-mention",
  );
  expect(coments).toHaveLength(0);
});

test("wikilink inside list item: from = item ref, fromTag = item", async () => {
  const { space } = createMockSystem();
  await space.writePage("Jack", "");

  const text = "* Note about [[Jack]] today.";
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Diary"), fm, tree, text);

  const r = objects.find((o) => o.tag === "relation" && o.kind === "mention");
  expect(r).toBeDefined();
  expect(r!.from).toMatch(/^Diary@\d+$/);
  expect(r!.fromTag).toEqual("item");
});

test("co-mention pairs attribute targets in the same item", async () => {
  const { space } = createMockSystem();
  await space.writePage("Angela", "");
  await space.writePage("Super Team", "");

  const text = `* #contact $pete Pete [spouse: "[[Angela]]"] [team: "[[Super Team]]"]`;
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("People"), fm, tree, text);

  const coms = objects.filter(
    (o) => o.tag === "relation" && o.kind === "co-mention",
  );
  const pairs = new Set(coms.map((r) => `${r.from}->${r.to}`));
  expect(pairs.has("Angela->Super Team")).toBe(true);
  expect(pairs.has("Super Team->Angela")).toBe(true);
});

test("co-mention emits unique refs when target appears multiple times in different scopes", async () => {
  const { space } = createMockSystem();
  await space.writePage("A", "");
  await space.writePage("B", "");
  // [[A]] shares a (nested) scope with both occurrences of [[B]]; without
  // ref-granularity dedupe, both j-iterations would emit the same ref
  // (A's position + B's name) but with different `via` scopes.
  const text = "* outer\n  * [[A]]\n    * [[B]]\n  * also [[B]] here\n";
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("P"), fm, tree, text);
  const coms = objects.filter(
    (o) => o.tag === "relation" && o.kind === "co-mention",
  );
  const refs = coms.map((r) => r.ref);
  expect(new Set(refs).size).toEqual(refs.length);
});

test("co-mention carries fromTag/toTag from target relations", async () => {
  const { space } = createMockSystem();
  await space.writePage("Jack", "");
  await space.writePage("Linda", "");
  const text = "Both [[Jack]] and [[Linda]] are mentioned.";
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Diary"), fm, tree, text);
  const coms = objects.filter(
    (o) => o.tag === "relation" && o.kind === "co-mention",
  );
  expect(coms).toHaveLength(2);
  for (const r of coms) {
    expect(r.fromTag).toEqual("page");
    expect(r.toTag).toEqual("page");
    // Range anchors at the source-side wikilink.
    expect(r.range).toBeDefined();
    expect(text.substring(r.range![0], r.range![0] + 2)).toEqual("[[");
    // Snippet is inherited from the source-side mention.
    expect(r.snippet).toBeTruthy();
  }
});

test("tagged item with $anchor: from = anchor name", async () => {
  const { space } = createMockSystem();
  await space.writePage("Angela", "");
  await space.writePage("Super Team", "");

  const text = `* #contact $pete Pete [spouse: "[[Angela]]"] [team: "[[Super Team]]"]`;
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("People"), fm, tree, text);

  const attrs = objects.filter(
    (o) => o.tag === "relation" && (o.kind === "spouse" || o.kind === "team"),
  );
  expect(attrs).toHaveLength(2);
  for (const r of attrs) {
    expect(r.from).toEqual("pete");
    expect(r.fromTag).toEqual("item");
  }
});

test("same-page anchor wikilink: to = anchor name, kind = mention", async () => {
  createMockSystem();
  const text = `* #contact $pete-ref Pete\n\nSee also [[$pete-ref]].\n`;
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("People"), fm, tree, text);
  const mentions = objects.filter(
    (o) => o.tag === "relation" && o.kind === "mention",
  );
  expect(mentions).toHaveLength(1);
  expect(mentions[0].to).toEqual("pete-ref");
  // Anchors are space-global; the relation indexer doesn't try to
  // resolve which kind of block the anchor lives on. The meta-tag
  // `anchor` flags the target as anchor-shaped.
  expect(mentions[0].toTag).toEqual("anchor");
  expect(mentions[0].from).toEqual("People");
});

test("anchor wikilinks: toTag = 'anchor' regardless of host block type", async () => {
  createMockSystem();
  const text = `# $intro Intro\n\n* [ ] $todo Do something\n\nLinks: [[$intro]] [[$todo]] [[$elsewhere]]\n`;
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Notes"), fm, tree, text);
  const anchorMentions = objects.filter(
    (o) =>
      o.tag === "relation" &&
      o.kind === "mention" &&
      ["intro", "todo", "elsewhere"].includes(o.to),
  );
  expect(anchorMentions).toHaveLength(3);
  for (const r of anchorMentions) {
    expect(r.toTag).toEqual("anchor");
  }
});

test("same-page non-anchor wikilinks ([[#Header]], [[@123]]) emit no relation", async () => {
  createMockSystem();
  const text = `# Heading\n\nSee [[#Heading]] and [[@5]].\n`;
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Notes"), fm, tree, text);
  const rels = objects.filter((o) => o.tag === "relation");
  expect(rels).toHaveLength(0);
});

test("cross-page anchor wikilink: to = page (anchor segment is UI nav)", async () => {
  const { space } = createMockSystem();
  await space.writePage("Other", "");
  const text = `See [[Other$pete]].`;
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Notes"), fm, tree, text);
  const r = objects.find((o) => o.tag === "relation" && o.kind === "mention");
  expect(r).toBeDefined();
  expect(r!.to).toEqual("Other");
  expect(r!.toTag).toEqual("page");
});

test("anchor wikilink inside attribute value: to = anchor name", async () => {
  createMockSystem();
  const text = `* $a Alice [friend: "[[$b]]"]\n* $b Bob\n`;
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("People"), fm, tree, text);
  const attr = objects.find((o) => o.tag === "relation" && o.kind === "friend");
  expect(attr).toBeDefined();
  expect(attr!.to).toEqual("b");
  expect(attr!.from).toEqual("a");
});

test("anchor on sub-list item does not bleed into parent item ref", async () => {
  const { space } = createMockSystem();
  await space.writePage("Jack", "");

  // Parent has no anchor; child has $kid. Parent's [[Jack]] should
  // stay at byte-offset ref, not pick up the child's anchor.
  const text = "* Note about [[Jack]] today.\n  * $kid Sub item\n";
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Diary"), fm, tree, text);

  const r = objects.find((o) => o.tag === "relation" && o.kind === "mention");
  expect(r).toBeDefined();
  expect(r!.from).toMatch(/^Diary@\d+$/);
});

test("wikilink inside task: fromTag = task", async () => {
  const { space } = createMockSystem();
  await space.writePage("Jack", "");

  const text = "* [ ] Call [[Jack]]";
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Today"), fm, tree, text);

  const r = objects.find((o) => o.tag === "relation" && o.kind === "mention");
  expect(r).toBeDefined();
  expect(r!.fromTag).toEqual("task");
  expect(r!.from).toMatch(/^Today@\d+$/);
});

test("fenced #tag data block with wikilink value emits attribute relation", async () => {
  const { space } = createMockSystem();
  await space.writePage("Jack", "");

  const text = 'Header\n\n```#person\nname: Linda\nspouse: "[[Jack]]"\n```\n';
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("People"), fm, tree, text);

  const r = objects.find((o) => o.tag === "relation" && o.kind === "spouse");
  expect(r).toBeDefined();
  expect(r!.to).toEqual("Jack");
  // `from` / `fromTag` still encode the data-block provenance.
  expect(r!.fromTag).toEqual("person");
  expect(r!.range).toBeDefined();
  expect(text.substring(r!.range![0], r!.range![0] + 2)).toEqual("[[");
});

test("data block relations come from the data object they're written in", async () => {
  const { space } = createMockSystem();
  await space.writePage("Jack", "");
  await space.writePage("Jill", "");

  const text =
    'Header\n\n```#person\nname: Linda\nspouse: "[[Jack]]"\n---\n$ref: pete\nname: Pete\nspouse: "[[Jill]]"\n```\n\n```data\nowner: "[[Jack]]"\n```\n';
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const relations = await indexRelations(pageMeta("People"), fm, tree, text);
  const dataTree = parseMarkdown(text);
  const dataObjects = await indexData(
    pageMeta("People"),
    extractFrontMatter(dataTree),
    dataTree,
  );
  const refOf = (name: string) => dataObjects.find((o) => o.name === name)!.ref;

  const toJack = relations.find((o) => o.kind === "spouse" && o.to === "Jack")!;
  expect(toJack.from).toEqual(refOf("Linda"));
  const toJill = relations.find((o) => o.kind === "spouse" && o.to === "Jill")!;
  expect(toJill.from).toEqual("pete");
  const owner = relations.find((o) => o.kind === "owner")!;
  expect(owner.fromTag).toEqual("data");
  expect(owner.from).toEqual(dataObjects.find((o) => o.tag === "data")!.ref);
});

test("document markdown link emits document relation", async () => {
  createMockSystem();
  const text = "See [doc](attachment.pdf).";
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Source"), fm, tree, text);

  const r = objects.find((o) => o.tag === "relation" && o.toTag === "document");
  expect(r).toBeDefined();
  expect(r!.kind).toEqual("mention");
  expect(r!.toTag).toEqual("document");
  expect(r!.to).toEqual("attachment.pdf");
});

test("at-mentions index as relations", async () => {
  createMockSystem();
  await (globalThis as any).syscall("index.indexObjects", "People/Pete Smith", [
    {
      ref: "People/Pete Smith",
      tag: "page",
      name: "People/Pete Smith",
      tags: ["recipient"],
      aliases: ["PeteSmith"],
    },
  ]);

  const text = [
    "Talked to @PeteSmith today.",
    "",
    "* [ ] Follow up @petesmith @Petra",
    "",
    "And @nobody is captured too.",
  ].join("\n");
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Test"), fm, tree, text);
  const atMentions = objects.filter(
    (o) => o.tag === "relation" && o.kind === "at-mention",
  );
  expect(atMentions.length).toBe(4);
  // Every mention records the nickname, never the page claiming it: which
  // page that is gets joined at read time, so index order can't change it.
  expect(atMentions[0].to).toBe("@petesmith");
  expect(atMentions[0].toTag).toBe("identity");
  expect(atMentions[0].fromTag).toBe("page");
  expect(atMentions[0].alias).toBe("PeteSmith");
  // Case-insensitive: a differently cased spelling converges, task container
  expect(atMentions[1].to).toBe("@petesmith");
  expect(atMentions[1].fromTag).toBe("task");
  expect(atMentions[1].alias).toBe("petesmith");
  expect(atMentions[2].to).toBe("@petra");
  expect(atMentions[2].toTag).toBe("identity");
  expect(atMentions[2].alias).toBe("Petra");
  expect(atMentions[3].to).toBe("@nobody");
  expect(atMentions[3].toTag).toBe("identity");
  // An @ identifier is not a page target: no aspiring page
  expect(
    objects.filter(
      (o) => o.tag === "aspiring-page" && (o as any).name.startsWith("@"),
    ).length,
  ).toBe(0);
});

test("relation records flow through indexMarkdown", async () => {
  createMockSystem();
  const text = "Hello [[Target]] world.";
  const objects = await indexMarkdown(text, pageMeta("Source"));
  const relations = objects.filter((o: any) => o.tag === "relation");
  expect(relations.length).toBeGreaterThan(0);
});

test("a frontmatter recipients nickname emits a recipient relation", async () => {
  createMockSystem();
  const text = [
    "---",
    "recipients:",
    "- zef",
    "- Pete Smith",
    "---",
    "Yo there",
  ].join("\n");
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Notes"), fm, tree, text);
  const declared = objects.filter(
    (o) => o.tag === "relation" && o.kind === "recipients",
  );
  expect(declared.length).toBe(2);
  expect(declared[0].to).toBe("@zef");
  expect(declared[0].toTag).toBe("identity");
  expect(declared[0].from).toBe("Notes");
  expect(declared[0].fromTag).toBe("page");
  expect(declared[0].alias).toBe("zef");
  expect(declared[0].range).toBeUndefined();
  // Spaces are stripped the same way an alias-derived nickname is, so
  // `Pete Smith` and `@PeteSmith` converge.
  expect(declared[1].to).toBe("@petesmith");
  expect(declared[1].alias).toBe("PeteSmith");
  // Each entry needs its own ref, or the second overwrites the first
  expect(declared[0].ref).not.toBe(declared[1].ref);
});

test("a frontmatter recipients wikilink stays a page relation", async () => {
  const { space } = createMockSystem();
  await space.writePage("Team/Operations", "");
  const text = [
    "---",
    "recipients:",
    "- zef",
    '- "[[Team/Operations]]"',
    "---",
    "Yo there",
  ].join("\n");
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Notes"), fm, tree, text);
  const declared = objects.filter(
    (o) => o.tag === "relation" && o.kind === "recipients",
  );
  expect(declared.length).toBe(2);
  const page = declared.find((o) => o.toTag === "page")!;
  expect(page.to).toBe("Team/Operations");
  // The wikilink form keeps its range: unlike a nickname it is link syntax
  // the rename refactor rewrites.
  expect(page.range).toBeDefined();
  expect(declared.filter((o) => o.toTag === "identity").length).toBe(1);
});

test("a recipients declaration is summarized by the page's opening line", async () => {
  const { space } = createMockSystem();
  await space.writePage("Team/Operations", "");
  const text = [
    "---",
    "recipients:",
    "- zef",
    '- "[[Team/Operations]]"',
    "---",
    "",
    "Please review the launch plan",
    "before Friday.",
    "",
    "A second paragraph.",
  ].join("\n");
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Handoff"), fm, tree, text);
  const declared = objects.filter(
    (o) => o.tag === "relation" && o.kind === "recipients",
  );
  expect(declared.length).toBe(2);
  // Both forms: the frontmatter line a declaration was written on says
  // nothing about the page it addresses.
  for (const d of declared) {
    expect(d.snippet).toBe("Please review the launch plan");
  }
});

test("a recipients declaration on a page with no paragraph has no snippet", async () => {
  createMockSystem();
  const text = ["---", "recipients:", "- zef", "---", "# Just a heading"].join(
    "\n",
  );
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Bare"), fm, tree, text);
  const declared = objects.find(
    (o) => o.tag === "relation" && o.kind === "recipients",
  )!;
  expect(declared.snippet).toBeUndefined();
});

test("a page emits one recipient object per distinct name it addresses", async () => {
  createMockSystem();
  const text = [
    "---",
    "recipients:",
    "- sales",
    "---",
    "",
    "Talked to @Petra and @petra about it, and pinged @Ops.",
    "",
  ].join("\n");
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Notes"), fm, tree, text);

  const recipients = objects.filter((o) => o.tag === "identity");
  // @Petra and @petra are one recipient, and the page's first spelling wins.
  expect(recipients.map((o) => [o.ref, (o as any).name]).sort()).toEqual([
    ["@ops", "Ops"],
    ["@petra", "Petra"],
    ["@sales", "sales"],
  ]);
  expect(recipients.every((o) => (o as any).page === "Notes")).toBe(true);
});

test("a signature emits authored and no at-mention", async () => {
  createMockSystem();
  const text = "Why is this a heuristic? -- @zef";
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Spec"), fm, tree, text);

  const relations = objects.filter((o) => o.tag === "relation");
  expect(relations.map((r) => r.kind)).toEqual(["authored"]);

  const [r] = relations;
  expect(r.to).toEqual("@zef");
  expect(r.toTag).toEqual("identity");
  expect(r.alias).toEqual("zef");
  expect(text.substring(r.range![0], r.range![1])).toEqual("@zef");
});

test("a signed name is still an addressable recipient", async () => {
  createMockSystem();
  const text = "Why not? -- @zef";
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Spec"), fm, tree, text);

  const recipients = objects.filter((o) => o.tag === "identity");
  expect(recipients.map((r) => r.ref)).toEqual(["@zef"]);
});

test("an addressed mention beside a signature still emits at-mention", async () => {
  createMockSystem();
  const text = "@robin Why not? -- @zef";
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Spec"), fm, tree, text);

  const kinds = objects
    .filter((o) => o.tag === "relation")
    .map((r) => `${r.kind}:${r.to}`)
    .sort();
  expect(kinds).toEqual(["at-mention:@robin", "authored:@zef"]);
});

test("each name in a co-signature gets its own authored relation", async () => {
  createMockSystem();
  const text = "@robin Why not? -- @zef @ada";
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Spec"), fm, tree, text);

  const authored = objects.filter((o) => o.kind === "authored");
  expect(authored.map((r) => r.to)).toEqual(["@zef", "@ada"]);
  // Distinct refs, or the object index would collapse them onto one record.
  expect(new Set(authored.map((r) => r.ref)).size).toBe(2);
  // The signed block is attributed to both names.
  const mention = objects.find((o) => o.kind === "at-mention")!;
  expect(mention.by).toEqual(["@zef", "@ada"]);
});

async function relationsFor(text: string, name = "Spec") {
  createMockSystem();
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta(name), fm, tree, text);
  return objects.filter((o) => o.tag === "relation");
}

test("a line-ending signature does not attribute the next line", async () => {
  const relations = await relationsFor(
    "@team Can you check this? -- @ada\n@team I can check it",
  );
  const mentions = relations.filter((r) => r.kind === "at-mention");
  expect(mentions.map((r) => [r.to, r.by])).toEqual([
    ["@team", ["@ada"]],
    ["@team", undefined],
  ]);
  expect(
    relations.filter((r) => r.kind === "authored").map((r) => r.to),
  ).toEqual(["@ada"]);
});

test("a standalone signature widens to its comment block", async () => {
  const relations = await relationsFor(
    "<!--\n@robin Why is this a heuristic?\n\n-- @zef\n-->\n",
  );
  const mention = relations.find((r) => r.kind === "at-mention")!;
  expect(mention.to).toEqual("@robin");
  expect(mention.by).toEqual(["@zef"]);
});

test("a standalone signature widens to its list item", async () => {
  const relations = await relationsFor("* @robin Why not?\n\n  -- @zef\n");
  const mention = relations.find((r) => r.kind === "at-mention")!;
  expect(mention.by).toEqual(["@zef"]);
});

test("a top-level standalone signature claims the preceding block", async () => {
  const relations = await relationsFor("@robin Why not?\n\n-- @zef\n");
  const mention = relations.find((r) => r.kind === "at-mention")!;
  expect(mention.by).toEqual(["@zef"]);
});

test("two signed paragraphs do not cross-attribute", async () => {
  const relations = await relationsFor(
    "@robin First question. -- @zef\n\n@robin Second question. -- @ada\n",
  );
  const mentions = relations
    .filter((r) => r.kind === "at-mention")
    .map((r) => r.by);
  expect(mentions).toEqual([["@zef"], ["@ada"]]);
});

test("the innermost signature wins and by is never unioned", async () => {
  const relations = await relationsFor(
    "* Outer thread\n  * @robin Why not? -- @ada\n\n  -- @zef\n",
  );
  const mention = relations.find((r) => r.kind === "at-mention")!;
  expect(mention.by).toEqual(["@ada"]);
});

test("authors: frontmatter emits a page-level authored relation", async () => {
  const relations = await relationsFor(
    "---\nauthors: zef\n---\n\nSome prose.\n",
  );
  expect(relations).toHaveLength(1);
  const [r] = relations;
  expect(r.kind).toEqual("authored");
  expect(r.from).toEqual("Spec");
  expect(r.fromTag).toEqual("page");
  expect(r.to).toEqual("@zef");
  expect(r.range).toBeUndefined();
  expect(r.snippet).toEqual("Some prose.");
});

test("authors: accepts a list and skips wiki links", async () => {
  const relations = await relationsFor(
    '---\nauthors:\n- zef\n- ada\n- "[[Some Page]]"\n---\n\nProse.\n',
  );
  expect(relations.map((r) => r.to)).toEqual(["@zef", "@ada"]);
});

test("authors: does not cascade to unsigned blocks", async () => {
  const relations = await relationsFor(
    "---\nauthors: zef\n---\n\n@robin Why not?\n",
  );
  const mention = relations.find((r) => r.kind === "at-mention")!;
  expect(mention.by).toBeUndefined();
});

test("recipients: and authors: do not collide on ref", async () => {
  const relations = await relationsFor(
    "---\nrecipients: zef\nauthors: zef\n---\n\nProse.\n",
  );
  expect(new Set(relations.map((r) => r.ref)).size).toBe(2);
});

test("frontmatter list of anchor links is handled like scalar anchors", async () => {
  createMockSystem();
  const text = `---\nmembers:\n- "[[$t1]]"\n---\n`;
  const tree = parseMarkdown(text);
  const fm = extractFrontMatter(tree);
  const objects = await indexRelations(pageMeta("Team"), fm, tree, text);
  const scalarText = `---\nmembers: "[[$t1]]"\n---\n`;
  const sTree = parseMarkdown(scalarText);
  const scalar = await indexRelations(
    pageMeta("Team"),
    extractFrontMatter(sTree),
    sTree,
    scalarText,
  );
  const pick = (os: typeof objects) =>
    os
      .filter((o) => o.tag === "relation" && o.kind === "members")
      .map((o) => [o.to, o.toTag]);
  expect(pick(objects)).toEqual(pick(scalar));
  expect(pick(objects).length).toEqual(1);
});

test("YAML relation keys use parser-decoded identity and exact value spans", () => {
  const text = String.raw`"key\u0020name": "[[Target]]" # keep
'it''s': plain [[Other]]`;
  const values = scanYamlValues(text);
  expect(values.map(({ key, text, depth }) => [key, text, depth])).toEqual([
    ["key name", '"[[Target]]"', 0],
    ["it's", "plain [[Other]]", 0],
  ]);
  for (const value of values) {
    expect(text.slice(value.offset, value.offset + value.text.length)).toBe(
      value.text,
    );
  }
});

// ---- Page aliases ----

/** Fully indexes a page (all indexers) the way the index queue does. */
async function indexFull(name: string, text: string) {
  const { space } = await import("@silverbulletmd/silverbullet/syscalls");
  await space.writePage(name, text);
  await indexPage({
    name,
    tree: parseMarkdown(text),
    meta: pageMeta(name),
    text,
  });
}

/** Records the pages sent to the index queue. */
function captureQueued(): string[] {
  const queued: string[] = [];
  const syscall = (globalThis as any).syscall;
  (globalThis as any).syscall = (name: string, ...args: any[]) => {
    if (name === "mq.batchSend" && args[0] === "indexQueue") {
      queued.push(...args[1]);
    }
    return syscall(name, ...args);
  };
  return queued;
}

afterEach(() => {
  vi.useRealTimers();
});

test("a wiki link to an alias resolves to the page and records toAlias", async () => {
  createMockSystem();
  await indexFull("Projects/Plan", "---\naliases: [Old Plan]\n---\nPlan.\n");

  const text = "See [[Old Plan]].";
  const tree = parseMarkdown(text);
  const objects = await indexRelations(
    pageMeta("Linking"),
    extractFrontMatter(tree),
    tree,
    text,
  );
  const r = objects.find((o) => o.tag === "relation");
  expect(r!.to).toEqual("Projects/Plan");
  expect(r!.toAlias).toEqual("Old Plan");
  expect(objects.filter((o) => o.tag === "aspiring-page")).toEqual([]);
  expect(objects.filter((o) => o.tag === "ambiguous-link")).toEqual([]);
});

test("a link to a page name has no toAlias", async () => {
  createMockSystem();
  await indexFull("Projects/Plan", "---\naliases: [Old Plan]\n---\nPlan.\n");

  const text = "See [[Projects/Plan]].";
  const tree = parseMarkdown(text);
  const objects = await indexRelations(
    pageMeta("Linking"),
    extractFrontMatter(tree),
    tree,
    text,
  );
  const r = objects.find((o) => o.tag === "relation");
  expect(r!.to).toEqual("Projects/Plan");
  expect(r!.toAlias).toBeUndefined();
});

test("a markdown link to an alias stays exact", async () => {
  createMockSystem();
  await indexFull("Projects/Plan", "---\naliases: [Old Plan]\n---\nPlan.\n");

  const text = "See [plan](Old%20Plan.md).";
  const tree = parseMarkdown(text);
  const objects = await indexRelations(
    pageMeta("Linking"),
    extractFrontMatter(tree),
    tree,
    text,
  );
  expect(objects.filter((o) => o.tag === "aspiring-page")).toHaveLength(1);
  expect(objects.find((o) => o.tag === "relation")!.toAlias).toBeUndefined();
});

test("two pages declaring one alias give an ambiguous-link", async () => {
  createMockSystem();
  await indexFull("Projects/Plan", "---\naliases: [Old Plan]\n---\nPlan.\n");
  await indexFull("Notes/Foo", "---\naliases: [Old Plan]\n---\nFoo.\n");

  const text = "See [[Old Plan]].";
  const tree = parseMarkdown(text);
  const objects = await indexRelations(
    pageMeta("Linking"),
    extractFrontMatter(tree),
    tree,
    text,
  );
  const ambiguous = objects.find((o) => o.tag === "ambiguous-link");
  expect(ambiguous).toBeDefined();
  expect(ambiguous!.name).toEqual("Old Plan");
  expect([...ambiguous!.candidates].sort()).toEqual([
    "Notes/Foo",
    "Projects/Plan",
  ]);
  expect(objects.find((o) => o.tag === "relation")!.toAlias).toEqual(
    "Old Plan",
  );
});

test("linking page indexed before the alias page is re-queued", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  createMockSystem();
  const queued = captureQueued();

  // On a fresh index the link is first recorded as aspiring.
  await indexFull("Linking", "See [[Old Plan]].");
  const syscall = (globalThis as any).syscall;
  expect(
    (await syscall("index.queryLuaObjects", "aspiring-page", {})).map(
      (o: any) => o.name,
    ),
  ).toEqual(["Old Plan"]);

  await indexFull("Projects/Plan", "---\naliases: [Old Plan]\n---\nPlan.\n");
  await vi.advanceTimersByTimeAsync(1000);
  expect(queued).toContain("Linking.md");
});

test("removing an alias re-queues pages that linked through it", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  createMockSystem();
  await indexFull("Projects/Plan", "---\naliases: [Old Plan]\n---\nPlan.\n");
  await indexFull("Linking", "See [[Old Plan]].");
  await vi.advanceTimersByTimeAsync(1000);

  const queued = captureQueued();
  await indexFull("Projects/Plan", "Plan, no aliases.\n");
  await vi.advanceTimersByTimeAsync(1000);
  expect(queued).toContain("Linking.md");
});

test("re-indexing a page with unchanged aliases queues nothing", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  createMockSystem();
  await indexFull("Projects/Plan", "---\naliases: [Old Plan]\n---\nPlan.\n");
  await indexFull("Linking", "See [[Old Plan]].");
  await vi.advanceTimersByTimeAsync(1000);

  const queued = captureQueued();
  await indexFull("Projects/Plan", "---\naliases: [Old Plan]\n---\nEdited.\n");
  await vi.advanceTimersByTimeAsync(1000);
  expect(queued).toEqual([]);
});
