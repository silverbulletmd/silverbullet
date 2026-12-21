/**
 * What other clients announced about pages disappearing: renames (from the
 * realtime stream's `rename` events) and who deleted what. An editor whose
 * open page vanishes asks here whether it moved, waiting briefly when the
 * deletion arrived ahead of the announcement, which the renaming client only
 * sends once both halves of the rename have landed.
 */

export type RemoteRename = {
  /** The new path. */
  to: string;
  /** sha256 of the text the rename copied, when the renamer reported it. */
  sourceHash?: string;
  /** Who renamed it, as a presence label. */
  label: string;
};

/** How long an announcement or deletion stays relevant. */
const TTL_MS = 30_000;

export class RemoteMoves {
  private renames = new Map<string, RemoteRename & { time: number }>();
  private deleters = new Map<string, { label: string; time: number }>();
  private waiters = new Map<string, (rename: RemoteRename) => void>();

  constructor(private now: () => number = Date.now) {}

  /**
   * Records that `from` became `rename.to`. Hands it straight to whoever is
   * waiting for `from` and reports whether anyone was, in which case the
   * announcement is spent.
   */
  noteRename(from: string, rename: RemoteRename): boolean {
    const waiter = this.waiters.get(from);
    if (waiter) {
      this.waiters.delete(from);
      waiter(rename);
      return true;
    }
    this.prune();
    this.renames.set(from, { ...rename, time: this.now() });
    return false;
  }

  /** Takes the recorded rename of `from`, if a recent one exists. */
  take(from: string): RemoteRename | undefined {
    this.prune();
    const entry = this.renames.get(from);
    if (!entry) return undefined;
    this.renames.delete(from);
    const { time: _time, ...rename } = entry;
    return rename;
  }

  /**
   * The rename of `from`, waiting up to `timeoutMs` for its announcement.
   * Resolves `undefined` when none comes: the page was deleted.
   */
  waitForRename(
    from: string,
    timeoutMs: number,
  ): Promise<RemoteRename | undefined> {
    const known = this.take(from);
    if (known) return Promise.resolve(known);
    return new Promise((resolve) => {
      const settle = (rename: RemoteRename | undefined) => {
        clearTimeout(timer);
        if (this.waiters.get(from) === settle) {
          this.waiters.delete(from);
        }
        resolve(rename);
      };
      const timer = setTimeout(() => settle(undefined), timeoutMs);
      this.waiters.set(from, settle);
    });
  }

  noteDeletion(path: string, label: string) {
    this.prune();
    this.deleters.set(path, { label, time: this.now() });
  }

  /** Who recently deleted `path`, if the realtime stream said. */
  deleterLabel(path: string): string | undefined {
    this.prune();
    return this.deleters.get(path)?.label;
  }

  private prune() {
    const cutoff = this.now() - TTL_MS;
    for (const [path, entry] of this.renames) {
      if (entry.time < cutoff) this.renames.delete(path);
    }
    for (const [path, entry] of this.deleters) {
      if (entry.time < cutoff) this.deleters.delete(path);
    }
  }
}
