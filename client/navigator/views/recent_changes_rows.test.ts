import { describe, expect, it } from "vitest";
import type { FeedEntry } from "@silverbulletmd/silverbullet/type/revisions";
import {
  dayLabel,
  entryDescription,
  entryLabel,
  peopleLabel,
  rowDescription,
  toRows,
} from "./recent_changes_rows.ts";

// Local-time dates, so the tests don't depend on the machine's time zone.
const now = new Date(2026, 11, 3, 12, 0, 0);
const sec = (d: Date) => Math.floor(d.getTime() / 1000);

function entry(over: Partial<FeedEntry> = {}): FeedEntry {
  return {
    kind: "edit",
    path: "Ideas.md",
    fromRev: "a",
    toRev: "b",
    timestamp: sec(now),
    firstTimestamp: sec(now),
    saves: 1,
    people: [],
    added: 0,
    removed: 0,
    isNew: false,
    headings: [],
    moreHeadings: 0,
    excerpt: [],
    ...over,
  };
}

describe("dayLabel", () => {
  it("labels today, yesterday and older days", () => {
    expect(dayLabel(sec(now) - 3600, now)).toBe("Today");
    expect(dayLabel(sec(new Date(2026, 11, 2, 9)), now)).toBe("Yesterday");
    expect(dayLabel(sec(new Date(2026, 11, 1, 9)), now)).toBe(
      "Tuesday, December 1",
    );
    expect(dayLabel(sec(new Date(2025, 11, 1, 9)), now)).toBe(
      "Monday, December 1, 2025",
    );
  });
});

describe("peopleLabel", () => {
  it("shows the current account as you", () => {
    expect(peopleLabel(["Bob", "Sam"], "Sam")).toBe("Bob, you");
  });
  it("names External", () => {
    expect(peopleLabel(["External"])).toBe("outside SilverBullet");
  });
});

describe("entryDescription", () => {
  it("describes headings and the burst", () => {
    expect(
      entryDescription(
        entry({
          headings: ["Decisions", "Next"],
          moreHeadings: 1,
          saves: 4,
          firstTimestamp: 1000,
          timestamp: 2500,
        }),
      ),
    ).toBe("Decisions · Next · +1 more · 4 saves over 25 min");
    expect(entryDescription(entry({ headings: ["A"], isNew: true }))).toBe(
      "A · new page",
    );
    expect(
      entryDescription(entry({ saves: 2, firstTimestamp: 0, timestamp: 30 })),
    ).toBe("2 saves over <1 min");
    expect(entryDescription(entry())).toBeUndefined();
  });
  it("leaves the burst note off a delete", () => {
    expect(
      entryDescription(
        entry({ kind: "delete", saves: 3, firstTimestamp: 0, timestamp: 900 }),
      ),
    ).toBeUndefined();
    expect(
      entryDescription(entry({ kind: "delete", isNew: true })),
    ).toBeUndefined();
  });
});

describe("rowDescription", () => {
  it("puts the excerpt after the headings, as plain text", () => {
    expect(
      rowDescription(
        entry({
          headings: ["Action items"],
          excerpt: ["* [ ] Carol drafts the announcement", "## Q1 plans"],
        }),
      ),
    ).toEqual({
      label: "Action items",
      text: "Carol drafts the announcement · Q1 plans",
    });
  });
  it("leaves out an added line that is one of the listed headings", () => {
    expect(
      rowDescription(
        entry({
          headings: ["Q1 — sync and sharing"],
          excerpt: ["## Q1 — sync and sharing", "Sync, then shared spaces."],
        }),
      ),
    ).toEqual({
      label: "Q1 — sync and sharing",
      text: "Sync, then shared spaces.",
    });
  });
  it("is the excerpt or the note alone when the other is missing", () => {
    expect(rowDescription(entry({ excerpt: ["1. First step"] }))).toBe(
      "First step",
    );
    expect(rowDescription(entry({ isNew: true }))).toBe("new page");
    expect(rowDescription(entry())).toBeUndefined();
  });
});

describe("entryLabel", () => {
  it("labels renames with both names", () => {
    expect(
      entryLabel(
        entry({
          kind: "rename",
          from: "Ideas.md",
          path: "Ideas/Backlog.md",
        }),
      ),
    ).toBe("Ideas → Ideas/Backlog");
    expect(entryLabel(entry({ path: "A/B.md" }))).toBe("A/B");
  });
});

describe("toRows", () => {
  it("nests entries under day folders and appends load more", () => {
    const rows = toRows(
      [
        entry({ path: "A/B.md", toRev: "r1" }),
        entry({ toRev: "r2", timestamp: sec(new Date(2026, 11, 2, 9)) }),
      ],
      true,
      now,
    );
    expect(rows.map((r) => r.name)).toEqual([
      "Today",
      "Today/r1:edit:A∕B.md",
      "Yesterday",
      "Yesterday/r2:edit:Ideas.md",
      "@more",
    ]);
    expect(rows[1].entry?.path).toBe("A/B.md");
  });
  it("keeps a rename and an edit from the same commit apart", () => {
    const rows = toRows(
      [
        entry({ kind: "rename", from: "a.md", path: "b.md", toRev: "r1" }),
        entry({ path: "b.md", toRev: "r1", renamedFrom: "a.md" }),
      ],
      false,
      now,
    );
    const names = rows.map((r) => r.name);
    expect(new Set(names).size).toBe(names.length);
    expect(rows.filter((r) => r.entry).map((r) => r.entry!.kind)).toEqual([
      "rename",
      "edit",
    ]);
  });
  it("credits the signed-in account as you, findable both ways", () => {
    const [, row] = toRows(
      [entry({ people: ["Bob", "Sam"] })],
      false,
      now,
      "Sam",
    );
    expect(row.peopleText).toBe("Bob, you");
    expect(row.people).toEqual(["Bob", "Sam", "Bob, you"]);
  });
  it("labels an entry from a merged feed with its space", () => {
    const [, row] = toRows([entry({ space: "Team Library" })], false, now);
    expect(row.entry?.space).toBe("Team Library");
    const [, plain] = toRows([entry()], false, now);
    expect(plain.entry?.space).toBeUndefined();
  });
  it("handles an empty page", () => {
    expect(toRows([], false, now)).toEqual([]);
    expect(toRows([], true, now).map((r) => r.name)).toEqual(["@more"]);
  });
});
