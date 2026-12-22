import type { LuaFunctionInfo } from "../../../plug-api/types/index.ts";
import { baseUrl } from "../../client_core.ts";
import { renderApiDocumentationMarkdown } from "../api_documentation.ts";
import type { LuaBlock, LuaExpression } from "../ast.ts";
import {
  compileExpressionString,
  evalExpression,
} from "../compiler/compile.ts";
import { scanLuaDirectiveEnd } from "../directive_scan.ts";
import { containsWidget, isWidgetValue, makeFragment } from "../fragment.ts";
import { parseBlock, parseExpressionString } from "../parse.ts";
import { RowEnv } from "../query_env.ts";
import {
  type PrintOptions,
  prettyPrintBlock,
  prettyPrintExpression,
} from "../pretty_print.ts";
import {
  classifyResult,
  renderResultToMarkdown,
} from "../render_lua_markdown.ts";
import {
  type CompiledLuaExpr,
  type ILuaFunction,
  isILuaFunction,
  jsToLuaValue,
  LuaBuiltinFunction,
  LuaEnv,
  luaRejection,
  LuaRuntimeError,
  type LuaStackFrame,
  LuaTable,
  luaToString,
  luaTypeName,
  luaValueToJS,
  singleResult,
} from "../runtime.ts";
import { isPromise, rpRun } from "../rp.ts";
import { TextCache } from "../util.ts";

/**
 * These are Space Lua specific functions that are available to all scripts, but are not part of the standard Lua language.
 */

/**
 * Helper function to create an augmented environment
 */
function createAugmentedEnv(
  sf: LuaStackFrame,
  envAugmentation?: LuaTable | Record<string, unknown>,
): LuaEnv {
  const globalEnv = sf.threadLocal.get("_GLOBAL");
  if (!globalEnv) {
    throw new Error("_GLOBAL not defined");
  }
  return envAugmentation
    ? new RowEnv(globalEnv, sf, undefined, envAugmentation)
    : new LuaEnv(globalEnv);
}

function globalEnv(sf: LuaStackFrame): LuaEnv {
  const env = sf.threadLocal.get("_GLOBAL");
  if (!(env instanceof LuaEnv)) {
    throw new Error("_GLOBAL not defined");
  }
  return env;
}

function resolveApiValue(
  sf: LuaStackFrame,
  path: string,
): ILuaFunction | LuaTable | LuaEnv | null {
  let value: any = globalEnv(sf);
  for (const part of path.split(".")) {
    if (value instanceof LuaEnv || value instanceof LuaTable) {
      value = value.get(part, sf);
    } else {
      return null;
    }
    if (value && typeof value.then === "function") {
      throw new Error("Cannot describe asynchronously resolved API values");
    }
    if (value === null || value === undefined) return null;
  }
  return value;
}

function functionInfo(
  value: unknown,
  resolvedName?: string,
): LuaFunctionInfo | null {
  if (!isILuaFunction(value)) return null;
  return {
    ...(value.info ?? { kind: "builtin" }),
    name: value.info?.name ?? resolvedName,
  };
}

function describeFunction(
  value: unknown,
  resolvedName?: string,
): LuaTable | null {
  const info = functionInfo(value, resolvedName);
  return info ? (jsToLuaValue(info) as LuaTable) : null;
}

function listFunctionInfo(
  sf: LuaStackFrame,
  target?: LuaTable | string,
): LuaFunctionInfo[] {
  let namespace: LuaTable | LuaEnv;
  let prefix = "";
  if (typeof target === "string") {
    const resolved = resolveApiValue(sf, target);
    if (!(resolved instanceof LuaTable) && !(resolved instanceof LuaEnv)) {
      return [];
    }
    namespace = resolved;
    prefix = `${target}.`;
  } else if (target instanceof LuaTable) {
    namespace = target;
  } else {
    namespace = globalEnv(sf);
  }

  const functions: LuaFunctionInfo[] = [];
  for (const key of [...new Set(namespace.keys())].sort()) {
    const value = namespace.get(key, sf);
    if (value && typeof (value as any).then === "function") continue;
    const info = functionInfo(value, `${prefix}${key}`);
    if (info) functions.push(info);
  }
  return functions;
}

