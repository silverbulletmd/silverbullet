// Compiled Space Lua from immutable bundles, so scripts load without parsing
// or code generation.
//
// - The Std bundle ships with the client build (`__SB_LUA_STD_BUNDLE__`) and
//   holds the bundled Library's scripts.
//   Its lazy blocks (`-- lazy: true`) each have a chunk file of their own,
//   listed in its `lazy` table and imported on first use.
// - The space bundle is the server's: `GET .lua-bundle` names it, and holds
//   the entries clients compiled and uploaded (`POST .lua-bundle/entries`).
//   Its lazy blocks' chunks are served on their own, under
//   `.lua-bundle/{codegen}/chunk/`, and kept for offline use after boot
//   (`keepOffline`) with the manifest and the bundle.
//
// A bundle is used only when it was compiled by the same code generation as
// this client (`__SB_LUA_CODEGEN_HASH__`). Loading never fails: a bundle
// that can't be fetched or imported is logged and skipped, and its scripts
// are compiled in memory instead.
import { type ChunkEntry, entryId } from "./space_lua/compiler/chunk_entry.ts";
import { luaSourceMapsEnabled } from "./space_lua/compiler/compile.ts";
import { mayCacheOnDevice, spaceCacheName } from "./tooling_cache.ts";

declare const __SB_LUA_CODEGEN_HASH__: string | undefined;
// Path of the build's Std bundle, e.g. `.client/lua-std-ABCD1234.js`
declare const __SB_LUA_STD_BUNDLE__: string | undefined;

/** This build's code-generation hash; undefined outside a client build. */
export const BUILD_CODEGEN: string | undefined =
  typeof __SB_LUA_CODEGEN_HASH__ === "string"
    ? __SB_LUA_CODEGEN_HASH__
    : undefined;

/** This build's Std bundle, relative to the space's base URL. */
export const BUILD_STD_BUNDLE: string | undefined =
  typeof __SB_LUA_STD_BUNDLE__ === "string" ? __SB_LUA_STD_BUNDLE__ : undefined;

/** A lazy block's defines (encodeDefines) and chunk URL */
export type LazyInfo = { defines: string; url: string };

export type CompiledBundles = {
  get(id: string): ChunkEntry | undefined;
  /** A lazy block's defines (encodeDefines) and chunk URL, when a bundle lists it */
  lazyInfo(id: string): LazyInfo | undefined;
  /** A lazy block's chunk, imported on first use; undefined when no bundle has it */
  loadLazy(id: string): Promise<ChunkEntry | undefined>;
  /**
   * Keeps the fetched manifest, space bundle and the chunks it lists for
   * the next offline boot, once; never rejects. Call it off the load path.
   */
  keepOffline(): Promise<void>;
};

export type BundleModule = {
  codegen: string;
  chunks: Record<string, ChunkEntry>;
  lazy: Record<string, LazyInfo>;
};

/** A lazy block's chunk file (chunkModuleSource) */
export type ChunkModule = { codegen: string; id: string; entry: ChunkEntry };

export type BundleDeps = {
  fetchFn: typeof fetch;
  /** Imports a bundle or chunk by its path relative to the space's base URL. */
  importFn: (url: string) => Promise<unknown>;
  codegen: string;
  stdUrl: string | undefined;
  /** Keeps the manifest, space bundle and its chunks for loading offline. */
  offline:
    | {
        readManifest(): Promise<string | undefined>;
        replace(manifest: string, urls: string[]): Promise<void>;
      }
    | undefined;
};

/** `GET .lua-bundle`. */
type Manifest = { codegen: string; space: string | null };

const MANIFEST_TIMEOUT_MS = 10000;
/** With a cached manifest to fall back on, don't wait as long. */
const CACHED_MANIFEST_TIMEOUT_MS = 3000;

