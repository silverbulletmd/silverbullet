// Startup breakdown with a fresh browser process per startup (persistent
// profile, so IndexedDB, Cache Storage and the browser's code cache survive,
// but V8's in-memory compilation cache doesn't).
// Usage: node measure_fresh.mjs <baseUrl> <credFile> [runs] [query]
//   query: extra URL query, e.g. "luaModules=1"
// Env: BROWSER=chromium|webkit, SW=1 keeps the service worker.

import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const require = createRequire(
  new URL("../../../../package.json", import.meta.url),
);
const pw = require("playwright");
const [base, credFile, runsArg, query = ""] = process.argv.slice(2);
const runs = Number(runsArg ?? 6);
const [user, pass] = fs.readFileSync(credFile, "utf8").trim().split(":");
const browserType = pw[process.env.BROWSER ?? "chromium"];
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "sb-fresh-"));
const KEYS = ["evaluated", "modules"];

async function open() {
  const ctx = await browserType.launchPersistentContext(profile, {
    headless: true,
  });
  if (!process.env.SW || process.env.CRAWL) {
    await ctx.addInitScript(() => {
      globalThis.sbRuntime = { headless: true };
    });
  }
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  page.on("pageerror", (e) => console.error("pageerror", e.message));
  if (process.env.VERBOSE) {
    page.on("console", (m) => console.log("console:", m.text().slice(0, 200)));
  }
  return { ctx, page };
}

const ready = (page) =>
  page.waitForFunction(
    () =>
      globalThis.sbLuaCompiler?.compilerStats &&
      performance
        .getEntriesByType("measure")
        .some((e) => e.name === "sb:load-lua-scripts"),
    null,
    { timeout: 120000 },
  );

// Log in and warm everything once
{
  const { ctx, page } = await open();
  await page.goto(`${base}/`);
  if (
    await page
      .waitForSelector("#username", { timeout: 15000 })
      .catch(() => null)
  ) {
    await page.fill("#username", user);
    await page.fill('input[name="password"]', pass);
    await page.press('input[name="password"]', "Enter");
    await page.waitForURL((u) => !u.pathname.startsWith("/.auth"), {
      timeout: 30000,
    });
  }
  for (let i = 0; i < 3; i++) {
    await page.goto(`${base}/?luaDebug=0${query ? `&${query}` : ""}`);
    await ready(page);
    await page.waitForTimeout(4500); // deferred cache writes
  }
  await ctx.close();
}

const rows = [];
for (let i = 0; i < runs; i++) {
  const { ctx, page } = await open();
  await page.goto(`${base}/${query ? `?${query}` : ""}`);
  await ready(page);
  await page.waitForTimeout(300);
  const row = await page.evaluate((keys) => {
    const s = globalThis.sbLuaCompiler.compilerStats;
    const total = performance
      .getEntriesByType("measure")
      .find((e) => e.name === "sb:load-lua-scripts")?.duration;
    return {
      total: Math.round(total ?? Number.NaN),
      ...Object.fromEntries(keys.map((k) => [k, Math.round(s[k] ?? 0)])),
    };
  }, KEYS);
  rows.push(row);
  if (process.env.CRAWL && i === runs - 1) {
    const pages = JSON.parse(
      fs.readFileSync(new URL("docpages.json", import.meta.url), "utf8"),
    );
    const crawl = {};
    for (const p of pages) {
      crawl[p] = await page.evaluate(async (p) => {
        try {
          return await globalThis.sbRuntime.evalLuaScript(
            `return markdown.expandMarkdown(space.readPage(${JSON.stringify(p)}))`,
          );
        } catch (e) {
          return `ERROR: ${e.message}`;
        }
      }, p);
    }
    fs.writeFileSync(process.env.CRAWL, JSON.stringify(crawl, null, 1));
  }
  // Let deferred writes / code caching finish before closing
  await page.waitForTimeout(4500);
  await ctx.close();
}
const med = (xs) => [...xs].sort((a, b) => a - b)[xs.length >> 1];
console.log(
  JSON.stringify({
    browser: process.env.BROWSER ?? "chromium",
    query,
    rows,
    median: Object.fromEntries(
      ["total", ...KEYS].map((k) => [k, med(rows.map((r) => r[k]))]),
    ),
  }),
);
fs.rmSync(profile, { recursive: true, force: true });
