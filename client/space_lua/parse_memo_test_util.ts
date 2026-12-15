// Only type imports: a `vi.mock` factory for parse.ts imports this module, so
// it must not import parse.ts (directly or through the Markdown parser).
import type { ASTCtx, LuaBlock } from "./ast.ts";

type ParseBlock = (s: string, ctx?: ASTCtx) => LuaBlock;

// Parsed chunks by source, shared by every test in a file. Sharing the AST is
// safe: evaluation never mutates it, and its caches are WeakMaps keyed by node.
const parsed = new Map<string, LuaBlock>();

/**
 * `parse` memoized by source text (calls with a non-empty ctx are not cached).
 * Each test still evaluates the chunk into its own fresh environment; this
 * only saves re-parsing the ~50 KB of Std Lua many tests load.
 *
 * Use it directly (`memoizeParseBlock(parseBlock)(code)`), or, for code that
 * parses internally (e.g. `loadConfig`), through a module mock:
 *
 * ```ts
 * vi.mock(import("./space_lua/parse.ts"), async (importOriginal) => {
 *   const parse = await importOriginal();
 *   const { memoizeParseBlock } = await import("./space_lua/parse_memo_test_util.ts");
 *   return { ...parse, parseBlock: memoizeParseBlock(parse.parseBlock) };
 * });
 * ```
 */
export function memoizeParseBlock(parse: ParseBlock): ParseBlock {
  return (s, ctx) => {
    if (ctx && Object.keys(ctx).length > 0) {
      return parse(s, ctx);
    }
    let block = parsed.get(s);
    if (!block) {
      block = parse(s, ctx);
      parsed.set(s, block);
    }
    return block;
  };
}
