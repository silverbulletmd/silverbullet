import type { LintEvent } from "@silverbulletmd/silverbullet/type/client";
import type { PageMeta } from "@silverbulletmd/silverbullet/type/index";
import { describe, expect, test } from "vitest";
import { parseMarkdown } from "../../client/markdown_parser/parser.ts";
import { createMockSystem } from "../../plug-api/system_mock.ts";
import { extractFrontMatter } from "./frontmatter.ts";
import { indexMarkdown, indexPage } from "./indexer.ts";

const { lintAnchors } = await import("./lint.ts");

const defaultPageMeta: PageMeta = {
  ref: "TestPage",
  name: "TestPage",
  tag: "page",
  created: "",
  lastModified: "",
  perm: "rw",
};

/**
 * Creates a LintEvent for the given markdown text and runs lintAnchors.
 * Any pages listed in `otherPages` are indexed into the mock system first.
 */
async function runLintForTest(
  text: string,
  options: {
    pageMeta?: PageMeta;
    otherPages?: Record<string, string>;
  } = {},
): ReturnType<typeof lintAnchors> {
  createMockSystem();
  const meta = options.pageMeta ?? defaultPageMeta;

  // Index other pages so resolveAnchor can see them
  if (options.otherPages) {
    for (const [pageName, pageText] of Object.entries(options.otherPages)) {
      const pm: PageMeta = {
        ref: pageName,
        name: pageName,
        tag: "page",
        created: "",
        lastModified: "",
        perm: "rw",
      };
      const objects = await indexMarkdown(pageText, pm);
      await (globalThis as any).syscall(
        "index.indexObjects",
        pageName,
        objects,
      );
    }
  }

  // Index the page under test so resolveAnchor sees its own anchors too
  const currentObjects = await indexMarkdown(text, meta);
  await (globalThis as any).syscall(
    "index.indexObjects",
    meta.name,
    currentObjects,
  );

  const tree = parseMarkdown(text);

  const event: LintEvent = {
    tree,
    name: meta.name,
    pageMeta: meta,
    text,
  };

  return lintAnchors(event);
}

