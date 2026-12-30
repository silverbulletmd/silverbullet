import {
  folderNotEmptyError,
  notFoundError,
} from "@silverbulletmd/silverbullet/constants";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  HttpSpacePrimitives,
  PermissionDeniedError,
  parseReconcileResponse,
  ReconcileIneligibleError,
} from "./http_space_primitives.ts";

const encode = (s: string) => new TextEncoder().encode(s);

describe("parseReconcileResponse", () => {
  test("returns null for 404 (server does not support reconciliation)", () => {
    expect(parseReconcileResponse(404, undefined)).toBeNull();
  });

  test("returns null for 405 (method not supported)", () => {
    expect(parseReconcileResponse(405, undefined)).toBeNull();
  });

  test("throws ReconcileIneligibleError for 409", () => {
    expect(() => parseReconcileResponse(409, undefined)).toThrow(
      ReconcileIneligibleError,
    );
  });

  test("throws ReconcileIneligibleError for 413", () => {
    expect(() => parseReconcileResponse(413, undefined)).toThrow(
      ReconcileIneligibleError,
    );
  });

  test("throws a plain Error for other non-OK statuses", () => {
    expect(() => parseReconcileResponse(500, undefined)).toThrow(Error);
    expect(() => parseReconcileResponse(500, undefined)).not.toThrow(
      ReconcileIneligibleError,
    );
  });

  test("parses an applied response on 200", () => {
    const body = {
      status: "applied",
      revision: {
        algorithm: "merge3",
        hash: "abc123",
        size: 42,
        lastModified: 1000,
      },
      text: "merged content",
    };
    expect(parseReconcileResponse(200, body)).toEqual(body);
  });

  test("parses a merged response on 200", () => {
    const body = {
      status: "merged",
      revision: {
        algorithm: "merge3",
        hash: "def456",
        size: 10,
        lastModified: 2000,
      },
      text: "merged text",
    };
    expect(parseReconcileResponse(200, body)).toEqual(body);
  });

  test("parses a conflicted response on 200", () => {
    const body = {
      status: "conflicted",
      revision: {
        algorithm: "merge3",
        hash: "ghi789",
        size: 20,
        lastModified: 3000,
      },
      text: "<<<<<<< conflict >>>>>>>",
    };
    expect(parseReconcileResponse(200, body)).toEqual(body);
  });

  test("parses a retry response on 200 (no text field)", () => {
    const body = {
      status: "retry",
      revision: {
        algorithm: "merge3",
        hash: "jkl012",
        size: 5,
        lastModified: 4000,
      },
    };
    expect(parseReconcileResponse(200, body)).toEqual(body);
  });
});

describe("HttpSpacePrimitives client identity headers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch() {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return new Response("[]", {
          status: 200,
          headers: {
            "X-Last-Modified": "1",
            "X-Created": "1",
            "Content-Type": "text/markdown",
            "X-Permission": "rw",
          },
        });
      }),
    );
    return calls;
  }

  function space(clientId?: string, source?: string) {
    return new HttpSpacePrimitives(
      "http://x/.fs",
      "",
      () => {},
      undefined,
      clientId,
      source,
    );
  }

  test("writeFileConditional sends X-Client-Id and X-Source when configured", async () => {
    const calls = stubFetch();
    await space("client-abc", "editor").writeFileConditional(
      "a.md",
      new Uint8Array([1]),
    );
    const headers = new Headers(calls[0].init.headers);
    expect(headers.get("X-Client-Id")).toBe("client-abc");
    expect(headers.get("X-Source")).toBe("editor");
  });

  test("deleteFileConditional sends X-Client-Id and X-Source when configured", async () => {
    const calls = stubFetch();
    await space("client-abc", "sync").deleteFileConditional("a.md");
    const headers = new Headers(calls[0].init.headers);
    expect(headers.get("X-Client-Id")).toBe("client-abc");
    expect(headers.get("X-Source")).toBe("sync");
  });

  test("reconcile sends X-Client-Id and X-Source when configured", async () => {
    const calls = stubFetch();
    await space("client-abc", "sync").reconcile("a.md", {
      baseHash: "aa",
      baseText: "base",
      proposedHash: "cc",
      proposedText: "proposed",
    });
    const headers = new Headers(calls[0].init.headers);
    expect(headers.get("X-Client-Id")).toBe("client-abc");
    expect(headers.get("X-Source")).toBe("sync");
  });

  test("headers are omitted when clientId/source are not configured", async () => {
    const calls = stubFetch();
    await space().writeFileConditional("a.md", new Uint8Array([1]));
    const headers = new Headers(calls[0].init.headers);
    expect(headers.has("X-Client-Id")).toBe(false);
    expect(headers.has("X-Source")).toBe(false);
  });

  test("GET requests never carry X-Client-Id/X-Source even when configured", async () => {
    const calls = stubFetch();
    await space("client-abc", "sync").fetchFileList();
    const headers = new Headers(calls[0].init.headers);
    expect(headers.has("X-Client-Id")).toBe(false);
    expect(headers.has("X-Source")).toBe(false);
  });

  test("cheap metadata requests keep GET credentials semantics and request no hash", async () => {
    const calls = stubFetch();
    await space().getFileMeta("clip.mp4", true, "cheap");
    expect(calls[0].init.method).toBe("GET");
    const headers = new Headers(calls[0].init.headers);
    expect(headers.get("X-Get-Meta")).toBe("cheap");
    expect(headers.get("X-Observing")).toBe("true");
  });

  test("ordinary metadata requests retain content-etag mode", async () => {
    const calls = stubFetch();
    await space().getFileMeta("note.md");
    expect(new Headers(calls[0].init.headers).get("X-Get-Meta")).toBe("true");
  });
});