function functionNamespace(info: LuaFunctionInfo): string | undefined {
  const separator = info.name?.lastIndexOf(".") ?? -1;
  return separator > 0 ? info.name!.slice(0, separator) : undefined;
}

function apiDocumentationTarget(
  sf: LuaStackFrame,
  target?: ILuaFunction | LuaTable | string,
): { functions: LuaFunctionInfo[]; context?: string } {
  if (typeof target === "string") {
    const resolved = resolveApiValue(sf, target);
    const info = functionInfo(resolved, target);
    if (info) {
      return { functions: [info], context: functionNamespace(info) };
    }
    if (resolved instanceof LuaTable || resolved instanceof LuaEnv) {
      return { functions: listFunctionInfo(sf, target), context: target };
    }
    return { functions: [], context: target };
  }

  const info = functionInfo(target);
  if (info) {
    return { functions: [info], context: functionNamespace(info) };
  }
  if (target instanceof LuaTable) {
    return { functions: listFunctionInfo(sf, target) };
  }
  return { functions: listFunctionInfo(sf) };
}

// Query results and lists whose items or cells are widgets
function tableWithWidgets(v: unknown): boolean {
  if (!(v instanceof LuaTable)) return false;
  const c = classifyResult(v);
  switch (c.kind) {
    case "contentList":
      return true;
    case "record":
      return c.headers.some((h) => containsWidget(c.getCell(h)));
    case "recordArray":
      for (let i = 0; i < c.rowCount; i++) {
        if (c.headers.some((h) => containsWidget(c.getCell(i, h)))) {
          return true;
        }
      }
      return false;
    default:
      return false;
  }
}

type TemplatePart = string | { expr: string; fn: CompiledLuaExpr };
const templatePlans = new TextCache<TemplatePart[]>(500);

/** Splits `template` into literal text and compiled `${…}` expressions. */
function templatePlan(template: string, sf: LuaStackFrame): TemplatePart[] {
  return templatePlans.get(template, () => {
    const plan: TemplatePart[] = [];
    let currentIndex = 0;
    while (true) {
      const startIndex = template.indexOf("${", currentIndex);
      if (startIndex === -1) {
        if (currentIndex < template.length) {
          plan.push(template.slice(currentIndex));
        }
        return plan;
      }
      if (startIndex > currentIndex) {
        plan.push(template.slice(currentIndex, startIndex));
      }
      const end = scanLuaDirectiveEnd(template, startIndex);
      if (end < 0) {
        throw new LuaRuntimeError("Unclosed interpolation expression", sf);
      }
      const expr = template.slice(startIndex + 2, end - 1);
      try {
        plan.push({ expr, fn: compileExpressionString(expr).fn });
      } catch (e: any) {
        throw new LuaRuntimeError(
          `Error evaluating "${expr}": ${e.message}`,
          sf,
        );
      }
      currentIndex = end;
    }
  });
}

/**
 * Interpolates a string with lua expressions and returns the result.
 *
 * @param sf - The current space_lua state.
 * @param template - The template string to interpolate.
 * @param envAugmentation - An optional environment to augment the global environment with.
 * @returns The interpolated string.
 */
export function interpolateLuaString(
  sf: LuaStackFrame,
  template: string,
  envAugmentation?: LuaTable | Record<string, unknown>,
): string | LuaTable | Promise<string | LuaTable> {
  // A plain value unless an expression (or its text) is a Promise
  try {
    return rpRun(interpolateBody(sf, template, envAugmentation));
  } catch (e) {
    return luaRejection(e);
  }
}

