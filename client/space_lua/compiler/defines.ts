// The global names a lazy `space-lua` block defines, found from its AST
// without running it.
//
// Only top-level statements count: `function a.b()`, `function name()`,
// `name = …` and `a.b = …`. Assignments nested in functions, loops or
// conditionals don't, locals are private, and `X = X or {}` makes `X` a
// namespace rather than a name.
//
// A lazy block also lists the global paths it uses (`uses`), anywhere in its
// code: a hint for preloading the chunks of the lazy blocks it will need.
import type {
  LuaFunctionDocumentation,
  LuaFunctionInfo,
} from "../../../plug-api/types/index.ts";
import type {
  LuaBlock,
  LuaExpression,
  LuaFunctionBody,
  LuaStatement,
  LuaTableConstructor,
} from "../ast.ts";

export type DefinedName = {
  path: string[];
  kind: "function" | "table" | "value";
  /** Functions only: the `info` the function has once defined, for describe */
  info?: Partial<LuaFunctionInfo>;
};

export type LazyDefines = {
  names: DefinedName[];
  namespaces: string[][];
  /**
   * The global paths the block reads or writes anywhere, other than its own
   * names, to preload the lazy blocks that define them; empty when none
   */
  uses: string[][];
};

// A used path keeps at most this many segments: enough to reach a defined name
const MAX_USE_DEPTH = 4;

// Lua string keys can themselves contain dots or separators.
export function pathKey(path: string[]): string {
  return JSON.stringify(path);
}

export function analyzeDefines(block: LuaBlock): LazyDefines {
  const locals = new Set<string>();
  const byPath = new Map<string, DefinedName>();
  const namespaces = new Map<string, string[]>();
  const define = (n: DefinedName) => {
    const key = pathKey(n.path);
    byPath.delete(key); // the last assignment wins, in its own position
    byPath.set(key, n);
  };

  for (const s of block.statements) {
    switch (s.type) {
      case "Local":
        for (const n of s.names) locals.add(n.name);
        break;
      case "LocalFunction":
        locals.add(s.name);
        break;
      case "Function": {
        const { propNames, colonName } = s.name;
        if (locals.has(propNames[0])) break;
        const path = colonName ? [...propNames, colonName] : propNames;
        const body = colonName
          ? { ...s.body, parameters: ["self", ...s.body.parameters] }
          : s.body;
        define({
          path,
          kind: "function",
          info: functionInfo(body, path.join(".")),
        });
        break;
      }
      case "Assignment":
        analyzeAssignment(s, locals, define, namespaces);
        break;
    }
  }

  // A name inside a table the block defines is covered by that table
  const defined = new Set(byPath.keys());
  const names = [...byPath.values()].filter(
    (n) =>
      !n.path.some((_, i) => i > 0 && defined.has(pathKey(n.path.slice(0, i)))),
  );
  names.sort(
    (a, b) =>
      compare(pathKey(a.path), pathKey(b.path)) || compare(a.kind, b.kind),
  );
  const uses = collectUses(block, defined, new Set(namespaces.keys()));
  return {
    names,
    namespaces: [...namespaces.entries()]
      .sort(([a], [b]) => compare(a, b))
      .map(([, p]) => p),
    uses,
  };
}

/**
 * The global paths (`a.b.c`, at most MAX_USE_DEPTH long) anywhere in the
 * block, sorted, minus the block's own names (and paths into them) and its
 * bare namespaces. Scopes aren't tracked: a root bound locally anywhere in
 * the block (a local, a parameter, a loop variable) is left out everywhere,
 * which at worst skips a preload.
 */
function collectUses(
  block: LuaBlock,
  own: Set<string>,
  namespaces: Set<string>,
): string[][] {
  const bound = new Set<string>();
  const paths: string[][] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const n of node) visit(n);
      return;
    }
    if (!node || typeof node !== "object") return;
    const n = node as Record<string, any>;
    switch (n.type) {
      case "Variable":
      case "PropertyAccess":
      case "TableAccess": {
        const path = pathOf(n as LuaExpression);
        if (path) {
          paths.push(path.slice(0, MAX_USE_DEPTH));
          return;
        }
        break;
      }
      case "Local":
        for (const name of n.names) bound.add(name.name);
        break;
      case "LocalFunction":
      case "For":
        bound.add(n.name);
        break;
      case "ForIn":
        for (const name of n.names) bound.add(name);
        break;
      case "FunctionBody":
        for (const name of n.parameters) bound.add(name);
        break;
    }
    for (const [k, v] of Object.entries(n)) {
      if (k !== "ctx") visit(v);
    }
  };
  visit(block.statements);
  const found = new Map<string, string[]>();
  for (const path of paths) {
    const key = pathKey(path);
    if (bound.has(path[0]) || namespaces.has(key)) continue;
    if (path.some((_, i) => own.has(pathKey(path.slice(0, i + 1))))) continue;
    found.set(key, path);
  }
  return [...found.entries()]
    .sort(([a], [b]) => compare(a, b))
    .map(([, p]) => p);
}

