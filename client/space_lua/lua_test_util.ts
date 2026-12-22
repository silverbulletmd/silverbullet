import { readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateObject } from "../plugos/syscalls/jsonschema.ts";
import { extractSpaceLuaFromPageText } from "../space_lua_blocks_test_util.ts";
import { evalStatement } from "./compiler/compile.ts";
import { parseBlock } from "./parse.ts";
import { LuaEnv, LuaRuntimeError, LuaStackFrame, LuaTable } from "./runtime.ts";
import { luaBuildStandardEnv } from "./stdlib.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));

export type LuaTestCase = {
  file: string;
  luaPath: string;
  opts: { isAbsolutePath?: boolean; preloadMdPath?: string };
};

/**
 * Every `*_test.lua` in client/space_lua and Library/Std/APIs, with how to run
 * it. Shared by lua.test.ts (sync) and compiler/async_shadow.test.ts.
 */
export function luaTestCases(): LuaTestCase[] {
  const cases: LuaTestCase[] = [];
  const files = readdirSync(__dirname, { recursive: true })
    .filter(
      (f): f is string => typeof f === "string" && f.endsWith("_test.lua"),
    )
    .sort();
  for (const file of files)
    cases.push({ file, luaPath: `./${file}`, opts: {} });

  const libraryApisDir = resolve(__dirname, "../../libraries/Library/Std/APIs");
  const libraryTestFiles = readdirSync(libraryApisDir, { recursive: true })
    .filter(
      (f): f is string => typeof f === "string" && f.endsWith("_test.lua"),
    )
    .sort();
  for (const file of libraryTestFiles) {
    // A test file may declare its companion library .md explicitly via a header
    // comment on (any of) its first lines, e.g. "-- companion: Code Widget.md".
    // This is required for multi-word library pages that the derivation below
    // cannot reach.
    const testSource = readFileSync(resolve(libraryApisDir, file), "utf-8");
    const companionMatch = testSource.match(/^--\s*companion:\s*(.+?)\s*$/m);
    let libraryMdPath: string;
    if (companionMatch) {
      libraryMdPath = resolve(libraryApisDir, companionMatch[1]);
    } else {
      // Derive the companion page from the first snake_case segment. Multi-word
      // page names require the explicit companion header above.
      const libraryName = file
        .replace(/_test\.lua$/, "")
        .split("_")[0]
        .replace(/^./, (c) => c.toUpperCase());
      libraryMdPath = resolve(libraryApisDir, `${libraryName}.md`);
    }
    cases.push({
      file,
      luaPath: resolve(libraryApisDir, file),
      opts: { isAbsolutePath: true, preloadMdPath: libraryMdPath },
    });
  }
  return cases;
}

/**
 * Runs a test script. `execute` replaces how the script itself is compiled and
 * run (default: the in-memory path); the Library preload always compiles in
 * memory.
 */
export async function runLuaTest(
  luaPath: string,
  opts: {
    isAbsolutePath?: boolean;
    preloadMdPath?: string;
    execute?: (code: string, env: LuaEnv) => Promise<unknown>;
  } = {},
) {
  if (
    typeof globalThis.client !== "undefined" &&
    globalThis.client &&
    typeof globalThis.client === "object"
  ) {
    if (
      !globalThis.client.config ||
      typeof globalThis.client.config.get !== "function"
    ) {
      try {
        Object.defineProperty(globalThis.client, "config", {
          value: {
            get(_key: string, fallback: unknown) {
              return fallback ?? {};
            },
          },
          configurable: true,
          writable: true,
        });
      } catch {
        // ignore
      }
    }
  } else {
    (globalThis as any).client = {
      config: {
        get(_key: string, fallback: unknown) {
          return fallback ?? {};
        },
      },
    };
  }

  const resolvedPath = opts.isAbsolutePath
    ? luaPath
    : fileURLToPath(new URL(luaPath, import.meta.url));
  const luaFile = await readFile(resolvedPath, "utf-8");
  const env = new LuaEnv(luaBuildStandardEnv());

  if (opts.preloadMdPath) {
    const jsonschemaTbl = new LuaTable();
    await jsonschemaTbl.set("validateObject", (schema: any, obj: any) =>
      validateObject(schema, obj),
    );
    env.set("jsonschema", jsonschemaTbl);

    // Keep config values in Lua form so library function fields survive set/get.
    const configStore = new Map<string, unknown>();
    const pathToKey = (path: unknown): string => {
      if (path instanceof LuaTable) {
        const parts: string[] = [];
        for (let i = 1; i <= path.length; i++) {
          parts.push(String(path.get(i)));
        }
        return parts.join("\0");
      }
      return String(path).split(".").join("\0");
    };
    const configTbl = new LuaTable();
    await configTbl.set("set", (path: unknown, value: unknown) => {
      configStore.set(pathToKey(path), value);
    });
    await configTbl.set("get", (path: unknown, defaultValue: unknown) => {
      const key = pathToKey(path);
      return configStore.has(key)
        ? configStore.get(key)
        : (defaultValue ?? null);
    });
    env.set("config", configTbl);

    let mdText: string;
    try {
      mdText = await readFile(opts.preloadMdPath, "utf-8");
    } catch {
      throw new Error(`Library preload file not found: ${opts.preloadMdPath}`);
    }
    const libLua = extractSpaceLuaFromPageText(mdText);
    if (libLua) {
      const libChunk = parseBlock(libLua, {});
      const libSf = LuaStackFrame.createWithGlobalEnv(env, libChunk.ctx);
      await evalStatement(libChunk, env, libSf);
    }
  }

  try {
    if (opts.execute) {
      await opts.execute(luaFile, env);
    } else {
      const chunk = parseBlock(luaFile, {});
      const sf = LuaStackFrame.createWithGlobalEnv(env, chunk.ctx);
      await evalStatement(chunk, env, sf);
    }
  } catch (e: any) {
    // A plain Error: vitest cannot serialize a LuaRuntimeError (its stack
    // frames are too deep) and kills the worker instead of failing the test.
    const message =
      e instanceof LuaRuntimeError
        ? e.toPrettyString(luaFile)
        : (e?.stack ?? String(e));
    throw new Error(`Error evaluating ${luaPath}:\n${message}`);
  }
}
