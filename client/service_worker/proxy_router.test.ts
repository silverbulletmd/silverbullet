import { notFoundError } from "@silverbulletmd/silverbullet/constants";
import { expect, test, vi } from "vitest";
import { MemoryKvPrimitives } from "../data/memory_kv_primitives.ts";
import { DataStoreSpacePrimitives } from "../spaces/datastore_space_primitives.ts";
import { HttpSpacePrimitives } from "../spaces/http_space_primitives.ts";
import {
  belongsToAnotherSpace,
  belongsToSiblingSpace,
  isEventStreamRequest,
  isInitialSyncLocalReadCandidate,
  ProxyRouter,
  scopedSiblingPrefixes,
} from "./proxy_router.ts";

function routerWithFile(
  contentType: string,
  data: Uint8Array = new Uint8Array([1, 2, 3]),
): ProxyRouter {
  const router = new ProxyRouter("", "http://localhost/", {});
  router.localSpacePrimitives = {
    readFile: async () => ({
      meta: {
        name: "note.html",
        contentType,
        size: data.byteLength,
        created: 0,
        lastModified: 0,
        perm: "rw",
      },
      data,
    }),
  } as any;
  router.syncEngine = {} as any;
  return router;
}

test("reset releases storage and sync references without deleting local files", async () => {
  const router = routerWithFile(
    "text/plain",
    new TextEncoder().encode("Saved draft"),
  );
  const storage = router.localSpacePrimitives!;
  let stopped = false;
  router.syncEngine = {
    stop() {
      stopped = true;
    },
  } as any;
  router.reset();
  expect(stopped).toBe(true);
  expect(router.localSpacePrimitives).toBeUndefined();
  expect(router.syncEngine).toBeUndefined();
  expect(
    new TextDecoder().decode((await storage.readFile("Draft.md")).data),
  ).toBe("Saved draft");
});

test("a page attaching to a running worker updates the sync config and syncs the whole space", () => {
  // The worker kept running while its pages were away (another space was
  // open), so the server may have moved on: waiting for the next timed cycle
  // would leave the returning page stale for up to a minute.
  const router = new ProxyRouter("", "http://localhost/", {});
  const calls: string[] = [];
  router.syncEngine = {
    setSyncConfig(config: { syncDocuments: boolean }) {
      calls.push(`config:${config.syncDocuments}`);
    },
    requestSpaceSync() {
      calls.push("spaceSync");
    },
  } as any;
  router.pageAttached({ syncDocuments: true, syncIgnore: "" });
  expect(calls).toEqual(["config:true", "spaceSync"]);
});

test.each([
  "/notes/.client/auth.js",
  "/notes/.client/client.js",
  "/notes/.auth",
  "/notes/.fs/index.md",
  "/notes/.events",
  "/notes/.config",
  "/deeply/nested/prefix/.client/app.css",
])("%s belongs to another space", (path) => {
  expect(belongsToAnotherSpace(path)).toBe(true);
});

test.each([
  // Our own surfaces sit directly under our base.
  "/.client/client.js",
  "/.auth",
  "/.fs/index.md",
  "/.events",
  "/.config",
  // Ordinary pages, including ones that merely look like a prefix.
  "/",
  "/index",
  "/some/page",
  "/notes/subpage",
  // A page whose name starts with a dot but is not a known surface.
  "/notes/.hidden",
  // A dotted segment at the root that is not a server surface either.
  "/.something-else",
])("%s is ours to handle", (path) => {
  expect(belongsToAnotherSpace(path)).toBe(false);
});

test("a page named like a surface, one level down, is still another space", () => {
  // `/x/.fs` is unambiguous: no space serves a page called ".fs".
  expect(belongsToAnotherSpace("/x/.fs")).toBe(true);
});

// Bare sibling roots do not match space surfaces; BootConfig.spacePrefixes
// must keep offline navigation from serving the wrong space's shell.

