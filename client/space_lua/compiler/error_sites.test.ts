import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, test, vi } from "vitest";
import { libraryFilePath } from "../../../build/build_lua_std.ts";
import { collectTooling } from "../../tooling.ts";
import type { LuaFunctionCallExpression } from "../ast.ts";
import { luaTestCases } from "../lua_test_util.ts";
import { parseBlock } from "../parse.ts";
import { LuaEnv, LuaStackFrame } from "../runtime.ts";
import { luaSourceFor, recordLuaSource } from "../source_registry.ts";
import { callShape, indexShape } from "./codegen_util.ts";
import {
  LazyShape,
  positions,
  SITE_CALL,
  SITE_INDEX,
  SITE_METHOD,
  type SiteKind,
  shapeAt,
  sites,
} from "./error_sites.ts";
import * as rt from "./rt.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SPACE_LUA_DIR = resolve(REPO_ROOT, "client/space_lua");

type Site = { node: any; kind: SiteKind };

/** Every call and index node of `code`, in walk order. */
function collectSites(code: string, ref: string): Site[] {
  const out: Site[] = [];
  const walk = (v: any) => {
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
      return;
    }
    if (!v || typeof v !== "object") return;
    if (v.type === "FunctionCall") {
      out.push({ node: v, kind: v.name ? SITE_METHOD : SITE_CALL });
    }
    if (v.type === "PropertyAccess" || v.type === "TableAccess") {
      out.push({ node: v, kind: SITE_INDEX });
    }
    for (const k in v) {
      if (k !== "ctx") walk(v[k]);
    }
  };
  walk(parseBlock(code, { ref }));
  return out;
}

function expected(s: Site) {
  return s.kind !== SITE_INDEX
    ? callShape(s.node as LuaFunctionCallExpression)
    : indexShape(s.node);
}

function expectRebuilds(code: string, ref: string): number {
  const found = collectSites(code, ref);
  const p = positions(
    ref,
    code,
    found.flatMap((s) => [s.node.ctx.from, s.node.ctx.to]),
  );
  found.forEach((s, i) => {
    expect(shapeAt(p, i, s.kind), `${ref} site ${i}`).toEqual(expected(s));
  });
  return found.length;
}

function libraryBlocks(): { ref: string; code: string }[] {
  const libraryDir = resolve(REPO_ROOT, "libraries");
  const files = readdirSync(resolve(libraryDir, "Library"), {
    recursive: true,
  })
    .filter((f): f is string => typeof f === "string" && f.endsWith(".md"))
    .map((f) => libraryFilePath(f))
    .sort()
    .map((path) => ({
      path,
      lastModified: 0,
      text: readFileSync(resolve(libraryDir, path), "utf-8"),
    }));
  return collectTooling(files).scripts;
}