export async function loadCompiledBundles(
  deps: BundleDeps,
): Promise<CompiledBundles> {
  const [std, loaded] = await Promise.all([
    deps.stdUrl ? importBundle(deps, deps.stdUrl) : undefined,
    loadSpaceBundle(deps),
  ]);
  const space = loaded?.bundle;
  let keeping: Promise<void> | undefined;
  const lookup = <T>(
    id: string,
    table: (m: BundleModule) => Record<string, T> | undefined,
  ): T | undefined => {
    for (const mod of [std, space]) {
      const t = mod && table(mod);
      if (t && Object.hasOwn(t, id)) return t[id];
    }
    return undefined;
  };
  const lazyInfo = (id: string) => lookup(id, (m) => m.lazy);
  return {
    get: (id) => lookup(id, (m) => m.chunks),
    lazyInfo,
    loadLazy: async (id) => {
      const info = lazyInfo(id);
      return info && importChunk(deps, id, info.url);
    },
    keepOffline: () => {
      keeping ??= keepSpaceOffline(deps, loaded);
      return keeping;
    },
  };
}

/** The space bundle with the manifest that named it, as fetched or cached. */
type SpaceLoad = {
  bundle: BundleModule | undefined;
  urls: string[];
  manifest: string;
  fetched: boolean;
};

async function keepSpaceOffline(
  deps: BundleDeps,
  loaded: SpaceLoad | undefined,
) {
  // A cached manifest's bundle and chunks are kept already, as far as they were fetched
  if (!loaded?.fetched || !deps.offline) return;
  try {
    await deps.offline.replace(loaded.manifest, loaded.urls);
  } catch (e) {
    console.warn("[Lua] Could not keep compiled bundle for offline use:", e);
  }
}

async function importBundle(
  deps: BundleDeps,
  url: string,
): Promise<BundleModule | undefined> {
  try {
    const mod = (await deps.importFn(url)) as Partial<BundleModule> | null;
    if (mod?.codegen !== deps.codegen) {
      console.warn(
        `[Lua] Ignoring compiled bundle ${url}: compiled by another version`,
      );
      return undefined;
    }
    if (!mod.chunks || typeof mod.chunks !== "object") {
      console.warn(`[Lua] Ignoring compiled bundle ${url}: no chunks`);
      return undefined;
    }
    return {
      codegen: mod.codegen,
      chunks: mod.chunks,
      lazy: lazyTable(mod.lazy, url),
    };
  } catch (e) {
    console.error(`[Lua] Could not load compiled bundle ${url}:`, e);
    return undefined;
  }
}

/** A bundle's `lazy` export, keeping only well-formed entries. */
function lazyTable(lazy: unknown, url: string): Record<string, LazyInfo> {
  const kept: Record<string, LazyInfo> = {};
  // A bundle with no lazy blocks leaves the export out
  if (lazy === undefined) return kept;
  if (!lazy || typeof lazy !== "object") {
    console.warn(`[Lua] Ignoring the lazy table of compiled bundle ${url}`);
    return kept;
  }
  for (const [id, info] of Object.entries(lazy as Record<string, unknown>)) {
    const { defines, url: chunkUrl } = (info ?? {}) as Partial<LazyInfo>;
    if (typeof defines === "string" && typeof chunkUrl === "string") {
      kept[id] = { defines, url: chunkUrl };
    } else {
      console.warn(`[Lua] Ignoring lazy entry ${id} of compiled bundle ${url}`);
    }
  }
  return kept;
}

/** A lazy block's chunk; undefined (logged) when it can't be used. */
async function importChunk(
  deps: BundleDeps,
  id: string,
  url: string,
): Promise<ChunkEntry | undefined> {
  try {
    const mod = (await deps.importFn(url)) as Partial<ChunkModule> | null;
    if (mod?.codegen !== deps.codegen) {
      console.warn(
        `[Lua] Ignoring lazy chunk ${url}: compiled by another version`,
      );
      return undefined;
    }
    if (mod.id !== id || typeof mod.entry !== "function") {
      console.warn(`[Lua] Ignoring lazy chunk ${url}: not the chunk of ${id}`);
      return undefined;
    }
    return mod.entry;
  } catch (e) {
    // A warning: the block compiles from source instead
    console.warn(`[Lua] Could not load lazy chunk ${url}:`, e);
    return undefined;
  }
}

