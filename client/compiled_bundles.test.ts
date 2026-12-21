import { afterEach, describe, expect, test, vi } from "vitest";
import {
  type BundleDeps,
  cacheStorageBundleOffline,
  loadCompiledBundles,
  uploadEntries,
} from "./compiled_bundles.ts";
import type { ChunkEntry } from "./space_lua/compiler/chunk_entry.ts";

const entry = (name: string): ChunkEntry =>
  Object.assign(() => ({ factory: undefined as any, ctx: {} }), {
    bundleName: name,
  });

const stdChunks = { "Library/Std/A#aa": entry("std") };
const spaceChunks = { "Library/Mine#bb": entry("space") };
const spaceUrl = ".lua-bundle/C1/S1.js";
const manifest = JSON.stringify({ codegen: "C1", space: spaceUrl });

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function deps(over: Partial<BundleDeps> = {}): BundleDeps {
  return {
    fetchFn: (async () => new Response(manifest)) as typeof fetch,
    importFn: async (url) => {
      if (url === ".client/lua-std-X.js") {
        return { codegen: "C1", chunks: stdChunks };
      }
      if (url === spaceUrl) return { codegen: "C1", chunks: spaceChunks };
      throw new Error(`no module ${url}`);
    },
    codegen: "C1",
    stdUrl: ".client/lua-std-X.js",
    offline: undefined,
    ...over,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test("uses std and space chunks", async () => {
  const bundles = await loadCompiledBundles(deps());
  expect(bundles.get("Library/Std/A#aa")).toBe(stdChunks["Library/Std/A#aa"]);
  expect(bundles.get("Library/Mine#bb")).toBe(spaceChunks["Library/Mine#bb"]);
  expect(bundles.get("Library/Other#cc")).toBeUndefined();
});

test("ignores bundle with foreign codegen", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const bundles = await loadCompiledBundles(
    deps({
      importFn: async (url) => ({
        codegen: url === spaceUrl ? "C1" : "OTHER",
        chunks: url === spaceUrl ? spaceChunks : stdChunks,
      }),
    }),
  );
  expect(bundles.get("Library/Std/A#aa")).toBeUndefined();
  expect(bundles.get("Library/Mine#bb")).toBeDefined();

  // A manifest for another codegen names no usable bundle
  const importFn = vi.fn(deps().importFn);
  const other = await loadCompiledBundles(
    deps({
      fetchFn: (async () =>
        json({ codegen: "OTHER", space: spaceUrl })) as typeof fetch,
      importFn,
    }),
  );
  expect(other.get("Library/Mine#bb")).toBeUndefined();
  expect(importFn).not.toHaveBeenCalledWith(spaceUrl);
});

test("falls back when space import throws", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const bundles = await loadCompiledBundles(
    deps({
      importFn: async (url) => {
        if (url === spaceUrl) throw new Error("boom");
        return { codegen: "C1", chunks: stdChunks };
      },
    }),
  );
  expect(bundles.get("Library/Mine#bb")).toBeUndefined();
  expect(bundles.get("Library/Std/A#aa")).toBeDefined();
  expect(error).toHaveBeenCalled();
});

test("a space without a cache (204) has no space bundle", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const bundles = await loadCompiledBundles(
    deps({
      fetchFn: (async () =>
        new Response(null, { status: 204 })) as typeof fetch,
    }),
  );
  expect(bundles.get("Library/Std/A#aa")).toBeDefined();
  expect(bundles.get("Library/Mine#bb")).toBeUndefined();
  expect(error).not.toHaveBeenCalled();
});

test("online load keeps the manifest and bundle for offline use once asked", async () => {
  const offline = {
    readManifest: vi.fn(async () => undefined),
    replace: vi.fn(async () => {}),
  };
  const bundles = await loadCompiledBundles(deps({ offline }));
  // Not on the load path
  expect(offline.replace).not.toHaveBeenCalled();
  await bundles.keepOffline!();
  await bundles.keepOffline!();
  expect(offline.replace).toHaveBeenCalledTimes(1);
  expect(offline.replace).toHaveBeenCalledWith(manifest, [spaceUrl]);
});

