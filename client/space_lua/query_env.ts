import { isTaggedFloat } from "./numeric.ts";
import {
  LuaEnv,
  luaGet,
  luaKeys,
  type LuaStackFrame,
  LuaTable,
  type LuaValue,
} from "./runtime.ts";
import { isSqlNull } from "./sliq_null.ts";

const MISSING = Symbol("missing");

/**
 * An environment that overlays one row on its parent, read lazily, so a
 * single instance can serve row after row (`rebind`).
 *
 * Bound (`name` given, `from p = ...`): only `name` is defined, as the row.
 * Unbound: `_` is the row and the row's own non-nil fields shadow outer
 * names. Assigning to any of these names writes a local of this env.
 */
export class RowEnv extends LuaEnv {
  constructor(
    parent: LuaEnv,
    private readonly sf: LuaStackFrame,
    private readonly name?: string,
    public row: any = null,
  ) {
    super(parent);
  }

  rebind(row: any): this {
    if (this.variables.size > 0) this.variables.clear();
    this.row = row;
    return this;
  }

  /** The row's own field `key`, SQL null as nil; MISSING if it has none. */
  private field(key: string, sf?: LuaStackFrame): LuaValue | typeof MISSING {
    if (this.name !== undefined) return MISSING;
    const r = this.row;
    if (r instanceof LuaTable) {
      const v = r.rawGet(key);
      if (v === undefined || v === null) return MISSING;
      return isSqlNull(v) ? null : v;
    }
    if (
      typeof r !== "object" ||
      r === null ||
      Array.isArray(r) ||
      isTaggedFloat(r) ||
      !Object.hasOwn(r, key) ||
      r[key] === undefined
    ) {
      return MISSING;
    }
    const frame = sf ?? this.sf;
    return luaGet(r, key, frame.astCtx ?? null, frame);
  }

  /** Existence check without invoking `luaGet` (avoids `.bind` on JS methods). */
  private hasField(key: string): boolean {
    if (this.name !== undefined) return false;
    const r = this.row;
    if (r instanceof LuaTable) {
      const v = r.rawGet(key);
      return v !== undefined && v !== null;
    }
    return (
      typeof r === "object" &&
      r !== null &&
      !Array.isArray(r) &&
      !isTaggedFloat(r) &&
      Object.hasOwn(r, key) &&
      r[key] !== undefined
    );
  }

  private isRowName(key: string): boolean {
    return key === (this.name ?? "_");
  }

  override get(name: string, sf?: LuaStackFrame): Promise<LuaValue> | LuaValue {
    if (this.variables.has(name)) return this.variables.get(name);
    if (this.isRowName(name)) return this.row;
    const v = this.field(name, sf);
    return v !== MISSING ? v : this.parent!.get(name, sf);
  }

  override has(key: string): boolean {
    return (
      this.variables.has(key) ||
      this.isRowName(key) ||
      this.hasField(key) ||
      this.parent!.has(key)
    );
  }

  override set(key: string, value: LuaValue, sf?: LuaStackFrame, nt?: any) {
    if (this.variables.has(key)) {
      super.set(key, value, sf, nt);
    } else if (this.isRowName(key) || this.hasField(key)) {
      this.variables.set(key, value);
    } else {
      this.parent!.set(key, value, sf, nt);
    }
  }

  override keys(): string[] {
    const own = new Set<string>(this.variables.keys());
    own.add(this.name ?? "_");
    if (this.name === undefined && this.row !== null) {
      for (const k of luaKeys(this.row)) {
        if (typeof k === "string" && this.field(k) !== MISSING) own.add(k);
      }
    }
    return [...own, ...this.parent!.keys()];
  }
}

/**
 * Build an environment for evaluating per-item expressions in queries.
 * Extracted to its own module to avoid circular imports between
 * query_collection.ts and aggregates.ts.
 */
export function buildItemEnv(
  objectVariable: string | undefined,
  item: any,
  env: LuaEnv,
  sf: LuaStackFrame,
): LuaEnv {
  const itemEnv = new LuaEnv(env);
  if (!objectVariable) {
    for (const key of luaKeys(item)) {
      itemEnv.setLocal(key, luaGet(item, key, sf.astCtx ?? null, sf));
    }
    itemEnv.setLocal("_", item);
  } else {
    itemEnv.setLocal(objectVariable, item);
  }
  return itemEnv;
}
