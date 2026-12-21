// Benchmark: widget.new, widget.icon, template interpolation, DOM builder, and expression-string eval.
// Run: NODE_OPTIONS=--expose-gc npx tsx client/space_lua/compiler_tests/probes/widget_template_bench.ts
import { readFileSync } from "node:fs";
import { constants, PerformanceObserver } from "node:perf_hooks";
import { useFullIcons } from "../../../../plug-api/ui/icons/test_icons.ts";
import { iconSyscalls } from "../../../plugos/syscalls/icon.ts";
import { jsonschemaSyscalls } from "../../../plugos/syscalls/jsonschema.ts";
import { System } from "../../../plugos/system.ts";
import { extractSpaceLuaFromPageText } from "../../../space_lua_blocks_test_util.ts";
import { exposeSyscalls } from "../../../space_lua_api.ts";
import { evalExpressionString, evalStatement } from "../../compiler/compile.ts";
import { parseBlock } from "../../parse.ts";
import { jsToLuaValue, LuaEnv, LuaStackFrame } from "../../runtime.ts";
import { luaBuildStandardEnv } from "../../stdlib.ts";

function loadStdLua(relPath: string): string {
  const md = readFileSync(new URL(relPath, import.meta.url), "utf8");
  return extractSpaceLuaFromPageText(md);
}

class FakeEl {
  tag: string;
  attrs: Record<string, string> = {};
  children: any[] = [];
  constructor(tag: string) {
    this.tag = tag;
  }
  setAttribute(k: string, v: string) {
    this.attrs[k] = v;
  }
  appendChild(c: any) {
    this.children.push(c);
  }
}

async function setupEnv() {
  useFullIcons();
  const system = new System<any>();
  system.registerSyscalls([], iconSyscalls(), jsonschemaSyscalls());
  const env = new LuaEnv(luaBuildStandardEnv());
  exposeSyscalls(env, system);
  env.setLocal("js", {
    window: {
      document: {
        createElement: (tag: string) => new FakeEl(tag),
        createTextNode: (text: string) => ({ text }),
      },
    },
  });
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  for (const p of [
    "../../../../libraries/Library/Std/APIs/Widget.md",
    "../../../../libraries/Library/Std/APIs/Template.md",
    "../../../../libraries/Library/Std/APIs/DOM.md",
  ]) {
    await evalStatement(parseBlock(loadStdLua(p), { ref: p }), env, sf);
  }
  await evalStatement(
    parseBlock(
      `templates.item = template.new [==[* [[\${name}]] (\${tag}) #\${id}]==]`,
      { ref: "tpl" },
    ),
    env,
    sf,
  );
  env.setLocal(
    "luaRow",
    jsToLuaValue({ name: "Notes/Alpha", tag: "page", id: 42 }),
  );
  env.setLocal("jsRow", { name: "Notes/Alpha", tag: "page", id: 42 });
  return env;
}

function median(values: number[]): number {
  const s = values.slice().sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

async function bench(
  name: string,
  ops: number,
  fn: () => Promise<void> | void,
) {
  await fn(); // warmup + compile
  const gc = (globalThis as any).gc as (() => void) | undefined;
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
  const times: number[] = [];
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    await fn();
    times.push(performance.now() - t0);
  }
  await new Promise((r) => setTimeout(r, 20));
  obs.disconnect();
  const med = median(times);
  const opsPerSec = Math.round(ops / (med / 1000)).toLocaleString("en-US");
  const gcStr = gc ? `${String(scavenges).padStart(4)} GC` : "  n/a GC";
  console.log(
    `${name.padEnd(32)} ${med.toFixed(2).padStart(7)} ms  ${opsPerSec.padStart(11)} op/s  ${gcStr}`,
  );
}

async function main() {
  const globalEnv = await setupEnv();
  const luaCases: [string, number, string][] = [
    [
      "widget_new_html",
      10_000,
      `
      for i = 1, 10000 do
        widget.html("<b>hi</b>")
      end
      `,
    ],
    [
      "widget_icon",
      10_000,
      `
      for i = 1, 10000 do
        widget.icon("book")
      end
      `,
    ],
    [
      "template_interpolate_lua_table",
      5_000,
      `
      local tpl = templates.item
      local r = luaRow
      for i = 1, 5000 do
        tpl(r)
      end
      `,
    ],
    [
      "template_interpolate_js_obj",
      5_000,
      `
      local tpl = templates.item
      local r = jsRow
      for i = 1, 5000 do
        tpl(r)
      end
      `,
    ],
    [
      "dom_build_tree",
      5_000,
      `
      for i = 1, 5000 do
        dom.div { class = "card", dom.span { class = "title", dom.text("hi") } }
      end
      `,
    ],
  ];

  console.log(
    "Widget, template, DOM & expression benchmark (median of 5 runs)",
  );
  console.log("=".repeat(68));
  for (const [name, ops, lua] of luaCases) {
    const block = parseBlock(lua, { ref: name });
    await bench(name, ops, async () => {
      const env = new LuaEnv(globalEnv);
      const sf = LuaStackFrame.createWithGlobalEnv(env);
      await evalStatement(block, env, sf);
    });
  }

  const exprStr = "row.name .. ' #' .. row.id";
  const exprEnv = new LuaEnv(globalEnv);
  exprEnv.setLocal("row", { name: "Alpha", id: 7 });
  const exprSf = LuaStackFrame.createWithGlobalEnv(exprEnv);
  await bench("eval_expr_string", 5_000, async () => {
    for (let i = 0; i < 5_000; i++) {
      await evalExpressionString(exprStr, exprEnv, exprSf);
    }
  });
}

void main();
