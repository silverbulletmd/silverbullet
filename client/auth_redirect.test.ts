import { wrongSpacePathError } from "@silverbulletmd/silverbullet/constants";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type AuthErrorDeps, createAuthErrorHandler } from "./auth_redirect.ts";

const loginUrl = "https://auth.example.com/login";

function fakeDeps() {
  const items = new Map<string, string>();
  const listeners = new Set<() => void>();
  const state = { visible: true, loggingOut: false };
  const deps = {
    logoutInProgress: () => state.loggingOut,
    isVisible: () => state.visible,
    onVisibilityChange: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    alert: vi.fn<(message: string) => void>(),
    reload: vi.fn<() => void>(),
    navigate: vi.fn<(url: string) => void>(),
    storage: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => {
        items.set(key, value);
      },
    },
    now: () => Date.now(),
    setTimeout: (callback: () => void, ms: number) => {
      setTimeout(callback, ms);
    },
  } satisfies AuthErrorDeps;
  const setVisible = (visible: boolean) => {
    state.visible = visible;
    for (const listener of [...listeners]) listener();
  };
  return { deps, state, listeners, setVisible };
}

describe("createAuthErrorHandler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test("redirects a visible tab without an alert", () => {
    const { deps } = fakeDeps();
    createAuthErrorHandler(deps)("Not authenticated", loginUrl);
    expect(deps.alert).not.toHaveBeenCalled();
    expect(deps.navigate).toHaveBeenCalledExactlyOnceWith(loginUrl);
  });

  test("reloads when there is no redirect location", () => {
    const { deps } = fakeDeps();
    createAuthErrorHandler(deps)("Not authenticated", "reload");
    expect(deps.reload).toHaveBeenCalledTimes(1);
    expect(deps.navigate).not.toHaveBeenCalled();
  });

  test("redirects once for consecutive errors", () => {
    const { deps } = fakeDeps();
    const handle = createAuthErrorHandler(deps);
    handle("Not authenticated", loginUrl);
    handle("Not authenticated", loginUrl);
    expect(deps.navigate).toHaveBeenCalledTimes(1);
  });

  test("waits for a hidden tab to become visible", () => {
    const { deps, state, listeners, setVisible } = fakeDeps();
    state.visible = false;
    const handle = createAuthErrorHandler(deps);
    handle("Not authenticated", loginUrl);
    handle("Not authenticated", loginUrl);
    setVisible(false);
    expect(deps.navigate).not.toHaveBeenCalled();
    setVisible(true);
    setVisible(true);
    expect(deps.navigate).toHaveBeenCalledTimes(1);
    expect(deps.alert).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });

  test("alerts when the next page load needs to redirect again", () => {
    const { deps } = fakeDeps();
    createAuthErrorHandler(deps)("Not authenticated", "reload");
    vi.advanceTimersByTime(5_000);
    createAuthErrorHandler(deps)("Not authenticated", "reload");
    expect(deps.alert).toHaveBeenCalledExactlyOnceWith("Not authenticated");
    expect(deps.reload).toHaveBeenCalledTimes(2);
  });

  test("stays silent when the previous redirect is old", () => {
    const { deps } = fakeDeps();
    createAuthErrorHandler(deps)("Not authenticated", "reload");
    vi.advanceTimersByTime(31_000);
    createAuthErrorHandler(deps)("Not authenticated", "reload");
    expect(deps.alert).not.toHaveBeenCalled();
  });

  test("alerts when storage is unavailable", () => {
    const { deps } = fakeDeps();
    deps.storage.getItem = () => {
      throw new Error("denied");
    };
    createAuthErrorHandler(deps)("Not authenticated", "reload");
    expect(deps.alert).toHaveBeenCalledTimes(1);
    expect(deps.reload).toHaveBeenCalledTimes(1);
  });

  test("keeps the alert for a space path mismatch", () => {
    const { deps } = fakeDeps();
    createAuthErrorHandler(deps)(wrongSpacePathError.message, "reload");
    expect(deps.alert).toHaveBeenCalledExactlyOnceWith(
      wrongSpacePathError.message,
    );
    expect(deps.reload).toHaveBeenCalledTimes(1);
  });

  test("does nothing during logout", () => {
    const { deps, state, setVisible } = fakeDeps();
    state.loggingOut = true;
    createAuthErrorHandler(deps)("Not authenticated", loginUrl);

    // Logout starting while a hidden tab waits cancels the redirect
    state.loggingOut = false;
    state.visible = false;
    createAuthErrorHandler(deps)("Not authenticated", loginUrl);
    state.loggingOut = true;
    setVisible(true);

    expect(deps.alert).not.toHaveBeenCalled();
    expect(deps.navigate).not.toHaveBeenCalled();
  });

  test("tries again if the navigation was cancelled", () => {
    const { deps } = fakeDeps();
    const handle = createAuthErrorHandler(deps);
    handle("Not authenticated", loginUrl);
    vi.advanceTimersByTime(10_000);
    handle("Not authenticated", loginUrl);
    expect(deps.navigate).toHaveBeenCalledTimes(2);
  });
});
