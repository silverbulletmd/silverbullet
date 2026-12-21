/**
 * Thrown by a client without an editor when space code calls a function
 * that needs one, such as a DOM widget. Rendering shows such a widget as
 * a placeholder rather than as an error, since it renders in an
 * editor; the error may arrive as the cause of a Lua error.
 */
export class UiUnavailableError extends Error {}

export function causedByUiUnavailable(error: unknown): boolean {
  for (let e = error; e instanceof Error; e = e.cause) {
    if (e instanceof UiUnavailableError) return true;
  }
  return false;
}
