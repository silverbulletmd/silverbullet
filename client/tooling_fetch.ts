import type { ThemeInfo } from "@silverbulletmd/silverbullet/lib/themes";
import { collectTooling, type ToolBlock, type ToolingFile } from "./tooling.ts";

export type Tooling = {
  scripts: ToolBlock[];
  styles: ToolBlock[];
  themeStyles: ToolBlock[];
  themes: ThemeInfo[];
  etag?: string;
};

/** Pre-parsed tooling stored in Cache Storage, keyed by server ETag. */
export type CachedTooling = {
  v: 2;
  etag?: string;
  tooling: Tooling;
};

export type FetchToolingOptions = {
  timeoutMs?: number;
  cached?: CachedTooling;
};

/**
 * Fetches every Library Page from `/.tooling` (relative to the space's base URL)
 * and collects their scripts and styles in load order.
 *
 * When `cached` carries an `etag`, sends a conditional request (`If-None-Match`
 * with `cache: "no-store"`): on `304 Not Modified`, returns the pre-parsed
 * cached tooling without reading or Markdown-parsing the 898 KB raw payload.
 */
export async function fetchTooling(
  fetchFn: typeof fetch,
  timeoutOrOpts: number | FetchToolingOptions = 10000,
): Promise<Tooling> {
  const opts: FetchToolingOptions =
    typeof timeoutOrOpts === "number"
      ? { timeoutMs: timeoutOrOpts }
      : timeoutOrOpts;
  const timeoutMs = opts.timeoutMs ?? 10000;
  const cached = opts.cached;
  const init: RequestInit = {
    // A proxy that accepts the connection and then hangs must not stall boot
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (cached?.etag) {
    init.headers = { "If-None-Match": cached.etag };
    init.cache = "no-store";
  }
  const response = await fetchFn(".tooling", init);
  if (response.status === 304 && cached) {
    const etag = response.headers.get("etag") ?? cached.etag;
    return etag ? { ...cached.tooling, etag } : cached.tooling;
  }
  if (!response.ok) {
    throw new Error(`Could not fetch tooling: HTTP ${response.status}`);
  }
  const files: ToolingFile[] = await response.json();
  const etag = response.headers.get("etag") ?? undefined;
  return { ...collectTooling(files), ...(etag ? { etag } : {}) };
}

/** Keeps the last good parsed `/.tooling` payload for warm 304s and offline boots. */
export type ToolingCache = {
  read(): Promise<CachedTooling | undefined>;
  write(entry: CachedTooling): Promise<void>;
};

/**
 * Boot's tooling, from its fetch of `/.tooling`: a good payload is kept in
 * `cache` for warm 304 fast-paths and offline boots; a failed fetch falls back
 * to that copy. Skips rewriting `cache` when the ETag matches `cached`.
 */
export async function resolveBootTooling(
  fetched: Tooling | Error,
  cache: ToolingCache | undefined,
  cached?: CachedTooling,
): Promise<Tooling | undefined> {
  if (!(fetched instanceof Error)) {
    const unchanged =
      cached?.etag !== undefined &&
      fetched.etag !== undefined &&
      cached.etag === fetched.etag;
    if (cache && !unchanged) {
      cache.write({ v: 2, etag: fetched.etag, tooling: fetched }).catch((e) => {
        console.warn("Could not cache Library pages:", e);
      });
    }
    return fetched;
  }
  const entry =
    cache !== undefined
      ? (cached ?? (await cache.read().catch(() => undefined)))
      : undefined;
  if (entry) {
    console.warn(
      "Could not fetch Library pages, booting from cached copy:",
      fetched,
    );
    return entry.tooling;
  }
  console.error(
    "Could not fetch Library pages, booting without space scripts and styles:",
    fetched,
  );
  return undefined;
}
