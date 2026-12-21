import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteMoves } from "./remote_moves.ts";

describe("RemoteMoves", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const rename = { to: "New.md", sourceHash: "abc", label: "Bob" };

  it("hands an announcement that came first to the later wait", async () => {
    const moves = new RemoteMoves();
    expect(moves.noteRename("Old.md", rename)).toBe(false);
    await expect(moves.waitForRename("Old.md", 3000)).resolves.toEqual(rename);
    // Spent: a second wait doesn't see it again
    const again = moves.waitForRename("Old.md", 3000);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(again).resolves.toBeUndefined();
  });

  // The deletion usually beats the announcement, which is only sent once
  // both halves of the rename have landed.
  it("resolves a pending wait when the announcement arrives", async () => {
    const moves = new RemoteMoves();
    const waiting = moves.waitForRename("Old.md", 3000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(moves.noteRename("Old.md", rename)).toBe(true);
    await expect(waiting).resolves.toEqual(rename);
    expect(moves.take("Old.md")).toBeUndefined();
  });

  it("resolves undefined when no announcement comes: a plain delete", async () => {
    const moves = new RemoteMoves();
    const waiting = moves.waitForRename("Old.md", 3000);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(waiting).resolves.toBeUndefined();
    // A late announcement no longer finds the expired waiter
    expect(moves.noteRename("Old.md", rename)).toBe(false);
  });

  it("forgets announcements and deleters after a while", () => {
    let now = 0;
    const moves = new RemoteMoves(() => now);
    moves.noteRename("Old.md", rename);
    moves.noteDeletion("Gone.md", "Bob");
    expect(moves.deleterLabel("Gone.md")).toBe("Bob");
    now = 31_000;
    expect(moves.take("Old.md")).toBeUndefined();
    expect(moves.deleterLabel("Gone.md")).toBeUndefined();
  });
});