describe("lintAnchors", () => {
  test("lint: multiple anchors in one paragraph (rule B)", async () => {
    const diagnostics = await runLintForTest(`Para $first and $second here.`);
    // Exactly one diagnostic, pointing at the second anchor
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toMatch(/multiple anchors/i);
    expect(diagnostics[0].severity).toBe("error");
  });

  test("lint: multiple anchors — only the first is ok, rest are flagged (rule B)", async () => {
    const diagnostics = await runLintForTest(
      `Para $first and $second and $third here.`,
    );
    // The first anchor is fine; second and third each get a diagnostic
    expect(diagnostics).toHaveLength(2);
    for (const d of diagnostics) {
      expect(d.message).toMatch(/multiple anchors/i);
    }
  });

  test("lint: anchors in sibling list items do not cross-contaminate (rule B)", async () => {
    // Two separate items, each with exactly one anchor — no error
    const diagnostics = await runLintForTest(`- Item $one\n- Item $two`);
    expect(diagnostics).toEqual([]);
  });

  test("lint: frontmatter $ref colliding with body anchor (rule C2)", async () => {
    const diagnostics = await runLintForTest(
      `---\n$ref: today\n---\n\nA paragraph $today here.\n`,
    );
    // Both the frontmatter range and the body anchor flagged.
    expect(diagnostics.length).toBeGreaterThanOrEqual(2);
    for (const d of diagnostics) {
      expect(d.message).toMatch(/Duplicate anchor "\$today"/);
      expect(d.severity).toBe("error");
    }
  });

  test("lint: same-page duplicate anchor in different blocks (rule C2)", async () => {
    const diagnostics = await runLintForTest(
      `Hello $sup there and sup there.\n\nThere is $sup more.`,
    );
    // Both occurrences flagged
    expect(diagnostics).toHaveLength(2);
    for (const d of diagnostics) {
      expect(d.message).toMatch(/Duplicate anchor "\$sup"/);
      expect(d.severity).toBe("error");
    }
  });

  test("lint: duplicate anchor across pages (rule C)", async () => {
    const diagnostics = await runLintForTest(`Para $pete here.`, {
      otherPages: { Other: `Other para $pete here` },
    });
    // One NamedAnchor on this page, and it's a duplicate — one diagnostic
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toMatch(/duplicate/i);
    expect(diagnostics[0].severity).toBe("error");
  });

  test("lint: unique anchor across pages — no duplicate diagnostic (rule C)", async () => {
    const diagnostics = await runLintForTest(`Para $unique here.`, {
      otherPages: { Other: `Other para $different.` },
    });
    // No duplicate, no diagnostics
    expect(diagnostics).toEqual([]);
  });

  test("lint: broken anchor link (rule D)", async () => {
    // [[$missing]] refers to an anchor that doesn't exist anywhere
    const diagnostics = await runLintForTest(`Click [[$missing]] please.`);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toMatch(/anchor not found/i);
    expect(diagnostics[0].severity).toBe("error");
  });

  test("lint: valid anchor link — no diagnostic (rule D)", async () => {
    // $exists is defined on the current page
    const diagnostics = await runLintForTest(
      `Para $exists here.\n\nSee [[$exists]].`,
    );
    // The anchor is defined, no broken-link error
    const brokenLinks = diagnostics.filter((d) =>
      /anchor not found/i.test(d.message),
    );
    expect(brokenLinks).toHaveLength(0);
  });

  test("lint: ambiguous bare anchor link (rule E)", async () => {
    // $shared exists on two different pages; [[$shared]] is ambiguous
    const diagnostics = await runLintForTest(`See [[$shared]].`, {
      otherPages: {
        Other: `First $shared here`,
        Another: `Second $shared here`,
      },
    });
    // At least one diagnostic about ambiguity/duplicate
    const ambiguousDiags = diagnostics.filter((d) =>
      /ambiguous|duplicate/i.test(d.message),
    );
    expect(ambiguousDiags.length).toBeGreaterThanOrEqual(1);
  });

  test("lint: page-qualified link to existing anchor — no diagnostic (rule D/E)", async () => {
    const diagnostics = await runLintForTest(`See [[Other$pete]].`, {
      otherPages: { Other: `Anchor $pete here` },
    });
    const anchorDiags = diagnostics.filter((d) =>
      /anchor not found|ambiguous|duplicate/i.test(d.message),
    );
    expect(anchorDiags).toHaveLength(0);
  });

  test("an anchor link through an alias checks the aliased page's anchors", async () => {
    createMockSystem();
    await indexPageFully(
      "Projects/Plan",
      "---\naliases: [Old Plan]\n---\nThe goal is clear $goal\n",
    );
    const text = "See [[Old Plan$goal]].";
    await indexPageFully(defaultPageMeta.name, text);
    const diagnostics = await lintAnchors({
      tree: parseMarkdown(text),
      name: defaultPageMeta.name,
      pageMeta: defaultPageMeta,
      text,
    });
    expect(diagnostics).toEqual([]);
  });
});

describe("lintYAML on data blocks", () => {
  async function lintYamlFor(text: string) {
    const { lintYAML } = await import("./lint.ts");
    return lintYAML({
      tree: parseMarkdown(text),
      name: defaultPageMeta.name,
      pageMeta: defaultPageMeta,
      text,
    });
  }

  test("an empty tags: in frontmatter lints clean and indexes as no tags", async () => {
    const md = "---\ntags:\n---\nBody\n";
    expect(await lintYamlFor(md)).toEqual([]);
    // What the page's schema sees: an empty list, which schema.tags() accepts
    expect(extractFrontMatter(parseMarkdown(md)).tags).toEqual([]);
  });

  test("multi-document data blocks lint clean", async () => {
    const md = ["```#person", "name: Pete", "---  ", "name: Hank", "```"].join(
      "\n",
    );
    expect(await lintYamlFor(md)).toEqual([]);
  });

  test("a quoted --- inside a value lints clean", async () => {
    const md = ["```#thing", 'cmd: "a\\n---\\nb"', "```"].join("\n");
    expect(await lintYamlFor(md)).toEqual([]);
  });

  test("an error in a later document points at its own line", async () => {
    const md = [
      "```#person",
      "name: Pete",
      "---",
      "name: Hank",
      "age: [unclosed",
      "```",
    ].join("\n");
    const diags = await lintYamlFor(md);
    expect(diags).toHaveLength(1);
    expect(diags[0].source).toBe("yaml");
    expect(diags[0].from).toBeGreaterThan(md.indexOf("age: [unclosed"));
    expect(diags[0].to).toBeLessThanOrEqual(md.lastIndexOf("```"));
  });

  test("an error without a position (unsplittable ---) is still flagged", async () => {
    const md = [
      "```#person",
      "name: Pete",
      "--- # not a bare separator",
      "name: Hank",
      "```",
    ].join("\n");
    const diags = await lintYamlFor(md);
    expect(diags).toHaveLength(1);
    expect(diags[0].message).toContain("single document");
    expect(md.slice(diags[0].from, diags[0].to)).toContain("--- # not");
  });

  test("plain ```yaml blocks may hold several documents", async () => {
    const md = ["```yaml", "a: 1", "--- # second", "b: 2", "```"].join("\n");
    expect(await lintYamlFor(md)).toEqual([]);
  });

  test("```data blocks are linted like #tag blocks", async () => {
    const md = ["```data", "a: [unclosed", "```"].join("\n");
    expect(await lintYamlFor(md)).toHaveLength(1);
  });

  test("a data block named after a built-in tag is flagged", async () => {
    const md = ["```#task", "name: Pete", "```"].join("\n");
    const diags = await lintYamlFor(md);
    expect(diags).toHaveLength(1);
    expect(diags[0].message).toContain("built-in tag");
    expect(md.slice(diags[0].from, diags[0].to)).toBe("#task");
  });
});

