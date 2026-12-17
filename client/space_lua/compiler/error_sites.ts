// Call and index "shapes" (codegen_util.ts callShape/indexShape) rebuilt from
// source. Only nil-value error messages read a shape beyond its position, so
// compiled entries store positions alone and a LazyShape re-parses the chunk's
// own code the first time such a message needs one.
import type {
  ASTCtx,
  LuaExpression,
  LuaFunctionCallExpression,
} from "../ast.ts";
import { parseBlock } from "../parse.ts";
import { callShape, indexShape } from "./codegen_util.ts";
import { decodeUints, encodeUints, unzigzag, zigzag } from "./compact_ints.ts";

/**
 * A call site (a `FunctionCall` node), an index site (`PropertyAccess` or
 * `TableAccess`), or a method call site (a `FunctionCall` with a `name`).
 * Method calls are told apart so that without source their nil error still
 * says "index", as it does with source.
 */
export type SiteKind = 0 | 1 | 2;
export const SITE_CALL = 0;
export const SITE_INDEX = 1;
export const SITE_METHOD = 2;

/** A chunk's site positions (UTF-16 offsets into `code`) and its source. */
export type ChunkPositions = {
  ref: string;
  code: string | undefined;
  ctxs: ASTCtx[];
};

/**
 * Per chunk instance: the shapes of its call and index nodes by position and
 * kind, or `null` once the code turned out to be missing or unparseable
 * (warned once). Only the shapes are kept, not the parsed chunk.
 */
const parsed = new WeakMap<ChunkPositions, Map<string, any> | null>();

/** Chunk instances already warned about: one warning each, whatever the cause. */
const warned = new WeakSet<ChunkPositions>();

function warnOnce(p: ChunkPositions, why: string): void {
  if (warned.has(p)) return;
  warned.add(p);
  console.warn(`Lua error details unavailable for ${p.ref}: ${why}`);
}

/**
 * `flat` (`[from0, to0, from1, to1, …]`) as entries store it: each position's
 * `from` less the previous one's (0 before the first), then its length, both
 * zigzagged (either may be negative), in compact_ints.ts form.
 */
export function encodePositions(flat: readonly number[]): string {
  const deltas: number[] = new Array(flat.length);
  let prev = 0;
  for (let i = 0; i < flat.length; i += 2) {
    deltas[i] = zigzag(flat[i] - prev);
    deltas[i + 1] = zigzag(flat[i + 1] - flat[i]);
    prev = flat[i];
  }
  return encodeUints(deltas);
}

/**
 * `flat` is `[from0, to0, from1, to1, …]`, or that as `encodePositions`
 * stores it.
 */
export function positions(
  ref: string,
  code: string | undefined,
  flat: number[] | string,
): ChunkPositions {
  if (typeof flat === "string") {
    const deltas = decodeUints(flat);
    const ctxs: ASTCtx[] = new Array(deltas.length >> 1);
    let from = 0;
    for (let i = 0; i < ctxs.length; i++) {
      from += unzigzag(deltas[2 * i]);
      ctxs[i] = { ref, from, to: from + unzigzag(deltas[2 * i + 1]) };
    }
    return { ref, code, ctxs };
  }
  const ctxs: ASTCtx[] = new Array(flat.length >> 1);
  for (let i = 0; i < ctxs.length; i++) {
    ctxs[i] = { ref, from: flat[2 * i], to: flat[2 * i + 1] };
  }
  return { ref, code, ctxs };
}

/**
 * `flat` (`[posIndex0, kind0, posIndex1, kind1, …]`) as entries store it: one
 * value per site, its posIndex less the previous one's (0 before the
 * first), zigzagged, times 3 plus its kind, in compact_ints.ts form.
 */
export function encodeSites(flat: readonly number[]): string {
  const values: number[] = new Array(flat.length >> 1);
  let prev = 0;
  for (let i = 0; i < values.length; i++) {
    const pos = flat[2 * i];
    const kind = flat[2 * i + 1];
    if (kind !== SITE_CALL && kind !== SITE_INDEX && kind !== SITE_METHOD) {
      throw new RangeError(`not a site kind: ${kind}`);
    }
    values[i] = zigzag(pos - prev) * 3 + kind;
    prev = pos;
  }
  return encodeUints(values);
}

/**
 * `flat` is `[posIndex0, kind0, posIndex1, kind1, …]`, or that as
 * `encodeSites` stores it.
 */
