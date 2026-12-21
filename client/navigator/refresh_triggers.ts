export const REFRESH_TRIGGERS: Record<string, readonly string[]> = {
  index: ["file:changed", "file:deleted", "mq:emptyQueue:indexQueue"],
  navigate: ["editor:pageLoaded", "editor:documentLoaded"],
  edit: ["editor:pageModified"],
};

/**
 * Fired after Space Lua scripts load again (not on boot). Views refresh on it
 * on top of their own triggers: a load that ran against the old scripts shows
 * their output, or their failure once the reload retired them.
 */
export const SCRIPTS_RELOADED = "scripts:reloaded";

export function expandRefreshTriggers(entries: readonly string[]): string[] {
  const events = new Set<string>();
  for (const entry of entries) {
    const expanded = Object.hasOwn(REFRESH_TRIGGERS, entry)
      ? REFRESH_TRIGGERS[entry]
      : [entry];
    for (const event of expanded) events.add(event);
  }
  return [...events];
}
