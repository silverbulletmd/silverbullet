import { expect, test, vi } from "vitest";
import type { Client } from "../../client.ts";
import { nextNumberedPageName, spaceReadSyscalls } from "./space.ts";

async function activityUrl(...args: (number | undefined)[]): Promise<string> {
  const authenticatedFetch = vi.fn(
    async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify({ commits: [1], topFiles: [] }), {
        status: 200,
      }),
  );
  const client = {
    bootConfig: { revisions: "managed" },
    httpSpacePrimitives: { url: "http://host/.fs", authenticatedFetch },
  } as unknown as Client;
  const syscall = spaceReadSyscalls(client)["space.getActivity"] as any;
  const result = await syscall.callback({}, ...args);
  expect(result).toEqual({ commits: [1], topFiles: [] });
  return authenticatedFetch.mock.calls[0][0];
}

test("space.getActivity builds the _activity URL with only the given params", async () => {
  expect(await activityUrl(10, undefined, 3)).toMatch(
    /\/\.revisions\/_activity\?since=10&top=3$/,
  );
  expect(await activityUrl()).toMatch(/\/\.revisions\/_activity$/);
});

test.each(["disabled", undefined])(
  "revision reads skip HTTP when boot config reports %s revisions",
  async (revisions) => {
    const authenticatedFetch = vi.fn(async () => Response.json({}));
    const client = {
      bootConfig: { revisions },
      httpSpacePrimitives: { url: "http://host/.fs", authenticatedFetch },
    } as unknown as Client;
    const syscalls = spaceReadSyscalls(client);
    for (const name of ["space.getActivity", "space.getGitSyncStatus"]) {
      const syscall = syscalls[name] as any;
      await expect(syscall.callback({})).rejects.toMatchObject({ status: 404 });
    }
    expect(authenticatedFetch).not.toHaveBeenCalled();
  },
);

test.each(["managed", "unmanaged"])(
  "Git sync status still loads with %s revisions in a read-only space",
  async (revisions) => {
    const authenticatedFetch = vi.fn(async () =>
      Response.json({ enabled: false }),
    );
    const client = {
      bootConfig: { revisions, readOnly: true },
      httpSpacePrimitives: { url: "http://host/.fs", authenticatedFetch },
    } as unknown as Client;
    const syscall = spaceReadSyscalls(client)["space.getGitSyncStatus"] as any;
    expect(await syscall.callback({})).toEqual({ enabled: false });
    expect(authenticatedFetch.mock.calls).toHaveLength(1);
  },
);

function mergeSyscall(response: Response) {
  const authenticatedFetch = vi.fn(
    async (_url: string, _init: RequestInit) => response,
  );
  const client = {
    httpSpacePrimitives: { url: "http://x/sub/.fs", authenticatedFetch },
  } as unknown as Client;
  const syscall = spaceReadSyscalls(client)["space.mergeText"] as any;
  return {
    authenticatedFetch,
    merge: () => syscall.callback({}, "A\n", "B\n", "C\n"),
  };
}

test("space.mergeText posts the texts to /.merge", async () => {
  const { authenticatedFetch, merge } = mergeSyscall(
    Response.json({ status: "clean", text: "M\n" }),
  );
  expect(await merge()).toEqual({ status: "clean", text: "M\n" });
  const [url, init] = authenticatedFetch.mock.calls[0];
  expect(url).toBe("http://x/sub/.merge");
  expect(init.method).toBe("POST");
  expect(JSON.parse(init.body as string)).toEqual({
    base: "A\n",
    local: "B\n",
    remote: "C\n",
  });
});

test("space.mergeText returns nil for texts it can't merge", async () => {
  for (const status of [409, 413]) {
    const { merge } = mergeSyscall(new Response("no", { status }));
    expect(await merge(), String(status)).toBeNull();
  }
  const { merge } = mergeSyscall(new Response("bad", { status: 400 }));
  await expect(merge()).rejects.toThrow(/400/);
});

