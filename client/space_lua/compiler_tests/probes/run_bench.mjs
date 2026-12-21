import { createRequire } from "node:module";

const require = createRequire(
  new URL("../../../../package.json", import.meta.url),
);
const pw = require("playwright");
const page_url = `file://${process.cwd()}/bench.html`;
const configs = [
  ["chromium", pw.chromium, {}],
  ["webkit", pw.webkit, {}],
  [
    "webkit-nojit",
    pw.webkit,
    { env: { ...process.env, JSC_useJIT: "false", __XPC_JSC_useJIT: "false" } },
  ],
];
const want = process.argv[2];
const all = {};
for (const [name, bt, opts] of configs) {
  if (want && want !== name) continue;
  const b = await bt.launch(opts);
  const p = await b.newPage();
  p.on("pageerror", (e) => console.error(name, "pageerror", e.message));
  await p.goto(page_url);
  await p.waitForFunction(() => globalThis.benchReady);
  const reps = 5;
  const r = await p.evaluate((reps) => globalThis.runBench(reps), reps);
  all[name] = r;
  console.log(`\n== ${name}`);
  for (const x of r)
    console.log(
      `${x.name.padEnd(44)} interp ${x.interp == null ? "    -   " : x.interp.toFixed(1).padStart(8)}  comp ${x.comp == null ? "    -   " : x.comp.toFixed(1).padStart(8)}  ${x.comp ? `${(x.interp / x.comp).toFixed(2)}x` : ""}`,
    );
  await b.close();
}
const fs = await import("node:fs");
fs.writeFileSync(`bench_${want || "all"}.json`, JSON.stringify(all, null, 1));
