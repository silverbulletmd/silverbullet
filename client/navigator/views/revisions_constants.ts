/** Events and layout constants shared outside the lazy revisions views. */
export const REVISIONS_CHANGED_EVENT = "revisions:snapshot";

export const HISTORY_DOCKS = ["rhs", "lhs", "bhs", "modal"];

export const SYNC_CONFLICT = (n: number) =>
  `Sync paused — ${n} ${n === 1 ? "page has" : "pages have"} conflicting changes.`;

export const SYNC_ERROR = "Sync failed — check the space's git settings.";

export const SYNC_PAUSED = (reason: string) => `Sync paused — ${reason}.`;
