// Usage: node measure.mjs <baseUrl> <credFile> <mode: default|debug> [crawl]

import fs from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(
  new URL("../../../../package.json", import.meta.url),
);
const { chromium } = require("playwright");
const [base, credFile, mode, doCrawl] = process.argv.slice(2);
const [user, pass] = fs.readFileSync(credFile, "utf8").trim().split(":");
// "default", or "debug" for source maps. (Interpreter numbers: run on main.)
const flags = { default: "luaDebug=0", debug: "luaDebug=1" }[mode];
const pages = JSON.parse(
  fs.readFileSync(new URL("docpages.json", import.meta.url), "utf8"),
);

const browser = await chromium.launch();
const ctx = await browser.newContext();
await ctx.addInitScript(() => {
  globalThis.sbRuntime = { headless: true };
});
const page = await ctx.newPage();
const loadLines = [];
page.on("console", (m) => {
  const t = m.text();
  if (t.includes("Loaded")) loadLines.push(t);
  if (process.env.SHOWLUA && /lua|script|boot/i.test(t))
    console.log("LOG", t.slice(0, 160));
  if (m.type() === "error" && process.env.VERBOSE)
    console.error("console.error:", t.slice(0, 200));
});
page.on("pageerror", (e) => console.error("pageerror", e.message));

await page.goto(`${base}/`);
if (
  await page.waitForSelector("#username", { timeout: 15000 }).catch(() => null)
) {
  await page.fill("#username", user);
  await page.fill('input[name="password"]', pass);
  await page.press('input[name="password"]', "Enter");
  await page.waitForURL((u) => !u.pathname.startsWith("/.auth"), {
    timeout: 30000,
  });
}
const ready = () =>
  page.waitForFunction(() => globalThis.sbRuntime?.ready === true, null, {
    timeout: 120000,
  });
// First load sets the sticky flags and warms caches (index, service worker off)
await page.goto(`${base}/?${flags}`);
await ready();
const bootMs = [];
for (let i = 0; i < 6; i++) {
  loadLines.length = 0;
  if (process.env.COLD) {
    // No compiled-script cache: parse and compile everything
    await page.evaluate(async () => {
      const kv = globalThis.client.ds.kv;
      const keys = [];
      for await (const e of kv.query({ prefix: ["luaCompiledScripts"] })) {
        keys.push(e.key);
      }
      await kv.batchDelete(keys);
    });
  }
  await page.reload();
  await ready();
  await page.waitForTimeout(500);
  const ms = await page.evaluate(() =>
    performance
      .getEntriesByType("measure")
      .filter((e) => e.name.startsWith("sb:"))
      .map((e) => [e.name, e.startTime, e.duration]),
  );
  if (process.env.SHOWMEASURES && i === 1)
    for (const [n, s, d] of ms.filter(
      (x) => !x[0].startsWith("sb:lua-script:"),
    ))
      console.log(n, Math.round(s), Math.round(d));
  const scripts = ms.filter((x) => x[0].startsWith("sb:lua-script:"));
  const first = Math.min(...scripts.map((x) => x[1])),
    last = Math.max(...scripts.map((x) => x[1] + x[2]));
  if (i > 0)
    bootMs.push({
      n: scripts.length,
      sum: Math.round(scripts.reduce((a, x) => a + x[2], 0)),
      span: Math.round(last - first),
      // The whole script load, including reading the compiled-script cache
      total: Math.round(
        ms.find((x) => x[0] === "sb:load-lua-scripts")?.[2] ?? Number.NaN,
      ),
    });
}
const cdp = await ctx.newCDPSession(page);
const heap = async () => {
  await cdp.send("HeapProfiler.enable");
  for (let i = 0; i < 3; i++) await cdp.send("HeapProfiler.collectGarbage");
  return (await cdp.send("Runtime.getHeapUsage")).usedSize;
};
const heapBoot = await heap();
const stats = () =>
  page.evaluate(() => {
    const s = globalThis.sbLuaCompiler?.compilerStats;
    return s ? { ...s } : null;
  });
let crawl = null,
  crawlMs = null,
  heapCrawl = null;
if (doCrawl) {
  crawl = {};
  const t0 = Date.now();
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
  crawlMs = Date.now() - t0;
  heapCrawl = await heap();
  fs.writeFileSync(`crawl_${mode}.json`, JSON.stringify(crawl, null, 1));
}
const med = (xs) => [...xs].sort((a, b) => a - b)[xs.length >> 1];
console.log(
  JSON.stringify({
    mode,
    bootMs,
    bootMedianSum: med(bootMs.map((b) => b.sum)),
    bootMedianSpan: med(bootMs.map((b) => b.span)),
    heapBootMB: +(heapBoot / 1048576).toFixed(1),
    heapCrawlMB: heapCrawl && +(heapCrawl / 1048576).toFixed(1),
    crawlMs,
    stats: await stats(),
  }),
);
await browser.close();
