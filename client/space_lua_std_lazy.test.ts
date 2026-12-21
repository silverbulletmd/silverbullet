// Guards that the bundled Library's lazy blocks stay lazy: nothing that runs
// at boot uses a name they define.
import { readdir, readFile } from "node:fs/promises";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { libraryFilePath } from "../build/build_lua_std.ts";
import { System } from "./plugos/system.ts";
import { SpaceLuaEnvironment } from "./space_lua.ts";
import { collectTooling } from "./tooling.ts";

vi.mock("./sandbox/widget_sandbox_iframe.ts", () => ({}));

const memory = new Map<string, string>();
beforeEach(() => {
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => memory.get(k) ?? null,
    setItem: (k: string, v: string) => memory.set(k, v),
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const SYSCALL_SOURCES = [
  "client/plugos/syscalls",
  "client/space_lua/syscalls.ts",
  "client/navigator/builtins.ts",
];

/**
 * A system with every syscall the client registers, each doing nothing
 * (`config.get` gives its default, an index query nothing), so the Std
 * scripts run at boot as in a client.
 */
async function stubbedSystem(): Promise<System<any>> {
  const names = new Set<string>();
  for (const source of SYSCALL_SOURCES) {
    const files = source.endsWith(".ts")
      ? [source]
      : (await readdir(source))
          .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
          .map((f) => `${source}/${f}`);
    for (const file of files) {
      const text = await readFile(file, "utf-8");
      for (const m of text.matchAll(/^\s+"((?:lua:)?\w+\.\w+)": \{/gm)) {
        names.add(m[1]);
        // navigator.ts aliases the view namespace
        names.add(m[1].replace(/^(lua:)?view\./, "$1navigator."));
      }
    }
  }
  const system = new System<any>();
  system.registerSyscalls(
    [],
    Object.fromEntries(
      [...names].map((name) => [
        name,
        {
          callback: (_ctx: unknown, ...args: unknown[]) =>
            name === "config.get"
              ? (args[1] ?? null)
              : name.startsWith("index.")
                ? []
                : null,
        },
      ]),
    ),
  );
  return system;
}

test("every lazy Std script is still lazy after boot", async () => {
  const files = [];
  for (const f of (await readdir("libraries/Library/Std", { recursive: true }))
    .filter((f) => f.endsWith(".md"))
    .sort()) {
    files.push({
      path: libraryFilePath(`Std/${f}`),
      lastModified: 0,
      text: await readFile(`libraries/Library/Std/${f}`, "utf-8"),
    });
  }
  const scripts = collectTooling(files).scripts;
  const sle = new SpaceLuaEnvironment(await stubbedSystem());
  await sle.reload(scripts);
  const records = sle.lastLoad!.scripts;
  // A script that failed may have stopped before it used a lazy name
  expect(
    records
      .filter((r) => r.status === "failed")
      .map((r) => `${r.ref}: ${r.status === "failed" && r.error}`),
  ).toEqual([]);
  const lazy = scripts.filter((s) => s.lazy).map((s) => s.ref);
  expect(lazy.length).toBeGreaterThan(0);
  const notLazy = records.filter(
    (r) => lazy.includes(r.ref) && r.status !== "lazy",
  );
  expect(notLazy.map((r) => `${r.ref}: ${r.status}`)).toEqual([]);
});
