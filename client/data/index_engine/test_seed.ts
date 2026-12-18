// Test helpers for seeding an index engine through the production write path.
import type {
  IndexEntry,
  IndexTransport,
  MutationResult,
} from "./query_plan.ts";

type Writer = Pick<IndexTransport, "upsertPageObjects" | "clearPage">;

/** Writes `entries` for a page that has no objects yet. */
export function seedPage(
  t: Writer,
  page: string,
  entries: IndexEntry[],
): Promise<MutationResult> {
  return t.upsertPageObjects(page, entries);
}
