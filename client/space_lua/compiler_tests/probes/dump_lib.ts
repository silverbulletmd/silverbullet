import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { extractSpaceLuaFromPageText } from "../../../space_lua_blocks_test_util.ts";

const root = new URL("../../../../libraries/Library", import.meta.url).pathname;
const out: any[] = [];
for (const f of readdirSync(root, { recursive: true }) as string[]) {
  if (!f.endsWith(".md")) continue;
  const lua = extractSpaceLuaFromPageText(
    readFileSync(resolve(root, f), "utf-8"),
  );
  if (lua) out.push({ ref: `Library/${f.replace(/\.md$/, "")}@0`, code: lua });
}
writeFileSync(
  new URL("lib_sources.json", import.meta.url),
  JSON.stringify(out),
);
console.log(out.length, "sources");
