import type { CachedTooling, ToolingCache } from "./tooling_fetch.ts";

// Per-space Cache Storage caches, `silverbullet.<base URI>.<kind>`:
// - `tooling`: the space's Library pages, for booting offline
// - `lua-bundles`: its compiled Space Lua bundle and manifest, for loading
//   offline (compiled_bundles.ts)
// All hold the space's own content in plain text, so they follow one
// policy: mayCacheOnDevice decides whether they may exist, the service worker
// keeps them across updates, and logging out deletes them.
const namePrefix = "silverbullet.";
const spaceCacheKinds = ["tooling", "lua-bundles"] as const;
// Compiled scripts kept by earlier versions: the service worker drops them,
// logging out deletes them too
const legacySpaceCacheKinds = ["lua-modules"];
type SpaceCacheKind = (typeof spaceCacheKinds)[number];

/** The cache of this kind for the space at `baseURI`. */
export const spaceCacheName = (baseURI: string, kind: SpaceCacheKind) =>
  `${namePrefix}${baseURI}.${kind}`;

/** Kept by the service worker when it clears out old caches. */
export function isSpaceCacheName(name: string): boolean {
  return hasKind(name, spaceCacheKinds);
}

function hasKind(name: string, kinds: readonly string[]): boolean {
  return (
    name.startsWith(namePrefix) &&
    kinds.some((kind) => name.endsWith(`.${kind}`))
  );
}

/**
 * Whether a space's content may be cached on this device: not when this
 * device uses client encryption (the caches hold plain text) or in a "Shared
 * computer" session (nothing may stay on the device).
 *
 * The server's `enableClientEncryption` only says encryption is available;
 * `encryptionOptedIn` is whether this device turned it on.
 */
export function mayCacheOnDevice(
  config: { enableClientEncryption?: boolean; ephemeralStorage?: boolean },
  encryptionOptedIn: boolean,
): boolean {
  return (
    !(config.enableClientEncryption && encryptionOptedIn) &&
    !config.ephemeralStorage
  );
}

/**
 * The payload's key in its cache. The service worker's `caches.match` looks
 * in every cache, so this must never be a URL the client requests: under the
 * real `.tooling` URL, this copy would answer live fetches.
 */
const payloadKey = ".tooling?cached";

/**
 * Cache Storage, which holds payloads too big for localStorage. Without it
 * there's no service worker either, so no offline boot to serve.
 */
export function cacheStorageToolingCache(
  baseURI: string,
): ToolingCache | undefined {
  if (!globalThis.caches) return undefined;
  const name = spaceCacheName(baseURI, "tooling");
  return {
    async read(): Promise<CachedTooling | undefined> {
      const response = await (await caches.open(name)).match(payloadKey);
      if (!response) return undefined;
      const parsed = await response.json();
      if (
        parsed &&
        typeof parsed === "object" &&
        parsed.v === 2 &&
        parsed.tooling
      ) {
        return parsed as CachedTooling;
      }
      return undefined;
    },
    async write(entry: CachedTooling) {
      await (await caches.open(name)).put(
        payloadKey,
        new Response(JSON.stringify(entry), {
          headers: { "Content-Type": "application/json" },
        }),
      );
    },
  };
}

/** Where boot keeps its copy of the tooling payload (see mayCacheOnDevice). */
export function bootToolingCache(
  config: { enableClientEncryption?: boolean; ephemeralStorage?: boolean },
  baseURI: string,
  encryptionOptedIn: boolean,
): ToolingCache | undefined {
  return mayCacheOnDevice(config, encryptionOptedIn)
    ? cacheStorageToolingCache(baseURI)
    : undefined;
}

/** Removes every space's caches: they hold plain page text. */
export async function deleteSpaceCaches(): Promise<void> {
  if (!globalThis.caches) return;
  const names = (await caches.keys()).filter(
    (name) => isSpaceCacheName(name) || hasKind(name, legacySpaceCacheKinds),
  );
  await Promise.all(names.map((name) => caches.delete(name)));
}