describe("lintLua", () => {
  async function lintLuaFor(text: string, name = defaultPageMeta.name) {
    createMockSystem();
    const { lintLua } = await import("./lint.ts");
    return lintLua({
      tree: parseMarkdown(text),
      name,
      pageMeta: defaultPageMeta,
      text,
    });
  }

  test("ignores a parse error in space-lua on a regular page", async () => {
    const diagnostics = await lintLuaFor(
      "```space-lua\nfunction (\n```\n",
      "Notes",
    );
    expect(diagnostics).toEqual([]);
  });

  test("reports a parse error in space-lua on a Library Page", async () => {
    const diagnostics = await lintLuaFor(
      "```space-lua\nfunction (\n```\n",
      "Library/A",
    );
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].severity).toBe("error");
  });

  const lazyPage = (body: string) =>
    "```space-lua\n-- lazy: true\n" + body + "\n```\n";

  test("warns about a registration in a lazy block on a Library Page", async () => {
    const text = lazyPage("function f() end\ncommand.define{ name = 'x' }");
    const diagnostics = await lintLuaFor(text, "Library/A");
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].severity).toBe("warning");
    expect(text.slice(diagnostics[0].from, diagnostics[0].to)).toBe(
      "command.define{ name = 'x' }",
    );
  });

  test("warns about a root-level plain value in a lazy block", async () => {
    const text = lazyPage("function f() end\nversion = 3");
    const diagnostics = await lintLuaFor(text, "Library/A");
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].severity).toBe("warning");
    expect(diagnostics[0].message).toContain("`version`");
    expect(text.slice(diagnostics[0].from, diagnostics[0].to)).toBe(
      "version = 3",
    );
  });

  test("no warning without the lazy marker", async () => {
    const diagnostics = await lintLuaFor(
      "```space-lua\nfunction f() end\ncommand.define{ name = 'x' }\n```\n",
      "Library/A",
    );
    expect(diagnostics).toEqual([]);
  });

  test("no warning on a regular page", async () => {
    const diagnostics = await lintLuaFor(
      lazyPage("function f() end\ncommand.define{ name = 'x' }"),
      "Notes",
    );
    expect(diagnostics).toEqual([]);
  });
});

