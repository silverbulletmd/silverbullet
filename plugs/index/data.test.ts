import type {
  ObjectValue,
  PageMeta,
} from "@silverbulletmd/silverbullet/type/index";
import { describe, expect, test } from "vitest";
import { parseMarkdown } from "../../client/markdown_parser/parser.ts";
import { createMockSystem } from "../../plug-api/system_mock.ts";
import { indexData } from "./data.ts";
import { extractFrontMatter } from "./frontmatter.ts";

const testPage = `
Some test

\`\`\`#superduper
name: Pete
age: 100
\`\`\`

\`\`\`#superduper
name: Hank
age: 101
\`\`\`
`.trim();

const defaultPageMeta: PageMeta = {
  ref: "Page",
  name: "Page",
  tag: "page",
  created: "",
  lastModified: "",
  perm: "rw",
};

async function indexDataForTest(
  markdown: string,
  pageName = "Page",
): Promise<ObjectValue<any>[]> {
  const meta: PageMeta = { ...defaultPageMeta, ref: pageName, name: pageName };
  const tree = parseMarkdown(markdown);
  const frontmatter = extractFrontMatter(tree);
  return indexData(meta, frontmatter, tree);
}

test("Test indexers", async () => {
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

  const datas: ObjectValue<any>[] = await indexData(
    pageMeta,
    frontmatter,
    tree,
  );
  // 1 data 1 tag
  expect(datas.length).toEqual(3);

  // data object first
  expect(datas[0].tag).toEqual("superduper");
  expect(datas[0].itags).toEqual(["superduper", "data"]);
  expect(datas[0].name).toEqual("Pete");
  expect(datas[0].age).toEqual(100);

  // data object first
  expect(datas[1].tag).toEqual("superduper");
  expect(datas[1].itags).toEqual(["superduper", "data"]);
  expect(datas[1].name).toEqual("Hank");
  expect(datas[1].age).toEqual(101);
});

describe("$ref anchor in fenced data blocks", () => {
  test("$ref field becomes ref and is stripped from the object", async () => {
    createMockSystem();
    const md = `\`\`\`#person\nname: Pete\n$ref: pete\n\`\`\``;
    const results = await indexDataForTest(md);
    const person = results.find((o) => o.tag === "person")!;
    expect(person).toBeTruthy();
    expect(person.tag).toBe("person");
    expect(person.ref).toBe("pete");
    expect(person.name).toBe("Pete");
    expect("$ref" in person).toBe(false);
  });

  test("invalid $ref (digit-leading) is ignored; ref falls back to Page@docStart", async () => {
    createMockSystem();
    const md = `\`\`\`#person\nname: Bob\n$ref: 1bad\n\`\`\``;
    const results = await indexDataForTest(md, "Page");
    const person = results.find((o) => o.tag === "person")!;
    expect(person).toBeTruthy();
    expect(person.ref).toMatch(/^Page@\d+$/);
    expect("$ref" in person).toBe(false);
  });
});

describe("range covers the YAML content, not the fence markers", () => {
  test("single-doc block: range bounds the inner YAML exactly", async () => {
    createMockSystem();
    const content = "name: Pete\nage: 100";
    const md = `\`\`\`#person\n${content}\n\`\`\``;
    const results = await indexDataForTest(md, "Page");
    const person = results.find((o) => o.tag === "person")!;
    const [from, to] = person.range as [number, number];
    expect(md.slice(from, to)).toBe(content);
    // sanity: not picking up the fence markers
    expect(md.slice(from, to)).not.toContain("```");
  });

  test("multi-doc block: doc 1 starts after doc 0's end + separator length", async () => {
    createMockSystem();
    const md = [
      "```#person",
      "name: Pete",
      "age: 100",
      "---",
      "name: Hank",
      "age: 101",
      "```",
    ].join("\n");
    const results = await indexDataForTest(md, "Page");
    const persons = results.filter((o) => o.tag === "person");
    expect(persons).toHaveLength(2);
    const [a, b] = persons;
    expect(b.range[0]).toBe(a.range[1] + "---".length);
    expect(md.slice(a.range[0], a.range[1])).toContain("Pete");
    expect(md.slice(b.range[0], b.range[1])).toContain("Hank");
  });
});

test("user `pos`/`range` attributes cannot overwrite the block's source offsets", async () => {
  createMockSystem();
  const md = [
    "```#person",
    "name: Pete",
    "range: 0, 36",
    "pos: nope",
    "```",
  ].join("\n");
  const results = await indexDataForTest(md, "Page");
  const person = results.find((o) => o.tag === "person")!;
  expect(person).toBeTruthy();
  expect(person.range.every((n: unknown) => typeof n === "number")).toBe(true);
  expect(typeof person.pos).toBe("number");
  expect(person.range[0]).toBe(md.indexOf("name:"));
  expect(md.slice(person.range[0], person.range[1])).toContain("Pete");
  expect(md.slice(person.range[0], person.range[1])).not.toContain("```");
  // The user's own attributes are still indexed as data, just not as offsets.
  expect(person.name).toBe("Pete");
});

test("a data type occurring only in a comment is marked as commented", async () => {
  createMockSystem();
  const md = [
    "```#person",
    "name: Live",
    "```",
    "",
    "<!--",
    "",
    "```#ghost",
    "name: Dead",
    "```",
    "",
    "-->",
  ].join("\n");
  const results = await indexDataForTest(md, "Page");
  const tagOf = (name: string) =>
    results.find((o) => o.tag === "tag" && o.name === name)!;
  expect(tagOf("person").range).toBeUndefined();
  expect(tagOf("ghost").range).toBeTruthy();
});

