// End-to-end benchmark for Space Lua -> Syscall and Space Lua -> JS/DOM interop.
// Run: NODE_OPTIONS=--expose-gc npx tsx client/space_lua/compiler_tests/probes/syscall_bench.ts
import { constants, PerformanceObserver } from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";
import { useFullIcons } from "../../../../plug-api/ui/icons/test_icons.ts";
import { Config } from "../../../config.ts";
import { configSyscalls } from "../../../plugos/syscalls/config.ts";
import { iconSyscalls } from "../../../plugos/syscalls/icon.ts";
import { System } from "../../../plugos/system.ts";
import { exposeSyscalls } from "../../../space_lua_api.ts";
import { evalStatement } from "../../compiler/compile.ts";
import { parseBlock } from "../../parse.ts";
import { renderThread } from "../../render_thread.ts";
import { LuaEnv, LuaStackFrame } from "../../runtime.ts";
import { luaBuildStandardEnv } from "../../stdlib.ts";

type Case = {
  name: string;
  ops: number;
  lua: string;
  tracked?: boolean;
  expect?: unknown;
};

const cases: Case[] = [
  {
    name: "syscall_0arg",
    ops: 20_000,
    expect: 20_000,
    lua: `
      local sum = 0
      for i = 1, 20000 do
        if editor.getCurrentPage() then sum = sum + 1 end
      end
      return sum
    `,
  },
  {
    name: "syscall_2arg_prim",
    ops: 20_000,
    expect: 20_000,
    lua: `
      local sum = 0
      for i = 1, 20000 do
        if config.get("foo", true) then sum = sum + 1 end
      end
      return sum
    `,
  },
  {
    name: "syscall_dependsOn_tracked",
    ops: 10_000,
    tracked: true,
    expect: 10_000,
    lua: `
      local sum = 0
      for i = 1, 10000 do
        if demo.read("x") then sum = sum + 1 end
      end
      return sum
    `,
  },
  {
    name: "syscall_dependsOn_untracked",
    ops: 20_000,
    expect: 20_000,
    lua: `
      local sum = 0
      for i = 1, 20000 do
        if demo.read("x") then sum = sum + 1 end
      end
      return sum
    `,
  },
  {
    name: "syscall_lua_native",
    ops: 10_000,
    lua: `
      for i = 1, 10000 do
        config.setLuaValue("k", 42)
      end
    `,
  },
  {
    name: "syscall_icon_svg",
    ops: 10_000,
    expect: 10_000,
    lua: `
      local sum = 0
      for i = 1, 10000 do
        if icon.svg("book") then sum = sum + 1 end
      end
      return sum
    `,
  },
  {
    name: "syscall_table_arg",
    ops: 5_000,
    lua: `
      for i = 1, 5000 do
        config.merge({"a", "b"}, {x = 1})
      end
    `,
  },
  {
    name: "js_prop_read",
    ops: 50_000,
    expect: 150_000,
    lua: `
      local p = jsObj
      local sum = 0
      for i = 1, 50000 do
        local n = p.name
        local c = p.count
        local x = p.nested.x
        if n then sum = sum + c + x end
      end
      return sum
    `,
  },
  {
    name: "js_method_call_0arg",
    ops: 20_000,
    lua: `
      local e = jsEvent
      for i = 1, 20000 do
        e.preventDefault()
      end
      return e.calls
    `,
  },
  {
    name: "js_method_call_2arg",
    ops: 20_000,
    lua: `
      local node = jsNode
      local x = "card"
      for i = 1, 20000 do
        node.setAttribute("class", x)
      end
      return node.calls
    `,
  },
  {
    name: "js_callback_convert",
    ops: 10_000,
    lua: `
      local t = jsTarget
      local cb = function(e) return e end
      for i = 1, 10000 do
        t.addEventListener("click", cb)
      end
      return t.calls
    `,
  },
];

class FakeEvent {
  calls = 0;
  preventDefault() {
    if (this instanceof FakeEvent) this.calls++;
  }
}