describe("error sites", () => {
  test("rebuilds every call and index shape in the Library and Lua tests", () => {
    let count = 0;
    for (const block of libraryBlocks()) {
      count += expectRebuilds(block.code, block.ref);
    }
    for (const c of luaTestCases()) {
      const path = c.opts.isAbsolutePath
        ? c.luaPath
        : resolve(SPACE_LUA_DIR, c.luaPath);
      count += expectRebuilds(readFileSync(path, "utf-8"), c.file);
    }
    expect(count).toBeGreaterThan(10_000);
  });

  test("positions are UTF-16 offsets", () => {
    const code = 'local s = "héllo 🙂"\nlocal x = nil\nreturn x.y';
    const ref = "utf16";
    const from = code.indexOf("x.y");
    const p = positions(ref, code, [from, from + 3]);
    const node = collectSites(code, ref).find(
      (s) => s.node.type === "PropertyAccess",
    )!.node;
    const shape = shapeAt(p, 0, SITE_INDEX);
    expect(shape).toEqual(indexShape(node));
    expect(shape.object).toEqual({ type: "Variable", name: "x" });
    expect(shape.ctx).toEqual({ ref, from, to: from + 3 });
  });

  test("neighbours sharing a start offset resolve to the right node", () => {
    for (const code of ["a.b:c()", "return x[k].y", "t.f()()"]) {
      expect(expectRebuilds(code, code)).toBeGreaterThan(1);
    }
  });

  test("parses once per chunk instance", async () => {
    // This file's imports already bound error_sites.ts to the real parse.ts:
    // spy through a fresh copy of the module instead.
    vi.resetModules();
    const parse = vi.fn();
    vi.doMock("../parse.ts", async (importOriginal) => {
      const original = await importOriginal<typeof import("../parse.ts")>();
      parse.mockImplementation(original.parseBlock);
      return { ...original, parseBlock: parse };
    });
    try {
      const fresh = await import("./error_sites.ts");
      const code = "return a.b(c.d)";
      const found = collectSites(code, "once");
      const p = fresh.positions(
        "once",
        code,
        found.flatMap((s) => [s.node.ctx.from, s.node.ctx.to]),
      );
      expect(fresh.shapeAt(p, 0, found[0].kind)).toEqual(expected(found[0]));
      expect(fresh.shapeAt(p, 1, found[1].kind)).toEqual(expected(found[1]));
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock("../parse.ts");
      vi.resetModules();
    }
  });

  test("rebuilding a shape leaves the source registry alone", () => {
    const ref = "Registry@0";
    const oldCode = "local t = {}\nreturn t.f()";
    const newCode = "-- edited\nreturn 1";
    recordLuaSource(ref, newCode);
    const found = collectSites(oldCode, ref);
    recordLuaSource(ref, newCode);
    const p = positions(
      ref,
      oldCode,
      found.flatMap((s) => [s.node.ctx.from, s.node.ctx.to]),
    );
    expect(shapeAt(p, 0, found[0].kind)).toEqual(expected(found[0]));
    expect(luaSourceFor(ref)).toBe(newCode);
  });

  test("keeps the rebuilt shapes, not the parsed chunk", async () => {
    setFlagsFromString("--expose-gc");
    const gc: () => void = runInNewContext("gc");
    vi.resetModules();
    // Every node of the parsed chunk, weakly (not their small ctx objects,
    // which shapes share)
    let tree: WeakRef<object>[] = [];
    const nodesOf = (v: any): object[] =>
      Array.isArray(v)
        ? v.flatMap(nodesOf)
        : v && typeof v === "object"
          ? [
              v,
              ...Object.entries(v).flatMap(([k, x]) =>
                k === "ctx" ? [] : nodesOf(x),
              ),
            ]
          : [];
    vi.doMock("../parse.ts", async (importOriginal) => {
      const original = await importOriginal<typeof import("../parse.ts")>();
      return {
        ...original,
        parseBlock: (...args: Parameters<typeof original.parseBlock>) => {
          const block = original.parseBlock(...args);
          tree = nodesOf(block).map((n) => new WeakRef(n));
          return block;
        },
      };
    });
    try {
      const fresh = await import("./error_sites.ts");
      const code = "local t = {}\nreturn t.a.b(t.c)";
      const found = collectSites(code, "gc");
      const p = fresh.positions(
        "gc",
        code,
        found.flatMap((s) => [s.node.ctx.from, s.node.ctx.to]),
      );
      expect(fresh.shapeAt(p, 0, found[0].kind)).toEqual(expected(found[0]));
      expect(tree.length).toBeGreaterThan(10);
      // WeakRef targets survive until the current job ends
      await new Promise((resolve) => setTimeout(resolve, 0));
      gc();
      expect(tree.filter((r) => r.deref() !== undefined)).toEqual([]);
      // Shapes still resolve after the tree is gone
      found.forEach((s, i) => {
        expect(fresh.shapeAt(p, i, s.kind)).toEqual(expected(s));
      });
    } finally {
      vi.doUnmock("../parse.ts");
      vi.resetModules();
    }
  });

  test("lazy shapes resolve their fields from source", () => {
    const code = "return a.b:c()";
    const found = collectSites(code, "lazy");
    const p = positions(
      "lazy",
      code,
      found.flatMap((s) => [s.node.ctx.from, s.node.ctx.to]),
    );
    const lazy = sites(
      p,
      found.flatMap((s, i) => [i, s.kind]),
    );
    found.forEach((s, i) => {
      const want: any = expected(s);
      expect(lazy[i].ctx).toEqual({ ref: "lazy", ...s.node.ctx });
      expect(lazy[i].type).toEqual(want.type);
      expect(lazy[i].object).toEqual(want.object);
      expect(lazy[i].prefix).toEqual(want.prefix);
      expect(lazy[i].name).toEqual(want.name);
    });
  });

  test("falls back without code", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const p = positions("gone", undefined, [7, 10]);
      expect(p.ctxs).toEqual([{ ref: "gone", from: 7, to: 10 }]);
      expect(shapeAt(p, 0, SITE_INDEX)).toBeUndefined();
      const lazy = new LazyShape(p, 0, SITE_INDEX);
      expect(lazy.object).toEqual({ type: "Nil" });
      expect(lazy.object).toEqual({ type: "Nil" });
      expect(lazy.ctx).toBe(p.ctxs[0]);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test("rt's nil errors read lazy shapes, with and without source", () => {
    const messageOf = (f: () => unknown) => {
      try {
        f();
      } catch (e: any) {
        return e.message;
      }
      throw new Error("no error");
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const code = "return x.y, a.b:c(), f()";
      const found = collectSites(code, "rt");
      const flat = found.flatMap((s) => [s.node.ctx.from, s.node.ctx.to]);
      const kinds = found.flatMap((s, i) => [i, s.kind]);
      const env = new LuaEnv();
      const sf = LuaStackFrame.createWithGlobalEnv(env);
      const run = (S: LazyShape[]) => {
        const xy = found.findIndex(
          (s) => s.kind === SITE_INDEX && s.node.object.name === "x",
        );
        const method = found.findIndex((s) => s.node.name === "c");
        const call = found.findIndex(
          (s) => s.kind === SITE_CALL && s.node.prefix.name === "f",
        );
        return [
          messageOf(() => rt.index(null, "y", S[xy], env, sf)),
          messageOf(() => rt.method(null, "c", S[method], env, sf)),
          messageOf(() => rt.nilCall(S[call], env, sf)),
        ];
      };
      expect(run(rt.sites(rt.positions("rt", code, flat), kinds))).toEqual([
        "attempt to index a nil value (global 'x')",
        "attempt to index a nil value (field 'b')",
        "attempt to call a nil value (global 'f')",
      ]);
      expect(run(rt.sites(rt.positions("rt", undefined, flat), kinds))).toEqual(
        [
          "attempt to index a nil value",
          "attempt to index a nil value",
          "attempt to call a nil value",
        ],
      );
    } finally {
      warn.mockRestore();
    }
  });

  test("a method call site without source gives the index message", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const env = new LuaEnv();
      const sf = LuaStackFrame.createWithGlobalEnv(env);
      const [method] = sites(positions("gone", undefined, [7, 14]), [
        0,
        SITE_METHOD,
      ]);
      let message: string | undefined;
      try {
        void rt.method(null, "c", method, env, sf);
      } catch (e: any) {
        message = e.message;
      }
      expect(message).toBe("attempt to index a nil value");
    } finally {
      warn.mockRestore();
    }
  });

  test("warns once per chunk when positions match no node", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const p = positions("stale", "return a.b", [0, 3, 1, 4]);
      const [s0, s1] = sites(p, [0, SITE_INDEX, 1, SITE_INDEX]);
      expect(s0.object).toEqual({ type: "Nil" });
      expect(s1.object).toEqual({ type: "Nil" });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