test("offline uses cached manifest", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const offline = {
    readManifest: async () => manifest,
    replace: vi.fn(async () => {}),
  };
  const bundles = await loadCompiledBundles(
    deps({
      fetchFn: (async () => {
        throw new TypeError("Failed to fetch");
      }) as typeof fetch,
      offline,
    }),
  );
  expect(bundles.get("Library/Mine#bb")).toBeDefined();
  expect(bundles.get("Library/Std/A#aa")).toBeDefined();
  await bundles.keepOffline!();
  expect(offline.replace).not.toHaveBeenCalled();
});

describe("space lazy blocks", () => {
  const lazyId = "Library/Mine Page#dd";
  const chunkUrl = ".lua-bundle/C1/chunk/0123456789abcdef0123456789abcdef.js";
  const otherUrl = ".lua-bundle/C1/chunk/fedcba9876543210fedcba9876543210.js";
  const defines = '{"names":[],"namespaces":[]}';
  const lazyEntry = entry("space lazy");

  test("imports a space chunk on first use and keeps every listed chunk offline", async () => {
    const importFn = vi.fn(async (url: string) => {
      if (url === spaceUrl) {
        return {
          codegen: "C1",
          chunks: spaceChunks,
          lazy: {
            [lazyId]: { defines, url: chunkUrl },
            "Library/Other#ee": { defines, url: otherUrl },
          },
        };
      }
      if (url === chunkUrl) {
        return { codegen: "C1", id: lazyId, entry: lazyEntry };
      }
      return deps().importFn(url);
    });
    const offline = {
      readManifest: async () => undefined,
      replace: vi.fn(async () => {}),
    };
    const bundles = await loadCompiledBundles(deps({ importFn, offline }));
    expect(bundles.lazyInfo(lazyId)).toEqual({ defines, url: chunkUrl });
    expect(importFn).not.toHaveBeenCalledWith(chunkUrl);
    expect(await bundles.loadLazy(lazyId)).toBe(lazyEntry);
    expect(importFn).toHaveBeenCalledWith(chunkUrl);
    await bundles.keepOffline!();
    expect(offline.replace).toHaveBeenCalledWith(manifest, [
      spaceUrl,
      chunkUrl,
      otherUrl,
    ]);
  });
});

/** In-memory Cache Storage: one cache per name, keyed by URL. */
function fakeCaches(fetched: string[]) {
  const stores = new Map<string, Map<string, Response>>();
  const open = async (name: string) => {
    let store = stores.get(name);
    if (!store) stores.set(name, (store = new Map()));
    const s = store;
    const key = (r: RequestInfo | URL) =>
      typeof r === "string" ? r : r instanceof URL ? r.href : r.url;
    return {
      keys: async () => [...s.keys()].map((url) => new Request(url)),
      match: async (r: RequestInfo | URL) => s.get(key(r))?.clone(),
      put: async (r: RequestInfo | URL, response: Response) => {
        s.set(key(r), response);
      },
      add: async (r: RequestInfo | URL) => {
        fetched.push(key(r));
        s.set(key(r), new Response(key(r)));
      },
      delete: async (r: RequestInfo | URL) => s.delete(key(r)),
    };
  };
  return { stores, caches: { open } };
}