function makePrimitives({
  fetch,
  authErrorCallback,
  connectivityCallback,
}: {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  authErrorCallback: (message: string, action?: string) => void;
  connectivityCallback?: (isOnline: boolean) => void;
}) {
  vi.stubGlobal("fetch", fetch);
  return new HttpSpacePrimitives(
    "http://x/.fs",
    "",
    authErrorCallback,
    undefined,
    undefined,
    undefined,
    connectivityCallback,
  );
}

describe("direct connection status", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("reports a successful server response as online", async () => {
    const statuses: boolean[] = [];
    const primitives = makePrimitives({
      fetch: async () => new Response("[]", { status: 200 }),
      authErrorCallback: () => {},
      connectivityCallback: (isOnline) => statuses.push(isOnline),
    });

    await primitives.fetchFileList();

    expect(statuses).toEqual([true]);
  });

  test("reports a server failure as offline", async () => {
    const statuses: boolean[] = [];
    const primitives = makePrimitives({
      fetch: async () => new Response("Unavailable", { status: 503 }),
      authErrorCallback: () => {},
      connectivityCallback: (isOnline) => statuses.push(isOnline),
    });

    await expect(primitives.fetchFileList()).rejects.toThrow("Offline");

    expect(statuses).toEqual([false]);
  });

  test("reports a timed-out request as offline without changing its error", async () => {
    const statuses: boolean[] = [];
    const primitives = makePrimitives({
      fetch: async () => {
        throw new DOMException("Timed out", "TimeoutError");
      },
      authErrorCallback: () => {},
      connectivityCallback: (isOnline) => statuses.push(isOnline),
    });

    await expect(primitives.fetchFileList()).rejects.toThrow(
      "Request timed out",
    );

    expect(statuses).toEqual([false]);
  });

  test("reports a browser network rejection as offline", async () => {
    const statuses: boolean[] = [];
    const primitives = makePrimitives({
      fetch: async () => {
        throw new TypeError("Failed to fetch");
      },
      authErrorCallback: () => {},
      connectivityCallback: (isOnline) => statuses.push(isOnline),
    });

    await expect(primitives.fetchFileList()).rejects.toThrow("Offline");

    expect(statuses).toEqual([false]);
  });

  test("an older successful request cannot hide a newer offline result", async () => {
    const statuses: boolean[] = [];
    let finishOlderRequest!: (response: Response) => void;
    let requestCount = 0;
    const primitives = makePrimitives({
      fetch: async () => {
        requestCount++;
        if (requestCount === 1) {
          return new Promise<Response>((resolve) => {
            finishOlderRequest = resolve;
          });
        }
        return new Response("", { status: requestCount === 2 ? 503 : 200 });
      },
      authErrorCallback: () => {},
      connectivityCallback: (isOnline) => statuses.push(isOnline),
    });

    const olderRequest = primitives.authenticatedFetch("http://x/older", {});
    await expect(
      primitives.authenticatedFetch("http://x/newer", {}),
    ).rejects.toThrow("Offline");
    finishOlderRequest(new Response("", { status: 200 }));
    await olderRequest;
    expect(statuses).toEqual([false]);

    await primitives.authenticatedFetch("http://x/recovered", {});
    expect(statuses).toEqual([false, true]);
  });
});

