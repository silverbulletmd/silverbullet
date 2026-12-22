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
export class ChunkPositions {
  private cache?: (ASTCtx | undefined)[];
  private ctxsCache?: ASTCtx[];

  constructor(
    readonly ref: string,
    readonly code: string | undefined,
    readonly raw: Int32Array | Float64Array,
  ) {}

  get length(): number {
    return this.raw.length >> 1;
  }

  ctx(i: number): ASTCtx {
    let cache = this.cache;
    if (cache === undefined) {
      cache = this.cache = new Array(this.raw.length >> 1);
    }
    let c = cache[i];
    if (c === undefined) {
      const k = i << 1;
      c = { ref: this.ref, from: this.raw[k], to: this.raw[k + 1] };
      cache[i] = c;
    }
    return c;
  }

  get ctxs(): ASTCtx[] {
    let out = this.ctxsCache;
    if (out === undefined) {
      const n = this.raw.length >> 1;
      out = new Array(n);
      for (let i = 0; i < n; i++) out[i] = this.ctx(i);
      this.ctxsCache = out;
    }
    return out;
  }
}

/** Lazy call and index site table backed by packed position/kind pairs. */
export class ChunkSites {
  private cache?: (LazyShape | undefined)[];

  constructor(
    readonly p: ChunkPositions,
    readonly raw: Int32Array | Float64Array,
  ) {}

  site(i: number): LazyShape {
    let cache = this.cache;
    if (cache === undefined) {
      cache = this.cache = new Array(this.raw.length >> 1);
    }
    let s = cache[i];
    if (s === undefined) {
      const k = i << 1;
      s = new LazyShape(this.p, this.raw[k], this.raw[k + 1] as SiteKind);
      cache[i] = s;
    }
    return s;
  }

  ctx(i: number): ASTCtx {
    return this.p.ctx(this.raw[i << 1]);
  }
}

function packArray(values: readonly number[]): Int32Array | Float64Array {
  let fitsInt32 = true;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v !== (v | 0)) {
      fitsInt32 = false;
      break;
    }
  }
  const out = fitsInt32
    ? new Int32Array(values.length)
    : new Float64Array(values.length);
  for (let i = 0; i < values.length; i++) out[i] = values[i];
  return out;
}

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
    const n = deltas.length >> 1;
    const raw: number[] = new Array(n << 1);
    let from = 0;
    for (let i = 0; i < n; i++) {
      const k = i << 1;
      from += unzigzag(deltas[k]);
      raw[k] = from;
      raw[k + 1] = from + unzigzag(deltas[k + 1]);
    }
    return new ChunkPositions(ref, code, packArray(raw));
  }
  return new ChunkPositions(ref, code, packArray(flat));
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
export function siteTable(
  p: ChunkPositions,
  flat: number[] | string,
): ChunkSites {
  if (typeof flat === "string") {
    const values = decodeUints(flat);
    const raw: number[] = new Array(values.length << 1);
    let pos = 0;
    for (let i = 0; i < values.length; i++) {
      const kind = values[i] % 3;
      pos += unzigzag((values[i] - kind) / 3);
      const k = i << 1;
      raw[k] = pos;
      raw[k + 1] = kind;
    }
    return new ChunkSites(p, packArray(raw));
  }
  return new ChunkSites(p, packArray(flat));
}

export function sites(p: ChunkPositions, flat: number[] | string): LazyShape[] {
  const table = siteTable(p, flat);
  const n = table.raw.length >> 1;
  const out: LazyShape[] = new Array(n);
  for (let i = 0; i < n; i++) out[i] = table.site(i);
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
  const ctx = p.ctx(posIndex);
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
    this.ctx = p.ctx(posIndex);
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