test("replace keeps exactly the given URLs and the manifest", async () => {
  const fetched: string[] = [];
  const { stores, caches } = fakeCaches(fetched);
  vi.stubGlobal("caches", caches);
  try {
    const base = "http://localhost/";
    const offline = cacheStorageBundleOffline(base)!;
    const bundle = ".lua-bundle/C1/B1.js";
    const bundle2 = ".lua-bundle/C1/B2.js";
    const c1 = ".lua-bundle/C1/chunk/Library%2FA%2311.js";
    const c2 = ".lua-bundle/C1/chunk/Library%2FB%2322.js";
    await offline.replace(manifest, [bundle, c1, c2]);
    const [store] = stores.values();
    const urls = () => [...store.keys()].sort();
    const full = (u: string) => new URL(u, base).href;
    const manifestUrl = full(".lua-bundle?cached");
    expect(urls()).toEqual(
      [bundle, c1, c2, ".lua-bundle?cached"].map(full).sort(),
    );
    expect(fetched).toEqual([bundle, c1, c2].map(full));
    fetched.length = 0;
    await offline.replace(manifest, [bundle2, c2]);
    expect(urls()).toEqual([bundle2, c2].map(full).concat(manifestUrl).sort());
    // Only what was missing is fetched
    expect(fetched).toEqual([full(bundle2)]);
    expect(await offline.readManifest()).toBe(manifest);
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("Std lazy blocks", () => {
  const lazyId = "Library/Std/W#cc";
  const chunkUrl = ".client/lua-chunk-0123456789abcdef.js";
  const defines = '{"names":[],"namespaces":[]}';
  const lazyEntry = entry("lazy");
  const withLazy = (chunk: () => Promise<unknown>) =>
    deps({
      importFn: async (url) => {
        if (url === ".client/lua-std-X.js") {
          return {
            codegen: "C1",
            chunks: stdChunks,
            lazy: { [lazyId]: { defines, url: chunkUrl } },
          };
        }
        if (url === chunkUrl) return (await chunk()) as any;
        return deps().importFn(url);
      },
    });

  test("lists them and imports their chunk on first use", async () => {
    const bundles = await loadCompiledBundles(
      withLazy(async () => ({ codegen: "C1", id: lazyId, entry: lazyEntry })),
    );
    expect(bundles.lazyInfo(lazyId)).toEqual({ defines, url: chunkUrl });
    expect(bundles.lazyInfo("Library/Std/A#aa")).toBeUndefined();
    expect(bundles.lazyInfo("toString")).toBeUndefined();
    expect(await bundles.loadLazy(lazyId)).toBe(lazyEntry);
    expect(await bundles.loadLazy("Library/Std/A#aa")).toBeUndefined();
    // Not an eager chunk
    expect(bundles.get(lazyId)).toBeUndefined();
  });

  test("a chunk that fails to import, or is foreign, loads nothing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const chunk of [
      async () => {
        throw new Error("offline");
      },
      async () => ({ codegen: "OTHER", id: lazyId, entry: lazyEntry }),
      async () => ({ codegen: "C1", id: "Library/Std/X#dd", entry: lazyEntry }),
      async () => ({ codegen: "C1", id: lazyId }),
    ]) {
      const bundles = await loadCompiledBundles(withLazy(chunk));
      await expect(bundles.loadLazy(lazyId)).resolves.toBeUndefined();
    }
    // Warnings: the block compiles from source instead
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(4);
  });

  test("a foreign Std bundle lists no lazy blocks", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bundles = await loadCompiledBundles(
      deps({
        importFn: async () => ({
          codegen: "OTHER",
          chunks: {},
          lazy: { [lazyId]: { defines, url: chunkUrl } },
        }),
      }),
    );
    expect(bundles.lazyInfo(lazyId)).toBeUndefined();
  });

  test("malformed lazy entries, or a malformed lazy table, are dropped", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const withTable = (lazy: unknown) =>
      loadCompiledBundles(
        deps({
          importFn: async (url) =>
            url === ".client/lua-std-X.js"
              ? { codegen: "C1", chunks: stdChunks, lazy }
              : deps().importFn(url),
        }),
      );
    const bundles = await withTable({
      [lazyId]: { defines, url: chunkUrl },
      "Library/Std/NoUrl#ee": { defines },
      "Library/Std/Null#ff": null,
    });
    expect(bundles.lazyInfo(lazyId)).toEqual({ defines, url: chunkUrl });
    expect(bundles.lazyInfo("Library/Std/NoUrl#ee")).toBeUndefined();
    expect(bundles.lazyInfo("Library/Std/Null#ff")).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
    const odd = await withTable("not a table");
    expect(odd.lazyInfo(lazyId)).toBeUndefined();
    expect(odd.get("Library/Std/A#aa")).toBeDefined();
    expect(warn).toHaveBeenCalledTimes(3);
  });
});