class FakeNode {
  calls = 0;
  lastName = "";
  lastValue = "";
  setAttribute(name: string, value: string) {
    if (this instanceof FakeNode) {
      this.calls++;
      this.lastName = name;
      this.lastValue = value;
    }
  }
}

class FakeTarget {
  calls = 0;
  lastHandler: any = null;
  addEventListener(_type: string, handler: any) {
    if (this instanceof FakeTarget) {
      this.calls++;
      this.lastHandler = handler;
    }
  }
}

function setupEnv() {
  useFullIcons();
  const config = new Config();
  const system = new System<any>();
  system.registerSyscalls([], configSyscalls(config), iconSyscalls(), {
    "editor.getCurrentPage": {
      callback: () => "Home",
      description: "Test page getter.",
    },
    "demo.read": {
      callback: (_ctx: any, name: string) => `v:${name}`,
      dependsOn: (name: string) => [`demo:${name}`],
      description: "Test tracked getter.",
    },
  });
  const env = new LuaEnv(luaBuildStandardEnv());
  exposeSyscalls(env, system);
  env.setLocal("jsObj", { name: "Alpha", count: 1, nested: { x: 2 } });
  env.setLocal("jsEvent", new FakeEvent());
  env.setLocal("jsNode", new FakeNode());
  env.setLocal("jsTarget", new FakeTarget());
  return { env, config };
}

function median(values: number[]): number {
  const s = values.slice().sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

async function runCase(c: Case, globalEnv: LuaEnv) {
  const block = parseBlock(c.lua, {});
  const runOnce = async () => {
    if (c.tracked) {
      let seen = 0;
      const { env, sf } = renderThread(globalEnv, null, {
        track: () => {
          seen++;
        },
      });
      const res = await evalStatement(block, env, sf);
      if (c.expect !== undefined && res?.values?.[0] !== c.expect) {
        throw new Error(
          `${c.name}: expected ${c.expect}, got ${res?.values?.[0]}`,
        );
      }
      return seen;
    }
    const env = new LuaEnv(globalEnv);
    const sf = LuaStackFrame.createWithGlobalEnv(env);
    const res = await evalStatement(block, env, sf);
    if (c.expect !== undefined && res?.values?.[0] !== c.expect) {
      throw new Error(
        `${c.name}: expected ${c.expect}, got ${res?.values?.[0]}`,
      );
    }
    return 0;
  };

  // Warmup + compile
  await runOnce();

  const gc = (globalThis as any).gc as (() => void) | undefined;
  const times: number[] = [];
  const RUNS = 5;

  if (gc) gc();
  let scavenges = 0;
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      if ((e as any).detail?.kind === constants.NODE_PERFORMANCE_GC_MINOR) {
        scavenges++;
      }
    }
  });
  obs.observe({ entryTypes: ["gc"] });

  const heapBefore = getHeapStatistics().total_allocated_bytes;
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    await runOnce();
    times.push(performance.now() - t0);
  }
  const allocated = getHeapStatistics().total_allocated_bytes - heapBefore;
  await new Promise((r) => setTimeout(r, 20));
  obs.disconnect();

  const medMs = median(times);
  const opsPerSec = c.ops / (medMs / 1000);
  const bytesPerOp = Number.isFinite(allocated)
    ? Math.round(allocated / (c.ops * RUNS))
    : NaN;
  const gcStr = gc ? `${String(scavenges).padStart(4)} GC` : "  n/a GC";
  const allocStr = Number.isFinite(bytesPerOp)
    ? `${String(bytesPerOp).padStart(6)} B/op`
    : "   n/a B/op";
  console.log(
    `${c.name.padEnd(28)} ${medMs.toFixed(2).padStart(7)} ms  ${Math.round(opsPerSec).toLocaleString("en-US").padStart(12)} op/s  ${gcStr}  ${allocStr}`,
  );
}

async function main() {
  const { env } = setupEnv();
  console.log(
    "Space Lua syscall & JS/DOM interop benchmark (median of 5 runs)",
  );
  console.log("=".repeat(82));
  for (const c of cases) {
    await runCase(c, env);
  }
}

void main();