test("the root worker treats every other prefix space as a sibling", () => {
  expect(scopedSiblingPrefixes("", ["/private", "/work"])).toEqual([
    "/private",
    "/work",
  ]);
});

test("a prefix-bound worker only scopes prefixes nested under its own base", () => {
  // Its own prefix is not a sibling, and prefixes outside its scope are
  // unreachable through it. A nested space is kept, space-relative.
  expect(
    scopedSiblingPrefixes("/work", ["/private", "/work", "/work/sub"]),
  ).toEqual(["/sub"]);
});

test.each(["/private", "/private/", "/private/some/page"])(
  "%s belongs to a sibling space",
  (path) => {
    expect(belongsToSiblingSpace(path, ["/private"])).toBe(true);
  },
);

test.each([
  // Boundary: a page merely sharing the prefix's characters.
  "/privateer",
  "/",
  "/index",
  "/some/page",
])("%s is not a sibling space path", (path) => {
  expect(belongsToSiblingSpace(path, ["/private"])).toBe(false);
});

test("no known prefixes means nothing is a sibling", () => {
  expect(belongsToSiblingSpace("/private/", [])).toBe(false);
});

const syncModeHeaders = new Headers({ "X-Sync-Mode": "true" });

test.each([
  "/.fs/index.md",
  "/.fs/Library/Std/Config.md",
  "/.fs/attachment.png",
])("initial sync: programmatic GET of %s may be served locally", (path) => {
  expect(isInitialSyncLocalReadCandidate("GET", path, syncModeHeaders)).toBe(
    true,
  );
});

test("initial sync: the file listing is never served locally", () => {
  expect(isInitialSyncLocalReadCandidate("GET", "/.fs", syncModeHeaders)).toBe(
    false,
  );
  expect(isInitialSyncLocalReadCandidate("GET", "/.fs/", syncModeHeaders)).toBe(
    false,
  );
});

test("initial sync: writes and deletes are never served locally", () => {
  expect(
    isInitialSyncLocalReadCandidate("PUT", "/.fs/index.md", syncModeHeaders),
  ).toBe(false);
  expect(
    isInitialSyncLocalReadCandidate("DELETE", "/.fs/index.md", syncModeHeaders),
  ).toBe(false);
});

test("initial sync: markdown navigations (no X-Sync-Mode) keep proxy-first behavior", () => {
  expect(
    isInitialSyncLocalReadCandidate("GET", "/.fs/index.md", new Headers()),
  ).toBe(false);
});

// Plug worker scripts and attachments are fetched by the browser itself
// (worker boot, <img>), which sets no X-Sync-Mode header. Those must be
// local-read candidates too: on a slow link, proxying an already-synced
// .plug.js can push the worker boot past its 5s creation timeout — plugs sync
// first precisely so their files are available early.
test.each(["/.fs/Library/Std/Plugs/index.plug.js", "/.fs/photo.png"])(
  "initial sync: non-markdown GET of %s may be served locally without the header",
  (path) => {
    expect(isInitialSyncLocalReadCandidate("GET", path, new Headers())).toBe(
      true,
    );
  },
);

test("initial sync: non-fs paths are not local-read candidates", () => {
  expect(
    isInitialSyncLocalReadCandidate("GET", "/index", syncModeHeaders),
  ).toBe(false);
  expect(
    isInitialSyncLocalReadCandidate("GET", "/.config", syncModeHeaders),
  ).toBe(false);
});

test("serves html from cache inline", async () => {
  const router = routerWithFile("text/html");
  const resp = await router.handleGet(
    "note.html",
    new Request("http://localhost/.fs/note.html"),
  );
  expect(resp.headers.get("Content-Disposition")).toBeNull();
  expect(resp.headers.get("X-Content-Type-Options")).toBeNull();
});

test("serves images inline (no download header)", async () => {
  const router = routerWithFile("image/png");
  const resp = await router.handleGet(
    "photo.png",
    new Request("http://localhost/.fs/photo.png"),
  );
  expect(resp.headers.get("Content-Disposition")).toBeNull();
  expect(resp.headers.get("X-Content-Type-Options")).toBeNull();
});

