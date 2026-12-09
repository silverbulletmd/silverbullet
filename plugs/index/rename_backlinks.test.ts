import { describe, expect, test } from "vitest";
import { createMockSystem } from "../../plug-api/system_mock.ts";
import {
  addOldNamesAsAliases,
  type BacklinkCheck,
  checkUnwritableBacklinks,
  renameDialog,
} from "./rename_backlinks.ts";
import type { RenamePlan } from "./rename_plan.ts";

type Rel = { page: string; to: string; toAlias?: string };

function planFor(moves: [string, string][], relations: Rel[]): RenamePlan {
  const relationsByPage = new Map<string, any[]>();
  relations.forEach((rel, i) => {
    if (!relationsByPage.has(rel.page)) relationsByPage.set(rel.page, []);
    relationsByPage.get(rel.page)!.push({
      ref: `${rel.page}@${i}`,
      tag: "relation",
      from: rel.page,
      kind: "link",
      range: [0, 1],
      pageLastModified: "",
      ...rel,
    });
  });
  return {
    renames: new Map(moves),
    relationsByPage,
    wikiNames: new Map(),
  };
}

async function indexPageObject(
  name: string,
  opts: { perm?: "ro" | "rw"; tags?: string[]; aliases?: string[] } = {},
) {
  const objects: any[] = [
    {
      ref: name,
      tag: "page",
      name,
      perm: opts.perm ?? "rw",
      tags: opts.tags ?? [],
    },
  ];
  (opts.aliases ?? []).forEach((alias, i) => {
    objects.push({
      ref: `${name}@${i}`,
      tag: "page-alias",
      page: name,
      name: alias,
    });
  });
  await (globalThis as any).syscall("index.indexObjects", name, objects);
}

describe("checkUnwritableBacklinks", () => {
  test("a read-only linking page is unwritable", async () => {
    createMockSystem();
    await indexPageObject("Old Plan");
    await indexPageObject("Shared/Roadmap", { perm: "ro" });
    await indexPageObject("Notes/Foo");
    const plan = planFor(
      [["Old Plan.md", "Projects/Plan.md"]],
      [
        { page: "Shared/Roadmap", to: "Old Plan" },
        { page: "Notes/Foo", to: "Old Plan" },
      ],
    );
    const check = await checkUnwritableBacklinks(
      plan,
      new Set(["Old Plan.md", "Shared/Roadmap.md", "Notes/Foo.md"]),
    );
    expect(check.unwritable).toEqual(
      new Map([["Old Plan.md", ["Shared/Roadmap"]]]),
    );
    expect(check.aliasBlocked.size).toBe(0);
  });

  test("relations with toAlias don't count", async () => {
    createMockSystem();
    await indexPageObject("Projects/Plan", { aliases: ["Old Plan"] });
    await indexPageObject("Shared/Roadmap", { perm: "ro" });
    const plan = planFor(
      [["Projects/Plan.md", "Projects/Plan 2026.md"]],
      [{ page: "Shared/Roadmap", to: "Projects/Plan", toAlias: "Old Plan" }],
    );
    const check = await checkUnwritableBacklinks(
      plan,
      new Set(["Projects/Plan.md", "Shared/Roadmap.md"]),
    );
    expect(check.unwritable.size).toBe(0);
  });

  test("the alias is blocked when the old name still resolves to another page", async () => {
    createMockSystem();
    await indexPageObject("Foo");
    await indexPageObject("Notes/Foo");
    await indexPageObject("Shared/Roadmap", { perm: "ro" });
    const plan = planFor(
      [["Foo.md", "Bar.md"]],
      [{ page: "Shared/Roadmap", to: "Foo" }],
    );
    const check = await checkUnwritableBacklinks(
      plan,
      new Set(["Foo.md", "Notes/Foo.md", "Shared/Roadmap.md"]),
    );
    expect(check.unwritable.get("Foo.md")).toEqual(["Shared/Roadmap"]);
    const reason = check.aliasBlocked.get("Foo.md")!;
    expect(reason).toContain("[[Foo]]");
    expect(reason).toContain("Notes/Foo");
  });

  test("the alias is blocked for documents", async () => {
    createMockSystem();
    await indexPageObject("Shared/Roadmap", { perm: "ro" });
    const plan = planFor(
      [["Notes/diagram.png", "Archive/diagram.png"]],
      [{ page: "Shared/Roadmap", to: "Notes/diagram.png" }],
    );
    const check = await checkUnwritableBacklinks(
      plan,
      new Set(["Notes/diagram.png", "Shared/Roadmap.md"]),
    );
    expect(check.unwritable.get("Notes/diagram.png")).toEqual([
      "Shared/Roadmap",
    ]);
    expect(check.aliasBlocked.get("Notes/diagram.png")).toContain("document");
  });

  test("the alias is blocked for meta pages", async () => {
    createMockSystem();
    await indexPageObject("Library/Callout", { tags: ["meta/template"] });
    await indexPageObject("Shared/Roadmap", { perm: "ro" });
    const plan = planFor(
      [["Library/Callout.md", "Library/Box.md"]],
      [{ page: "Shared/Roadmap", to: "Library/Callout" }],
    );
    const check = await checkUnwritableBacklinks(
      plan,
      new Set(["Library/Callout.md", "Shared/Roadmap.md"]),
    );
    expect(check.aliasBlocked.get("Library/Callout.md")).toContain("meta");
  });

  test("everything is unwritable in a read-only space", async () => {
    const { system } = createMockSystem();
    system.registerSyscalls([], { "system.getMode": () => "ro" });
    await indexPageObject("Old Plan");
    await indexPageObject("Notes/Foo");
    const plan = planFor(
      [["Old Plan.md", "Projects/Plan.md"]],
      [{ page: "Notes/Foo", to: "Old Plan" }],
    );
    const check = await checkUnwritableBacklinks(
      plan,
      new Set(["Old Plan.md", "Notes/Foo.md"]),
    );
    expect(check.unwritable.get("Old Plan.md")).toEqual(["Notes/Foo"]);
  });
});

