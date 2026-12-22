// Ad-hoc profiling harness (not a test): node --import tsx qprof.probe.ts

import { parseBlock } from "../../parse.ts";
import { LuaEnv, LuaStackFrame } from "../../runtime.ts";
import { luaBuildStandardEnv } from "../../stdlib.ts";
import { evalStatement } from "../../compiler/compile.ts";

const mode = "compiled";
const env = new LuaEnv(luaBuildStandardEnv());
const sf = LuaStackFrame.createWithGlobalEnv(env);
const setup = parseBlock(
  `
rows = {}
for i = 1, 5000 do rows[i] = {name = "item" .. i, value = i % 17, tags = {"a", "b"}} end
`,
  {},
);
const q = parseBlock(
  `
local r = query[[
  from p = rows
  where p.value > 3 and p.name ~= "item7" and #p.tags == 2
  select {n = p.name, v = p.value * 2}
]]
return #r
`,
  {},
);
const qo = parseBlock(
  `
local r = query[[
  from p = rows
  order by p.value desc, p.name
]]
return #r
`,
  {},
);
const run = (b: any) => evalStatement(b, env, sf);
await run(setup);
for (const [name, b] of [
  ["where+select", q],
  ["order by", qo],
] as const) {
  for (let i = 0; i < 5; i++) await run(b);
  const t0 = performance.now();
  for (let i = 0; i < 30; i++) await run(b);
  console.log(mode, name, ((performance.now() - t0) / 30).toFixed(2), "ms");
}
