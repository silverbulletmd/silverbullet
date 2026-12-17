// Compiled code keeps Lua local names as JS names where it can (for
// debuggers). These must never clash with what the generated code relies on.
import { expect, test } from "vitest";
import { parseBlock } from "../parse.ts";
import { LuaEnv, LuaStackFrame } from "../runtime.ts";
import { luaBuildStandardEnv } from "../stdlib.ts";
import { evalStatement } from "./compile.ts";

const src = `
local function fact(n) if n <= 1 then return 1 end return n * fact(n - 1) end
local function count(n) local count = n return count end
local args, sf, Math, undefined, T, ENV, rt, A, B = 1, 2, 3, 4, 5, 6, 7, 8, 9
local new, class, this, delete, yield = 10, 11, 12, 13, 14
local total = args + sf + Math + undefined + T + ENV + rt + A + B
total = total + new + class + this + delete + yield
local V, P, R, C, I = 1, 2, 3, 4, 5
total = total + V + P + R + C + I - 15
local v = 0
local rows = {{x = 1}, {x = 2}, {x = 3}}
local picked = query[[from r = rows where r.x > v select r.x]]
local function setV() v = 2 end
setV()
local x = 1.5 % 1 + 7 // 2
local shadow = 1
do local shadow = 2 shadow = shadow + 1 end
do local shadow = shadow + 10 assert(shadow == 11) end
return fact(6), count(5), total, #picked, v, x, shadow
`;

async function run() {
  const env = new LuaEnv(luaBuildStandardEnv());
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  const r: any = await evalStatement(
    parseBlock(src, { ref: "naming" }),
    env,
    sf,
  );
  return JSON.stringify(r);
}

test("Lua local names that look like JS internals or keywords still work", async () => {
  const result = await run();
  expect(result).toContain("720");
  // Recorded from the compiler, which matched the interpreter here
  expect(result).toMatchSnapshot();
});
