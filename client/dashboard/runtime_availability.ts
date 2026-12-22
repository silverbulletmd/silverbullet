/**
 * What `GET api/admin/server-info` reports under `runtimeApi`. Server-wide and
 * resolved at server boot, so it is not part of any space's own config.
 */
export type RuntimeAvailability =
  | { status: "available" }
  | { status: "no_chrome" }
  | { status: "failed"; message: string };

/**
 * The note shown beside a locked "Enable runtime API" checkbox, or `null` when
 * the checkbox should stay usable — either because the runtime is available,
 * or because we do not know yet (the fetch is in flight or failed).
 */
export function runtimeApiUnavailableReason(
  availability: RuntimeAvailability | null,
): string | null {
  switch (availability?.status) {
    case "no_chrome":
      return "No Chrome or Chromium found on this server.";
    case "failed":
      return `Unavailable: ${availability.message}`;
    default:
      return null;
  }
}

/** What `GET api/admin/server-info` reports under `mcp`. */
export type McpAvailability =
  | { status: "available" }
  | { status: "disabled_by_env" }
  | { status: "failed"; message: string };

/** The note shown beside a locked "Enable MCP" checkbox, or `null`. */
export function mcpUnavailableReason(
  availability: McpAvailability | null,
): string | null {
  switch (availability?.status) {
    case "disabled_by_env":
      return "Disabled server-wide by SB_MCP=0.";
    case "failed":
      return `Unavailable: ${availability.message}`;
    default:
      return null;
  }
}

/**
 * What `GET api/admin/server-info` reports under `chromeSandbox`: whether the
 * Chrome runtime's browsers run inside Chrome's sandbox. `null` until the
 * first browser launch decides it, and on servers without a Chrome runtime.
 */
export type ChromeSandbox =
  | { status: "sandboxed" }
  | { status: "unsandboxed"; reason: string };

/** The line shown with the runtimes, or `null` while it is not known. */
export function chromeSandboxLabel(
  sandbox: ChromeSandbox | null | undefined,
): string | null {
  switch (sandbox?.status) {
    case "sandboxed":
      return "Chrome: sandboxed";
    case "unsandboxed":
      return `Chrome: not sandboxed: ${sandbox.reason}`;
    default:
      return null;
  }
}
