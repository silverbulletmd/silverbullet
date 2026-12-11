/**
 * Whether this client may write a path, as `Client.writeAccess` answers:
 * `folder` names the read-only folder that is the reason, when one is (not
 * for a whole read-only space).
 */
export type WriteAccess =
  | { writable: true }
  | { writable: false; folder?: string };

/**
 * The line a tool shows when its target is read-only: the folder that is the
 * reason when there is one, else the tool's own `fallback` (a read-only space).
 * Nothing when the target is writable.
 */
export function readOnlyNote(
  access: WriteAccess,
  fallback: string,
): string | undefined {
  if (access.writable) return undefined;
  return access.folder ? `${access.folder}/ is read-only for you.` : fallback;
}
