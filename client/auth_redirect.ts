import { wrongSpacePathError } from "@silverbulletmd/silverbullet/constants";

const lastRedirectKey = "sb-last-auth-redirect";
// A second redirect this soon after the previous one means it did not help
const loopWindowMs = 30_000;
// If we are still here after this long, the navigation was cancelled
const retryAfterMs = 10_000;

export type AuthErrorDeps = {
  logoutInProgress: () => boolean;
  isVisible: () => boolean;
  /** Subscribes to visibility changes, returns the unsubscribe function */
  onVisibilityChange: (listener: () => void) => () => void;
  alert: (message: string) => void;
  reload: () => void;
  navigate: (url: string) => void;
  storage: Pick<Storage, "getItem" | "setItem">;
  now: () => number;
  setTimeout: (callback: () => void, ms: number) => void;
};

/**
 * Handles a lost session: re-authenticates without interrupting the user, once
 * the tab is visible. Falls back to a blocking alert when redirects repeat, so
 * that a redirect loop can still be stopped.
 */
export function createAuthErrorHandler(
  deps: AuthErrorDeps,
): (message: string, action?: string) => void {
  let pending = false;

  function recordRedirect() {
    deps.storage.setItem(lastRedirectKey, String(deps.now()));
  }

  /** Records this redirect and reports whether the user should be asked first */
  function isLooping(): boolean {
    try {
      const last = deps.storage.getItem(lastRedirectKey);
      recordRedirect();
      return last !== null && deps.now() - Number(last) < loopWindowMs;
    } catch {
      // Without storage a loop can't be detected
      return true;
    }
  }

  function leave(action: string | undefined, alertMessage?: string) {
    if (alertMessage !== undefined) {
      deps.alert(alertMessage);
      try {
        // The alert may have been open for a long time
        recordRedirect();
      } catch {}
    }
    deps.setTimeout(() => {
      pending = false;
    }, retryAfterMs);
    if (!action || action === "reload") {
      deps.reload();
    } else {
      deps.navigate(action);
    }
  }

  function reauthenticate(message: string, action?: string) {
    if (deps.logoutInProgress()) {
      pending = false;
      return;
    }
    leave(action, isLooping() ? message : undefined);
  }

  return (message, action) => {
    if (deps.logoutInProgress() || pending) return;
    pending = true;

    // Not a lost session: the user needs to know why the page reloads
    if (message === wrongSpacePathError.message) {
      leave(action, message);
      return;
    }

    console.warn(message);
    if (deps.isVisible()) {
      reauthenticate(message, action);
      return;
    }
    const unsubscribe = deps.onVisibilityChange(() => {
      if (!deps.isVisible()) return;
      unsubscribe();
      reauthenticate(message, action);
    });
  };
}