async function onFetchLocalRead(
  router: ProxyRouter,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const originalCaches = (globalThis as any).caches;
  (globalThis as any).caches = { match: async () => undefined };
  try {
    let responsePromise: Promise<Response> | undefined;
    const event = {
      request: new Request(`http://localhost/.fs/${path}`, init),
      respondWith: (p: Promise<Response>) => {
        responsePromise = p;
      },
    };
    router.onFetch(event);
    return await responsePromise!;
  } finally {
    (globalThis as any).caches = originalCaches;
  }
}

test("onFetch initial-sync fast path serves html inline", async () => {
  const router = routerWithFile("text/html");
  const resp = await onFetchLocalRead(router, "evil.html");
  expect(resp.headers.get("Content-Disposition")).toBeNull();
  expect(resp.headers.get("X-Content-Type-Options")).toBeNull();
});

test("onFetch initial-sync fast path serves images inline (no download header)", async () => {
  const router = routerWithFile("image/png");
  const resp = await onFetchLocalRead(router, "photo.png");
  expect(resp.headers.get("Content-Disposition")).toBeNull();
  expect(resp.headers.get("X-Content-Type-Options")).toBeNull();
});

test("event streams are left to the browser instead of proxied", () => {
  const router = routerWithFile("text/markdown");
  const respondWith = vi.fn();
  router.onFetch({
    request: new Request("http://localhost/.events", {
      headers: { Accept: "text/event-stream" },
    }),
    respondWith,
  });
  expect(respondWith).not.toHaveBeenCalled();
});

test("only event-stream requests are recognized as event streams", () => {
  expect(
    isEventStreamRequest(
      new Request("http://localhost/.events", {
        headers: { Accept: "text/event-stream" },
      }),
    ),
  ).toBe(true);
  expect(isEventStreamRequest(new Request("http://localhost/.events"))).toBe(
    false,
  );
  expect(
    isEventStreamRequest(
      new Request("http://localhost/.fs/note.md", {
        headers: { Accept: "application/octet-stream" },
      }),
    ),
  ).toBe(false);
});

test("handleGet serves a local byte range", async () => {
  const router = routerWithFile(
    "video/mp4",
    new TextEncoder().encode("0123456789"),
  );
  const response = await router.handleGet(
    "clip.bin",
    new Request("http://localhost/.fs/clip.bin", {
      headers: { Range: "bytes=2-5" },
    }),
  );

  expect(response.status).toBe(206);
  expect(response.headers.get("Content-Range")).toBe("bytes 2-5/10");
  expect(await response.text()).toBe("2345");
});

test("the initial-sync local fast path serves a byte range", async () => {
  const router = routerWithFile(
    "video/mp4",
    new TextEncoder().encode("0123456789"),
  );
  const response = await onFetchLocalRead(router, "clip.bin", {
    headers: { Range: "bytes=2-5" },
  });

  expect(response.status).toBe(206);
  expect(response.headers.get("Content-Range")).toBe("bytes 2-5/10");
  expect(await response.text()).toBe("2345");
});

