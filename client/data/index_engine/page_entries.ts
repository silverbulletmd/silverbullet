import type { WalRecord } from "./index_store.ts";
import { cleanRefKey, type IndexEntry } from "./query_plan.ts";

/** A page payload's `page` objects: what `getPageHeads` returns. */
export function pageHeadEntries(entries: IndexEntry[]): IndexEntry[] {
  return entries.filter((entry) => entry.object?.tag === "page");
}

export function mergeUpsertEntries(
  existing: IndexEntry[],
  incoming: IndexEntry[],
  page: string,
): IndexEntry[] {
  const merged = existing.map((e) => ({
    object: e.object,
    indexed_tags: [...e.indexed_tags],
  }));
  for (const item of incoming) {
    if (!item.object?.tag) continue;
    const incomingRefKey = cleanRefKey(item.object.ref ?? page, page);
    const idx = merged.findIndex(
      (e) =>
        e.object.tag === item.object.tag &&
        cleanRefKey(e.object.ref ?? page, page) === incomingRefKey,
    );
    const copy: IndexEntry = {
      object: item.object,
      indexed_tags: [...item.indexed_tags],
    };
    if (idx >= 0) {
      merged[idx] = copy;
    } else {
      merged.push(copy);
    }
  }
  return merged;
}

export function applyDeleteObjectToEntries(
  existing: IndexEntry[],
  page: string,
  tag: string,
  ref: string,
): IndexEntry[] {
  const refKey = cleanRefKey(ref, page);
  const rootIdx = existing.findIndex(
    (e) =>
      e.object.tag === tag &&
      cleanRefKey(e.object.ref ?? page, page) === refKey,
  );
  if (rootIdx >= 0) {
    return existing.filter((_, i) => i !== rootIdx);
  }
  return existing.map((e) => {
    if (
      cleanRefKey(e.object.ref ?? page, page) === refKey &&
      e.indexed_tags.includes(tag)
    ) {
      return {
        object: e.object,
        indexed_tags: e.indexed_tags.filter((t) => t !== tag),
      };
    }
    return e;
  });
}

/** The page's payload after `record`, or `undefined` when none is left. */
export async function resolveNextPageEntries(
  record: WalRecord,
  getExisting: () => Promise<IndexEntry[]>,
): Promise<IndexEntry[] | undefined> {
  let next: IndexEntry[];
  switch (record.op) {
    case "replace_page":
      next = record.entries;
      break;
    case "clear_page":
      return undefined;
    case "upsert_page_objects":
      next = mergeUpsertEntries(
        await getExisting(),
        record.entries,
        record.page,
      );
      break;
    case "delete_object":
      next = applyDeleteObjectToEntries(
        await getExisting(),
        record.page,
        record.tag,
        record.ref,
      );
      break;
  }
  return next.length > 0 ? next : undefined;
}