async function loadSpaceBundle(
  deps: BundleDeps,
): Promise<SpaceLoad | undefined> {
  const cached = await deps.offline?.readManifest().catch(() => undefined);
  let text: string | undefined;
  let fetched = false;
  try {
    const response = await deps.fetchFn(".lua-bundle", {
      signal: AbortSignal.timeout(
        cached === undefined ? MANIFEST_TIMEOUT_MS : CACHED_MANIFEST_TIMEOUT_MS,
      ),
    });
    // No compiled-script cache for this space (e.g. a read-only built-in one)
    if (response.status === 204) return undefined;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    text = await response.text();
    fetched = true;
  } catch (e) {
    text = cached;
    if (text === undefined) {
      console.error("[Lua] Could not fetch the compiled bundle manifest:", e);
      return undefined;
    }
    console.warn(
      "[Lua] Could not fetch the compiled bundle manifest, using cached copy:",
      e,
    );
  }
  let manifest: Manifest;
  try {
    manifest = JSON.parse(text);
  } catch (e) {
    console.error("[Lua] Invalid compiled bundle manifest:", e);
    return undefined;
  }
  if (typeof manifest !== "object" || manifest === null) {
    console.error("[Lua] Invalid compiled bundle manifest:", text);
    return undefined;
  }
  if (manifest.codegen !== deps.codegen) return undefined;
  if (manifest.space === null)
    return { bundle: undefined, urls: [], manifest: text, fetched };
  if (typeof manifest.space !== "string" || !manifest.space) return undefined;
  const bundle = await importBundle(deps, manifest.space);
  return (
    bundle && {
      bundle,
      urls: [manifest.space, ...Object.values(bundle.lazy).map((l) => l.url)],
      manifest: text,
      fetched,
    }
  );
}

export type UploadEntry = {
  page: string;
  code: string;
  source: string;
  /** A lazy block's defined names (encodeDefines) */
  defines?: string;
};
export type UploadResult = {
  accepted: string[];
  refused: { id: string; reason: string }[];
};

// The server refuses bodies above 8 MiB
const BATCH_BYTES = 4 * 1024 * 1024;

/**
 * Uploads compiled entries for the space bundle, in batches comfortably under
 * the server's body limit. Throws on a failed request (e.g. 409 when the
 * server's codegen differs); an entry too large to upload alone is refused.
 */
export async function uploadEntries(
  fetchFn: typeof fetch,
  codegen: string,
  entries: UploadEntry[],
): Promise<UploadResult> {
  const result: UploadResult = { accepted: [], refused: [] };
  const encoder = new TextEncoder();
  let batch: UploadEntry[] = [];
  let batchBytes = 0;
  const send = async () => {
    if (batch.length === 0) return;
    const sending = batch;
    batch = [];
    batchBytes = 0;
    const response = await fetchFn(".lua-bundle/entries", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ codegen, entries: sending }),
    });
    if (response.status === 413 && sending.length === 1) {
      const { page, code } = sending[0];
      result.refused.push({ id: entryId(page, code), reason: "too large" });
      return;
    }
    if (!response.ok) {
      throw new Error(`Uploading compiled scripts: HTTP ${response.status}`);
    }
    const r: UploadResult = await response.json();
    result.accepted.push(...r.accepted);
    result.refused.push(...r.refused);
  };
  for (const entry of entries) {
    const bytes = encoder.encode(JSON.stringify(entry)).length + 1;
    if (batchBytes + bytes > BATCH_BYTES) await send();
    batch.push(entry);
    batchBytes += bytes;
  }
  await send();
  return result;
}

