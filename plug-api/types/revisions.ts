export type RevisionEntry = {
  rev: string;
  timestamp: number;
  author: string;
  /** Everyone else who edited in this commit, from `Co-authored-by:` trailers. */
  coAuthors?: string[];
  message: string;
  added?: number;
  removed?: number;
};

export type FileRevisions = {
  mode: "managed" | "unmanaged" | "disabled";
  uncommitted: boolean;
  revisions: RevisionEntry[];
  more: boolean;
};

export type FileStatus = "added" | "modified" | "deleted" | "renamed";

export type LogFile = { path: string; status: FileStatus };

export type LogCommit = RevisionEntry & {
  files: LogFile[];
  /** On a space that mounts folders of others: the name of the space this commit is from. */
  space?: string;
};

export type SpaceActivity = {
  /** Commit timestamps (unix seconds) since the requested start. */
  commits: number[];
  topFiles: { path: string; count: number }[];
  /** Commit counts per author name since `filesSince`, the same window as `topFiles`. */
  authors: { name: string; count: number }[];
};

export type SpaceLog = {
  mode: "managed" | "unmanaged" | "disabled";
  commits: LogCommit[];
  more: boolean;
  /** What differs from HEAD right now -- what a snapshot would capture. */
  uncommitted: LogFile[];
  sync?: SyncState | null;
  /** While `more` is true: pass it as `before` to load older commits. */
  cursor?: string;
};

/** Mirrors the server's `SyncState` (`revisions::engine`), which serializes
 * with `#[serde(tag = "state", rename_all = "camelCase")]` -- that renames
 * variant names but not their fields, so `Paused`'s field stays `reason`,
 * not `message`. `message` is absent on the `/.events` frame, which any
 * Read-level visitor receives; `/.revisions/` and the admin route carry it. */
export type SyncState =
  | { state: "idle" }
  | { state: "syncing" }
  | { state: "conflicted"; paths: string[] }
  | { state: "paused"; reason: string }
  | { state: "error"; kind: string; message?: string };

export type GitSyncSnapshot = {
  sync: SyncState;
  lastAttempt: number | null;
  lastSuccess: number | null;
  version: number;
  enabled: boolean;
  paused: boolean;
  dirty?: boolean;
  pending: number | null;
  incoming: number | null;
};

export type GitConflict = {
  id: string;
  path: string;
  kind: "text" | "binary" | "deleteModify" | "unsupported";
  local: boolean;
  remote: boolean;
  contentRevision: string;
  canResolve?: boolean;
};

export type GitConflicts = { generation: string; conflicts: GitConflict[] };
export type GitConflictAction = "local" | "remote" | "edited" | "delete";

/** One row of the Recent Changes feed: a burst of edits to one page, or a
 * delete/rename. Mirrors the server's `FeedEntry` (`/.revisions/_feed`). */
export type FeedEntry = {
  kind: "edit" | "delete" | "rename";
  path: string;
  /** Previous path; present only on renames. */
  from?: string;
  /** On an edit whose burst began by renaming the page: its old path. Pass
   * it to `space.getRangeDiff` so the diff shows only the content change. */
  renamedFrom?: string;
  fromRev: string;
  toRev: string;
  timestamp: number;
  firstTimestamp: number;
  saves: number;
  /** Who edited, most recent first; edits made without an account (the
   * `SilverBullet` author) are left out. */
  people: string[];
  added: number;
  removed: number;
  isNew: boolean;
  headings: string[];
  moreHeadings: number;
  excerpt: string[];
  /** On a space that mounts folders of others: the name of the space this change is from. */
  space?: string;
};

export type RecentChanges = {
  entries: FeedEntry[];
  cursor?: string;
  more: boolean;
};