// Written like an async function, for rpRun (`P(v) ? yield v : v` is
// `await v`)
function* interpolateBody(
  sf: LuaStackFrame,
  template: string,
  envAugmentation?: LuaTable | Record<string, unknown>,
): Generator<unknown, string | LuaTable, any> {
  const plan = templatePlan(template, sf);
  if (plan.length === 0) return "";
  if (plan.length === 1 && typeof plan[0] === "string") return plan[0];

  const env = createAugmentedEnv(sf, envAugmentation);
  const parts: unknown[] = [];
  let hasWidget = false;

  for (let i = 0; i < plan.length; i++) {
    const part = plan[i];
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    try {
      const v = part.fn(env, sf);
      const luaResult = singleResult(isPromise(v) ? yield v : v);
      if (isWidgetValue(luaResult) || tableWithWidgets(luaResult)) {
        // Rendered later, the way a page-level `${…}` renders it
        hasWidget = true;
        parts.push(luaResult);
      } else if (luaResult instanceof LuaTable) {
        // A list or table, as a page-level `${…}` shows it. An empty one adds
        // nothing: a template's empty `${tags}` is not a query with no results.
        const c = classifyResult(luaResult);
        parts.push(
          c.kind === "emptyTable"
            ? ""
            : renderResultToMarkdown(luaResult, c).markdown,
        );
      } else {
        // Do `luaToString` before `luaValueToJS` to preserve tagged float
        // formatting.
        const text = luaToString(luaResult);
        parts.push(isPromise(text) ? yield text : text);
      }
    } catch (e: any) {
      throw new LuaRuntimeError(
        `Error evaluating "${part.expr}": ${e.message}`,
        sf,
      );
    }
  }

  return hasWidget ? makeFragment(parts) : (parts as string[]).join("");
}

/**
 * Converts an optional Lua options table into a `PrintOptions` object,
 * keeping only the recognized keys with the expected types.
 */
function toPrintOptions(
  sf: LuaStackFrame,
  opts?: LuaTable,
): PrintOptions | undefined {
  if (!opts) return undefined;
  const js = luaValueToJS(opts, sf) as Record<string, unknown>;
  const result: PrintOptions = {};
  if (typeof js.indentWidth === "number") result.indentWidth = js.indentWidth;
  if (js.quote === "double" || js.quote === "single") result.quote = js.quote;
  if (typeof js.trailingComma === "boolean") {
    result.trailingComma = js.trailingComma;
  }
  return result;
}