test("space.mergeText requires a server connection", async () => {
  const client = {} as unknown as Client;
  const syscall = spaceReadSyscalls(client)["space.mergeText"] as any;
  await expect(syscall.callback({}, "A\n", "B\n", "C\n")).rejects.toThrow(
    "This requires a connection to the server",
  );
});

test("nextNumberedPageName increments past max, respects pad and start, and ignores non-numeric suffixes", () => {
  expect(nextNumberedPageName([], "ADR/ADR-")).toBe("ADR/ADR-1");
  expect(nextNumberedPageName([], "ADR/ADR-", { pad: 4 })).toBe("ADR/ADR-0001");
  expect(nextNumberedPageName([], "ADR/", { pad: 3, start: 0 })).toBe(
    "ADR/000",
  );
  // Uses max + 1 rather than filling deleted gaps, and ignores non-numeric suffixes
  expect(
    nextNumberedPageName(
      [
        "ADR/ADR-1",
        "ADR/ADR-2",
        "ADR/ADR-5",
        "ADR/ADR-10-draft",
        "ADR/ADR-notes",
        "Other/ADR-99",
      ],
      "ADR/ADR-",
    ),
  ).toBe("ADR/ADR-6");
  // Handles zero-padded numbers and expands past the pad width
  expect(
    nextNumberedPageName(["ADR/ADR-0001", "ADR/ADR-0009"], "ADR/ADR-", {
      pad: 4,
    }),
  ).toBe("ADR/ADR-0010");
  expect(nextNumberedPageName(["ADR/ADR-9999"], "ADR/ADR-", { pad: 4 })).toBe(
    "ADR/ADR-10000",
  );
});

test("nextNumberedPageName rejects invalid prefix and options", () => {
  expect(() => nextNumberedPageName([], 123 as any)).toThrow(
    "Prefix must be a string",
  );
  expect(() => nextNumberedPageName([], "ADR/", { pad: -1 })).toThrow(
    "Option pad must be an integer >= 0",
  );
  expect(() => nextNumberedPageName([], "ADR/", { start: 1.5 })).toThrow(
    "Option start must be an integer >= 0",
  );
  expect(() => nextNumberedPageName([], "ADR/", { pad: "3" as any })).toThrow(
    "Option pad",
  );
});

test("space.nextNumberedPageName syscall reads space.fetchPageList", async () => {
  const client = {
    space: {
      fetchPageList: vi.fn(async () => [
        { name: "ADR/ADR-0001" },
        { name: "ADR/ADR-0004" },
      ]),
    },
  } as unknown as Client;
  const syscall = spaceReadSyscalls(client)[
    "space.nextNumberedPageName"
  ] as any;
  expect(await syscall.callback({}, "ADR/ADR-", { pad: 4 })).toBe(
    "ADR/ADR-0005",
  );
  await expect(syscall.callback({}, 123)).rejects.toThrow(
    "Prefix must be a string",
  );
});

test.each([
  ["_feed", "%5Ffeed"],
  ["_conflicts/Notes.md", "%5Fconflicts/Notes.md"],
  ["notes/_feed.md", "notes/_feed.md"],
  ["a b.md", "a%20b.md"],
])(
  "a file's history URL for %s never names an endpoint",
  async (path, encoded) => {
    const authenticatedFetch = vi.fn(async (_url: string) =>
      Response.json({ revisions: [] }),
    );
    const client = {
      bootConfig: { revisions: "managed" },
      httpSpacePrimitives: { url: "http://host/.fs", authenticatedFetch },
    } as unknown as Client;
    const syscall = spaceReadSyscalls(client)["space.listRevisions"] as any;
    await syscall.callback({}, path);
    expect(authenticatedFetch.mock.calls[0][0]).toBe(
      `http://host/.revisions/${encoded}`,
    );
  },
);
