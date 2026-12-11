import type {
  FeedEntry,
  RecentChanges,
} from "@silverbulletmd/silverbullet/type/revisions";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const editor = {
  navigate: vi.fn<(ref: unknown) => Promise<void>>(async () => {}),
  flashNotification: vi.fn(async () => {}),
};
const events = { dispatchEvent: vi.fn(async () => [] as unknown[]) };
const space = {
  getRecentChanges: vi.fn<(cursor?: string) => Promise<RecentChanges>>(),
  getRangeDiff:
    vi.fn<
      (
        path: string,
        from: string,
        to: string,
        renamedFrom?: string,
      ) => Promise<string>
    >(),
};
const system = {
  getProfile: vi.fn(async () => ({ username: "sam", fullName: "Sam Rivera" })),
};

vi.mock("@silverbulletmd/silverbullet/syscalls", () => ({
  editor,
  events,
  space,
  system,
}));

const openPreview = vi.fn();
vi.mock("./revision_preview.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./revision_preview.ts")>()),
  openPreview,
}));

const { recentChangesView } = await import("./recent_changes.ts");
const { NoticeError, EXPAND_ROW } = await import("./types.ts");
const { indexViewRows, rankViewRows } = await import("../row_filter.ts");

// A fixed noon, so "now" and "Today" don't depend on when or how fast the
// suite runs. Only Date is faked: the mocks' promises still resolve.
vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 5, 15, 12) });
afterAll(() => {
  vi.useRealTimers();
});
const now = Math.floor(Date.now() / 1000);

function entry(over: Partial<FeedEntry>): FeedEntry {
  return {
    kind: "edit",
    path: "Roadmap.md",
    fromRev: "aaa",
    toRev: "bbb",
    timestamp: now,
    firstTimestamp: now - 600,
    saves: 3,
    people: ["Sam Rivera"],
    added: 4,
    removed: 1,
    isNew: false,
    headings: [],
    moreHeadings: 0,
    excerpt: [],
    ...over,
  };
}