/** The manifest's key in the space's `lua-bundles` cache: not a URL we fetch. */
const manifestKey = ".lua-bundle?cached";

/**
 * Cache Storage for loading the space bundle offline. The kept bundle and
 * chunks sit under their own URLs, which the service worker answers from
 * Cache Storage before anything else (proxy_router.ts); only the current
 * ones are kept.
 */
export function cacheStorageBundleOffline(
  baseURI: string,
): BundleDeps["offline"] {
  if (!globalThis.caches) return undefined;
  const name = spaceCacheName(baseURI, "lua-bundles");
  const manifestUrl = new URL(manifestKey, baseURI).href;
  return {
    async readManifest() {
      const response = await (await caches.open(name)).match(manifestUrl);
      return response?.text();
    },
    async replace(manifest, urls) {
      const update = async () => {
        const cache = await caches.open(name);
        const keep = new Set(urls.map((url) => new URL(url, baseURI).href));
        const previous = await cache.keys();
        const present = new Set(previous.map((request) => request.url));
        const missing = [...keep].filter((url) => !present.has(url));
        // Publish only after every asset is present. A failed fetch leaves the last generation usable.
        const failed = (
          await Promise.allSettled(missing.map((url) => cache.add(url)))
        ).find((r) => r.status === "rejected");
        if (failed) throw failed.reason;
        await cache.put(
          manifestUrl,
          new Response(manifest, {
            headers: { "Content-Type": "application/json" },
          }),
        );
        await Promise.all(
          previous
            .filter((r) => r.url !== manifestUrl && !keep.has(r.url))
            .map((r) => cache.delete(r)),
        );
      };
      const locks = globalThis.navigator?.locks;
      if (locks) await locks.request(name, update);
      else await update();
    },
  };
}

/**
 * How a client loads and uploads compiled bundles: only where the space may
 * be cached on this device, and without Lua source maps (`?luaDebug`, whose
 * chunks differ). A session that loads no bundles uploads none either, or it
 * would upload everything again on every boot. Uploads skip the pages this
 * user can't write (`mayWrite(path)` false: a read-only space or folder),
 * which the server would refuse, so they wait until `mayWriteKnown` says
 * the read-only folders are known, and upload nothing when they aren't.
 * Neither outside a client build or a browser.
 */
export function clientCompiledBundles(
  config: { enableClientEncryption?: boolean; ephemeralStorage?: boolean },
  encryptionOptedIn: boolean,
  mayWrite: (path: string) => boolean,
  mayWriteKnown: () => Promise<boolean>,
): {
  bundles?: () => Promise<CompiledBundles>;
  upload?: (entries: UploadEntry[]) => Promise<UploadResult | undefined>;
} {
  const codegen = BUILD_CODEGEN;
  if (
    !codegen ||
    typeof document === "undefined" ||
    luaSourceMapsEnabled() ||
    !mayCacheOnDevice(config, encryptionOptedIn)
  ) {
    return {};
  }
  const baseURI = document.baseURI;
  const fetchFn = globalThis.fetch.bind(globalThis);
  let loading: Promise<CompiledBundles> | undefined;
  return {
    bundles: () => {
      // Once a session: entries compiled later are kept in memory
      loading ??= loadCompiledBundles({
        fetchFn,
        importFn: (url) =>
          import(/* @vite-ignore */ new URL(url, baseURI).href),
        codegen,
        stdUrl: BUILD_STD_BUNDLE,
        offline: cacheStorageBundleOffline(baseURI),
      });
      return loading;
    },
    upload: async (entries) => {
      // Off the load path: waiting is fine, refused uploads every boot aren't
      if (!(await mayWriteKnown())) return undefined;
      const writable = entries.filter((e) => mayWrite(`${e.page}.md`));
      return writable.length === 0
        ? undefined
        : uploadEntries(fetchFn, codegen, writable);
    },
  };
}