describe("documents split only on standalone --- lines", () => {
  test("a quoted value containing --- stays one document", async () => {
    createMockSystem();
    const md = ["```#thing", 'cmd: "a\\n---\\nb"', "```"].join("\n");
    const results = await indexDataForTest(md, "Page");
    const things = results.filter((o) => o.tag === "thing");
    expect(things).toHaveLength(1);
    expect(things[0].cmd).toBe("a\n---\nb");
  });

  test("an inline --- inside a line does not split", async () => {
    createMockSystem();
    const md = ["```#thing", "title: before --- after", "n: 1", "```"].join(
      "\n",
    );
    const results = await indexDataForTest(md, "Page");
    const things = results.filter((o) => o.tag === "thing");
    expect(things).toHaveLength(1);
    expect(things[0].title).toBe("before --- after");
  });

  test("a separator with trailing spaces splits, and offsets include it", async () => {
    createMockSystem();
    const md = ["```#person", "name: Pete", "---  ", "name: Hank", "```"].join(
      "\n",
    );
    const results = await indexDataForTest(md, "Page");
    const persons = results.filter((o) => o.tag === "person");
    expect(persons.map((p) => p.name)).toEqual(["Pete", "Hank"]);
    const [a, b] = persons;
    expect(b.range[0]).toBe(a.range[1] + "---  ".length);
    expect(md.slice(b.range[0], b.range[1])).toBe("\nname: Hank");
  });

  test("an empty leading document keeps later offsets correct", async () => {
    createMockSystem();
    const md = ["```#person", "---", "name: Hank", "```"].join("\n");
    const results = await indexDataForTest(md, "Page");
    const persons = results.filter((o) => o.tag === "person");
    expect(persons).toHaveLength(1);
    expect(md.slice(persons[0].range[0], persons[0].range[1])).toBe(
      "\nname: Hank",
    );
  });

  test("a parse error logs the tag, page and message", async () => {
    createMockSystem();
    const errors: string[] = [];
    const orig = console.error;
    console.error = (...args: any[]) => {
      errors.push(args.map(String).join(" "));
    };
    try {
      await indexDataForTest(
        ["```#thing", "a: [unclosed", "```"].join("\n"),
        "Some Page",
      );
    } finally {
      console.error = orig;
    }
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(
      /^Could not parse data block \(#thing\) on Some Page: /,
    );
    expect(errors[0]).not.toContain("[object Object]");
  });
});

describe("reserved keys in data blocks", () => {
  test("YAML can't overwrite the object's identity", async () => {
    createMockSystem();
    const objs = await indexDataForTest(
      "```#contact\nname: Pete\ntag: other\nref: Elsewhere\nitags: [x]\npage: Nope\n```",
    );
    const pete = objs.find((o) => o.name === "Pete")!;
    expect(pete.tag).toBe("contact");
    expect(pete.ref).toMatch(/^Page@/);
    expect(pete.itags).toEqual(["contact", "data"]);
    expect(pete.page).toBe("Page");
  });

  test("a tags string becomes a list of user tags", async () => {
    createMockSystem();
    const objs = await indexDataForTest(
      "```#contact\nname: Pete\ntags: friend, neighbor\n```",
    );
    const pete = objs.find((o) => o.name === "Pete")!;
    expect(pete.tags).toEqual(["friend", "neighbor"]);
    expect(pete.itags).toEqual(["contact", "friend", "neighbor", "data"]);
  });

  test("a ```data block uses the built-in root tag and declares no tag", async () => {
    createMockSystem();
    const objs = await indexDataForTest("```data\nname: Pete\n```");
    expect(objs.map((o) => o.tag)).toEqual(["data"]);
  });

  test("a ```#name block declares its root tag", async () => {
    createMockSystem();
    const objs = await indexDataForTest("```#contact\nname: Pete\n```");
    expect(objs.find((o) => o.tag === "tag")).toMatchObject({
      name: "contact",
      parent: "data",
    });
  });

  test("tags: in a data block creates a tag object per tag", async () => {
    createMockSystem();
    for (const header of ["#person", "data"]) {
      const objs = await indexDataForTest(
        `\`\`\`${header}\nname: Pete\nage: 55\ntags: one, two\n\`\`\``,
      );
      const tagObjs = objs.filter(
        (o) => o.tag === "tag" && ["one", "two"].includes(o.name),
      );
      expect(tagObjs.map((o) => [o.name, o.parent, o.page])).toEqual([
        ["one", "data", "Page"],
        ["two", "data", "Page"],
      ]);
    }
  });

  test("a tag listed only in a commented data block is marked as commented", async () => {
    createMockSystem();
    const md = [
      "```data",
      "tags: live",
      "```",
      "",
      "<!--",
      "",
      "```data",
      "tags: live, ghost",
      "```",
      "",
      "-->",
    ].join("\n");
    const results = await indexDataForTest(md);
    const tagOf = (name: string) =>
      results.find((o) => o.tag === "tag" && o.name === name)!;
    expect(tagOf("live").range).toBeUndefined();
    expect(tagOf("ghost").range).toBeTruthy();
  });

  test("a block named after a built-in tag is not indexed", async () => {
    createMockSystem();
    expect(await indexDataForTest("```#task\nname: Pete\n```")).toEqual([]);
    expect(await indexDataForTest("```#link\nname: Pete\n```")).toEqual([]);
  });
});
