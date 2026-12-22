// Where Lua parse time goes, per stage, over libraries/Library.
// Run from this folder after dump_lib.ts:
//   node --import ../../../../node_modules/tsx/dist/esm/index.mjs parse_profile.ts
import { readFileSync } from "node:fs";
import { lezerToParseTree } from "../../../markdown_parser/parse_tree.ts";
import { parseBlock } from "../../parse.ts";
// @ts-expect-error - Local generated JavaScript file without type definitions
import { parser } from "../../parse-lua.js";

const sources: { ref: string; code: string }[] = JSON.parse(
  readFileSync(new URL("lib_sources.json", import.meta.url), "utf8"),
);
const time = (label: string, f: () => void) => {
  for (let i = 0; i < 3; i++) f(); // warm
  const t0 = performance.now();
  for (let i = 0; i < 5; i++) f();
  console.log(
    label.padEnd(36),
    ((performance.now() - t0) / 5).toFixed(1),
    "ms",
  );
};
time("lezer parse", () => {
  for (const s of sources) parser.parse(s.code);
});
const trees = sources.map((s) => parser.parse(s.code));
time("lezerToParseTree", () => {
  sources.forEach((s, i) => lezerToParseTree(s.code, trees[i].topNode));
});
time("parseBlock (everything)", () => {
  for (const s of sources) parseBlock(s.code, { ref: s.ref });
});
