import { localStillExpected } from "./expected_local.ts";
import type { SpacePrimitives } from "./space_primitives.ts";
import type { SyncOptions, SyncSnapshot } from "./sync.ts";

/** A local copy to delete, and the revision of it that was decided on. */
export type LocalDeletion = { path: string; lastModified: number };

/**
 * Deletes the local copies of files that are gone from the secondary.
 *
 * A file the snapshot lists but the replica lacks reads as deleted by the
 * user, and gets deleted on the server. So the snapshot has to forget these
 * files durably before the first copy goes: interrupted halfway, the
 * remaining copies then look new and are pushed, which loses nothing.
 */
export async function applyLocalDeletions(
  deletions: LocalDeletion[],
  snapshot: SyncSnapshot,
  primary: SpacePrimitives,
  options: Pick<SyncOptions, "commitSnapshot" | "onScheduleResync">,
): Promise<void> {
  if (deletions.length === 0) {
    return;
  }
  const restores = new Map(
    deletions.map(({ path }) => [path, snapshot.forget(path)]),
  );
  try {
    await options.commitSnapshot(snapshot);
    for (const { path, lastModified } of deletions) {
      if (
        await localStillExpected(primary, path, {
          type: "unchanged",
          lastModified,
        })
      ) {
        await primary.deleteFile(path);
      } else {
        // Edited or deleted meanwhile; an edit is pushed as a new file
        options.onScheduleResync?.(path);
      }
      restores.delete(path);
    }
  } catch (e) {
    // These copies are still there, and must not come back as new files
    for (const restore of restores.values()) restore();
    throw e;
  }
}