describe("renameDialog", () => {
  const single: BacklinkCheck = {
    unwritable: new Map([["Old Plan.md", ["Shared/Roadmap", "Notes/Foo"]]]),
    aliasBlocked: new Map(),
  };

  test("renameDialog offers Cancel, Rename anyway, Rename keep alias in that order, with the alias choice as default", () => {
    const options = renameDialog(single);
    expect(options.title).toBe('Rename "Old Plan"');
    expect(options.choices).toEqual([
      { id: "cancel", label: "Cancel" },
      { id: "ignore", label: "Rename anyway", destructive: true },
      { id: "alias", label: "Rename, keep alias", default: true },
    ]);
    expect(options.message).toBe(
      "2 pages link here but can't be updated:\n\n" +
        "* [[Shared/Roadmap]]\n* [[Notes/Foo]]\n\n" +
        "Their links will break unless **Old Plan** stays an alias of the renamed page.",
    );
  });

  test("renameDialog drops the alias choice when every move is blocked", () => {
    const options = renameDialog({
      unwritable: single.unwritable,
      aliasBlocked: new Map([["Old Plan.md", "Blocked for a reason."]]),
    });
    expect(options.choices.map((c) => c.id)).toEqual(["cancel", "ignore"]);
    expect(options.choices.some((c) => c.default && c.destructive)).toBe(false);
    expect(options.message).toContain("Blocked for a reason.");
  });

  test("the message lists five pages and then 'and N more'", () => {
    const pages = Array.from({ length: 8 }, (_, i) => `Notes/Page ${i + 1}`);
    const options = renameDialog({
      unwritable: new Map([["Old Plan.md", pages]]),
      aliasBlocked: new Map(),
    });
    expect(options.message).toContain("8 pages link here");
    expect(options.message).toContain("* [[Notes/Page 5]]\n* and 3 more");
    expect(options.message).not.toContain("[[Notes/Page 6]]");
  });

  test("a multi-page move groups the unwritable pages under each moved page and names blocked pages with their reason", () => {
    const options = renameDialog(
      {
        unwritable: new Map([
          ["Projects/Plan.md", ["Shared/Roadmap"]],
          ["Projects/Foo.md", ["Notes/Foo", "Notes/Bar"]],
        ]),
        aliasBlocked: new Map([
          ["Projects/Foo.md", "`[[Projects/Foo]]` would then open Notes/Foo."],
        ]),
      },
      'Move "Projects" to "Archive"? This moves 2 pages and updates links to them.',
    );
    expect(options.message).toBe(
      'Move "Projects" to "Archive"? This moves 2 pages and updates links to them.\n\n' +
        "**Projects/Plan**: 1 page links here but can't be updated:\n\n" +
        "* [[Shared/Roadmap]]\n\n" +
        "**Projects/Foo**: 2 pages link here but can't be updated:\n\n" +
        "* [[Notes/Foo]]\n* [[Notes/Bar]]\n\n" +
        "`[[Projects/Foo]]` would then open Notes/Foo.\n\n" +
        "Their links will break unless the old names stay aliases of the renamed pages.",
    );
    expect(options.choices.map((c) => c.id)).toEqual([
      "cancel",
      "ignore",
      "alias",
    ]);
  });
});

describe("addOldNamesAsAliases", () => {
  test("appends the old name to an existing aliases list", async () => {
    const { space } = createMockSystem();
    await space.writePage("New", "---\naliases: [Draft]\n---\nBody\n");
    expect(await addOldNamesAsAliases([["Old.md", "New.md"]])).toEqual([]);
    const { text } = await space.readPage("New");
    expect(text).toContain("Draft");
    expect(text).toContain("Old");
  });

  test("leaves a non-list aliases value alone and reports the page", async () => {
    const { space } = createMockSystem();
    const original = "---\naliases: Plan v1\n---\nBody\n";
    await space.writePage("New", original);
    const failures = await addOldNamesAsAliases([["Old.md", "New.md"]]);
    expect(failures.map((f) => f.path)).toEqual(["New.md"]);
    expect(failures[0].error).toContain("not a list");
    expect((await space.readPage("New")).text).toBe(original);
  });
});
