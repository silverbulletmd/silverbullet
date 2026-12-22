import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { collectTooling, type ToolingFile } from "./tooling.ts";
import { bootToolingCache, deleteSpaceCaches } from "./tooling_cache.ts";
import {
  type CachedTooling,
  fetchTooling,
  resolveBootTooling,
  type Tooling,
  type ToolingCache,
} from "./tooling_fetch.ts";

const fixture: ToolingFile[] = JSON.parse(
  readFileSync(join(__dirname, "../testdata/tooling/expected.json"), "utf8"),
);

test("fetchTooling collects the payload's blocks in collectTooling order", async () => {
  const files: ToolingFile[] = [
    ...fixture,
    {
      path: "Library/Z.md",
      lastModified: 0,
      text: "```space-lua\n-- priority: 5\nz = 1\n```\n",
    },
  ];
  const requested: string[] = [];
  const fetchFn = (async (url: string) => {
    requested.push(url);
    return new Response(JSON.stringify(files));
  }) as typeof fetch;

  const tooling = await fetchTooling(fetchFn);

  expect(requested).toEqual([".tooling"]);
  expect(tooling.scripts.map((s) => s.ref)).toEqual([
    "Library/Z@0",
    "Library/Config@0",
  ]);
  expect(tooling).toEqual(collectTooling(files));
});

test("fetchTooling reuses pre-parsed cached tooling on 304 Not Modified", async () => {
  const cached: CachedTooling = {
    v: 2,
    etag: '"abc123"',
    tooling: { ...collectTooling(fixture), etag: '"abc123"' },
  };
  let seenHeaders: HeadersInit | undefined;
  let seenCache: RequestCache | undefined;
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    seenHeaders = init?.headers;
    seenCache = init?.cache;
    return new Response(null, { status: 304, headers: { etag: '"abc123"' } });
  }) as typeof fetch;

  const tooling = await fetchTooling(fetchFn, { cached });
  expect(seenHeaders).toEqual({ "If-None-Match": '"abc123"' });
  expect(seenCache).toBe("no-store");
  expect(tooling).toEqual(cached.tooling);
});

test("fetchTooling rejects a failed response", async () => {
  const fetchFn = (async () =>
    new Response("nope", { status: 503 })) as unknown as typeof fetch;
  await expect(fetchTooling(fetchFn)).rejects.toThrow("503");
});

test("a stalled fetch gives up", async () => {
  // Accepts the request, then never answers until aborted
  const fetchFn = ((_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(init.signal!.reason),
      );
    })) as typeof fetch;

  await expect(fetchTooling(fetchFn, 20)).rejects.toThrow();
});

const fetched = (files: ToolingFile[], etag?: string): Tooling => ({
  ...collectTooling(files),
  ...(etag ? { etag } : {}),
});
const failed = new TypeError("Failed to fetch");

test("a failed fetch at boot with no cached copy boots without tooling", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await resolveBootTooling(failed, undefined)).toBeUndefined();
  expect(error).toHaveBeenCalledOnce();
  error.mockRestore();
});

function memoryCache(entry?: CachedTooling) {
  const cache = {
    entry,
    writes: 0,
    read: async () => cache.entry,
    write: async (next: CachedTooling) => {
      cache.writes++;
      cache.entry = next;
    },
  };
  return cache satisfies ToolingCache;
}

test("a failed fetch at boot falls back to the cached payload", async () => {
  const cached: CachedTooling = {
    v: 2,
    etag: '"e1"',
    tooling: fetched(fixture, '"e1"'),
  };
  const cache = memoryCache(cached);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

  expect(await resolveBootTooling(failed, cache)).toEqual(cached.tooling);
  warn.mockRestore();
});

test("a good fetch at boot replaces the cached payload and skips write when ETag is unchanged", async () => {
  const cache = memoryCache();

  const first = fetched(fixture, '"e1"');
  expect(await resolveBootTooling(first, cache)).toEqual(first);
  expect(cache.writes).toBe(1);
  expect(cache.entry?.tooling).toEqual(first);

  // Matching ETag skips redundant cache write
  expect(await resolveBootTooling(first, cache, cache.entry)).toEqual(first);
  expect(cache.writes).toBe(1);
});

/** Cache Storage that records which caches boot opens. */
function stubCaches(names: string[] = []) {
  const opened: string[] = [];
  const store = new Map(names.map((n) => [n, new Map<string, Response>()]));
  vi.stubGlobal("caches", {
    keys: async () => [...store.keys()],
    delete: async (name: string) => store.delete(name),
    open: async (name: string) => {
      opened.push(name);
      const entries = store.get(name) ?? new Map<string, Response>();
      store.set(name, entries);
      return {
        match: async (key: string) => entries.get(key)?.clone(),
        put: async (key: string, response: Response) => {
          entries.set(key, response);
        },
      };
    },
  });
  return { opened, names: () => [...store.keys()] };
}

test("a shared-computer session neither writes nor reads the cache", async () => {
  const { opened } = stubCaches(["silverbullet.https://s/.tooling"]);
  try {
    const cache = bootToolingCache(
      { enableClientEncryption: false, ephemeralStorage: true },
      "https://s/",
      false,
    );
    await resolveBootTooling(fetched(fixture), cache);
    await new Promise((r) => setTimeout(r, 0));
    expect(opened).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("with client encryption, boot neither writes nor reads the cache", async () => {
  const { opened } = stubCaches(["silverbullet.https://s/.tooling"]);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const cache = bootToolingCache(
      { enableClientEncryption: true },
      "https://s/",
      true,
    );

    expect(await resolveBootTooling(fetched(fixture), cache)).toEqual(
      fetched(fixture),
    );
    expect(await resolveBootTooling(failed, cache)).toBeUndefined();
    await new Promise((r) => setTimeout(r, 0));
    expect(opened).toEqual([]);

    // A server merely offering encryption, which this device didn't turn on,
    // still keeps the copy an offline boot needs
    await resolveBootTooling(
      fetched(fixture),
      bootToolingCache({ enableClientEncryption: true }, "https://s/", false),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(opened).toEqual(["silverbullet.https://s/.tooling"]);
  } finally {
    error.mockRestore();
    vi.unstubAllGlobals();
  }
});

test("deleteSpaceCaches removes only per-space caches", async () => {
  const { names } = stubCaches([
    "silverbullet.https://a/.tooling",
    "silverbullet.https://a/.lua-bundles",
    "silverbullet.https://a/.lua-modules",
    "silverbullet.https://b/.tooling",
    "sb-precache-1",
  ]);
  try {
    await deleteSpaceCaches();
    expect(names()).toEqual(["sb-precache-1"]);
  } finally {
    vi.unstubAllGlobals();
  }
});