export function sites(p: ChunkPositions, flat: number[] | string): LazyShape[] {
  if (typeof flat === "string") {
    const values = decodeUints(flat);
    const out: LazyShape[] = new Array(values.length);
    let pos = 0;
    for (let i = 0; i < values.length; i++) {
      const kind = values[i] % 3;
      pos += unzigzag((values[i] - kind) / 3);
      out[i] = new LazyShape(p, pos, kind as SiteKind);
    }
    return out;
  }
  const out: LazyShape[] = new Array(flat.length >> 1);
  for (let i = 0; i < out.length; i++) {
    out[i] = new LazyShape(p, flat[2 * i], flat[2 * i + 1] as SiteKind);
  }
  return out;
}

function siteKey(from: unknown, to: unknown, kind: SiteKind): string {
  return `${from}:${to}:${kind}`;
}

function shapesOf(p: ChunkPositions): Map<string, any> | null {
  let shapes = parsed.get(p);
  if (shapes !== undefined) return shapes;
  shapes = null;
  if (p.code === undefined) {
    warnOnce(p, "its source is missing");
  } else {
    try {
      // The code may be older than the ref's current source: don't record it
      shapes = indexShapes(
        parseBlock(p.code, { ref: p.ref }, { record: false }),
      );
    } catch (e: any) {
      warnOnce(p, `${e?.message ?? e}`);
    }
  }
  parsed.set(p, shapes);
  return shapes;
}

/**
 * The shape of every call and index node under `root`, keyed by position
 * and kind (a node's first, outermost, occurrence wins).
 */
function indexShapes(root: unknown): Map<string, any> {
  const shapes = new Map<string, any>();
  const add = (n: any, kind: SiteKind) => {
    const key = siteKey(n.ctx?.from, n.ctx?.to, kind);
    if (shapes.has(key)) return;
    shapes.set(
      key,
      kind === SITE_CALL
        ? callShape(n as LuaFunctionCallExpression)
        : indexShape(n),
    );
  };
  const walk = (v: any) => {
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
      return;
    }
    if (!v || typeof v !== "object") return;
    if (v.type === "FunctionCall") add(v, SITE_CALL);
    else if (v.type === "PropertyAccess" || v.type === "TableAccess") {
      add(v, SITE_INDEX);
    }
    for (const k in v) {
      if (k !== "ctx") walk(v[k]);
    }
  };
  walk(root);
  return shapes;
}

/**
 * The shape codegen would have stored for site `posIndex` of `p`, or
 * `undefined` without source or a node at that position.
 */
export function shapeAt(
  p: ChunkPositions,
  posIndex: number,
  kind: SiteKind,
): any | undefined {
  const shapes = shapesOf(p);
  const ctx = p.ctxs[posIndex];
  // Method calls are FunctionCall nodes, indexed as calls
  const nodeKind = kind === SITE_METHOD ? SITE_CALL : kind;
  const shape = shapes?.get(siteKey(ctx?.from, ctx?.to, nodeKind));
  if (!shape) {
    if (shapes) warnOnce(p, `no site at ${ctx?.from}-${ctx?.to}`);
    return undefined;
  }
  return shape;
}

const NIL: LuaExpression = { type: "Nil" } as LuaExpression;
/** The `name` of a method call site's fallback shape; read only as "has a name". */
const METHOD_PLACEHOLDER = "?";

/**
 * Stands in for a call or index shape. `ctx` is there from the start (the
 * normal path reads it); the rest resolves from source on first read. Without
 * source it reads as a `Nil` expression, which describeNilSource
 * (error_hints.ts) has no name for, so messages keep their base text at the
 * site's position: "attempt to index a nil value" for index sites, "attempt
 * to call a nil value" for calls. A method call site gets a placeholder
 * `name`, so nilPrefixError takes its index branch ("attempt to index a nil
 * value"); the placeholder is never "s", so no `s:` hint is attempted.
 */
export class LazyShape {
  readonly ctx: ASTCtx;
  private resolved: any;

  constructor(
    private readonly p: ChunkPositions,
    private readonly posIndex: number,
    private readonly kind: SiteKind,
  ) {
    this.ctx = p.ctxs[posIndex];
  }

  private shape(): any {
    if (this.resolved === undefined) {
      this.resolved = shapeAt(this.p, this.posIndex, this.kind) ?? {
        type: this.kind === SITE_INDEX ? undefined : "FunctionCall",
        object: NIL,
        prefix: { type: "Nil", ctx: this.ctx },
        name: this.kind === SITE_METHOD ? METHOD_PLACEHOLDER : undefined,
      };
    }
    return this.resolved;
  }

  get type(): string | undefined {
    return this.shape().type;
  }
  get object(): LuaExpression {
    return this.shape().object;
  }
  get prefix(): LuaExpression {
    return this.shape().prefix;
  }
  get name(): string | undefined {
    return this.shape().name;
  }
}
