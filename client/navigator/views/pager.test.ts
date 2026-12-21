import { describe, expect, it, vi } from "vitest";
import { type Batch, Pager } from "./pager.ts";

function pagerOf(batches: Batch<number>[]) {
  const fetch = vi.fn(async () => batches.shift()!);
  return { pager: new Pager<number>(fetch), fetch };
}

describe("Pager", () => {
  it("keeps a load-more's extension for the next listing only", async () => {
    const { pager, fetch } = pagerOf([
      { items: [1], more: true, cursor: "a" },
      { items: [2], more: false },
      { items: [9], more: true, cursor: "b" },
    ]);
    expect(await pager.list("k")).toEqual({ items: [1], more: true });
    expect(await pager.loadMore()).toBe(true);
    expect(fetch).toHaveBeenLastCalledWith("k", "a");
    expect(await pager.list("k")).toEqual({ items: [1, 2], more: false });
    // Any later refresh starts over.
    expect(await pager.list("k")).toEqual({ items: [9], more: true });
  });

  it("starts over for a new key and ignores a stale load-more", async () => {
    const { pager } = pagerOf([
      { items: [1], more: true, cursor: "a" },
      { items: [5], more: true, cursor: "c" },
    ]);
    await pager.list("one");
    expect(await pager.list("two")).toEqual({ items: [5], more: true });
    expect(await pager.loadMore("one")).toBe(false);
  });

  it("does nothing when there is nothing more", async () => {
    const { pager, fetch } = pagerOf([{ items: [1], more: false }]);
    await pager.list("k");
    expect(await pager.loadMore()).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("replaces the list with a batch that restarts it", async () => {
    const { pager } = pagerOf([
      { items: [1], more: true, cursor: "a" },
      { items: [7, 8], more: true, cursor: "z", restart: true },
    ]);
    await pager.list("k");
    await pager.loadMore();
    expect(await pager.list("k")).toEqual({ items: [7, 8], more: true });
  });

  it("can load more again after a failed attempt", async () => {
    const fetch = vi
      .fn<(key: string, cursor?: string) => Promise<Batch<number>>>()
      .mockResolvedValueOnce({ items: [1], more: true, cursor: "a" })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ items: [2], more: false });
    const pager = new Pager<number>(fetch);
    await pager.list("k");
    await expect(pager.loadMore()).rejects.toThrow("offline");
    expect(await pager.loadMore()).toBe(true);
  });
});
