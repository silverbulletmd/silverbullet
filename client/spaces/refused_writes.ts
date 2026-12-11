import type { FileMeta } from "@silverbulletmd/silverbullet/type/index";

/**
 * Changes the server refused (the user may only read the file), by path, with
 * the local lastModified each was refused at. Only refusals not explained by
 * a known read-only path land here (those the sync undoes instead): such a
 * change stays local and isn't retried or reported again until the local file changes.
 */
export class RefusedWrites {
  private refused = new Map<string, number>();

  /** Whether syncing `path` would only be refused again. */
  stillRefused(path: string, primaryMeta: FileMeta | undefined): boolean {
    const refusedAt = this.refused.get(path);
    if (refusedAt === undefined) {
      return false;
    }
    if (refusedAt === primaryMeta?.lastModified) {
      return true;
    }
    this.refused.delete(path);
    return false;
  }

  /**
   * Records a refusal. A refused delete (the file is gone locally but not on
   * the server) is instead undone: `"restore"` asks the caller to pull the
   * file back.
   */
  refuse(
    path: string,
    primaryMeta: FileMeta | undefined,
    secondaryMeta: FileMeta | undefined,
  ): "restore" | "keep-local" {
    if (!primaryMeta) {
      return secondaryMeta ? "restore" : "keep-local";
    }
    this.refused.set(path, primaryMeta.lastModified);
    return "keep-local";
  }
}