describe("lintRefTags", () => {
  const personRef = { type: "string", format: "ref", tag: "person" };

  async function lintRefs(
    text: string,
    schemaProps: Record<string, any>,
    otherPages: Record<string, string> = {},
  ) {
    const { config } = createMockSystem();
    config.set(["tags", "project", "schema"], {
      type: "object",
      properties: schemaProps,
    });
    for (const [pageName, pageText] of Object.entries(otherPages)) {
      const pm: PageMeta = {
        ref: pageName,
        name: pageName,
        tag: "page",
        created: "",
        lastModified: "",
        perm: "rw",
      };
      pm.tags = extractFrontMatter(parseMarkdown(pageText)).tags;
      const objects = [pm, ...(await indexMarkdown(pageText, pm))];
      await (globalThis as any).syscall(
        "index.indexObjects",
        pageName,
        objects,
      );
    }
    const { lintRefTags } = await import("./lint.ts");
    return lintRefTags({
      tree: parseMarkdown(text),
      name: defaultPageMeta.name,
      pageMeta: defaultPageMeta,
      text,
    });
  }

  const header = (body: string) => `---\ntags: project\n${body}\n---\nbody\n`;

  test("warns when a page target is not tagged with the schema tag", async () => {
    const text = header(`owner: "[[Person/Zed]]"`);
    const diags = await lintRefs(
      text,
      { owner: personRef },
      { "Person/Zed": "Just a page" },
    );
    expect(diags).toHaveLength(1);
    expect(diags[0].severity).toBe("warning");
    expect(diags[0].message).toBe("[[Person/Zed]] is not a #person");
    expect(text.slice(diags[0].from, diags[0].to)).toBe("[[Person/Zed]]");
  });

  test("accepts a tagged page", async () => {
    const diags = await lintRefs(
      header(`owner: "[[Person/Alice]]"`),
      { owner: personRef },
      { "Person/Alice": "---\ntags: person\n---\nHi" },
    );
    expect(diags).toEqual([]);
  });

  test("accepts an anchored object carrying the tag", async () => {
    const diags = await lintRefs(
      header(`owner: "[[$t1]]"`),
      { owner: personRef },
      { Other: "* [ ] Task $t1 #person" },
    );
    expect(diags).toEqual([]);
  });

  test("flags an anchored object without the tag", async () => {
    const text = header(`owner: "[[$t1]]"`);
    const diags = await lintRefs(
      text,
      { owner: personRef },
      { Other: "* [ ] Task $t1" },
    );
    expect(diags).toHaveLength(1);
    expect(diags[0].message).toBe("[[$t1]] is not a #person");
  });

  test("flags only the offending item of a ref list", async () => {
    const text = header(
      `members:\n  - "[[Person/Alice]]"\n  - "[[Person/Zed]]"`,
    );
    const diags = await lintRefs(
      text,
      { members: { type: "array", items: personRef } },
      {
        "Person/Alice": "---\ntags: person\n---\nHi",
        "Person/Zed": "Just a page",
      },
    );
    expect(diags).toHaveLength(1);
    expect(text.slice(diags[0].from, diags[0].to)).toBe("[[Person/Zed]]");
    expect(diags[0].from).toBeGreaterThan(text.indexOf("Person/Alice") + 20);
  });

  test("ignores a missing target", async () => {
    const diags = await lintRefs(header(`owner: "[[Person/Nobody]]"`), {
      owner: personRef,
    });
    expect(diags).toEqual([]);
  });

  test("a nullable ref is checked like a plain one", async () => {
    const cases: [string, Record<string, unknown>][] = [
      [
        `owner: "[[Person/Zed]]"`,
        { owner: { anyOf: [personRef, { type: "null" }] } },
      ],
      [
        `members:\n  - "[[Person/Zed]]"`,
        {
          members: {
            anyOf: [{ type: "array", items: personRef }, { type: "null" }],
          },
        },
      ],
    ];
    for (const [yaml, schema] of cases) {
      const diags = await lintRefs(header(yaml), schema, {
        "Person/Zed": "Just a page",
      });
      expect(diags).toHaveLength(1);
      expect(diags[0].message).toBe("[[Person/Zed]] is not a #person");
    }
  });

  test("a ref without a tag accepts any existing page", async () => {
    const diags = await lintRefs(
      header(`owner: "[[Person/Zed]]"`),
      { owner: { type: "string", format: "ref" } },
      { "Person/Zed": "Just a page" },
    );
    expect(diags).toEqual([]);
  });
});

describe("lintInactiveBlocks", () => {
  const block = "```space-style\nbody { color: red; }\n```";

  async function lintBlocks(
    name: string,
    text: string,
    inactiveSetting?: boolean,
  ) {
    const { config } = createMockSystem();
    if (inactiveSetting !== undefined) {
      config.set("lint.inactiveBlocks", inactiveSetting);
    }
    const { lintInactiveBlocks } = await import("./lint.ts");
    return lintInactiveBlocks({
      tree: parseMarkdown(text),
      name,
      text,
    } as LintEvent);
  }

  test("warns on the opening fence of a block outside Library pages", async () => {
    const diagnostics = await lintBlocks("Notes", `Intro\n\n${block}\n`);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].severity).toBe("warning");
    expect(diagnostics[0].message).toBe(
      "Not loaded: scripts and styles only run from pages under Library/.",
    );
    expect(diagnostics[0].from).toBe(7);
    expect(diagnostics[0].to).toBe(7 + "```space-style".length);
  });

  test("is silent on Library pages", async () => {
    expect(await lintBlocks("Library/A", block)).toEqual([]);
    expect(await lintBlocks("Library/Config", block)).toEqual([]);
  });

  test("warns on a legacy CONFIG page, which is no longer a Library page", async () => {
    expect(await lintBlocks("CONFIG", block)).toHaveLength(1);
  });

  test("can be turned off", async () => {
    expect(await lintBlocks("Notes", block, false)).toEqual([]);
  });

  test("ignores blocks inside HTML comments", async () => {
    expect(await lintBlocks("Notes", `<!--\n${block}\n-->\n`)).toEqual([]);
  });
});

