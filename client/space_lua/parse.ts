import { indentNodeProp, LRLanguage } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import { styleTags, tags as t } from "@lezer/highlight";
import {
  type ParseTree,
  renderToText,
} from "@silverbulletmd/silverbullet/lib/tree";
import { lezerToParseTree } from "../../client/markdown_parser/parse_tree.ts";
import type { LuaFunctionDocumentation } from "../../plug-api/types/index.ts";
import type {
  ASTCtx,
  LuaAttName,
  LuaBlock,
  LuaComment,
  LuaExpression,
  LuaFunctionBody,
  LuaFunctionCallExpression,
  LuaFunctionCallStatement,
  LuaFunctionName,
  LuaLValue,
  LuaOrderBy,
  LuaPrefixExpression,
  LuaQueryClause,
  LuaStatement,
  LuaTableField,
} from "./ast.ts";
import { LuaAttribute } from "./ast.ts";
import { syntaxHint } from "./error_hints.ts";
import { getBlockGotoMeta } from "./labels.ts";
import { decimalFitsInt64 } from "./tonumber.ts";
// @ts-expect-error - Local generated JavaScript file without type definitions
import { parser } from "./parse-lua.js";
import { LuaRuntimeError, LuaStackFrame } from "./runtime.ts";
import { recordLuaSource } from "./source_registry.ts";

const luaStyleTags = styleTags({
  Name: t.variableName,
  LiteralString: t.string,
  Number: t.number,
  CompareOp: t.operator,
  "true false": t.bool,
  Comment: t.lineComment,
  "return break goto do end while repeat until function local if then else elseif in for nil or and not query from where limit offset select order by desc asc nulls first last group having filter using":
    t.keyword,
});

const customIndent = indentNodeProp.add({
  "IfStatement FuncBody WhileStatement ForStatement TableConstructor": (
    context,
  ) => {
    return context.lineIndent(context.node.from) + context.unit;
  },
});

export const luaLanguage = LRLanguage.define({
  name: "space-lua",
  parser: parser.configure({
    props: [luaStyleTags, customIndent],
  }),
  languageData: {
    commentTokens: { line: "--", block: { open: "--[[", close: "--]]" } },
  },
});

function context(t: ParseTree, ctx: Record<string, any>): ASTCtx {
  return { ...ctx, from: t.from, to: t.to };
}

function parseChunk(t: ParseTree, ctx: ASTCtx): LuaBlock {
  if (t.type !== "Chunk") {
    throw new Error(`Expected Chunk, got ${t.type}`);
  }
  const block = t.children?.find((child) => child.type === "Block");
  if (!block) {
    return { type: "Block", statements: [], ctx: context(t, ctx) };
  }
  return parseBlockNode(block, ctx);
}