test("offline without cache yields empty bundles", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const bundles = await loadCompiledBundles(
    deps({
      fetchFn: (async () => {
        throw new TypeError("Failed to fetch");
      }) as typeof fetch,
      importFn: async () => {
        throw new TypeError("Failed to fetch module");
      },
      offline: {
        readManifest: async () => undefined,
        replace: async () => {},
      },
    }),
  );
  expect(bundles.get("Library/Mine#bb")).toBeUndefined();
  expect(bundles.get("Library/Std/A#aa")).toBeUndefined();
});

test("uploadEntries posts codegen and entries", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return json({
      accepted: ["P#1"],
      refused: [{ id: "P#2", reason: "bad" }],
    });
  }) as unknown as typeof fetch;
  const entries = [
    { page: "P", code: "a", source: "function (rt, ref) {}" },
    { page: "P", code: "b", source: "function (rt, ref) {}" },
  ];
  const result = await uploadEntries(fetchFn, "C1", entries);
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe(".lua-bundle/entries");
  expect(calls[0].init.method).toBe("POST");
  expect(JSON.parse(calls[0].init.body as string)).toEqual({
    codegen: "C1",
    entries,
  });
  expect(result).toEqual({
    accepted: ["P#1"],
    refused: [{ id: "P#2", reason: "bad" }],
  });
});

test("uploadEntries splits large uploads into batches", async () => {
  const batches: number[] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const body = init.body as string;
    expect(body.length).toBeLessThan(8 * 1024 * 1024);
    const { entries } = JSON.parse(body);
    batches.push(entries.length);
    return json({ accepted: entries.map((e: any) => e.code), refused: [] });
  }) as unknown as typeof fetch;
  const big = "x".repeat(1024 * 1024);
  const entries = Array.from({ length: 10 }, (_, i) => ({
    page: "P",
    code: String(i),
    source: big,
  }));
  const result = await uploadEntries(fetchFn, "C1", entries);
  expect(batches.length).toBeGreaterThan(1);
  expect(batches.reduce((a, b) => a + b)).toBe(10);
  expect(result.accepted).toHaveLength(10);
});

test("a manifest that isn't an object means no space bundle", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (const body of ["null", "42", '"x"']) {
    const bundles = await loadCompiledBundles(
      deps({ fetchFn: (async () => new Response(body)) as typeof fetch }),
    );
    expect(bundles.get("Library/Std/A#aa"), body).toBeDefined();
    expect(bundles.get("Library/Mine#bb"), body).toBeUndefined();
  }
});

test("the manifest wait is short when a cached copy exists", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  const offline = (cached: string | undefined) => ({
    readManifest: async () => cached,
    replace: async () => {},
  });
  await loadCompiledBundles(deps({ offline: offline(manifest) }));
  expect(timeout).toHaveBeenLastCalledWith(3000);
  await loadCompiledBundles(deps({ offline: offline(undefined) }));
  expect(timeout).toHaveBeenLastCalledWith(10000);
  await loadCompiledBundles(deps({ offline: undefined }));
  expect(timeout).toHaveBeenLastCalledWith(10000);
});

