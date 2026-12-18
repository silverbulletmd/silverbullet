import type { LuaExpression, LuaFunctionBody, LuaStatement } from "./ast.ts";

/**
 * Walks an AST depth first, calling `visit` on every node (an object with a
 * string `type`) before its children, and stops at the first node `visit`
 * returns true for. Returns whether one did. Nodes other than expressions and
 * statements (query clauses, table fields) arrive too: narrow on `type`.
 * `ctx` and `cell` are not AST.
 */
export function walkLuaAst(
  node: unknown,
  visit: (node: LuaExpression | LuaStatement | LuaFunctionBody) => boolean,
): boolean {
  if (node === null || typeof node !== "object") return false;
  if (Array.isArray(node)) {
    return node.some((item) => walkLuaAst(item, visit));
  }
  if (typeof (node as { type?: unknown }).type === "string") {
    if (visit(node as LuaExpression | LuaStatement | LuaFunctionBody))
      return true;
  }
  for (const [key, child] of Object.entries(node)) {
    if (key === "ctx" || key === "cell") continue;
    if (walkLuaAst(child, visit)) return true;
  }
  return false;
}