const ctx = { phrase: "" } as any;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("recentChangesView", () => {
  it("builds day folders and entry rows from the first batch", async () => {
    space.getRecentChanges.mockResolvedValueOnce({
      entries: [entry({}), entry({ path: "Notes/Ideas.md", toRev: "ccc" })],
      more: false,
    });
    const rows = await recentChangesView.source(ctx);
    expect(rows.map((r) => r.name)).toEqual([
      "Today",
      "Today/bbb:edit:Roadmap.md",
      "Today/ccc:edit:Notes∕Ideas.md",
    ]);
    expect(space.getRecentChanges).toHaveBeenCalledTimes(1);
    expect(space.getRecentChanges).toHaveBeenCalledWith(undefined);
    // The current account reads as "you"; the filter sees both forms.
    // Most important first: the row lays its chips out from the right edge,
    // so the time ends up flush right with the people next to it.
    const chips = recentChangesView.row.decorations!(rows[1])!;
    expect(chips.map((c) => c.text)).toEqual(["now", "you", "+4 −1"]);
    expect(recentChangesView.row.icon!(rows[0])).toBe("calendar");
    expect(await recentChangesView.onSelect(rows[0], {})).toBe(EXPAND_ROW);
  });

  it("loads the next batch from Load more, once", async () => {
    space.getRecentChanges.mockResolvedValueOnce({
      entries: [entry({})],
      cursor: "c1",
      more: true,
    });
    const first = await recentChangesView.source(ctx);
    const more = first.at(-1)!;
    expect(more.name).toBe("@more");

    space.getRecentChanges.mockResolvedValueOnce({
      entries: [entry({ path: "Older.md", toRev: "ddd" })],
      more: false,
    });
    const results = await Promise.all([
      recentChangesView.onSelect(more, {}),
      recentChangesView.onSelect(more, {}),
    ]);
    expect(results).toEqual([false, false]);
    expect(
      space.getRecentChanges.mock.calls.filter((c) => c[0] === "c1"),
    ).toHaveLength(1);
    expect(events.dispatchEvent).toHaveBeenCalledTimes(1);

    const second = await recentChangesView.source(ctx);
    expect(second.map((r) => r.name)).toEqual([
      "Today",
      "Today/bbb:edit:Roadmap.md",
      "Today/ddd:edit:Older.md",
    ]);
    expect(space.getRecentChanges).toHaveBeenCalledTimes(2);
  });

  it("starts over from the first batch when the cursor is refused", async () => {
    space.getRecentChanges.mockResolvedValueOnce({
      entries: [entry({})],
      cursor: "stale",
      more: true,
    });
    const first = await recentChangesView.source(ctx);
    space.getRecentChanges.mockRejectedValueOnce({ status: 400 });
    space.getRecentChanges.mockResolvedValueOnce({
      entries: [entry({ path: "Fresh.md", toRev: "eee" })],
      more: false,
    });
    expect(await recentChangesView.onSelect(first.at(-1)!, {})).toBe(false);
    expect(space.getRecentChanges.mock.calls.map((c) => c[0])).toEqual([
      undefined,
      "stale",
      undefined,
    ]);
    expect(events.dispatchEvent).toHaveBeenCalledTimes(1);
    const rows = await recentChangesView.source(ctx);
    expect(rows.map((r) => r.name)).toEqual([
      "Today",
      "Today/eee:edit:Fresh.md",
    ]);
    expect(space.getRecentChanges).toHaveBeenCalledTimes(3);
  });

  it("filters by page and person, not by heading", async () => {
    space.getRecentChanges.mockResolvedValueOnce({
      entries: [entry({ headings: ["Quarterly"] })],
      more: false,
    });
    const objs = await recentChangesView.source(ctx);
    const rows = objs.map((obj) => ({
      obj,
      primary: recentChangesView.row.primary!(obj),
      description: recentChangesView.row.description!(obj),
    }));
    const indexed = indexViewRows(rows);
    const fields = recentChangesView.meta.filterFields;
    const hits = (phrase: string) =>
      rankViewRows(indexed, phrase, fields).map((r) => r.row.obj.name);
    expect(hits("you")).toContain("Today/bbb:edit:Roadmap.md");
    expect(hits("Sam")).toContain("Today/bbb:edit:Roadmap.md");
    expect(hits("Roadmap")).toContain("Today/bbb:edit:Roadmap.md");
    expect(hits("Quarterly")).toEqual([]);
  });

  it("keeps the page name as the row's title, the excerpt in its description", async () => {
    space.getRecentChanges.mockResolvedValueOnce({
      entries: [entry({ excerpt: ["Launch moves to January 14"] })],
      more: false,
    });
    const [, row] = await recentChangesView.source(ctx);
    // A tree row's `summary` replaces its title, so the view sets none.
    expect(recentChangesView.row.summary).toBeUndefined();
    expect(recentChangesView.row.primary!(row)).toBe("Roadmap");
    expect(recentChangesView.row.description!(row)).toEqual({
      label: "3 saves over 10 min",
      text: "Launch moves to January 14",
    });
  });

  it("opens an edited page on select", async () => {
    space.getRecentChanges.mockResolvedValueOnce({
      entries: [entry({})],
      more: false,
    });
    const rows = await recentChangesView.source(ctx);
    await recentChangesView.onSelect(rows[1], {});
    expect(editor.navigate).toHaveBeenCalledWith({ path: "Roadmap.md" });
    expect(openPreview).not.toHaveBeenCalled();
  });

  it("previews a deleted page instead of opening it", async () => {
    space.getRecentChanges.mockResolvedValueOnce({
      entries: [entry({ kind: "delete", added: 0, removed: 7 })],
      more: false,
    });
    space.getRangeDiff.mockResolvedValueOnce("@@ -1,1 +0,0 @@\n-gone\n");
    const rows = await recentChangesView.source(ctx);
    expect(await recentChangesView.onSelect(rows[1], {})).toBe(false);
    expect(editor.navigate).not.toHaveBeenCalled();
    expect(openPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "Roadmap.md",
        canRestore: false,
        focus: true,
      }),
    );
  });

  it("peeks the burst's diff with space", async () => {
    space.getRecentChanges.mockResolvedValueOnce({
      entries: [entry({})],
      more: false,
    });
    space.getRangeDiff.mockResolvedValueOnce("@@ -1 +1 @@\n-a\n+b\n");
    const rows = await recentChangesView.source(ctx);
    const result = await recentChangesView.keymap![" "](rows[1], {
      dock: "rhs",
    });
    expect(result).toBe(false);
    expect(space.getRangeDiff).toHaveBeenCalledWith(
      "Roadmap.md",
      "aaa",
      "bbb",
      undefined,
    );
    expect(openPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "Roadmap.md",
        canRestore: false,
        focus: false,
        dock: "rhs",
        diff: expect.arrayContaining([
          { text: "+b", cssClass: expect.any(String) },
        ]),
      }),
    );
    expect(editor.navigate).not.toHaveBeenCalled();
  });

  it("previews an edit that began with a rename from the old path", async () => {
    space.getRecentChanges.mockResolvedValueOnce({
      entries: [entry({ path: "New.md", renamedFrom: "Old.md" })],
      more: false,
    });
    space.getRangeDiff.mockResolvedValueOnce("@@ -1 +1,2 @@\n a\n+b\n");
    const rows = await recentChangesView.source(ctx);
    await recentChangesView.keymap![" "](rows[1], { dock: "modal" });
    expect(space.getRangeDiff).toHaveBeenCalledWith(
      "New.md",
      "aaa",
      "bbb",
      "Old.md",
    );
  });

  it("shows a rename without a diff or a line count", async () => {
    space.getRecentChanges.mockResolvedValueOnce({
      entries: [
        entry({ kind: "rename", from: "Old.md", path: "New.md", added: 0 }),
      ],
      more: false,
    });
    const rows = await recentChangesView.source(ctx);
    const chips = recentChangesView.row.decorations!(rows[1])!;
    expect(chips.map((c) => c.text)).not.toContain("−1");
    expect(chips).toHaveLength(2);
    await recentChangesView.keymap![" "](rows[1], { dock: "modal" });
    expect(space.getRangeDiff).not.toHaveBeenCalled();
    expect(openPreview).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Renamed from Old", diff: undefined }),
    );
  });

  it("shows a merged entry's space beside its people", async () => {
    space.getRecentChanges.mockResolvedValueOnce({
      entries: [entry({ space: "Team Library", people: ["Bob"] })],
      more: false,
    });
    const rows = await recentChangesView.source(ctx);
    const chips = recentChangesView.row.decorations!(rows[1])!;
    expect(chips.map((c) => c.text)).toContain("Team Library");
    expect(chips.map((c) => c.text).indexOf("Team Library")).toBe(2);
  });

  it("throws the disabled notice on 404", async () => {
    space.getRecentChanges.mockRejectedValueOnce({ status: 404 });
    const err = await recentChangesView.source(ctx).catch((e) => e);
    expect(err).toBeInstanceOf(NoticeError);
    expect(err.message).toBe("Revision history is off");
  });

  it("says the server is too old when it answers with something else", async () => {
    // A server without the feed reads `_feed` as a file and lists its history.
    space.getRecentChanges.mockResolvedValueOnce({
      revisions: [],
      more: false,
    } as any);
    const err = await recentChangesView.source(ctx).catch((e) => e);
    expect(err).toBeInstanceOf(NoticeError);
    expect(err.message).toBe(
      "Recent changes need a newer SilverBullet server for this space",
    );
  });
});