function analyzeAssignment(
  s: Extract<LuaStatement, { type: "Assignment" }>,
  locals: Set<string>,
  define: (n: DefinedName) => void,
  namespaces: Map<string, string[]>,
) {
  s.variables.forEach((lv, i) => {
    const path = pathOf(lv);
    if (!path || locals.has(path[0])) return;
    const e: LuaExpression | undefined = s.expressions[i];
    const guarded = e && guardTable(path, e);
    if (guarded && guarded.fields.length === 0) {
      namespaces.set(pathKey(path), path);
      return;
    }
    if (e?.type === "FunctionDefinition") {
      // As the compiled assignment names it: by its key, with the
      // statement's docs when the function has no description
      let info = functionInfo(e.body, path[path.length - 1]);
      if (s.documentation && !info.description) {
        info = { ...info, ...s.documentation };
      }
      define({ path, kind: "function", info });
    } else if (e?.type === "TableConstructor") {
      define({ path, kind: "table" });
    } else {
      define({ path, kind: "value" });
    }
  });
}

/** The global path an lvalue or expression names, if it is a plain one */
export function pathOf(e: LuaExpression): string[] | undefined {
  switch (e.type) {
    case "Variable":
      return [e.name];
    case "PropertyAccess": {
      const p = pathOf(e.object);
      return p && [...p, e.property];
    }
    case "TableAccess": {
      if (e.key.type !== "String") return undefined;
      const p = pathOf(e.object);
      return p && [...p, e.key.value];
    }
    default:
      return undefined;
  }
}

/**
 * The table of `X = X or {…}`. Only an empty one makes X a namespace: with
 * fields, the block defines X itself.
 */
function guardTable(
  path: string[],
  e: LuaExpression,
): LuaTableConstructor | undefined {
  if (e.type !== "Binary" || e.operator !== "or") return undefined;
  if (e.right.type !== "TableConstructor") return undefined;
  const left = pathOf(e.left);
  return left && pathKey(left) === pathKey(path) ? e.right : undefined;
}

/** What `LuaFunction` puts in `info`, minus `source` (runtime.ts) */
function functionInfo(
  body: LuaFunctionBody,
  name: string,
): Partial<LuaFunctionInfo> {
  const documentation: LuaFunctionDocumentation = body.documentation ?? {};
  return {
    kind: "lua",
    ...documentation,
    name,
    parameters:
      documentation.parameters ?? body.parameters.map((name) => ({ name })),
  };
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Deterministic JSON: object keys sorted, `undefined` left out */
export function encodeDefines(d: LazyDefines): string {
  return JSON.stringify(canonical(d));
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) {
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined) out[k] = canonical(x);
    }
    return out;
  }
  return v;
}

export function decodeDefines(s: string): LazyDefines | undefined {
  let d: any;
  try {
    d = JSON.parse(s);
  } catch {
    return undefined;
  }
  if (!d || typeof d !== "object") return undefined;
  if (!Array.isArray(d.names) || !Array.isArray(d.namespaces)) return undefined;
  for (const n of d.names) {
    if (!n || typeof n !== "object" || !isPath(n.path)) return undefined;
    if (!["function", "table", "value"].includes(n.kind)) return undefined;
    if (
      n.info !== undefined &&
      (!n.info || typeof n.info !== "object" || Array.isArray(n.info))
    ) {
      return undefined;
    }
  }
  if (!d.namespaces.every(isPath)) return undefined;
  // Only a preload hint: a malformed list is dropped, not the defines
  const uses = Array.isArray(d.uses) && d.uses.every(isPath) ? d.uses : [];
  return { names: d.names, namespaces: d.namespaces, uses };
}

function isPath(p: unknown): p is string[] {
  return (
    Array.isArray(p) && p.length > 0 && p.every((x) => typeof x === "string")
  );
}
