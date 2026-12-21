import type { ASTCtx, LuaFunctionBody } from "../ast.ts";
import { encodeBody, signatureOf } from "./codegen_util.ts";
import { encodePositions, encodeSites, type SiteKind } from "./error_sites.ts";

export class ConstantPool {
  readonly consts: any[] = [];
  constructor(private readonly entry?: { ref: string | undefined }) {}
  /** Entry mode: own-ref positions as `[from0, to0, …]`, emitted as `Q[i]`. */
  private readonly positions: number[] = [];
  private positionIndex = new Map<string, number>();
  /** Entry mode: error sites as `[posIndex0, kind0, …]`, emitted as `S[i]`. */
  private readonly sites: number[] = [];
  private siteIndex = new Map<string, number>();
  /** Entry mode: function signatures (encodeBody), emitted as `$F[i]`. */
  private readonly fnBodies: string[] = [];

  /**
   * Entry mode: binds `Q` (position ctxs), `S` (sites) and `$F` (function
   * signatures, when there are any) for the generated code, from `ref`,
   * `code` and `A` in scope. Emit after compiling.
   */
  entryPrelude(): string {
    const fns =
      this.fnBodies.length === 0
        ? ""
        : ` const $F = rt.bodies(Q, A, ${JSON.stringify(this.fnBodies.join(";"))});`;
    return `const $P = rt.positions(ref, code, ${JSON.stringify(encodePositions(this.positions))}), Q = $P, S = rt.sites($P, ${JSON.stringify(encodeSites(this.sites))});${fns}`;
  }

  k(v: any): string {
    const i = this.ownPosition(v);
    if (i !== undefined) return `Q.ctx(${i})`;
    this.consts.push(v);
    return `A[${this.consts.length - 1}]`;
  }

  /** `(table, index)` pair for runtime helpers that resolve ctx lazily. */
  kPair(v: any): string {
    const i = this.ownPosition(v);
    if (i !== undefined) return `Q,${i}`;
    this.consts.push(v);
    return `A,${this.consts.length - 1}`;
  }

  /**
   * Entry mode: the position table index of `v` when it is a bare position
   * (`{ref, from, to}`) of the chunk's own ref, else undefined.
   */
  private ownPosition(v: any): number | undefined {
    if (
      !this.entry ||
      v === null ||
      typeof v !== "object" ||
      v.ref !== this.entry.ref ||
      !Number.isSafeInteger(v.from) ||
      !Number.isSafeInteger(v.to) ||
      // compact_ints zigzags deltas, doubling them: stay well inside 2^53
      Math.abs(v.from) >= 2 ** 51 ||
      Math.abs(v.to) >= 2 ** 51
    ) {
      return undefined;
    }
    for (const key in v) {
      if (key !== "ref" && key !== "from" && key !== "to") return undefined;
    }
    const key = `${v.from}:${v.to}`;
    let i = this.positionIndex.get(key);
    if (i === undefined) {
      i = this.positionIndex.size;
      this.positions.push(v.from, v.to);
      this.positionIndex.set(key, i);
    }
    return i;
  }

  /**
   * `(table, index)` pair for a call or index shape: in entry mode a site
   * table entry rebuilt on demand, else a constant array entry.
   */
  shapePair(ctx: ASTCtx, kind: SiteKind, shape: () => any): string {
    const pos = this.ownPosition(ctx);
    if (pos === undefined) return this.kPair(shape());
    const key = `${pos}:${kind}`;
    let i = this.siteIndex.get(key);
    if (i === undefined) {
      i = this.siteIndex.size;
      this.sites.push(pos, kind);
      this.siteIndex.set(key, i);
    }
    return `S,${i}`;
  }

  /**
   * A function's signature: in entry mode an entry of the function table
   * when it can hold it, else a constant.
   */
  signatureK(body: LuaFunctionBody): string {
    if (this.entry && encodeBody(0, 0, body.parameters) !== undefined) {
      const pos = this.ownPosition(body.ctx);
      if (pos !== undefined) {
        let doc: number | undefined;
        if (body.documentation !== undefined) {
          doc = this.consts.length;
          this.consts.push(body.documentation);
        }
        this.fnBodies.push(encodeBody(pos, doc, body.parameters)!);
        return `$F[${this.fnBodies.length - 1}]`;
      }
    }
    return this.k(signatureOf(body));
  }
}
