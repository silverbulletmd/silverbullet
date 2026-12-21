import { readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import { decodePull } from "./bulk_pull.ts";
import { HttpSpacePrimitives } from "./http_space_primitives.ts";

const fixture = new Uint8Array(readFileSync("testdata/pull-v1.bin"));
const paths = ["a.bin", "gone.md"];
function stream(...chunks: Uint8Array[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

test("decodes the Server fixture across every byte boundary", async () => {
  const files = await decodePull(
    stream(...Array.from(fixture, (b) => Uint8Array.of(b))),
    paths,
  );
  expect(files).toMatchObject([
    {
      meta: { name: "a.bin", size: 2, lastModified: 2 },
      data: Uint8Array.of(0, 255),
    },
  ]);
});

test("rejects incomplete or untrusted batches before returning any files", async () => {
  const broken = fixture.slice();
  broken[broken.indexOf(255)] = 0;
  const huge = fixture.slice();
  huge[0] = 255;
  for (const body of [
    stream(fixture.slice(0, -1)),
    stream(fixture, Uint8Array.of(1)),
    stream(broken),
    stream(huge),
  ]) {
    await expect(decodePull(body, paths)).rejects.toThrow();
  }
  await expect(
    decodePull(stream(fixture), ["b.bin", "gone.md"]),
  ).rejects.toThrow();
});

test("skips optional records only when bound to the preceding file", async () => {
  const view = new DataView(fixture.buffer);
  const start = 8 + view.getUint32(0);
  const end = start + 8 + view.getUint32(start) + 2;
  const { revision } = JSON.parse(
    new TextDecoder().decode(fixture.slice(start + 8, end - 2)),
  );
  const withExtra = (optional: boolean, hash: string) => {
    const header = new TextEncoder().encode(
      JSON.stringify({ type: "objects", i: 0, optional, revision: hash }),
    );
    return stream(
      fixture.slice(0, end),
      Uint8Array.of(0, 0, 0, header.length, 0, 0, 0, 1),
      header,
      Uint8Array.of(33),
      fixture.slice(end),
    );
  };
  expect(await decodePull(withExtra(true, revision), paths)).toHaveLength(1);
  await expect(decodePull(withExtra(false, revision), paths)).rejects.toThrow();
  await expect(
    decodePull(withExtra(true, "0".repeat(64)), paths),
  ).rejects.toThrow();
});

afterEach(() => {
  vi.unstubAllGlobals();
});
test("discovers pull on the current prefixed listing and authenticates a read POST", async () => {
  const auth = vi.fn();
  const remote = new HttpSpacePrimitives("/s/.fs", "/tmp", auth, "key");
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json([], {
        headers: { "X-SilverBullet-Pull": "1", "X-Space-Path": "/tmp" },
      }),
    )
    .mockResolvedValueOnce(
      new Response(fixture, {
        headers: {
          "Content-Type": "application/vnd.silverbullet.pull",
          "X-Space-Path": "/tmp",
        },
      }),
    )
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", fetch);
  expect(await remote.fetchPullListing()).toEqual({ files: [] });
  const signal = new AbortController().signal;
  expect(await remote.pullFiles(paths, signal)).toHaveLength(1);
  expect(fetch).toHaveBeenCalledWith(
    "/s/.sync/pull",
    expect.objectContaining({
      method: "POST",
      headers: expect.objectContaining({
        Authorization: "Bearer key",
        "X-Sync-Mode": "true",
      }),
    }),
  );
  expect(await remote.fetchPullListing()).toBeNull();
  await expect(remote.pullFiles(paths, signal)).rejects.toThrow(
    "Not authenticated",
  );
  expect(auth).toHaveBeenCalled();
});

test("an account change during a pull cannot be mistaken for an unsupported stream", async () => {
  const remote = new HttpSpacePrimitives(
    "/s/.fs",
    "/tmp",
    vi.fn(),
    undefined,
    undefined,
    "sync",
    undefined,
    "first",
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(fixture, {
          headers: {
            "X-Space-Path": "/tmp",
            "X-SilverBullet-Owner": "second",
            "Content-Type": "application/vnd.silverbullet.pull",
          },
        }),
    ),
  );
  await expect(
    remote.pullFiles(paths, new AbortController().signal),
  ).rejects.toThrow("account");
});

test("ordinary listings don't depend on bootstrap headers", async () => {
  const remote = new HttpSpacePrimitives(
    "/s/.fs",
    "/tmp",
    vi.fn(),
    undefined,
    undefined,
    "sync",
    undefined,
    "first",
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json([], {
        headers: { "X-Space-Path": "/tmp", "X-SilverBullet-Pull": "1" },
      }),
    ),
  );
  expect(await remote.fetchListing()).toEqual({ files: [] });
  await expect(remote.fetchPullListing()).rejects.toThrow("account");
});
