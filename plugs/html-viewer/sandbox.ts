/**
 * Isolation for HTML documents opened in the HTML viewer.
 *
 * A document editor runs in a same-origin `srcdoc` iframe that can call
 * syscalls, so the document itself must never be rendered there. It is
 * rendered in a nested iframe whose `sandbox` omits `allow-same-origin`: the
 * document gets an opaque origin, so it cannot reach the editor or the app,
 * read cookies or storage, or make requests carrying the session cookie.
 */

/** `sandbox` flags for the nested iframe. Never add `allow-same-origin`. */
export const SANDBOX_FLAGS = "allow-scripts allow-popups";

/**
 * Policy injected unless the user allows network access for the current view:
 * inline scripts and styles run, `data:`/`blob:` media loads, nothing else.
 */
export const STRICT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
  "img-src data: blob:; font-src data:; media-src data: blob:; " +
  "form-action 'none'; base-uri 'none'";

/**
 * Returns the `srcdoc` for the nested iframe: the document with `csp` (when
 * given) as the first element of its `<head>`, so it applies before any of
 * the document's own scripts. Self-contained on purpose: the viewer inlines it
 * into its iframe with `Function.prototype.toString`.
 */
export function sandboxedSrcdoc(html: string, csp: string | null): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  if (csp) {
    const meta = doc.createElement("meta");
    meta.setAttribute("http-equiv", "Content-Security-Policy");
    meta.setAttribute("content", csp);
    doc.head.prepend(meta);
  }
  return `<!DOCTYPE html>\n${doc.documentElement.outerHTML}`;
}
