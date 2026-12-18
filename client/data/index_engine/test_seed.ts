// Test helpers for seeding an index engine through the production write path.
import type {
  IndexEntry,
  IndexTransport,
  MutationResult,
} from "./query_plan.ts";

/**
 * Indexes `entries` for `page` with one write, so one generation, which the
 * generation-counting tests rely on. Objects with the same ref are replaced,
 * but objects absent from `entries` stay (unlike the removed `replacePage`):
 * a test that must drop objects calls `clearPage` first. Every re-seeding
 * call site today reuses its refs, so none does.
 */
export function seedPage(
  t: Pick<IndexTransport, "upsertPageObjects">,
  page: string,
  entries: IndexEntry[],
): Promise<MutationResult> {
  return t.upsertPageObjects(page, entries);
}
