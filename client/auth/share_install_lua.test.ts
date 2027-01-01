import { beforeEach, describe, expect, test } from "vitest";
import { ShareWorld } from "./share_world_test_util.ts";

// Served by the non-SilverBullet test transport
const URI = "test://other/Library/Widgets.md";
const REMOTE_V1 =
  "---\nname: Library/Widgets\ntags: meta/library\nfiles:\n- widgets.plug.js\n---\nBody one\n";
const REMOTE_V2 = REMOTE_V1.replace("Body one", "Body two");
const PAGE = "Library/Widgets";

describe("share.install", () => {
  let w: ShareWorld;

  beforeEach(async () => {
    w = await ShareWorld.create();
  });

  const install = (opts: Record<string, unknown> = {}) =>
    w.h
      .call("share.install", URI, opts)
      .catch((e: Error) => `THREW ${e.message}`);

  /** PAGE as installed from `remote`, optionally edited since */
  async function installed(
    remote: string,
    { hash = false, edit = false } = {},
  ) {
    const m: Record<string, string> = { uri: URI, mode: "pull" };
    let text = (await w.h.call("share.setFrontmatter", m, remote)) as string;
    if (hash) {
      const legacy = await w.h.call("share.legacyHash", remote);
      text = (await w.h.call("index.patchFrontmatter", text, [
        { op: "set-key", path: "share.hash", value: legacy },
      ])) as string;
    }
    if (edit) text = text.replace("Body one", "Body one, edited locally");
    w.pages.set(PAGE, text);
  }

  test("installs under the remote's name, as a pull, with its hash", async () => {
    w.other.set(URI, REMOTE_V1);
    expect(await install()).toEqual({
      page: PAGE,
      files: ["widgets.plug.js"],
      changed: true,
    });
    const text = w.pages.get(PAGE)!;
    expect(text).toContain(URI);
    expect(text).toContain("mode: pull");
    expect(text).toContain("Body one");
    const hash = await w.h.call("share.legacyHash", REMOTE_V1);
    expect(text).toContain(`hash: ${hash}`);
    expect(w.store.size).toBe(1); // just the credential
  });

  test("a remote without a name needs a page", async () => {
    w.other.set(URI, "No frontmatter\n");
    expect(await install()).toBe(
      "THREW Library frontmatter missing required 'name'",
    );
    expect(await install({ page: "Library/Repository/R" })).toMatchObject({
      page: "Library/Repository/R",
      changed: true,
    });
    expect(w.pages.get("Library/Repository/R")).toContain("No frontmatter");
  });

  test("a page outside Library/ is nested under it", async () => {
    w.other.set(URI, REMOTE_V1.replace("Library/Widgets", "Widgets"));
    expect(await install()).toMatchObject({
      page: "Library/Widgets",
      changed: true,
    });
    expect(await install({ page: "Elsewhere/R" })).toMatchObject({
      page: "Library/Elsewhere/R",
    });
    expect(w.pages.has("Widgets")).toBe(false);
  });

  test("never overwrites an existing page on a first install", async () => {
    w.other.set(URI, REMOTE_V1);
    w.pages.set(PAGE, "mine\n");
    expect(await install()).toBe(`THREW Page already exists: ${PAGE}`);
    expect(w.pages.get(PAGE)).toBe("mine\n");
  });

  test("a missing remote is an error", async () => {
    expect(await install()).toBe(`THREW Could not fetch ${URI}`);
  });

  test("libraryInfo reads what install would write; installInfo writes it as install does", async () => {
    w.other.set(URI, REMOTE_V1);
    const info = (await w.h.call("share.libraryInfo", URI)) as Record<
      string,
      unknown
    >;
    expect(info).toMatchObject({
      uri: URI,
      page: PAGE,
      files: ["widgets.plug.js"],
      exists: false,
    });
    // The remote changing after the read doesn't matter: it isn't read again
    w.other.set(URI, REMOTE_V2);
    await w.h.call("share.installInfo", info);
    const viaInfo = w.pages.get(PAGE);
    w.pages.delete(PAGE);
    w.other.set(URI, REMOTE_V1);
    await install();
    expect(viaInfo).toBe(w.pages.get(PAGE));
    expect(
      await w.h.call("share.libraryInfo", URI).then((i: any) => i.exists),
    ).toBe(true);
  });

  describe("updating an installed page", () => {
    const update = (force = false) => install({ installed: PAGE, force });

    test("writes the installed page, not the remote's name", async () => {
      const remote = REMOTE_V1.replace("Library/Widgets", "Widgets");
      await installed(remote, { hash: true });
      w.other.set(URI, remote.replace("Body one", "Body two"));
      expect(await update()).toMatchObject({ page: PAGE, changed: true });
      expect(w.pages.get(PAGE)).toContain("Body two");
      expect(w.pages.has("Widgets")).toBe(false);
    });

    test("an identical remote is a no-op", async () => {
      await installed(REMOTE_V1);
      w.other.set(URI, REMOTE_V1);
      const before = w.pages.get(PAGE);
      expect(await update()).toMatchObject({ changed: false });
      expect(w.pages.get(PAGE)).toBe(before);
      expect(w.store.size).toBe(1); // just the credential
    });

    test("a share.hash does not block the no-op", async () => {
      await installed(REMOTE_V1, { hash: true });
      w.other.set(URI, REMOTE_V1);
      expect(await update()).toMatchObject({ changed: false });
    });

    test("a changed remote is written with its hash", async () => {
      await installed(REMOTE_V1, { hash: true });
      w.other.set(URI, REMOTE_V2);
      expect(await update()).toMatchObject({ page: PAGE, changed: true });
      const text = w.pages.get(PAGE)!;
      expect(text).toContain("Body two");
      const hash = await w.h.call("share.legacyHash", REMOTE_V2);
      expect(text).toContain(`hash: ${hash}`);
      expect(w.store.size).toBe(1); // just the credential
    });

    test("force rewrites even when identical", async () => {
      await installed(REMOTE_V1, { hash: true, edit: true });
      w.other.set(URI, REMOTE_V1);
      expect(await update(true)).toMatchObject({ changed: true });
      expect(w.pages.get(PAGE)).not.toContain("edited locally");
    });

    test("local edits stay while the remote is unchanged since install", async () => {
      await installed(REMOTE_V1, { hash: true, edit: true });
      w.other.set(URI, REMOTE_V1);
      expect(await update()).toMatchObject({ changed: false });
      expect(w.pages.get(PAGE)).toContain("edited locally");
    });

    test("local edits are replaced when the remote changed, once confirmed", async () => {
      await installed(REMOTE_V1, { hash: true, edit: true });
      w.other.set(URI, REMOTE_V2);
      w.confirmAnswer = false;
      expect(await update()).toMatchObject({ changed: false, declined: true });
      expect(w.pages.get(PAGE)).toContain("edited locally");
      w.confirmAnswer = true;
      expect(await update()).toMatchObject({ changed: true });
      expect(w.pages.get(PAGE)).toContain("Body two");
      expect(w.confirms).toEqual([
        `You changed ${PAGE} locally. Overwrite it with the version from ${URI}?`,
        `You changed ${PAGE} locally. Overwrite it with the version from ${URI}?`,
      ]);
    });

    test("without a hash the remote wins without asking", async () => {
      await installed(REMOTE_V1, { edit: true });
      w.other.set(URI, REMOTE_V2);
      expect(await update()).toMatchObject({ changed: true });
      expect(w.confirms).toEqual([]);
    });

    test("an installed page that already is the remote is left alone, whatever its hash", async () => {
      // The page's hash is V1's, but it already holds V2 (say, edited to match)
      await installed(REMOTE_V1, { hash: true });
      w.pages.set(PAGE, w.pages.get(PAGE)!.replace("Body one", "Body two"));
      w.other.set(URI, REMOTE_V2);
      const before = w.pages.get(PAGE);
      expect(await update()).toMatchObject({ changed: false });
      expect(w.pages.get(PAGE)).toBe(before);
      expect(w.confirms).toEqual([]);
    });

    test("install then update with an unchanged remote is a no-op", async () => {
      w.other.set(URI, REMOTE_V1);
      await install();
      expect(await update()).toMatchObject({ changed: false });
    });
  });
});
