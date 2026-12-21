import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { sep as pathSep } from "node:path";
import { hasLazyMarker } from "../plug-api/lib/library_pages.ts";
import {
  bundleSource,
  chunkModuleSource,
  compileChunkEntry,
  entryId,
} from "../client/space_lua/compiler/chunk_entry.ts";
import {
  analyzeDefines,
  encodeDefines,
} from "../client/space_lua/compiler/defines.ts";
import { lazyWarnings } from "../client/space_lua/compiler/lazy_lint.ts";
import { parseBlock } from "../client/space_lua/parse.ts";
import { collectTooling } from "../client/tooling.ts";

/**
 * Compiles every `space-lua` block of the bundled libraries into one ES module
 * of entries (see client/space_lua/compiler/chunk_entry.ts). `libraryDir`
 * holds the `Library/` folder (`libraries` in the repo), so a file
 * `<libraryDir>/Library/Std/Foo.md` is the page `Library/Std/Foo`, as at
 * runtime. The file name carries a hash of the body, so it is immutable
 * (server/src/handlers/bundle.rs is_content_hashed). Blocks whose constants
 * can't be stored are left out: the client compiles those itself.
 *
 * A lazy block (`-- lazy: true`) is not in the bundle's `chunks` but in its
 * `lazy` table, and gets a chunk file of its own (`chunks`), to be written
 * next to the bundle in `.client/`, which the service worker precaches; its
 * name carries a hash of its body, as the bundle's does. A
 * lazy block with any lint warning (lazyWarnings) fails the build.
 */
export async function buildLuaStdBundle(
  libraryDir: string,
  codegen: string,
): Promise<{
  fileName: string;
  body: string;
  chunks: { fileName: string; body: string }[];
}> {
  const files = [];
  const paths = (await readdir(`${libraryDir}/Library`, { recursive: true }))
    .filter((f) => f.endsWith(".md"))
    .map((f) => libraryFilePath(f))
    .sort();
  for (const path of paths) {
    files.push({
      path,
      lastModified: 0,
      text: await readFile(`${libraryDir}/${path}`, "utf-8"),
    });
  }
  const entries = new Map<string, string>();
  const lazy = new Map<string, [defines: string, url: string]>();
  const chunks: { fileName: string; body: string }[] = [];
  for (const block of collectTooling(files).scripts) {
    const id = entryId(block.page, block.code);
    if (entries.has(id) || lazy.has(id)) continue;
    const parsed = parseBlock(block.code, { ref: block.ref });
    const isLazy = hasLazyMarker(block.code);
    if (isLazy) {
      const warnings = lazyWarnings(parsed, block.code, block.page);
      if (warnings.length > 0) {
        throw new Error(
          `Lazy Std block ${block.ref}: ${warnings.map((w) => w.message).join("; ")}`,
        );
      }
    }
    const source = compileChunkEntry(parsed, block.code).source();
    if (source === undefined) continue;
    if (!isLazy) {
      entries.set(id, source);
      continue;
    }
    // Named by its body (codegen, id and code), so a changed chunk gets a new name
    const chunkBody = chunkModuleSource(codegen, id, source);
    const fileName = `lua-chunk-${createHash("sha256").update(chunkBody).digest("hex").slice(0, 16)}.js`;
    lazy.set(id, [
      encodeDefines(analyzeDefines(parsed)),
      `.client/${fileName}`,
    ]);
    chunks.push({ fileName, body: chunkBody });
  }
  const body = bundleSource(
    codegen,
    [...entries],
    [...lazy].map(([id, [defines, url]]) => [id, defines, url]),
  );
  const hash = createHash("sha256")
    .update(body)
    .digest("hex")
    .slice(0, 8)
    .toUpperCase();
  return { fileName: `lua-std-${hash}.js`, body, chunks };
}

/**
 * The space path of `file`, a path under `Library/` as `readdir` lists it:
 * with `/` separators, as at runtime, also on Windows (`Std\\Foo.md`).
 */
export function libraryFilePath(file: string, sep = pathSep): string {
  return `Library/${file.split(sep).join("/")}`;
}