describe("lintThemeFonts", () => {
  const style =
    "```space-style\nhtml {\n  --editor-font: Georgia, serif;\n  --editor-font-size: 20px;\n  --editor-column-width: 1ch;\n  --ui-accent-color: red;\n}\n```";

  async function lintTheme(text: string) {
    createMockSystem();
    const { lintThemeFonts } = await import("./lint.ts");
    return lintThemeFonts({
      tree: parseMarkdown(text),
      name: "x",
      text,
    } as LintEvent);
  }

  test("warns for each font variable a theme sets", async () => {
    const text = `---\ntags: meta/theme\nscheme: light\n---\n${style}\n`;
    const diagnostics = await lintTheme(text);
    expect(diagnostics.map((d) => text.slice(d.from, d.to))).toEqual([
      "--editor-font",
      "--editor-font-size",
      "--editor-column-width",
    ]);
    expect(diagnostics[0].severity).toBe("warning");
    expect(diagnostics[0].message).toBe(
      'Themes suggest fonts in frontmatter ("fonts:") instead of setting font variables',
    );
  });

  test("is silent on an ordinary page", async () => {
    expect(await lintTheme(`---\ntags: other\n---\n${style}\n`)).toEqual([]);
  });
});

/** Writes a page and runs the full page indexer on it (page-alias objects included). */
async function indexPageFully(name: string, text: string) {
  const { space } = await import("@silverbulletmd/silverbullet/syscalls");
  await space.writePage(name, text);
  await indexPage({
    name,
    tree: parseMarkdown(text),
    meta: { ...defaultPageMeta, ref: name, name },
    text,
  });
}

describe("lintAliases", () => {
  async function lintAliasesFor(
    name: string,
    text: string,
    otherPages: Record<string, string> = {},
  ) {
    createMockSystem();
    for (const [pageName, pageText] of Object.entries(otherPages)) {
      await indexPageFully(pageName, pageText);
    }
    await indexPageFully(name, text);
    const { lintAliases } = await import("./lint.ts");
    const pageMeta: PageMeta = { ...defaultPageMeta, ref: name, name };
    pageMeta.tags = extractFrontMatter(parseMarkdown(text)).tags;
    return lintAliases({ tree: parseMarkdown(text), name, pageMeta, text });
  }

  test("an alias that a page already answers to warns", async () => {
    const text = "---\naliases: [Foo]\n---\nPlan.\n";
    const diags = await lintAliasesFor("Projects/Plan", text, {
      "Notes/Foo": "Foo.\n",
    });
    expect(diags).toHaveLength(1);
    expect(diags[0].severity).toBe("warning");
    expect(diags[0].source).toBe("aliases");
    expect(diags[0].message).toContain("Foo");
    expect(diags[0].message).toContain("Notes/Foo");
    // Placed on the alias value itself
    expect(text.slice(diags[0].from, diags[0].to)).toBe("Foo");
  });

  test("an alias declared by another page warns", async () => {
    const text = "---\naliases:\n  - Shared\n  - Old Plan\n---\nPlan.\n";
    const diags = await lintAliasesFor("Projects/Plan", text, {
      "Notes/Foo": "---\naliases: [Shared]\n---\nFoo.\n",
    });
    expect(diags).toHaveLength(1);
    expect(diags[0].message).toContain("Shared");
    expect(diags[0].message).toContain("Notes/Foo");
    expect(text.slice(diags[0].from, diags[0].to)).toBe("Shared");
  });

  test("a non-list aliases value warns", async () => {
    const text = "---\naliases: Old Plan\n---\nPlan.\n";
    const diags = await lintAliasesFor("Projects/Plan", text);
    expect(diags).toHaveLength(1);
    expect(diags[0].message).toContain("aliases must be a list");
    expect(text.slice(diags[0].from, diags[0].to)).toBe("Old Plan");
  });
});
