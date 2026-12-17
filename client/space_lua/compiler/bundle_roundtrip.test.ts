// The path compiled Space Lua ships through: chunk entry -> bundle text ->
// ES module import -> run. Covers every Space Lua block in libraries/ and
// every *_test.lua that lua.test.ts runs.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findToolBlocks } from "@silverbulletmd/silverbullet/lib/library_pages";
import { beforeAll, describe, expect, test } from "vitest";
import { parseMarkdown } from "../../markdown_parser/parser.ts";
import {
  type LuaTestCase,
  luaTestCases,
  runLuaTest,
} from "../lua_test_util.ts";
import { parseBlock } from "../parse.ts";
import { LuaEnv, LuaStackFrame } from "../runtime.ts";
import {
  bundleSource,
  type ChunkEntry,
  compileChunkEntry,
  entryId,
} from "./chunk_entry.ts";
import { runChunk } from "./compile.ts";
import * as rt from "./rt.ts";

const librariesDir = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../libraries",
);

type Item = { id: string; ref: string; code: string };

async function importBundle(text: string): Promise<{
  codegen: string;
  chunks: Record<string, ChunkEntry>;
}> {
  return await import(
    /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`
  );
}

function entryFor(item: Item): { id: string; source: string } {
  const compiled = compileChunkEntry(
    parseBlock(item.code, { ref: item.ref }),
    item.code,
  );
  const source = compiled.source();
  expect(source, item.ref).toBeDefined();
  return { id: item.id, source: source! };
}

function bundleOf(items: Item[]): string {
  const seen = new Map<string, string>();
  for (const item of items) {
    if (!seen.has(item.id)) seen.set(item.id, entryFor(item).source);
  }
  return bundleSource("test-codegen", [...seen]);
}

function libraryBlocks(): Item[] {
  const items: Item[] = [];
  const files = readdirSync(librariesDir, { recursive: true })
    .filter((f): f is string => typeof f === "string" && f.endsWith(".md"))
    .sort();
  for (const file of files) {
    const page = file.replace(/\.md$/, "");
    const tree = parseMarkdown(
      readFileSync(resolve(librariesDir, file), "utf8"),
    );
    findToolBlocks(tree)
      .filter((b) => b.fence === "space-lua")
      .forEach((b, i) => {
        items.push({
          id: entryId(page, b.code),
          ref: `${page}@${i}`,
          code: b.code,
        });
      });
  }
  return items;
}

describe("Library blocks through a bundle", () => {
  const items = libraryBlocks();
  let mod: Awaited<ReturnType<typeof importBundle>>;

  beforeAll(async () => {
    mod = await importBundle(bundleOf(items));
  });

  test("there are blocks", () => {
    expect(items.length).toBeGreaterThan(20);
  });

  test("bundle text is deterministic", () => {
    expect(bundleOf(items)).toBe(bundleOf([...items].reverse()));
    expect(bundleOf(items)).toBe(bundleOf(items));
  });

  test("every chunk is present, runnable and equals the in-memory one", () => {
    expect(mod.codegen).toBe("test-codegen");
    for (const item of items) {
      const entry = mod.chunks[item.id];
      expect(typeof entry, item.id).toBe("function");
      const loaded = entry(rt, item.ref, item.code);
      const direct = compileChunkEntry(
        parseBlock(item.code, { ref: item.ref }),
        item.code,
      );
      expect(loaded.ctx, item.ref).toEqual(direct.ctx);
      expect(typeof loaded.factory, item.ref).toBe("function");
      // Same generated code
      expect(loaded.factory.toString(), item.ref).toBe(
        direct.factory.toString(),
      );
      // Instantiating the body in an env works
      expect(typeof loaded.factory(new LuaEnv()), item.ref).toBe("function");
    }
  });
});

describe("Lua test scripts from a bundle", () => {
  const cases: LuaTestCase[] = luaTestCases();
  const items = new Map<string, Item>();
  for (const c of cases) {
    const path = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      c.luaPath,
    );
    const resolved = c.opts.isAbsolutePath ? c.luaPath : path;
    const code = readFileSync(resolved, "utf8");
    const page = `Test/${relative(resolve(librariesDir, ".."), resolved)}`;
    items.set(c.file, { id: entryId(page, code), ref: `${page}@0`, code });
  }
  let mod: Awaited<ReturnType<typeof importBundle>>;

  beforeAll(async () => {
    mod = await importBundle(bundleOf([...items.values()]));
  });

  for (const c of cases) {
    test(`[Lua bundle] ${c.file}`, async () => {
      const item = items.get(c.file)!;
      await runLuaTest(c.luaPath, {
        ...c.opts,
        execute: async (code, env) => {
          expect(code).toBe(item.code);
          const { factory, ctx } = mod.chunks[item.id](rt, item.ref, item.code);
          const sf = LuaStackFrame.createWithGlobalEnv(env, ctx);
          await runChunk(factory, ctx, env, sf);
        },
      });
    });
  }
});
