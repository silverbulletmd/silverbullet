import { describe, expect, test } from "vitest";
import type { Client } from "../../client.ts";
import { loadTagSections } from "./tag_list_source.ts";

/** A client whose index holds the given page names, all tagged `page`, plus the given tag records */
function fakeClient(pageNames: string[], tagNames: string[]): Client {
  const indexCounts: Record<string, number> = { page: pageNames.length };
  return {
    fullIndexCompleted: true,
    clientSystem: { scriptsLoaded: true },
    config: { get: (_path: string[], fallback: unknown) => fallback },
    objectIndex: {
      countTag: async (tag: string) => indexCounts[tag] ?? 0,
    },
    queryLuaObjects: async (tag: string, query: { select?: unknown }) => {
      if (tag === "tag") {
        return tagNames.map((name) => ({ tag: "tag", name, page: "Notes" }));
      }
      if (tag === "page" && query.select) return pageNames;
      return [];
    },
  } as unknown as Client;
}

describe("loadTagSections", () => {
  test("the page count matches the content pages the page entry lists", async () => {
    const sections = await loadTagSections(
      fakeClient(
        ["index", "Journal", "Library/Config", "Library/Std/Widgets/Inputs"],
        ["page"],
      ),
    );
    const page = sections!.builtIn.find((e) => e.name === "page");
    expect(page?.count).toBe(2);
  });
});
