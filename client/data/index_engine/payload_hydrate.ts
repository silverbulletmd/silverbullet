import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import type { IndexStore } from "./index_store.ts";
import {
  buildEntryLookup,
  lookupEntry,
  type PayloadLruCache,
} from "./payload_cache.ts";
import type { DocLocator, IndexEntry } from "./query_plan.ts";

/** Pages read from the store per batch when hydrating locators. */
const HYDRATE_BATCH_PAGES = 256;

export async function hydrateLocators(
  store: IndexStore,
  lru: PayloadLruCache,
  generation: () => number,
  isClosed: () => boolean,
  locators: DocLocator[],
): Promise<ObjectValue[]> {
  if (locators.length === 0) return [];

  // Positions of each page's locators, so objects land in input order.
  const positions = new Map<string, number[]>();
  locators.forEach((loc, i) => {
    const at = positions.get(loc.page);
    if (at) at.push(i);
    else positions.set(loc.page, [i]);
  });
  const hydrated: (ObjectValue | undefined)[] = new Array(locators.length);
  const fill = (page: string, byKey: Map<string, IndexEntry>) => {
    for (const i of positions.get(page)!) {
      const entry = lookupEntry(page, byKey, locators[i]);
      if (entry) hydrated[i] = structuredClone(entry.object);
    }
  };

  const missPages: string[] = [];
  const headPages: string[] = [];
  for (const page of positions.keys()) {
    const cached = lru.get(page);
    if (cached) fill(page, cached.byKey);
    else if (positions.get(page)!.every((i) => locators[i].tag === "page"))
      headPages.push(page);
    else missPages.push(page);
  }

  // Only `page` objects wanted (a page list): read those alone, not the
  // whole payloads, which would also churn the cache. A page whose head
  // doesn't hold them all is read in full below.
  headPages.sort();
  for (let at = 0; at < headPages.length; at += HYDRATE_BATCH_PAGES) {
    const batch = headPages.slice(at, at + HYDRATE_BATCH_PAGES);
    const fetched = await store.getPageHeads(batch);
    for (const page of batch) {
      const byKey = buildEntryLookup(page, fetched.get(page) ?? []);
      if (
        positions.get(page)!.every((i) => lookupEntry(page, byKey, locators[i]))
      ) {
        fill(page, byKey);
      } else {
        missPages.push(page);
      }
    }
  }

  // Pages missing from the cache are read in batches, in key order, so
  // each batch is a few range reads (see readRawPages) and only one
  // batch's payloads beyond the cache are held at a time.
  missPages.sort();
  for (let at = 0; at < missPages.length; at += HYDRATE_BATCH_PAGES) {
    const batch = missPages.slice(at, at + HYDRATE_BATCH_PAGES);
    const genBefore = generation();
    const fetched = await store.getPages(batch);
    for (const page of batch) {
      const entries = fetched.get(page);
      if (!entries) continue;
      // A write during the read may have cached a newer payload; this
      // stale one still answers this call but doesn't replace it.
      fill(
        page,
        !isClosed() && generation() === genBefore
          ? lru.set(page, entries, true).byKey
          : buildEntryLookup(page, entries),
      );
    }
  }
  return hydrated.filter((obj) => obj !== undefined);
}
