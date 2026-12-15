import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findToolBlocks } from "@silverbulletmd/silverbullet/lib/library_pages";
import { parseMarkdown } from "./markdown_parser/parser.ts";

/** The page's `space-lua` code, all blocks joined, for tests that run a page's scripts. */
export function extractSpaceLuaFromPageText(text: string): string {
  return findToolBlocks(parseMarkdown(text))
    .filter((b) => b.fence === "space-lua")
    .map((b) => b.code)
    .join("\n");
}

// Not `new URL(..., import.meta.url)`: under jsdom `URL` is jsdom's, which
// `readFileSync` does not accept.
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const pageLua = new Map<string, string>();

/**
 * The `space-lua` code of a page (path relative to the repository root, e.g.
 * "libraries/Library/Std/Config.md"), read once per test file.
 */
export function pageSpaceLua(path: string): string {
  let lua = pageLua.get(path);
  if (lua === undefined) {
    lua = extractSpaceLuaFromPageText(
      readFileSync(resolve(REPO_ROOT, path), "utf8"),
    );
    pageLua.set(path, lua);
  }
  return lua;
}

// Lives in an import-free module so a `vi.mock` of parse.ts can load it.
export { memoizeParseBlock } from "./space_lua/parse_memo_test_util.ts";
