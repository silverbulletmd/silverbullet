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
});

describe("addOldNamesAsAliases", () => {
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