function collectLuaComments(t: ParseTree, ctx: ASTCtx): LuaComment[] {
  const comments: LuaComment[] = [];
  const visit = (node: ParseTree) => {
    if (node.type === "Comment") {
      const text = renderToText(node);
      comments.push({
        type: "Comment",
        text,
        kind: /^--\[(=*)\[/.test(text) ? "long" : "line",
        ctx: context(node, ctx),
      });
      return;
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(t);
  return comments.sort((a, b) => (a.ctx.from ?? 0) - (b.ctx.from ?? 0));
}

function withoutComments(t: ParseTree): ParseTree {
  if (!t.children) return t;
  return {
    ...t,
    children: t.children
      .filter((child) => child.type !== "Comment")
      .map(withoutComments),
  };
}

function assignCommentsToBlocks(
  root: LuaBlock,
  comments: LuaComment[],
  source: string,
): void {
  const blocks: LuaBlock[] = [];
  const seen = new WeakSet<object>();
  const visit = (value: unknown, key?: string) => {
    if (!value || typeof value !== "object" || key === "ctx") return;
    if (seen.has(value)) return;
    seen.add(value);
    if ((value as { type?: string }).type === "Block") {
      blocks.push(value as LuaBlock);
    }
    for (const [childKey, child] of Object.entries(value)) {
      if (
        childKey !== "ctx" &&
        childKey !== "comments" &&
        childKey !== "documentation"
      ) {
        visit(child, childKey);
      }
    }
  };
  visit(root);

  for (const comment of comments) {
    const from = comment.ctx.from ?? 0;
    const to = comment.ctx.to ?? from;
    let owner = root;
    let ownerSpan = Number.POSITIVE_INFINITY;
    for (const block of blocks) {
      if (block === root) continue;
      const blockFrom = block.ctx.from;
      const blockTo = block.ctx.to;
      if (blockFrom === undefined || blockTo === undefined) continue;
      const contains = blockFrom <= from && blockTo >= to;
      const immediatelyBefore =
        to <= blockFrom && !source.slice(to, blockFrom).trim();
      const immediatelyAfter =
        blockTo <= from && !source.slice(blockTo, from).trim();
      if (
        (contains || immediatelyBefore || immediatelyAfter) &&
        blockTo - blockFrom < ownerSpan
      ) {
        owner = block;
        ownerSpan = blockTo - blockFrom;
      }
    }
    (owner.comments ??= []).push(comment);
  }
}

function parseFunctionDocumentation(
  comments: LuaComment[],
): LuaFunctionDocumentation | undefined {
  const description: string[] = [];
  const parameters: NonNullable<LuaFunctionDocumentation["parameters"]> = [];
  const returns: NonNullable<LuaFunctionDocumentation["returns"]> = [];
  const examples: NonNullable<LuaFunctionDocumentation["examples"]> = [];
  let deprecated: string | boolean | undefined;
  let see: string | undefined;
  let inExample = false;
  let currentExample: string[] = [];

  const flushExample = () => {
    const code = currentExample.join("\n").trim();
    if (code) examples.push({ code });
    currentExample = [];
    inExample = false;
  };

  for (const comment of comments) {
    const line = comment.text.slice(3).replace(/^\s?/, "");
    const param = /^@param\s+(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
    if (param) {
      flushExample();
      const optional = param[1].endsWith("?");
      parameters.push({
        name: optional ? param[1].slice(0, -1) : param[1],
        type: param[2],
        description: param[3] || undefined,
        optional,
      });
      continue;
    }
    const returnDoc = /^@return\s+(\S+)(?:\s+(.*))?$/.exec(line);
    if (returnDoc) {
      flushExample();
      returns.push({
        type: returnDoc[1],
        description: returnDoc[2] || undefined,
      });
      continue;
    }
    const exampleDoc = /^@example(?:\s+(.*))?$/.exec(line);
    if (exampleDoc) {
      flushExample();
      inExample = true;
      if (exampleDoc[1]?.trim()) currentExample.push(exampleDoc[1]);
      continue;
    }
    const deprecatedDoc = /^@deprecated(?:\s+(.*))?$/.exec(line);
    if (deprecatedDoc) {
      flushExample();
      deprecated = deprecatedDoc[1] || true;
      continue;
    }
    const seeDoc = /^@see\s+(.+)$/.exec(line);
    if (seeDoc) {
      flushExample();
      see = seeDoc[1];
      continue;
    }
    if (line.startsWith("@")) {
      flushExample();
      continue;
    }
    if (inExample) currentExample.push(line);
    else description.push(line);
  }
  flushExample();

  const docs: LuaFunctionDocumentation = {};
  const descriptionText = description.join("\n").trim();
  if (descriptionText) docs.description = descriptionText;
  if (parameters.length) docs.parameters = parameters;
  if (returns.length) docs.returns = returns;
  if (examples.length) docs.examples = examples;
  if (deprecated !== undefined) docs.deprecated = deprecated;
  if (see) docs.see = see;
  return Object.keys(docs).length ? docs : undefined;
}

/**
 * `---` doc comments of the source being parsed, by end position, so a node
 * can look up the comments directly above it while it is built (docsAt).
 * Set only during parseBlock.
 */
let docComments:
  | { source: string; byEnd: Map<number, LuaComment>; order: LuaComment[] }
  | undefined;

function indexDocComments(comments: LuaComment[], source: string) {
  const order = comments.filter(
    (comment) => comment.kind === "line" && comment.text.startsWith("---"),
  );
  if (order.length === 0) return undefined;
  const byEnd = new Map<number, LuaComment>();
  for (const comment of order) byEnd.set(comment.ctx.to ?? 0, comment);
  return { source, byEnd, order };
}

/**
 * Documentation from the `---` comments directly above position `from`: a
 * run of doc comment lines, each alone on its line, with no blank line
 * between them or before the node.
 */
function docsAt(
  from: number | undefined,
): LuaFunctionDocumentation | undefined {
  if (!docComments || from === undefined) return undefined;
  const { source, byEnd } = docComments;
  const group: LuaComment[] = [];
  let boundary = from;
  for (;;) {
    // The nearest doc comment ending in the whitespace before `boundary`
    let comment: LuaComment | undefined;
    for (let p = boundary; p >= 0; p--) {
      comment = byEnd.get(p);
      if (comment) break;
      if (p > 0 && !/\s/.test(source[p - 1])) break;
    }
    if (!comment) break;
    const commentFrom = comment.ctx.from ?? 0;
    const gap = source.slice(comment.ctx.to ?? commentFrom, boundary);
    const lineStart = source.lastIndexOf("\n", commentFrom - 1) + 1;
    if (
      /\r?\n[ \t]*\r?\n/.test(gap) ||
      source.slice(lineStart, commentFrom).trim()
    ) {
      break;
    }
    group.unshift(comment);
    boundary = commentFrom;
  }
  return group.length ? parseFunctionDocumentation(group) : undefined;
}

function hasCloseLocal(names: LuaAttName[] | undefined): boolean {
  if (!names) {
    return false;
  }
  for (const n of names) {
    if (n.attributes?.includes(LuaAttribute.Close) === true) {
      return true;
    }
  }
  return false;
}

function parseBlockNode(t: ParseTree, ctx: ASTCtx): LuaBlock {
  if (t.type !== "Block") {
    throw new Error(`Expected Block, got ${t.type}`);
  }
  const stmtNodes = t.children!.filter((c) => c?.type);
  const statements = stmtNodes.map((s) => parseStatement(s, ctx));
  const block: LuaBlock = { type: "Block", statements, ctx: context(t, ctx) };

  // What the compiler needs: duplicate labels (an error when the block runs)
  // and whether this block declares a `<close>` local (nested blocks and
  // generic `for` loops close their own values)
  let dup: { name: string; ctx: ASTCtx } | undefined;
  let hasClose = false;
  const seen = new Set<string>();
  for (const s of statements) {
    switch (s.type) {
      case "Label": {
        const name = s.name;
        if (!dup) {
          if (seen.has(name)) {
            dup = { name, ctx: s.ctx };
          } else {
            seen.add(name);
          }
        }
        break;
      }
      case "Local":
        hasClose ||= hasCloseLocal(s.names);
        break;
    }
  }
  if (dup) block.dupLabelError = dup;
  if (hasClose) block.hasClose = true;

  return block;
}

/** `--- …` above `function f()` / `local function f()` documents the body. */
function withBodyDocs<T extends { body: LuaFunctionBody; ctx: ASTCtx }>(
  node: T,
): T {
  const documentation = docsAt(node.ctx.from);
  if (documentation) node.body.documentation ??= documentation;
  return node;
}

/**
 * `--- …` above `x = …` / `local x = …` with one value: documents the
 * function it defines, or else the statement (describing the value).
 */
function withValueDocs<
  T extends {
    expressions?: LuaExpression[];
    ctx: ASTCtx;
    documentation?: LuaFunctionDocumentation;
  },
>(node: T): T {
  if (node.expressions?.length !== 1) return node;
  const documentation = docsAt(node.ctx.from);
  if (!documentation) return node;
  const value = node.expressions[0];
  if (value.type === "FunctionDefinition") {
    value.body.documentation ??= documentation;
  } else {
    node.documentation ??= documentation;
  }
  return node;
}

function parseStatement(t: ParseTree, ctx: ASTCtx): LuaStatement {
  if (!t || !t.type) {
    return {
      type: "Semicolon",
      ctx: context(t, ctx),
    };
  }
  switch (t.type) {
    case "Block":
      return parseChunk(t.children![0], ctx);
    case "Semicolon":
      return { type: "Semicolon", ctx: context(t, ctx) };
    case "Label":
      return {
        type: "Label",
        name: t.children![1].children![0].text!,
        ctx: context(t, ctx),
      };
    case "Break":
      return { type: "Break", ctx: context(t, ctx) };
    case "Goto":
      return {
        type: "Goto",
        name: t.children![1].children![0].text!,
        ctx: context(t, ctx),
      };
    case "Scope":
      return parseBlockNode(t.children![1], ctx);
    case ";":
      return { type: "Semicolon", ctx: context(t, ctx) };
    case "WhileStatement":
      return {
        type: "While",
        condition: parseExpression(t.children![1], ctx),
        block: parseBlockNode(t.children![3], ctx),
        ctx: context(t, ctx),
      };
    case "RepeatStatement":
      return {
        type: "Repeat",
        block: parseBlockNode(t.children![1], ctx),
        condition: parseExpression(t.children![3], ctx),
        ctx: context(t, ctx),
      };
    case "IfStatement": {
      const conditions: {
        condition: LuaExpression;
        block: LuaBlock;
        from?: number;
        to?: number;
      }[] = [];
      let elseBlock: LuaBlock | undefined;
      for (let i = 0; i < t.children!.length; i += 4) {
        const child = t.children![i];
        if (!child || !child.children || !child.children[0]) {
          continue;
        }
        const token = child.children![0].text;
        if (token === "if" || token === "elseif") {
          conditions.push({
            condition: parseExpression(t.children![i + 1], ctx),
            block: parseBlockNode(t.children![i + 3], ctx),
            from: child.from,
            to: child.to,
          });
        } else if (token === "else") {
          elseBlock = parseBlockNode(t.children![i + 1], ctx);
        } else if (token === "end") {
          break;
        } else {
          throw new Error(`Unknown if clause type: ${token}`);
        }
      }
      return {
        type: "If",
        conditions,
        elseBlock,
        ctx: context(t, ctx),
      };
    }
    case "ForStatement": {
      if (t.children![1].type === "ForNumeric") {
        const forNumeric = t.children![1];
        const name = forNumeric.children![0].children![0].text!;
        const block = parseBlockNode(t.children![3], ctx);
        const node: LuaStatement = {
          type: "For",
          name,
          start: parseExpression(forNumeric.children![2], ctx),
          end: parseExpression(forNumeric.children![4], ctx),
          step: forNumeric.children![5]
            ? parseExpression(forNumeric.children![6], ctx)
            : undefined,
          block,
          ctx: context(t, ctx),
        };
        return node;
      }
      const forGeneric = t.children![1];
      const names = parseNameList(forGeneric.children![0]);
      const block = parseBlockNode(t.children![3], ctx);
      const node: LuaStatement = {
        type: "ForIn",
        names,
        expressions: parseExpList(forGeneric.children![2], ctx),
        block,
        ctx: context(t, ctx),
      };
      return node;
    }
    case "Function":
      return withBodyDocs({
        type: "Function" as const,
        name: parseFunctionName(t.children![1], ctx),
        body: parseFunctionBody(t.children![2], ctx),
        ctx: context(t, ctx),
      });
    case "LocalFunction":
      return withBodyDocs({
        type: "LocalFunction" as const,
        name: t.children![2].children![0].text!,
        body: parseFunctionBody(t.children![3], ctx),
        ctx: context(t, ctx),
      });
    case "FunctionCall":
      return {
        type: "FunctionCallStatement",
        call: parseFunctionCall(t, ctx),
        ctx: context(t, ctx),
      };
    case "Assign":
      return withValueDocs({
        type: "Assignment",
        variables: t
          .children![0].children!.filter((c) => c.type && c.type !== ",")
          .map((lvalue) => parseLValue(lvalue, ctx)),
        expressions: parseExpList(t.children![2], ctx),
        ctx: context(t, ctx),
      });
    case "Local": {
      const names = parseAttNames(t.children![1], ctx);

      let closeCount = 0;
      for (const n of names) {
        if (n.attributes?.includes(LuaAttribute.Close) === true) {
          closeCount++;
          if (closeCount > 1) {
            throw new Error("multiple <close> variables in local list");
          }
        }
      }

      return withValueDocs({
        type: "Local",
        names,
        expressions: t.children![3] ? parseExpList(t.children![3], ctx) : [],
        ctx: context(t, ctx),
      });
    }
    case "ReturnStatement": {
      const expressions = t.children![1]
        ? parseExpList(t.children![1], ctx)
        : [];
      return { type: "Return", expressions, ctx: context(t, ctx) };
    }
    case "break":
      return { type: "Break", ctx: context(t, ctx) };
    default:
      if (!t.children || t.children.length === 0) {
        return {
          type: "Semicolon",
          ctx: context(t, ctx),
        };
      }
      console.error(t);
      throw new Error(
        `Unknown statement type: ${
          t.children![0]?.text ? t.children![0].text : String(t.type)
        }`,
      );
  }
}

function parseFunctionCall(
  t: ParseTree,
  ctx: ASTCtx,
): LuaFunctionCallExpression {
  if (t.children![1] && t.children![1].type === ":") {
    const { args, aggOrderBy } = parseFunctionArgsWithOrderBy(
      t.children!.slice(3),
      ctx,
    );
    const result: LuaFunctionCallExpression = {
      type: "FunctionCall",
      prefix: parsePrefixExpression(t.children![0], ctx),
      name: t.children![2].children![0].text!,
      args,
      ctx: context(t, ctx),
    };
    if (aggOrderBy) {
      (result as any).orderBy = aggOrderBy;
    }
    return result;
  }
  const { args, aggOrderBy } = parseFunctionArgsWithOrderBy(
    t.children!.slice(1),
    ctx,
  );
  const result: LuaFunctionCallExpression = {
    type: "FunctionCall",
    prefix: parsePrefixExpression(t.children![0], ctx),
    args,
    ctx: context(t, ctx),
  };
  if (aggOrderBy) {
    (result as any).orderBy = aggOrderBy;
  }
  return result;
}

function parseAttNames(t: ParseTree, ctx: ASTCtx): LuaAttName[] {
  if (t.type !== "AttNameList") {
    throw new Error(`Expected AttNameList, got ${t.type}`);
  }
  return t
    .children!.filter((c) => c.type && c.type !== ",")
    .map((att) => parseAttName(att, ctx));
}

function parseAttName(t: ParseTree, ctx: ASTCtx): LuaAttName {
  if (t.type !== "AttName") {
    throw new Error(`Expected AttName, got ${t.type}`);
  }
  const attribute = t.children![1].children![1]
    ? t.children![1].children![1].children![0].text!
    : undefined;
  if (
    attribute &&
    attribute !== LuaAttribute.Const &&
    attribute !== LuaAttribute.Close
  ) {
    throw new Error(`unknown attribute '${attribute}'`);
  }
  const attributes = attribute ? [attribute as LuaAttribute] : undefined;
  return {
    type: "AttName",
    name: t.children![0].children![0].text!,
    attribute,
    attributes,
    ctx: context(t, ctx),
  };
}

function parseLValue(t: ParseTree, ctx: ASTCtx): LuaLValue {
  switch (t.type) {
    case "Name":
      return {
        type: "Variable",
        name: t.children![0].text!,
        ctx: context(t, ctx),
      };
    case "Property":
      return {
        type: "PropertyAccess",
        object: parsePrefixExpression(t.children![0], ctx),
        property: t.children![2].children![0].text!,
        ctx: context(t, ctx),
      };
    case "MemberExpression":
      return {
        type: "TableAccess",
        object: parsePrefixExpression(t.children![0], ctx),
        key: parseExpression(t.children![2], ctx),
        ctx: context(t, ctx),
      };
    default:
      console.error(t);
      throw new Error(`Unknown lvalue type: ${t.type}`);
  }
}

function parseFunctionName(t: ParseTree, ctx: ASTCtx): LuaFunctionName {
  if (t.type !== "FuncName") {
    throw new Error(`Expected FunctionName, got ${t.type}`);
  }
  const propNames: string[] = [];
  let colonName: string | undefined;
  for (let i = 0; i < t.children!.length; i += 2) {
    const prop = t.children![i];
    propNames.push(prop.children![0].text!);
    if (t.children![i + 1] && t.children![i + 1].type === ":") {
      colonName = t.children![i + 2].children![0].text!;
      break;
    }
  }
  return {
    type: "FunctionName",
    propNames,
    colonName,
    ctx: context(t, ctx),
  };
}

function parseNameList(t: ParseTree): string[] {
  if (t.type !== "NameList") {
    throw new Error(`Expected NameList, got ${t.type}`);
  }
  return t
    .children!.filter((c) => c.type === "Name")
    .map((c) => c.children![0].text!);
}

function parseExpList(t: ParseTree, ctx: ASTCtx): LuaExpression[] {
  if (t.type !== "ExpList") {
    throw new Error(`Expected ExpList, got ${t.type}`);
  }
  return t
    .children!.filter((c) => c.type && c.type !== ",")
    .map((e) => parseExpression(e, ctx));
}

const delimiterRegex = /^(\[=*\[)([\s\S]*)(\]=*\])$/;

function parseString(s: string): string {
  const delimiterMatch = s.match(delimiterRegex);
  if (delimiterMatch) {
    let text = delimiterMatch[2];
    // According to Lua semantics, whenever a [[ formatted string starts with a newline, that newline should be skipped
    if (text[0] === "\n") {
      text = text.slice(1);
    }
    return text;
  }
  return s
    .slice(1, -1)
    .replace(
      /\\(x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]+\}|[0-9]{1,3}|z\s*|[abfnrtv\\'"n])/g,
      (match, capture) => {
        switch (capture) {
          case "a":
            return "\x07"; // Bell
          case "b":
            return "\b"; // Backspace
          case "f":
            return "\f"; // Form feed
          case "n":
            return "\n"; // Newline
          case "r":
            return "\r"; // Carriage return
          case "t":
            return "\t"; // Horizontal tab
          case "v":
            return "\v"; // Vertical tab
          case "\\":
            return "\\"; // Backslash
          case '"':
            return '"'; // Double quote
          case "'":
            return "'"; // Single quote
          default:
            if (capture.startsWith("x")) {
              return String.fromCharCode(parseInt(capture.slice(1), 16));
            }
            if (capture.startsWith("u{")) {
              const codePoint = parseInt(capture.slice(2, -1), 16);
              return String.fromCodePoint(codePoint);
            }
            if (capture[0] === "z") {
              return ""; // \z skips the whitespace that follows
            }
            if (capture[0] >= "0" && capture[0] <= "9") {
              return String.fromCharCode(Number(capture)); // \ddd
            }
            return match; // return the original match if nothing fits
        }
      },
    );
}

function parseExpression(t: ParseTree, ctx: ASTCtx): LuaExpression {
  if (!t || !t.type) {
    throw new Error("Undefined expression node");
  }
  switch (t.type) {
    case "LiteralString": {
      const cleanString = parseString(t.children![0].text!);
      return {
        type: "String",
        value: cleanString,
        ctx: context(t, ctx),
      };
    }
    case "Number": {
      const text = t.children![0].text!.toLowerCase();
      const isHex = text.includes("x");
      // biome-ignore lint/correctness/useParseIntRadix: hex strings need auto-detect radix
      const value = isHex ? parseInt(text) : parseFloat(text);
      return {
        type: "Number",
        value,
        // A decimal integer literal that does not fit in 64 bits is a
        // float in Lua.
        numericType:
          /[.eEpP]/.test(text) || (!isHex && !decimalFitsInt64(text, false))
            ? "float"
            : "int",
        ctx: context(t, ctx),
      };
    }
    case "BinaryExpression":
      return {
        type: "Binary",
        operator: t.children![1].children![0].text!,
        left: parseExpression(t.children![0], ctx),
        right: parseExpression(t.children![2], ctx),
        ctx: context(t, ctx),
      };
    case "UnaryExpression": {
      const op = t.children![0].children![0].text!;
      if (op === "+") {
        const err = new Error("unexpected symbol near '+'");
        (err as any).astCtx = context(t.children![0], ctx);
        throw err;
      }
      return {
        type: "Unary",
        operator: op,
        argument: parseExpression(t.children![1], ctx),
        ctx: context(t, ctx),
      };
    }
    case "Property":
      return {
        type: "PropertyAccess",
        object: parsePrefixExpression(t.children![0], ctx),
        property: t.children![2].children![0].text!,
        ctx: context(t, ctx),
      };

    case "MemberExpression":
      return {
        type: "TableAccess",
        object: parsePrefixExpression(t.children![0], ctx),
        key: parseExpression(t.children![2], ctx),
        ctx: context(t, ctx),
      };

    case "Parens":
      return {
        type: "Parenthesized",
        expression: parseExpression(t.children![1], ctx),
        ctx: context(t, ctx),
      };
    case "FunctionCall": {
      return parseFunctionCall(t, ctx);
    }
    case "FunctionDef": {
      const body = parseFunctionBody(t.children![1], ctx);
      const documentation = docsAt(t.from);
      if (documentation) body.documentation ??= documentation;
      return {
        type: "FunctionDefinition",
        body,
        ctx: context(t, ctx),
      };
    }
    case "Name":
      return {
        type: "Variable",
        name: t.children![0].text!,
        ctx: context(t, ctx),
      };
    case "Ellipsis":
      return { type: "Variable", name: "...", ctx: context(t, ctx) };
    case "true":
      return { type: "Boolean", value: true, ctx: context(t, ctx) };
    case "false":
      return { type: "Boolean", value: false, ctx: context(t, ctx) };
    case "TableConstructor":
      return {
        type: "TableConstructor",
        fields: t
          .children!.slice(1, -1)
          .filter((c) =>
            ["FieldExp", "FieldProp", "FieldDynamic"].includes(c.type!),
          )
          .map((tf) => parseTableField(tf, ctx)),
        ctx: context(t, ctx),
      };
    case "nil":
      return { type: "Nil", ctx: context(t, ctx) };
    case "Query":
      return {
        type: "Query",
        clauses: t.children!.slice(2, -1).map((c) => parseQueryClause(c, ctx)),
        ctx: context(t, ctx),
      };
    case "FilteredCall": {
      const call = parseFunctionCall(t.children![0], ctx);
      const filterExpr = parseExpression(t.children![4], ctx);
      return {
        type: "FilteredCall",
        call,
        filter: filterExpr,
        ctx: context(t, ctx),
      };
    }
    default:
      console.error(t);
      throw new Error(`Unknown expression type: ${t.type}`);
  }
}

function parseFieldList(t: ParseTree, ctx: ASTCtx): LuaTableField[] {
  if (t.type !== "FieldList") {
    throw new Error(`Expected FieldList, got ${t.type}`);
  }
  return t
    .children!.filter(
      (c) =>
        c.type === "FieldExp" ||
        c.type === "FieldProp" ||
        c.type === "FieldDynamic",
    )
    .map((c) => parseTableField(c, ctx));
}

function parseQueryClause(t: ParseTree, ctx: ASTCtx): LuaQueryClause {
  if (t.type !== "QueryClause") {
    throw new Error(`Expected QueryClause, got ${t.type}`);
  }
  t = t.children![0];
  switch (t.type) {
    case "FromClause": {
      // children: ckw<"from">, FieldList
      const fieldListNode = t.children!.find((c) => c.type === "FieldList");
      if (!fieldListNode) {
        throw new Error("FromClause missing FieldList");
      }
      return {
        type: "From",
        fields: parseFieldList(fieldListNode, ctx),
        ctx: context(t, ctx),
      };
    }
    case "WhereClause":
      return {
        type: "Where",
        expression: parseExpression(t.children![1], ctx),
        ctx: context(t, ctx),
      };
    case "LimitClause": {
      const limit = parseExpression(t.children![1], ctx);
      const offset = t.children![2]
        ? parseExpression(t.children![3], ctx)
        : undefined;
      return {
        type: "Limit",
        limit,
        offset,
        ctx: context(t, ctx),
      };
    }
    case "OffsetClause": {
      return {
        type: "Offset",
        offset: parseExpression(t.children![1], ctx),
        ctx: context(t, ctx),
      };
    }
    case "OrderByClause": {
      const orderBy: LuaOrderBy[] = [];
      for (const child of t.children!) {
        if (child.type === "OrderBy") {
          orderBy.push(parseOrderByNode(child, ctx));
        }
      }
      return {
        type: "OrderBy",
        orderBy,
        ctx: context(t, ctx),
      };
    }
    case "SelectClause": {
      // children: ckw<"select">, FieldList
      const fieldListNode = t.children!.find((c) => c.type === "FieldList");
      if (!fieldListNode) {
        throw new Error("SelectClause missing FieldList");
      }
      return {
        type: "Select",
        fields: parseFieldList(fieldListNode, ctx),
        ctx: context(t, ctx),
      };
    }
    case "GroupByClause": {
      // children: ckw<"group">, ckw<"by">, FieldList
      const fieldListNode = t.children!.find((c) => c.type === "FieldList");
      if (!fieldListNode) {
        throw new Error("GroupByClause missing FieldList");
      }
      return {
        type: "GroupBy",
        fields: parseFieldList(fieldListNode, ctx),
        ctx: context(t, ctx),
      };
    }
    case "HavingClause": {
      return {
        type: "Having",
        expression: parseExpression(t.children![1], ctx),
        ctx: context(t, ctx),
      };
    }
    default:
      console.error(t);
      throw new Error(`Unknown query clause type: ${t.type}`);
  }
}

function parseOrderByNode(child: ParseTree, ctx: ASTCtx): LuaOrderBy {
  const kids = child.children!;
  let direction: "asc" | "desc" = "asc";
  let nulls: "first" | "last" | undefined;
  let usingVal: string | LuaFunctionBody | undefined;
  for (let i = 1; i < kids.length; i++) {
    const typ = kids[i].type;
    if (typ === "desc") direction = "desc";
    else if (typ === "asc") direction = "asc";
    else if (typ === "first") nulls = "first";
    else if (typ === "last") nulls = "last";
    else if (typ === "using") {
      const next = kids[i + 1];
      if (next.type === "function") {
        usingVal = parseFunctionBody(kids[i + 2], ctx);
        i += 2;
      } else {
        usingVal = next.children![0].text!;
        i++;
      }
    }
  }
  const ob: LuaOrderBy = {
    type: "Order",
    expression: parseExpression(kids[0], ctx),
    direction,
    ctx: context(child, ctx),
  };
  if (nulls) ob.nulls = nulls;
  if (usingVal !== undefined) ob.using = usingVal;
  return ob;
}

function parseAggOrderBy(t: ParseTree, ctx: ASTCtx): LuaOrderBy[] {
  if (t.type !== "AggOrderBy") {
    throw new Error(`Expected AggOrderBy, got ${t.type}`);
  }
  const orderBy: LuaOrderBy[] = [];
  for (const child of t.children!) {
    if (child.type === "OrderBy") {
      orderBy.push(parseOrderByNode(child, ctx));
    }
  }
  return orderBy;
}

function parseFunctionArgsWithOrderBy(
  ts: ParseTree[],
  ctx: ASTCtx,
): { args: LuaExpression[]; aggOrderBy?: LuaOrderBy[] } {
  let aggOrderBy: LuaOrderBy[] | undefined;
  const args: LuaExpression[] = [];
  for (const t of ts) {
    if (!t.type || [",", "(", ")"].includes(t.type)) continue;
    if (t.type === "AggOrderBy") {
      aggOrderBy = parseAggOrderBy(t, ctx);
    } else {
      args.push(parseExpression(t, ctx));
    }
  }
  return { args, aggOrderBy };
}

function parseFunctionBody(t: ParseTree, ctx: ASTCtx): LuaFunctionBody {
  if (t.type !== "FuncBody") {
    throw new Error(`Expected FunctionBody, got ${t.type}`);
  }
  return {
    type: "FunctionBody",
    parameters: t
      .children![1].children!.filter(
        (c) => c.type && ["Name", "Ellipsis"].includes(c.type),
      )
      .map((c) => c.children![0].text!),
    block: parseBlockNode(t.children![3], ctx),
    ctx: context(t, ctx),
  };
}

function parsePrefixExpression(t: ParseTree, ctx: ASTCtx): LuaPrefixExpression {
  if (!t || !t.type) {
    throw new Error("Undefined prefix expression node");
  }
  switch (t.type) {
    case "Name":
      return {
        type: "Variable",
        name: t.children![0].text!,
        ctx: context(t, ctx),
      };
    case "Property":
      return {
        type: "PropertyAccess",
        object: parsePrefixExpression(t.children![0], ctx),
        property: t.children![2].children![0].text!,
        ctx: context(t, ctx),
      };
    case "MemberExpression":
      return {
        type: "TableAccess",
        object: parsePrefixExpression(t.children![0], ctx),
        key: parseExpression(t.children![2], ctx),
        ctx: context(t, ctx),
      };
    case "Parens":
      return {
        type: "Parenthesized",
        expression: parseExpression(t.children![1], ctx),
        ctx: context(t, ctx),
      };
    case "FunctionCall": {
      return parseFunctionCall(t, ctx);
    }
    default:
      console.error(t);
      throw new Error(`Unknown prefix expression type: ${t.type}`);
  }
}

function parseTableField(t: ParseTree, ctx: ASTCtx): LuaTableField {
  switch (t.type) {
    case "FieldExp":
      return {
        type: "ExpressionField",
        value: parseExpression(t.children![0], ctx),
        ctx: context(t, ctx),
      };
    case "FieldProp":
      return {
        type: "PropField",
        key: t.children![0].children![0].text!,
        value: parseExpression(t.children![2], ctx),
        ctx: context(t, ctx),
      };
    case "FieldDynamic":
      return {
        type: "DynamicField",
        key: parseExpression(t.children![1], ctx),
        value: parseExpression(t.children![4], ctx),
        ctx: context(t, ctx),
      };
    default:
      console.error(t);
      throw new Error(`Unknown table field type: ${t.type}`);
  }
}

/**
 * Parses a Space Lua chunk. `comments: true` also attaches every comment to
 * the block that owns it (`block.comments`), for pretty printing; code that
 * only runs doesn't need them. The code is recorded as `ctx.ref`'s source
 * (source_registry.ts) unless `record: false`, for re-parses of code that may
 * no longer be current.
 */
export function parseBlock(
  s: string,
  ctx: ASTCtx = {},
  opts: { comments?: boolean; record?: boolean } = {},
): LuaBlock {
  if (typeof ctx.ref === "string" && opts.record !== false) {
    recordLuaSource(ctx.ref, s);
  }
  try {
    const concreteTree = parseToAST(s);
    const comments = collectLuaComments(concreteTree, ctx);
    docComments = indexDocComments(comments, s);
    let result: LuaBlock;
    try {
      result = parseChunk(withoutComments(concreteTree), ctx);
    } finally {
      docComments = undefined;
    }
    if (opts.comments) assignCommentsToBlocks(result, comments, s);
    // Label validation (reported at parse time) only matters with labels
    if (s.includes("::") || s.includes("goto")) getBlockGotoMeta(result);
    return result;
  } catch (e: any) {
    if (e && typeof e === "object" && "astCtx" in e) {
      throw new LuaRuntimeError(
        e.message,
        LuaStackFrame.lostFrame.withCtx({
          ...ctx,
          ...((e as any).astCtx as ASTCtx),
        }),
      );
    }
    throw e;
  }
}

export function parseToAST(t: string): ParseTree {
  const tree = parser.parse(t);

  const errNode = findFirstParseError(tree.topNode);
  if (errNode) {
    const err = new Error(luaUnexpectedSymbolMessage(t, errNode));
    (err as any).astCtx = { from: errNode.from, to: errNode.to };
    throw err;
  }

  const n = lezerToParseTree(t, tree.topNode);
  return cleanLuaTree(n);
}

function cleanLuaTree(tree: ParseTree): ParseTree {
  if (tree.type === "⚠") {
    throw new Error(`Parse error at pos ${tree.from}`);
  }
  if (tree.text !== undefined) return tree;
  const result: ParseTree = {
    type: tree.type,
    children: [],
    from: tree.from,
    to: tree.to,
  };
  for (const node of tree.children ?? []) {
    if (node.type) result.children!.push(cleanLuaTree(node));
    if (node.text?.trim()) result.children!.push(node);
  }
  return result;
}

function findFirstParseError(node: SyntaxNode): SyntaxNode | null {
  if (node.type.isError) {
    return node;
  }
  for (let ch = node.firstChild; ch; ch = ch.nextSibling) {
    const hit = findFirstParseError(ch);
    if (hit) {
      return hit;
    }
  }
  return null;
}

function luaUnexpectedSymbolMessage(src: string, errNode: SyntaxNode): string {
  let i = errNode.from;
  while (i < src.length && /\s/.test(src[i])) i++;
  const sym = i < src.length ? src[i] : "?";
  const msg = `unexpected symbol near '${sym}'`;
  const hint = syntaxHint(src, errNode, i);
  return hint ? `${msg}; hint: ${hint}` : msg;
}

/**
 * Helper function to parse a Lua expression string
 */
export function parseExpressionString(expr: string): LuaExpression {
  const parsedLua = parseBlock(`_(${expr})`) as LuaBlock;
  return (parsedLua.statements[0] as LuaFunctionCallStatement).call.args[0];
}
