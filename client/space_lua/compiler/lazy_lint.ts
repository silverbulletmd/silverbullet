// Lint warnings for lazy `space-lua` blocks (`-- lazy: true`), shown by the
// editor's lint and the `lua.lazyWarnings` syscall.
import {
  isBootScript,
  lazyMarkerRange,
} from "../../../plug-api/lib/library_pages.ts";
import type { LuaBlock, LuaStatement } from "../ast.ts";
import { analyzeDefines, pathOf, pathKey } from "./defines.ts";

/**
 * Whether a call registers something at boot (`tag.define`,
 * `auth.defineProvider`, `event.listen`...): a dotted name ending in
 * `define`, `defineX` or `listen`. In a lazy block it waits for first use.
 */
function isRegistrationCall(callee: string[]): boolean {
  if (callee.length < 2) return false;
  const last = callee[callee.length - 1];
  return last === "define" || last === "listen" || /^define[A-Z]/.test(last);
}

export function lazyWarnings(
  block: LuaBlock,
  code: string,
  page: string,
): { from: number; to: number; message: string }[] {
  // Where the marker line is, for the block-level warnings
  const marker = lazyMarkerRange(code);
  if (!marker) return [];
  if (isBootScript(page, code)) {
    return [
      {
        ...marker,
        message:
          "This block is a boot block, so it runs at boot: `-- lazy: true` has no effect",
      },
    ];
  }
  const warnings: { from: number; to: number; message: string }[] = [];
  for (const s of block.statements) {
    if (s.type !== "FunctionCallStatement") continue;
    const { call } = s;
    if (call.name !== undefined) continue;
    const callee = pathOf(call.prefix);
    if (!callee || !isRegistrationCall(callee)) continue;
    warnings.push({
      from: s.ctx.from ?? 0,
      to: s.ctx.to ?? 0,
      message: `\`${callee.join(".")}\` in a lazy block only runs when the block first loads, not at boot`,
    });
  }
  const { names } = analyzeDefines(block);
  for (const n of names) {
    if (n.kind !== "value") continue;
    const name = n.path.join(".");
    const at = lastAssignmentTo(block, n.path);
    warnings.push({
      from: at?.ctx.from ?? marker.from,
      to: at?.ctx.to ?? marker.to,
      message: `This block runs eagerly because \`${name}\` needs initialization. Export a function or a direct table constructor to keep it lazy.`,
    });
  }
  if (names.length === 0) {
    warnings.push({
      from: marker.from,
      to: marker.to,
      message:
        "This lazy block defines no global names, so nothing can ever load it",
    });
  }
  return warnings;
}

/** The last top-level assignment to the global `name`: where analyzeDefines saw it win */
function lastAssignmentTo(block: LuaBlock, name: string[]) {
  let found: Extract<LuaStatement, { type: "Assignment" }> | undefined;
  for (const s of block.statements) {
    if (
      s.type === "Assignment" &&
      s.variables.some((v) => {
        const p = pathOf(v);
        return p && pathKey(p) === pathKey(name);
      })
    ) {
      found = s;
    }
  }
  return found;
}