test("the initial-sync local fast path serves HEAD without a network request", async () => {
  const router = routerWithFile(
    "video/mp4",
    new TextEncoder().encode("0123456789"),
  );
  const originalFetch = globalThis.fetch;
  const fetchMock = vi.fn(
    async (_request: RequestInfo | URL) => new Response(null, { status: 502 }),
  );
  vi.stubGlobal("fetch", fetchMock);
  try {
    const response = await onFetchLocalRead(router, "clip.bin", {
      method: "HEAD",
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Length")).toBe("10");
    expect(response.headers.get("X-Content-Length")).toBe("10");
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
    expect((await response.arrayBuffer()).byteLength).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    vi.stubGlobal("fetch", originalFetch);
  }
});

test("HEAD is served from local storage without a body", async () => {
  const router = routerWithFile(
    "video/mp4",
    new TextEncoder().encode("0123456789"),
  );
  const originalFetch = globalThis.fetch;
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  try {
    const response = await router.handleRequest(
      "/.fs/clip.bin",
      new Request("http://localhost/.fs/clip.bin", { method: "HEAD" }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Length")).toBe("10");
    expect((await response.arrayBuffer()).byteLength).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    vi.stubGlobal("fetch", originalFetch);
  }
});

test("a missing local file proxies the original range request untouched", async () => {
  const router = routerWithFile("video/mp4");
  router.localSpacePrimitives = {
    readFile: async () => {
      throw new Error(notFoundError.message);
    },
  } as any;
  const request = new Request("http://localhost/.fs/remote.mp4", {
    headers: {
      Range: "bytes=4-7",
      "If-Range": "Wed, 21 Oct 2015 07:28:00 GMT",
    },
  });
  const upstream = new Response("4567", {
    status: 206,
    headers: { "Content-Range": "bytes 4-7/10" },
  });
  const originalFetch = globalThis.fetch;
  const fetchMock = vi.fn(async (_request: RequestInfo | URL) => upstream);
  vi.stubGlobal("fetch", fetchMock);
  try {
    const response = await router.handleGet("remote.mp4", request);

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]![0]).toBe(request);
    const proxiedRequest = fetchMock.mock.calls[0]![0] as Request;
    expect(proxiedRequest.headers.get("Range")).toBe("bytes=4-7");
    expect(proxiedRequest.headers.get("If-Range")).toBe(
      "Wed, 21 Oct 2015 07:28:00 GMT",
    );
    expect(response).toBe(upstream);
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe("bytes 4-7/10");
    expect(await response.text()).toBe("4567");
  } finally {
    vi.stubGlobal("fetch", originalFetch);
  }
});

test("a local cheap metadata probe reads metadata without reading the body", async () => {
  const router = routerWithFile("video/mp4");
  const getFileMeta = vi.fn(async () => ({
    name: "clip.mp4",
    contentType: "video/mp4",
    size: 10,
    created: 0,
    lastModified: 0,
    perm: "rw",
  }));
  const readFile = vi.fn(async () => {
    throw new Error("body must not be read");
  });
  router.localSpacePrimitives = { getFileMeta, readFile } as any;
  const response = await router.handleGet(
    "clip.mp4",
    new Request("http://localhost/.fs/clip.mp4", {
      headers: { "X-Get-Meta": "cheap" },
    }),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("X-Content-Length")).toBe("10");
  expect(getFileMeta).toHaveBeenCalledOnce();
  expect(readFile).not.toHaveBeenCalled();
});

test("a missing local cheap metadata probe is proxied with its mode intact", async () => {
  const router = routerWithFile("video/mp4");
  router.localSpacePrimitives = {
    getFileMeta: async () => {
      throw new Error(notFoundError.message);
    },
  } as any;
  const request = new Request("http://localhost/.fs/remote.mp4", {
    headers: { "X-Get-Meta": "cheap", "X-Observing": "true" },
  });
  const upstream = new Response(null, { status: 200 });
  const originalFetch = globalThis.fetch;
  const fetchMock = vi.fn(async (_request: RequestInfo | URL) => upstream);
  vi.stubGlobal("fetch", fetchMock);
  try {
    expect(await router.handleGet("remote.mp4", request)).toBe(upstream);
    expect(fetchMock).toHaveBeenCalledWith(request);
    const proxied = fetchMock.mock.calls[0][0] as Request;
    expect(proxied.headers.get("X-Get-Meta")).toBe("cheap");
    expect(proxied.headers.get("X-Observing")).toBe("true");
  } finally {
    vi.stubGlobal("fetch", originalFetch);
  }
});

async function onFetchTooling(router: ProxyRouter): Promise<Response> {
  const originalCaches = (globalThis as any).caches;
  (globalThis as any).caches = { match: async () => undefined };
  try {
    let responsePromise: Promise<Response> | undefined;
    router.onFetch({
      request: new Request("http://localhost/.tooling"),
      respondWith: (p: Promise<Response>) => {
        responsePromise = p;
      },
    });
    return await responsePromise!;
  } finally {
    (globalThis as any).caches = originalCaches;
  }
}

function routerWithLibraryPage(): ProxyRouter {
  const router = new ProxyRouter("", "http://localhost/", {});
  router.localSpacePrimitives = {
    fetchFileList: async () => [
      { name: "Library/Config.md", lastModified: 5 },
      { name: "Notes.md", lastModified: 6 },
    ],
    readFile: async (name: string) => ({
      meta: {},
      data: new TextEncoder().encode(`text of ${name}`),
    }),
  } as any;
  router.syncEngine = {} as any;
  return router;
}

test("/.tooling is answered locally once full sync is confirmed", async () => {
  const router = routerWithLibraryPage();
  (router as any).fullSyncConfirmed = true;
  const fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
  try {
    const resp = await onFetchTooling(router);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await resp.json()).toEqual([
      {
        path: "Library/Config.md",
        lastModified: 5,
        text: "text of Library/Config.md",
      },
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("/.tooling is answered locally when the server is unreachable", async () => {
  const router = routerWithLibraryPage();
  const fetchSpy = vi.fn().mockRejectedValue(new Error("Offline"));
  vi.stubGlobal("fetch", fetchSpy);
  try {
    const resp = await onFetchTooling(router);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect((await resp.json()).map((f: any) => f.path)).toEqual([
      "Library/Config.md",
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("/.tooling is proxied while online before the first sync", async () => {
  const router = routerWithLibraryPage();
  const fetchSpy = vi.fn().mockResolvedValue(new Response("[]"));
  vi.stubGlobal("fetch", fetchSpy);
  try {
    await onFetchTooling(router);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

async function navigateToRoot(router: ProxyRouter): Promise<Response> {
  const shell = new Response("precached shell");
  vi.stubGlobal("caches", {
    match: async (key: string) =>
      key === "http://localhost/?v=cache-1" ? shell : undefined,
  });
  let responsePromise: Promise<Response> | undefined;
  router.onFetch({
    request: {
      url: "http://localhost/",
      method: "GET",
      mode: "navigate",
      headers: new Headers(),
    },
    respondWith: (p: Promise<Response>) => {
      responsePromise = p;
    },
  });
  return await responsePromise!;
}

test("the root shell comes from the network while online, the precache only offline", async () => {
  const router = new ProxyRouter("", "http://localhost/", {
    "/": "http://localhost/?v=cache-1",
  });
  router.localSpacePrimitives = {} as any;
  router.syncEngine = {} as any;
  (router as any).fullSyncConfirmed = true;
  try {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("fresh shell")),
    );
    expect(await (await navigateToRoot(router)).text()).toBe("fresh shell");

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Offline")));
    expect(await (await navigateToRoot(router)).text()).toBe("precached shell");
  } finally {
    vi.unstubAllGlobals();
  }
});

test("a cold worker, not yet configured, still opens the precached shell offline", async () => {
  // Relaunching an installed app in airplane mode: the page that would send
  // the worker its configuration has not loaded yet
  const router = new ProxyRouter("", "http://localhost/", {
    "/": "http://localhost/?v=cache-1",
  });
  try {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new TypeError("Load failed")),
    );
    expect(await (await navigateToRoot(router)).text()).toBe("precached shell");
  } finally {
    vi.unstubAllGlobals();
  }
});

test("a cold worker that can't reach the server answers file reads once the page configures it", async () => {
  // The page posts its configuration while its first /.fs reads are in flight
  const router = new ProxyRouter("", "http://localhost/", {});
  vi.stubGlobal(
    "fetch",
    vi.fn().mockRejectedValue(new TypeError("Load failed")),
  );
  vi.stubGlobal("caches", { match: async () => undefined });
  try {
    let responsePromise: Promise<Response> | undefined;
    router.onFetch({
      request: new Request("http://localhost/.fs/note.md", {
        headers: { "X-Sync-Mode": "1" },
      }),
      respondWith: (p: Promise<Response>) => {
        responsePromise = p;
      },
    });
    const data = new TextEncoder().encode("hello");
    // Lands after the network attempt has already failed
    await new Promise((resolve) => setTimeout(resolve, 20));
    router.configure({
      local: {
        readFile: async () => ({
          meta: {
            name: "note.md",
            contentType: "text/markdown",
            size: data.byteLength,
            created: 0,
            lastModified: 0,
            perm: "rw",
          },
          data,
        }),
      },
      snapshot: { files: new Map([["note.md", {}]]) },
      on: () => {},
    } as any);
    const response = await responsePromise!;
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("hello");
  } finally {
    vi.unstubAllGlobals();
  }
});

test("a chunk from the previous build is served from the previous generation's cache", async () => {
  const router = new ProxyRouter("", "http://localhost/", {
    "/.client/client.js": "http://localhost/.client/client.js?v=cache-2",
  });
  const old = new Response("old chunk");
  const match = vi.fn(async (key: string, options?: CacheQueryOptions) =>
    key === "http://localhost/.client/chunk-OLD23456.js" &&
    options?.ignoreSearch
      ? old
      : undefined,
  );
  vi.stubGlobal("caches", { match });
  const fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
  try {
    let responsePromise: Promise<Response> | undefined;
    router.onFetch({
      request: new Request("http://localhost/.client/chunk-OLD23456.js"),
      respondWith: (p: Promise<Response>) => {
        responsePromise = p;
      },
    });
    expect(await (await responsePromise!).text()).toBe("old chunk");
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

function routerWithFolders(readOnlyFolders: string[] | "unknown" = []) {
  const router = new ProxyRouter("", "http://localhost/", {});
  const local = new DataStoreSpacePrimitives(new MemoryKvPrimitives());
  let spaceSyncs = 0;
  router.localSpacePrimitives = local;
  router.syncEngine = {
    readOnlyFolders:
      readOnlyFolders === "unknown" ? undefined : readOnlyFolders,
    snapshot: { nonSyncedFiles: new Map() },
    requestSpaceSync: () => spaceSyncs++,
  } as any;
  const request = (method: string, path: string) =>
    router.handleRequest(
      path.split("?")[0],
      new Request(`http://localhost${path}`, { method }),
    );
  return { local, request, spaceSyncs: () => spaceSyncs };
}

test("folders are created and deleted locally, and trigger a space sync", async () => {
  const { local, request, spaceSyncs } = routerWithFolders();

  expect((await request("PUT", "/.fs/Projects/Archive/")).status).toBe(204);
  expect((await local.fetchListing()).folders!.sort()).toEqual([
    "Projects",
    "Projects/Archive",
  ]);
  expect((await request("DELETE", "/.fs/Projects/")).status).toBe(409);
  expect((await request("DELETE", "/.fs/Projects/Archive/")).status).toBe(204);
  expect((await request("DELETE", "/.fs/Missing/")).status).toBe(404);
  expect(spaceSyncs()).toBe(2);
});

test("the local listing includes folders only when asked for", async () => {
  const { local, request } = routerWithFolders();
  await local.writeFile("Projects/Plan.md", new TextEncoder().encode("Plan"));

  const plain = await (await request("GET", "/.fs")).json();
  expect(plain.map((f: any) => f.name)).toEqual(["Projects/Plan.md"]);

  const listing = await (await request("GET", "/.fs?folders=1")).json();
  expect(listing.files.map((f: any) => f.name)).toEqual(["Projects/Plan.md"]);
  expect(listing.folders).toEqual(["Projects"]);
});

test("the folder listing passes on the server's read-only folders", async () => {
  const { request } = routerWithFolders(["Shared"]);
  const listing = await (await request("GET", "/.fs?folders=1")).json();
  expect(listing.readOnlyFolders).toEqual(["Shared"]);
  const { request: plain } = routerWithFolders();
  expect(
    (await (await plain("GET", "/.fs?folders=1")).json()).readOnlyFolders,
  ).toEqual([]);
  // Before its first full sync the worker doesn't know them
  const { request: unsynced } = routerWithFolders("unknown");
  expect(
    (await (await unsynced("GET", "/.fs?folders=1")).json()).readOnlyFolders,
  ).toBeNull();
});

test("file listing skips non-synced entries without meta", async () => {
  const router = new ProxyRouter("", "http://localhost/", {});
  const localMeta = {
    name: "a.md",
    contentType: "text/markdown",
    size: 1,
    created: 0,
    lastModified: 0,
    perm: "rw",
  };
  const remoteMeta = { ...localMeta, name: "big.zip" };
  router.localSpacePrimitives = {
    fetchFileList: async () => [localMeta],
  } as any;
  router.syncEngine = {
    snapshot: {
      nonSyncedFiles: new Map<string, any>([
        ["broken.bin", undefined],
        ["big.zip", remoteMeta],
      ]),
    },
  } as any;
  const resp = await router.handleFileListing();
  expect(await resp.json()).toEqual([localMeta, remoteMeta]);
});

test("PUT of a non-synced file without meta headers leaves the snapshot clean", async () => {
  const router = new ProxyRouter("", "http://localhost/", {});
  const nonSyncedFiles = new Map<string, any>();
  router.localSpacePrimitives = {} as any;
  router.syncEngine = {
    isSyncCandidate: () => false,
    snapshot: { nonSyncedFiles },
  } as any;
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response("nope", { status: 500 }));
  try {
    const resp = await router.handlePut(
      "big.zip",
      new Request("http://localhost/.fs/big.zip", {
        method: "PUT",
        body: "x",
      }),
    );
    expect(resp.status).toBe(500);
    expect(nonSyncedFiles.size).toBe(0);
  } finally {
    fetchSpy.mockRestore();
  }
});

/**
 * A configured, fully synced worker for the space at `base` holding a local
 * edit not yet synced, whose server answers its ping with `ping()`.
 */
async function checkOnlineWith(
  ping: () => Response | Promise<Response>,
  base = "",
  wasOnline = true,
) {
  const router = new ProxyRouter(base, `http://localhost${base}`, {
    "/": `http://localhost${base}/?v=cache-1`,
  });
  router.online = wasOnline;
  const draft = new TextEncoder().encode("unsynced local draft");
  router.localSpacePrimitives = {
    readFile: async () => ({
      meta: {
        name: "note.md",
        contentType: "text/markdown",
        size: draft.byteLength,
        created: 0,
        lastModified: 0,
        perm: "rw",
      },
      data: draft,
    }),
  } as any;
  const stop = vi.fn();
  router.syncEngine = {
    remote: new HttpSpacePrimitives(
      `http://localhost${base}/.fs`,
      "",
      () => {},
    ),
    stop,
  } as any;
  (router as any).fullSyncConfirmed = true;
  const unregister = vi.fn(async () => true);
  vi.stubGlobal("self", { registration: { unregister } });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo) => {
      const url = typeof input === "string" ? input : input.url;
      return url.endsWith("/.ping")
        ? await ping()
        : new Response("last server copy");
    }),
  );
  await router.checkOnline();
  return { router, stop, unregister };
}

const spaceMissing = () =>
  new Response("No space at this address", {
    status: 404,
    headers: { "X-Space-Missing": "1" },
  });

function navigate(router: ProxyRouter, url: string): Promise<Response> {
  vi.stubGlobal("caches", {
    match: async (key: string) =>
      key.endsWith("/?v=cache-1") ? new Response("precached shell") : undefined,
  });
  let responsePromise: Promise<Response> | undefined;
  router.onFetch({
    request: { url, method: "GET", mode: "navigate", headers: new Headers() },
    respondWith: (p: Promise<Response>) => {
      responsePromise = p;
    },
  });
  return responsePromise!;
}

test.each([
  // A space bound at "/" moved to "/a", and a space created at "/b" since,
  // which this worker's scope still covers
  { base: "", page: "http://localhost/b/", wasOnline: true },
  // The same, after an earlier check had marked the worker offline
  { base: "", page: "http://localhost/b/", wasOnline: false },
  // A space bound at "/a" moved elsewhere or removed
  { base: "/a", page: "http://localhost/a/", wasOnline: true },
])(
  "a worker whose space at '$base/' the server no longer serves unregisters instead of going offline (was online: $wasOnline)",
  async ({ base, page, wasOnline }) => {
    try {
      const { router, stop, unregister } = await checkOnlineWith(
        spaceMissing,
        base,
        wasOnline,
      );
      expect(unregister).toHaveBeenCalled();
      expect(stop).toHaveBeenCalled();
      expect(router.online).toBe(true);
      // Tabs this worker still controls get pages from the server, not this
      // space's precached shell
      const response = await navigate(router, page);
      expect(await response.text()).toBe("last server copy");
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

async function readNote(router: ProxyRouter): Promise<string> {
  vi.stubGlobal("caches", { match: async () => undefined });
  let responsePromise: Promise<Response> | undefined;
  router.onFetch({
    request: new Request("http://localhost/.fs/note.md", {
      headers: { "X-Sync-Mode": "1" },
    }),
    respondWith: (p: Promise<Response>) => {
      responsePromise = p;
    },
  });
  return await (await responsePromise!).text();
}

// These keep the behavior from before: the worker stays, offline until the
// server answers again, and keeps serving its local edits
test.each([
  // A reverse proxy's own 404, e.g. while the server restarts
  { failure: () => new Response("404 page not found", { status: 404 }) },
  // A server that can't be reached
  {
    failure: (): Response => {
      throw new TypeError("Failed to fetch");
    },
  },
])(
  "a failed ping without the server's missing-space mark keeps the worker and its local edits (%#)",
  async ({ failure }) => {
    try {
      let recovered = false;
      const { router, stop, unregister } = await checkOnlineWith(() =>
        recovered ? new Response("") : failure(),
      );
      expect(unregister).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
      expect(router.online).toBe(false);

      recovered = true;
      await router.checkOnline();
      expect(router.online).toBe(true);
      expect(await readNote(router)).toBe("unsynced local draft");
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

test("DELETE of a synced file queues it for an immediate sync", async () => {
  const router = new ProxyRouter("", "http://localhost/", {});
  const deleted: string[] = [];
  router.localSpacePrimitives = {
    deleteFile: async (path: string) => {
      deleted.push(path);
    },
  } as any;
  const requestFileSync = vi.fn();
  router.syncEngine = {
    isSyncCandidate: () => true,
    requestFileSync,
  } as any;
  const resp = await router.handleDelete(
    "Note.md",
    new Request("http://localhost/.fs/Note.md", { method: "DELETE" }),
  );
  expect(resp.status).toBe(200);
  expect(deleted).toEqual(["Note.md"]);
  expect(requestFileSync).toHaveBeenCalledWith("Note.md", { type: "local" });
});

test("an interrupted sync cannot supply an authoritative offline listing", async () => {
  const router = new ProxyRouter("", "http://localhost/", {});
  const local = new DataStoreSpacePrimitives(new MemoryKvPrimitives());
  await local.writeFile("a.md", new Uint8Array([1]));
  router.configure({
    local,
    initialSyncPending: true,
    snapshot: {
      files: new Map([["a.md", [1, 1]]]),
      nonSyncedFiles: new Map(),
    },
    on: () => {},
  } as any);
  expect((await router.handleFileListing()).status).toBe(503);
});
