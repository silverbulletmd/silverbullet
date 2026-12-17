import type { Page } from "@playwright/test";
import { expect, openLivePage, test } from "../fixtures/offline.ts";

// Compiled Space Lua is shared through the server: the first session compiles
// the space's scripts and uploads them, later sessions import the space bundle
// instead of compiling, and the service worker keeps it for loading offline.
test.use({
  spaceFiles: {
    "index.md": "Answer: ${modtest.answer(20)}\n",
    "Library/Mod Test.md": [
      "```space-lua",
      "modtest = {}",
      "function modtest.answer(n)",
      "  local ok, err = pcall(function() return nothing.here end)",
      '  return tostring(n * 2 + 2) .. (ok and "" or " (caught)")',
      "end",
      "```",
      "",
    ].join("\n"),
  },
});
test.skip(
  ({ browserName }) => browserName !== "chromium",
  "Playwright offline service-worker emulation is validated in Chromium",
);

const output = "Answer: 42 (caught)";

const compiledCount = (page: Page) =>
  page.evaluate(
    () => (window as any).sbLuaCompiler.compilerStats.compiled as number,
  );

test("compiled space scripts load from the server bundle, also offline", async ({
  page,
  context,
  sbServer,
}) => {
  // 1. The first session compiles the Library script and uploads it
  const uploaded = page.waitForResponse(
    (r) =>
      r.url().endsWith("/.lua-bundle/entries") &&
      r.request().method() === "POST",
  );
  await openLivePage(page, sbServer.url, "Answer");
  await expect(page.locator("#sb-editor")).toContainText(output);
  expect(await compiledCount(page)).toBeGreaterThan(0);
  const upload = await uploaded;
  expect(upload.ok()).toBe(true);
  expect((await upload.json()).accepted.length).toBeGreaterThan(0);

  // 2. The next session imports it from the space bundle: nothing compiled
  const manifest = page.waitForResponse((r) =>
    r.url().endsWith("/.lua-bundle"),
  );
  const bundle = page.waitForResponse((r) =>
    /\/\.lua-bundle\/[^/]+\/[^/]+\.js$/.test(r.url()),
  );
  await page.reload();
  await expect(page.locator("#sb-editor")).toContainText(output);
  expect((await (await manifest).json()).space).toBeTruthy();
  expect((await bundle).ok()).toBe(true);
  expect(await compiledCount(page)).toBe(0);
  // Kept for loading offline, off the load path
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const cache = await caches.open(
          `silverbullet.${document.baseURI}.lua-bundles`,
        );
        return (await cache.keys()).some((r) => r.url.endsWith(".js"));
      }),
    )
    .toBe(true);

  // 3. Offline, the kept bundle still runs the script
  await context.setOffline(true);
  try {
    await page.reload();
    await expect(page.locator("#sb-editor")).toContainText(output);
    expect(await compiledCount(page)).toBe(0);
  } finally {
    await context.setOffline(false);
  }
});