describe("permission errors", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("a 403 throws without triggering the auth callback", async () => {
    const authErrors: string[] = [];
    const primitives = makePrimitives({
      fetch: async () => new Response("nope", { status: 403 }),
      authErrorCallback: (message: string) => authErrors.push(message),
    });
    await expect(
      primitives.writeFile("index.md", encode("hi")),
    ).rejects.toThrow(PermissionDeniedError);
    expect(authErrors).toEqual([]);
  });

  test("a 401 on a write throws without triggering the auth callback", async () => {
    // An anonymous visitor on an `access: "read"` space gets 401+Location for
    // a refused write. Signing in is not the remedy for a write that was never
    // going to be allowed, and treating it as an auth error throws the visitor
    // to the login page mid-session.
    const authErrors: string[] = [];
    const primitives = makePrimitives({
      fetch: async () =>
        new Response("nope", { status: 401, headers: { location: "/.auth" } }),
      authErrorCallback: (message: string) => authErrors.push(message),
    });
    await expect(
      primitives.writeFile("index.md", encode("hi")),
    ).rejects.toThrow(PermissionDeniedError);
    expect(authErrors).toEqual([]);
  });

  test("a 401 without a Location header asks for a reload, not a navigation", async () => {
    const calls: (string | undefined)[] = [];
    const primitives = makePrimitives({
      fetch: async () => new Response("nope", { status: 401 }),
      authErrorCallback: (_m: string, action?: string) => calls.push(action),
    });
    await expect(primitives.readFile("index.md")).rejects.toThrow();
    expect(calls).toEqual(["reload"]);
  });

  test("a 401 with a Location header still redirects", async () => {
    const calls: (string | undefined)[] = [];
    const primitives = makePrimitives({
      fetch: async () =>
        new Response("nope", { status: 401, headers: { location: "/.auth" } }),
      authErrorCallback: (_m: string, action?: string) => calls.push(action),
    });
    await expect(primitives.readFile("index.md")).rejects.toThrow();
    expect(calls).toEqual(["/.auth"]);
  });
});

describe("other error statuses", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // What a rate-limiting reverse proxy answers
  const tooManyRequests = async () =>
    new Response("Too Many Requests", { status: 429 });

  test("a 429 on a read throws instead of returning its body as content", async () => {
    const primitives = makePrimitives({
      fetch: tooManyRequests,
      authErrorCallback: () => {},
    });
    await expect(primitives.readFile("index.md")).rejects.toThrow("429");
  });

  test("a 429 on a write throws instead of reporting success", async () => {
    const primitives = makePrimitives({
      fetch: tooManyRequests,
      authErrorCallback: () => {},
    });
    await expect(
      primitives.writeFile("index.md", encode("hi")),
    ).rejects.toThrow("429");
  });
});

describe("HttpSpacePrimitives folders", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(status: number, body = "") {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return new Response(status === 204 ? null : body, { status });
      }),
    );
    return calls;
  }

  const space = () =>
    new HttpSpacePrimitives("http://x/.fs", "", () => {}, undefined, "c1");
  const file = {
    name: "a.md",
    created: 1,
    lastModified: 1,
    contentType: "text/markdown",
    size: 1,
    perm: "rw",
  };

  test("fetchListing asks for folders and reads them from a new server", async () => {
    const calls = stubFetch(
      200,
      JSON.stringify({ files: [file], folders: ["Projects"] }),
    );
    expect(await space().fetchListing()).toEqual({
      files: [file],
      folders: ["Projects"],
      readOnlyFolders: [],
    });
    expect(calls[0].url).toBe("http://x/.fs?folders=1");
  });

  test("fetchListing tells no read-only folders from unknown ones", async () => {
    // The server leaves the field out when there are none
    stubFetch(200, JSON.stringify({ files: [file], folders: [] }));
    expect((await space().fetchListing()).readOnlyFolders).toEqual([]);
    // An unsynced service worker doesn't know them yet
    stubFetch(
      200,
      JSON.stringify({ files: [file], folders: [], readOnlyFolders: null }),
    );
    expect(await space().fetchListing()).not.toHaveProperty("readOnlyFolders");
  });

  test("fetchListing reports no folder support for an old server's plain array", async () => {
    stubFetch(200, JSON.stringify([file]));
    expect(await space().fetchListing()).toEqual({ files: [file] });
  });

  test("createFolder and deleteFolder use the trailing-slash path", async () => {
    const calls = stubFetch(204);
    await space().createFolder("Projects/My Notes");
    await space().deleteFolder("Projects/My Notes");
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ["PUT", "http://x/.fs/Projects/My%20Notes/"],
      ["DELETE", "http://x/.fs/Projects/My%20Notes/"],
    ]);
    expect(
      (calls[0].init.headers as Record<string, string>)["X-Client-Id"],
    ).toBe("c1");
  });

  test("deleteFolder maps 404 and 409 to the shared errors", async () => {
    stubFetch(404);
    await expect(space().deleteFolder("Missing")).rejects.toBe(notFoundError);
    stubFetch(409);
    await expect(space().deleteFolder("Full")).rejects.toBe(
      folderNotEmptyError,
    );
  });
});
