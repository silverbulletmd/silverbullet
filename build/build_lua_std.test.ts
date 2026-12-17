import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, expect, test } from "vitest";
import { entryId } from "../client/space_lua/compiler/chunk_entry.ts";
import { runChunk } from "../client/space_lua/compiler/compile.ts";
import * as rt from "../client/space_lua/compiler/rt.ts";
import { LuaEnv, LuaStackFrame } from "../client/space_lua/runtime.ts";
import { luaBuildStandardEnv } from "../client/space_lua/stdlib.ts";
import { buildLuaStdBundle, libraryFilePath } from "./build_lua_std.ts";

const dir = await mkdtemp(join(tmpdir(), "lua-std-"));
afterAll(() => rm(dir, { recursive: true, force: true }));

const A = "return 1 + 2";
const B = "return 'b'";

test("bundles every space-lua block of the libraries", async () => {
  await mkdir(join(dir, "Library"), { recursive: true });
  await writeFile(
    join(dir, "Library/T.md"),
    `# T\n\n\`\`\`space-lua\n${A}\n\`\`\`\n\ntext\n\n\`\`\`space-lua\n${B}\n\`\`\`\n\n\`\`\`space-lua\n${A}\n\`\`\`\n`,
  );
  const { fileName, body } = await buildLuaStdBundle(dir, "CODEGEN1");
  expect(fileName).toMatch(/^lua-std-[0-9A-F]{8}\.js$/);
  const idA = JSON.stringify(entryId("Library/T", A));
  const idB = JSON.stringify(entryId("Library/T", B));
  expect(body).toContain(idA);
  expect(body).toContain(idB);
  // Same code twice on a page: one entry
  expect(body.split(idA).length).toBe(2);

  const file = join(dir, "bundle.mjs");
  await writeFile(file, body);
  const mod = await import(pathToFileURL(file).href);
  expect(mod.codegen).toBe("CODEGEN1");
  const { factory, ctx } = mod.chunks[JSON.parse(idA)](rt, "Library/T@10");
  const env = new LuaEnv(luaBuildStandardEnv());
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  const r: any = await runChunk(factory, ctx, env, sf);
  expect(r.values).toEqual([3]);
});

const LAZY =
  "-- lazy: true\nlz = lz or {}\nfunction lz.hello() return 'hi' end";
const EAGER = "return 'eager'";

async function libraryWith(name: string, pages: Record<string, string>) {
  const root = join(dir, name);
  await mkdir(join(root, "Library"), { recursive: true });
  for (const [page, text] of Object.entries(pages)) {
    await writeFile(join(root, `Library/${page}.md`), text);
  }
  return root;
}

const block = (code: string) => `\`\`\`space-lua\n${code}\n\`\`\`\n`;

test("lazy blocks become chunk files listed in the bundle's lazy table", async () => {
  const root = await libraryWith("lazy", {
    L: `# L\n\n${block(LAZY)}\n${block(EAGER)}`,
  });
  const { body, chunks } = await buildLuaStdBundle(root, "CODEGEN1");
  const lazyId = entryId("Library/L", LAZY);
  const eagerId = entryId("Library/L", EAGER);

  const file = join(root, "bundle.mjs");
  await writeFile(file, body);
  const mod = await import(pathToFileURL(file).href);
  expect(Object.keys(mod.chunks)).toEqual([eagerId]);
  expect(Object.keys(mod.lazy)).toEqual([lazyId]);
  const { defines, url } = mod.lazy[lazyId];
  expect(JSON.parse(defines).names).toEqual([
    expect.objectContaining({ kind: "function", path: ["lz", "hello"] }),
  ]);
  expect(url).toMatch(/^\.client\/lua-chunk-[0-9a-f]{16}\.js$/);
  // The url names a file of the output
  expect(chunks.map((c) => `.client/${c.fileName}`)).toEqual([url]);

  const chunkFile = join(root, chunks[0].fileName);
  await writeFile(chunkFile, chunks[0].body);
  const chunk = await import(pathToFileURL(chunkFile).href);
  expect(chunk.codegen).toBe("CODEGEN1");
  expect(chunk.id).toBe(lazyId);
  const { factory } = chunk.entry(rt, "Library/L@5", LAZY);
  expect(typeof factory).toBe("function");
});

test("a lazy chunk's file name changes with its content", async () => {
  const root = await libraryWith("names", { L: `# L\n\n${block(LAZY)}` });
  const name = async (codegen: string) =>
    (await buildLuaStdBundle(root, codegen)).chunks[0].fileName;
  expect(await name("C1")).toBe(await name("C1"));
  expect(await name("C1")).not.toBe(await name("C2"));
});

test("a Std lazy block with lint warnings fails the build", async () => {
  const root = await libraryWith("bad", {
    Bad: block("-- lazy: true\nfunction badFn() end\ntag.define{name = 'x'}"),
  });
  await expect(buildLuaStdBundle(root, "C")).rejects.toThrow(
    /Library\/Bad@\d+.*tag\.define/s,
  );
});

test("library file paths use / whatever the platform's separator", () => {
  expect(libraryFilePath("Std\\APIs\\Foo.md", "\\")).toBe(
    "Library/Std/APIs/Foo.md",
  );
  expect(libraryFilePath("Std/APIs/Foo.md", "/")).toBe(
    "Library/Std/APIs/Foo.md",
  );
});

test("the Std bundle stays under 812 KB", async () => {
  const { body, chunks } = await buildLuaStdBundle("libraries", "SIZE");
  // The widgets are lazy: their code is in chunk files, not the bundle
  expect(chunks.length).toBeGreaterThan(0);
  const size = Buffer.byteLength(body, "utf8");
  console.log(`Std bundle size: ${size} bytes (UTF-8)`);
  expect(size).toBeLessThan(812_000);
}, 120_000);
