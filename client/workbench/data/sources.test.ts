import { describe, expect, test } from "vitest";
import { sourceLua } from "../query/query_from.ts";
import { sourceForEntry, tagOfSource } from "./sources.ts";
import type { TagListEntry } from "./tag_list.ts";

function entry(extra: Partial<TagListEntry>): TagListEntry {
  return {
    name: "expense",
    icon: "tag",
    count: 1,
    defined: true,
    data: false,
    builtIn: false,
    roots: [],
    ...extra,
  };
}

describe("sourceForEntry", () => {
  test("a user tag reads all its objects, also one data blocks define", () => {
    for (const e of [
      entry({}),
      entry({ data: true }),
      entry({ data: true, roots: ["page", "item"] }),
    ]) {
      const s = sourceForEntry(e);
      expect(sourceLua(s)).toBe('index.objects("expense")');
      expect(tagOfSource(s)).toBe("expense");
    }
  });

  test("narrowed on data, it reads only data objects and keeps its entry", () => {
    const s = { ...sourceForEntry(entry({ data: true })), root: "data" };
    expect(sourceLua(s)).toBe('index.data("expense")');
    expect(tagOfSource(s)).toBe("expense");
  });
});
