import { createRequire } from "node:module";

const require = createRequire(
  new URL("../../../../package.json", import.meta.url),
);
const pw = require("playwright");
const url = `file://${process.cwd()}/compile.html`;
for (const [name, bt, opts] of [
  ["chromium", pw.chromium, {}],
  ["webkit", pw.webkit, {}],
  [
    "webkit-nojit",
    pw.webkit,
    { env: { ...process.env, __XPC_JSC_useJIT: "false" } },
  ],
]) {
  const b = await bt.launch(opts);
  const p = await b.newPage();
  await p.goto(url);
  await p.waitForFunction(() => globalThis.probeReady);
  const r = await p.evaluate(() => globalThis.runCompileProbe());
  console.log(
    name,
    JSON.stringify(
      { r0: r.round0, r2: r.round2, KB: Math.round(r.chars / 1024) },
      (_k, v) => (typeof v === "number" ? Math.round(v) : v),
    ),
  );
  await b.close();
}
