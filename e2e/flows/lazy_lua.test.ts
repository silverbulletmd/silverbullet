import { expect, gotoSilverBulletPage, test } from "../fixtures/core.ts";

// Std widgets are lazy (`-- lazy: true`): a widget's code is fetched and run
// the first time a page uses it, not at boot. The first page rendered after
// boot must still show the widget, waiting for its code, with no error flash.
test.use({
  spaceFiles: {
    "index.md": [
      "# Lazy",
      "",
      '${widgets.calendar({}, { views = { "month" }, initialDate = "2026-01-15", onAdd = function() end })}',
      "",
    ].join("\n"),
  },
});

test("a lazy Std widget renders on the first page after boot, fetching only its own code", async ({
  page,
  sbServer,
}) => {
  // Record every Lua error widget from the very start, to catch a flash
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as any).luaErrorsSeen = seen;
    new MutationObserver(() => {
      for (const el of document.querySelectorAll(".sb-lua-error")) {
        seen.push(el.textContent ?? "");
      }
    }).observe(document, { childList: true, subtree: true });
  });
  const requested: string[] = [];
  page.on("request", (r) => requested.push(r.url()));

  await gotoSilverBulletPage(page, sbServer, "index");

  const calendar = page.locator("#sb-editor .sb-calendar");
  await expect(
    calendar.locator(".sb-cal-day:not(.sb-cal-day-outside)").first(),
  ).toBeVisible();
  await expect(
    calendar.locator(".sb-cal-day-num", { hasText: /^15$/ }).first(),
  ).toBeVisible();
  await expect(calendar).not.toContainText(/error/i);
  expect(await page.evaluate(() => (window as any).luaErrorsSeen)).toEqual([]);

  // Which chunk file is whose, from the Std bundle's lazy table
  const stdBundle = requested.find((u) => /\/lua-std-[^/]+\.js$/.test(u));
  expect(stdBundle).toBeTruthy();
  const chunkOf = await page.evaluate(async (url) => {
    const { lazy } = await import(/* @vite-ignore */ url);
    const of = (page: string) =>
      new URL(
        Object.entries(lazy as Record<string, { url: string }>).find(([id]) =>
          id.startsWith(`${page}#`),
        )![1].url,
        document.baseURI,
      ).href;
    return {
      calendar: of("Library/Std/Widgets/Calendar"),
      board: of("Library/Std/Widgets/Board"),
    };
  }, stdBundle!);
  expect(requested).toContain(chunkOf.calendar);
  expect(requested).not.toContain(chunkOf.board);
});