export const spaceluaApi = new LuaTable({
  describe: new LuaBuiltinFunction({
    callback: (sf, target: ILuaFunction | string) => {
      const value =
        typeof target === "string" ? resolveApiValue(sf, target) : target;
      return describeFunction(
        value,
        typeof target === "string" ? target : undefined,
      );
    },
    description:
      "Returns structured documentation for a Lua function value or dotted API name.",
    parameters: [
      {
        name: "functionOrName",
        type: "function|string",
        description: "Function value or dotted API name to inspect.",
      },
    ],
    returns: [
      {
        type: "table|nil",
        description:
          "Structured function metadata, or `nil` when the target is not a function.",
      },
    ],
    examples: [
      {
        code: 'local info = spacelua.describe(editor.getText)\nprint(info.name, info.kind, info.see)\n\nlocal sameInfo = spacelua.describe("editor.getText")',
      },
    ],
    see: "API/spacelua",
  }),
  listFunctions: new LuaBuiltinFunction({
    callback: (sf, target?: LuaTable | string) =>
      jsToLuaValue(listFunctionInfo(sf, target)),
    description:
      "Lists documented functions in the global environment or an API namespace.",
    parameters: [
      {
        name: "namespace",
        type: "table|string",
        description: "Namespace table or dotted name. Omit for globals.",
        optional: true,
      },
    ],
    returns: [{ type: "table", description: "Function metadata records." }],
    examples: [
      {
        code: 'for info in each(spacelua.listFunctions("editor")) do\n  print(info.name, info.description or info.see)\nend',
      },
    ],
    see: "API/spacelua",
  }),
  renderApiDocumentation: new LuaBuiltinFunction({
    callback: (sf, target?: ILuaFunction | LuaTable | string): string => {
      const selection = apiDocumentationTarget(sf, target);
      return renderApiDocumentationMarkdown(
        selection.functions,
        selection.context,
      );
    },
    description:
      "Renders API documentation for a function, namespace, or the global environment as Markdown.",
    parameters: [
      {
        name: "target",
        type: "function|table|string",
        description:
          "Function value, namespace table, or dotted API name to document. Omit for globals.",
        optional: true,
      },
    ],
    returns: [{ type: "string", description: "Rendered Markdown." }],
    examples: [
      {
        code: '${spacelua.renderApiDocumentation("lua")}',
        description: "Render a namespace as a live API-page directive.",
        language: "markdown",
      },
      {
        code: '${spacelua.renderApiDocumentation("editor.getText")}',
        description: "Render one function by its dotted API name.",
        language: "markdown",
      },
    ],
    see: "API/spacelua",
  }),
  /**
   * Parses a lua expression and returns the parsed expression.
   *
   * @param sf - The current space_lua state.
   * @param luaExpression - The lua expression to parse.
   * @returns The parsed expression.
   */
  parseExpression: new LuaBuiltinFunction({
    callback: (_sf, luaExpression: string) => {
      return parseExpressionString(luaExpression);
    },
    description: "Parses a Lua expression and returns its AST.",
    parameters: [
      {
        name: "luaExpression",
        type: "string",
        description: "Lua expression to parse.",
      },
    ],
    returns: [{ type: "table", description: "Parsed expression AST." }],
    examples: [
      {
        code: 'local parsed = spacelua.parseExpression("1 + 1")',
      },
    ],
    see: "API/spacelua",
  }),
  /**
   * Parses a lua chunk (block) and returns the parsed AST block.
   *
   * @param sf - The current space_lua state.
   * @param code - The lua code to parse.
   * @returns The parsed block.
   */
  parseBlock: new LuaBuiltinFunction({
    callback: (_sf, code: string): LuaBlock => {
      return parseBlock(code);
    },
    description:
      "Parses a Lua chunk and returns its AST. Blocks retain comments in source order with their exact text, kind, and source range.",
    parameters: [
      { name: "code", type: "string", description: "Lua code to parse." },
    ],
    returns: [{ type: "table", description: "Parsed block AST." }],
    examples: [
      {
        code: 'local parsed = spacelua.parseBlock("local x = 1\\nreturn x + 2")',
      },
    ],
    see: "API/spacelua",
  }),
  /**
   * Pretty-prints a parsed lua block AST back to formatted source.
   *
   * @param sf - The current space_lua state.
   * @param block - The parsed lua block.
   * @param opts - Optional formatting options.
   * @returns The formatted lua source.
   */
  prettyPrintBlock: new LuaBuiltinFunction({
    callback: (sf, block: LuaBlock, opts?: LuaTable): string => {
      return prettyPrintBlock(block, toPrintOptions(sf, opts));
    },
    description:
      "Pretty-prints a parsed Lua block AST. Comments are preserved while their placement and indentation are normalized.",
    parameters: [
      { name: "block", type: "table", description: "Parsed block AST." },
      {
        name: "options",
        type: "table",
        description:
          "Formatting options: `indentWidth`, `quote`, and `trailingComma`.",
        optional: true,
      },
    ],
    returns: [{ type: "string", description: "Formatted Lua source." }],
    examples: [
      {
        code: 'local formatted = spacelua.prettyPrintBlock(spacelua.parseBlock("if a then return 1 end"))\nprint(formatted)',
      },
    ],
    see: "API/spacelua",
  }),
  /**
   * Pretty-prints a parsed lua expression AST back to formatted source.
   *
   * @param sf - The current space_lua state.
   * @param expr - The parsed lua expression.
   * @param opts - Optional formatting options.
   * @returns The formatted lua source.
   */
  prettyPrintExpression: new LuaBuiltinFunction({
    callback: (sf, expr: LuaExpression, opts?: LuaTable): string => {
      return prettyPrintExpression(expr, toPrintOptions(sf, opts));
    },
    description: "Pretty-prints a parsed Lua expression AST.",
    parameters: [
      {
        name: "parsedExpr",
        type: "table",
        description: "Parsed expression AST.",
      },
      {
        name: "options",
        type: "table",
        description:
          "Formatting options: `indentWidth`, `quote`, and `trailingComma`.",
        optional: true,
      },
    ],
    returns: [{ type: "string", description: "Formatted Lua source." }],
    examples: [
      {
        code: 'local parsed = spacelua.parseExpression("{a=1,b=2}")\nprint(spacelua.prettyPrintExpression(parsed))',
      },
    ],
    see: "API/spacelua",
  }),
  /**
   * Evaluates a parsed lua expression and returns the result.
   *
   * @param sf - The current space_lua state.
   * @param parsedExpr - The parsed lua expression to evaluate.
   * @param envAugmentation - An optional environment to augment the global environment with.
   * @returns The result of the evaluated expression.
   */
  evalExpression: new LuaBuiltinFunction({
    callback: async (
      sf,
      parsedExpr: LuaExpression,
      envAugmentation?: LuaTable,
    ) => {
      const env = createAugmentedEnv(sf, envAugmentation);
      return luaValueToJS(await evalExpression(parsedExpr, env, sf), sf);
    },
    description:
      "Evaluates a parsed Lua expression, optionally with additional environment values.",
    parameters: [
      {
        name: "parsedExpr",
        type: "table",
        description: "Parsed expression AST.",
      },
      {
        name: "envAugmentation",
        type: "table",
        description: "Values added to the expression environment.",
        optional: true,
      },
    ],
    returns: [{ description: "Evaluated result." }],
    examples: [
      {
        code: 'local parsed = spacelua.parseExpression("x + y")\nlocal result = spacelua.evalExpression(parsed, {x = 1, y = 2})\nprint(result)',
      },
    ],
    see: "API/spacelua",
  }),
  /**
   * Interpolates a string with lua expressions and returns the result.
   */
  interpolate: new LuaBuiltinFunction({
    callback: (sf, template: string, envAugmentation?: LuaTable | any) => {
      if (
        envAugmentation != null &&
        !(envAugmentation instanceof LuaTable) &&
        typeof envAugmentation !== "object"
      ) {
        const shown =
          typeof envAugmentation === "string"
            ? ` ${JSON.stringify(envAugmentation.trim().slice(0, 40))}`
            : "";
        throw new LuaRuntimeError(
          `expected a table of template values, got ${luaTypeName(envAugmentation)}${shown}`,
          sf,
        );
      }
      return interpolateLuaString(sf, template, envAugmentation);
    },
    description:
      "Interpolates `${...}` Lua expressions in a string, optionally with additional environment values.",
    parameters: [
      {
        name: "template",
        type: "string",
        description: "Template containing `${...}` expressions.",
      },
      {
        name: "envAugmentation",
        type: "table",
        description: "Values added to the interpolation environment.",
        optional: true,
      },
    ],
    returns: [{ type: "string", description: "Interpolated string." }],
    examples: [
      {
        code: 'local greeting = spacelua.interpolate("Hello ${name}!", {name = "Pete"})\nprint(greeting)',
      },
    ],
    see: "API/spacelua",
  }),
  /**
   * Returns your SilverBullet instance's base URL
   */
  baseUrl: new LuaBuiltinFunction({
    callback: () => {
      // The origin contract excludes a trailing slash.
      return baseUrl().replace(/\/*$/, "");
    },
    description:
      "Returns the SilverBullet instance's base URL, or `nil` when run on the server.",
    returns: [{ type: "string|nil" }],
    examples: [{ code: "local url = spacelua.baseUrl()\nprint(url)" }],
    see: "API/spacelua",
  }),
});