describe("clientCompiledBundles", () => {
  const entries = [
    { page: "Library/Mine", code: "a", source: "s" },
    { page: "Library/Team/X", code: "b", source: "s" },
  ];
  let fetchCalls: { url: string; body: any }[];

  async function setup(sourceMaps = false) {
    vi.resetModules();
    vi.stubGlobal("__SB_LUA_CODEGEN_HASH__", "C1");
    vi.stubGlobal("document", { baseURI: "http://localhost/" });
    fetchCalls = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const body = init?.body && JSON.parse(init.body as string);
      fetchCalls.push({ url, body });
      return json({
        accepted: body?.entries?.map((e: any) => e.page) ?? [],
        refused: [],
      });
    });
    const compile = await import("./space_lua/compiler/compile.ts");
    compile.setLuaSourceMaps(sourceMaps);
    return (await import("./compiled_bundles.ts")).clientCompiledBundles;
  }

  const known = async () => true;

  afterEach(async () => {
    (await import("./space_lua/compiler/compile.ts")).setLuaSourceMaps(false);
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  test("loads and uploads where the space may be cached", async () => {
    const clientCompiledBundles = await setup();
    const compiled = clientCompiledBundles({}, false, () => true, known);
    expect(compiled.bundles).toBeDefined();
    await compiled.upload!(entries);
    expect(fetchCalls.map((c) => c.url)).toEqual([".lua-bundle/entries"]);
    expect(fetchCalls[0].body.entries).toEqual(entries);
  });

  test("neither loads nor uploads when the space may not be cached", async () => {
    const clientCompiledBundles = await setup();
    for (const [config, optedIn] of [
      [{ ephemeralStorage: true }, false],
      [{ enableClientEncryption: true }, true],
    ] as const) {
      const compiled = clientCompiledBundles(
        config,
        optedIn,
        () => true,
        known,
      );
      expect(compiled.bundles).toBeUndefined();
      expect(compiled.upload).toBeUndefined();
    }
  });

  test("neither loads nor uploads with Lua source maps", async () => {
    const clientCompiledBundles = await setup(true);
    const compiled = clientCompiledBundles({}, false, () => true, known);
    expect(compiled.bundles).toBeUndefined();
    expect(compiled.upload).toBeUndefined();
  });

  test("uploads nothing for a read-only space", async () => {
    const clientCompiledBundles = await setup();
    const compiled = clientCompiledBundles({}, false, () => false, known);
    expect(await compiled.upload!(entries)).toBeUndefined();
    expect(fetchCalls).toEqual([]);
  });

  test("skips pages in read-only folders", async () => {
    const clientCompiledBundles = await setup();
    const asked: string[] = [];
    const compiled = clientCompiledBundles(
      {},
      false,
      (path) => {
        asked.push(path);
        return !path.startsWith("Library/Team/");
      },
      known,
    );
    await compiled.upload!(entries);
    expect(asked).toEqual(["Library/Mine.md", "Library/Team/X.md"]);
    expect(fetchCalls[0].body.entries).toEqual([entries[0]]);
  });

  test("filters only once the read-only folders are known", async () => {
    const clientCompiledBundles = await setup();
    let folders: string[] = [];
    let listed!: (known: boolean) => void;
    const listing = new Promise<boolean>((resolve) => {
      listed = resolve;
    });
    const compiled = clientCompiledBundles(
      {},
      false,
      (path) => !folders.some((f) => path.startsWith(`${f}/`)),
      () => listing,
    );
    const uploading = compiled.upload!(entries);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchCalls).toEqual([]);
    // The listing brings the folder rule in
    folders = ["Library/Team"];
    listed(true);
    await uploading;
    expect(fetchCalls[0].body.entries).toEqual([entries[0]]);
  });

  test("uploads nothing when the read-only folders stay unknown", async () => {
    const clientCompiledBundles = await setup();
    const compiled = clientCompiledBundles(
      {},
      false,
      () => true,
      async () => false,
    );
    expect(await compiled.upload!(entries)).toBeUndefined();
    expect(fetchCalls).toEqual([]);
  });
});

test.each([false, true])(
  "offline replacement preserves a complete generation on failure or clears it when empty (%s)",
  async (empty) => {
    const { stores, caches } = fakeCaches([]);
    vi.stubGlobal("caches", caches);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const base = "http://localhost/";
      const offline = cacheStorageBundleOffline(base)!;
      await (await loadCompiledBundles(deps({ offline }))).keepOffline();
      const [store] = stores.values();
      const open = caches.open;
      caches.open = async (name) => ({
        ...(await open(name)),
        add: async () => {
          throw new Error("quota");
        },
      });
      const next = await loadCompiledBundles(
        deps({
          offline,
          fetchFn: async () =>
            json({ codegen: "C1", space: empty ? null : "other.js" }),
          importFn: async () => ({ codegen: "C1", chunks: {} }),
        }),
      );
      await next.keepOffline();
      expect(store.has(new URL(spaceUrl, base).href)).toBe(!empty);
      expect(JSON.parse((await offline.readManifest())!).space).toBe(
        empty ? null : spaceUrl,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
