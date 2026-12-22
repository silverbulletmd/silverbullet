import { isWidgetValue, makeFragment } from "../fragment.ts";
import { isTaggedFloat } from "../numeric.ts";
import { isPromise, rpRun } from "../rp.ts";
import {
  getMetatable,
  type ILuaFunction,
  LUA_NONE,
  LuaBuiltinFunction,
  type LuaEnv,
  LuaMultiRes,
  LuaRuntimeError,
  LuaTable,
  type LuaValue,
  luaCall,
  luaEquals,
  luaFormatNumber,
  luaGet,
  luaRejection,
  luaSet,
  luaTruthy,
  luaValueToJS,
  singleResult,
} from "../runtime.ts";
import { evalPromiseValues, rpQuickSort } from "../util.ts";

// For `LuaTable` honor `__len` when present; otherwise use raw array
// length.  For JS arrays use `.length`.
function luaLenForTableLib(
  sf: any,
  tbl: LuaTable | any[],
): number | Promise<number> {
  if (Array.isArray(tbl)) {
    return tbl.length;
  }
  if (!(tbl instanceof LuaTable)) {
    return 0;
  }

  const mt = getMetatable(tbl, sf);
  const mm = mt ? mt.rawGet("__len") : null;
  if (!(mm === undefined || mm === null)) {
    const r = luaCall(mm, [tbl], sf.astCtx ?? {}, sf);
    if (r instanceof Promise) {
      return r.then((v: any) => Number(singleResult(v)));
    }
    return Number(singleResult(r));
  }

  return tbl.length;
}

// The functions below run synchronously until something they call returns a
// Promise: the generator bodies are written like async functions, with
// `P(v) ? yield v : v` for `await v`, and run by rpRun. Without a Promise they
// don't yield, so a loop over them is busy time for the run-time budget
// (budgetTick), like any other Lua loop.

function* concatBody(
  sf: any,
  tbl: LuaTable | any[],
  sep?: string,
  i?: number,
  j?: number,
): Generator<unknown, LuaValue, any> {
  sep = sep ?? "";
  i = i ?? 1;
  if (j === undefined || j === null) {
    let n = luaLenForTableLib(sf, tbl);
    if (isPromise(n)) n = yield n;
    j = n as number;
  }

  const luaConcatElemToString = (v: any, idx: number): string => {
    // Concat errors on nil and non-string or non-number values.
    if (v === null || v === undefined) {
      throw new LuaRuntimeError(
        `invalid value (nil) at index ${idx} in table for 'concat'`,
        sf,
      );
    }
    if (typeof v === "string") {
      return v;
    }
    if (typeof v === "number") {
      return luaFormatNumber(v);
    }
    if (isTaggedFloat(v)) {
      return luaFormatNumber(v.value, "float");
    }

    const ty =
      typeof v === "object" && v instanceof LuaTable ? "table" : typeof v;
    throw new LuaRuntimeError(
      `invalid value (${ty}) at index ${idx} in table for 'concat'`,
      sf,
    );
  };

  const parts: unknown[] = [];
  let hasWidget = false;
  for (let k = i; k <= j; k++) {
    let v = Array.isArray(tbl)
      ? tbl[k - 1]
      : luaGet(tbl, k, sf.astCtx ?? null, sf);
    if (isPromise(v)) v = yield v;
    if (isWidgetValue(v)) {
      hasWidget = true;
      parts.push(v);
    } else {
      parts.push(luaConcatElemToString(v, k));
    }
  }
  if (!hasWidget) return parts.join(sep);
  return makeFragment(parts.flatMap((p, idx) => (idx ? [sep, p] : [p])));
}

function* insertBody(
  sf: any,
  tbl: LuaTable,
  posOrValue: number | any,
  value?: any,
): Generator<unknown, LuaValue, any> {
  let pos: number;
  let v: any;

  if (value === undefined) {
    v = posOrValue;
    let len = luaLenForTableLib(sf, tbl);
    if (isPromise(len)) len = yield len;
    pos = (len as number) + 1;
  } else {
    pos = posOrValue;
    v = value;
  }

  let n = luaLenForTableLib(sf, tbl);
  if (isPromise(n)) n = yield n;

  // Shift up: for k = n, pos, -1 do t[k+1] = t[k] end
  for (let k = n as number; k >= pos; k--) {
    let cur = luaGet(tbl, k, sf.astCtx ?? null, sf);
    if (isPromise(cur)) cur = yield cur;
    const set = luaSet(tbl, k + 1, cur, sf);
    if (isPromise(set)) yield set;
  }

  const set = luaSet(tbl, pos, v, sf);
  if (isPromise(set)) yield set;
  return LUA_NONE;
}

// As in Lua 5.4: `n + 1` is a valid position, and so is `n` itself when it is 0
// (an empty table), so popping an empty table gives nil.
function checkRemovePosition(sf: any, pos: number, n: number) {
  if (pos !== n && (pos < 1 || pos > n + 1)) {
    throw new LuaRuntimeError("position out of bounds", sf);
  }
}

function* removeBody(
  sf: any,
  tbl: LuaTable,
  pos?: number,
): Generator<unknown, LuaValue, any> {
  let n = luaLenForTableLib(sf, tbl);
  if (isPromise(n)) n = yield n;
  const p = pos ?? (n as number);

  checkRemovePosition(sf, p, n as number);

  let v = luaGet(tbl, p, sf.astCtx ?? null, sf);
  if (isPromise(v)) v = yield v;

  // Shift down: for k = p, n-1 do t[k] = t[k+1] end; t[max(p, n)] = nil
  for (let k = p; k < (n as number); k++) {
    let next = luaGet(tbl, k + 1, sf.astCtx ?? null, sf);
    if (isPromise(next)) next = yield next;
    const set = luaSet(tbl, k, next, sf);
    if (isPromise(set)) yield set;
  }
  const set = luaSet(tbl, Math.max(p, n as number), null, sf);
  if (isPromise(set)) yield set;

  return v;
}

function* moveBody(
  sf: any,
  a1: LuaTable | any[],
  f: number,
  e: number,
  t: number,
  a2?: LuaTable | any[],
): Generator<unknown, LuaValue, any> {
  if (a2 === undefined || a2 === null) {
    a2 = a1;
  }

  if (e < f) {
    return a2;
  }

  const count = e - f + 1;

  // When source and destination overlap and destination is ahead of
  // source then copy backwards to avoid clobbering unread values.
  if (t > f && a2 === a1) {
    for (let i = count - 1; i >= 0; i--) {
      let v = luaGet(a1, f + i, sf.astCtx ?? null, sf);
      if (isPromise(v)) v = yield v;
      const set = luaSet(a2, t + i, v, sf);
      if (isPromise(set)) yield set;
    }
  } else {
    for (let i = 0; i < count; i++) {
      let v = luaGet(a1, f + i, sf.astCtx ?? null, sf);
      if (isPromise(v)) v = yield v;
      const set = luaSet(a2, t + i, v, sf);
      if (isPromise(set)) yield set;
    }
  }

  return a2;
}

function* sortBody(
  sf: any,
  tbl: LuaTable | any[],
  comp?: ILuaFunction,
): Generator<unknown, LuaValue, any> {
  if (Array.isArray(tbl)) {
    const sorted = rpQuickSort(tbl, (a, b) => {
      if (comp) {
        const r = comp.call(sf, a, b);
        const toOrder = (v: any) => (luaTruthy(singleResult(v)) ? -1 : 0);
        return isPromise(r) ? r.then(toOrder) : toOrder(r);
      }
      return (a as any) < (b as any) ? -1 : 1;
    });
    return isPromise(sorted) ? yield sorted : sorted;
  }

  if (!(tbl instanceof LuaTable)) {
    return tbl;
  }

  let n = luaLenForTableLib(sf, tbl);
  if (isPromise(n)) n = yield n;

  const values: any[] = [];
  for (let i = 1; i <= (n as number); i++) {
    let v = luaGet(tbl, i, sf.astCtx ?? null, sf);
    if (isPromise(v)) v = yield v;
    values.push(v);
  }

  const cmp = (a: any, b: any): number | Promise<number> => {
    if (comp) {
      const r = luaCall(comp, [a, b], sf.astCtx ?? {}, sf);
      const toOrder = (v: any) => (luaTruthy(singleResult(v)) ? -1 : 0);
      return isPromise(r) ? r.then(toOrder) : toOrder(r);
    }

    const av = isTaggedFloat(a) ? a.value : a;
    const bv = isTaggedFloat(b) ? b.value : b;

    if (typeof av === "number" && typeof bv === "number") {
      return av < bv ? -1 : 1;
    }
    if (typeof av === "string" && typeof bv === "string") {
      return av < bv ? -1 : 1;
    }

    const ta = typeof av;
    const tb = typeof bv;
    throw new LuaRuntimeError(`attempt to compare ${ta} with ${tb}`, sf);
  };

  let sorted = rpQuickSort(values, cmp);
  if (isPromise(sorted)) sorted = yield sorted;

  for (let i = 1; i <= (n as number); i++) {
    const set = luaSet(tbl, i, (sorted as any[])[i - 1], sf);
    if (isPromise(set)) yield set;
  }

  return tbl;
}

function* packBody(sf: any, args: any[]): Generator<unknown, LuaValue, any> {
  const tbl = new LuaTable();
  const n = args.length;
  for (let i = 0; i < n; i++) {
    const set = luaSet(tbl, i + 1, args[i], sf);
    if (isPromise(set)) yield set;
  }
  void tbl.rawSet("n", n);
  return tbl;
}

function* unpackBody(
  sf: any,
  tbl: LuaTable | any[],
  i?: number,
  j?: number,
): Generator<unknown, LuaValue, any> {
  i = i === undefined || i === null ? 1 : i;
  if (j === undefined || j === null) {
    let n = Array.isArray(tbl) ? tbl.length : luaLenForTableLib(sf, tbl);
    if (isPromise(n)) n = yield n;
    j = n as number;
  }

  if (i > j) {
    return new LuaMultiRes([]);
  }
  const result: LuaValue[] = [];
  for (let k = i; k <= j; k++) {
    let v = Array.isArray(tbl)
      ? tbl[k - 1]
      : luaGet(tbl, k, sf.astCtx ?? null, sf);
    if (isPromise(v)) v = yield v;
    result.push(v);
  }
  return new LuaMultiRes(result);
}

function* findBody(
  sf: any,
  tbl: LuaTable | any[],
  criteriaFn: ILuaFunction,
  fromIndex: number,
): Generator<unknown, LuaValue, any> {
  if (!tbl) {
    return null;
  }
  const startIndex = fromIndex < 1 ? 1 : fromIndex;
  let n = Array.isArray(tbl) ? tbl.length : luaLenForTableLib(sf, tbl);
  if (isPromise(n)) n = yield n;
  for (let i = startIndex; i <= (n as number); i++) {
    let val = luaGet(tbl, i, sf.astCtx ?? null, sf);
    if (isPromise(val)) val = yield val;
    let r = luaCall(criteriaFn, [val], sf.astCtx!, sf);
    if (isPromise(r)) r = yield r;
    if (luaTruthy(singleResult(r))) {
      return new LuaMultiRes([i, val]);
    }
  }
  return null;
}

export const tableApi = new LuaTable({
  /**
   * Concatenates the elements of a table into a string, using a separator.
   * @param tbl - The table to concatenate.
   * @param sep - The separator to use between elements.
   * @param i - The start index.
   * @param j - The end index.
   * @returns The concatenated string.
   */
  concat: new LuaBuiltinFunction({
    callback: (
      sf,
      tbl: LuaTable | any[],
      sep?: string,
      i?: number,
      j?: number,
    ) => {
      try {
        return rpRun(concatBody(sf, tbl, sep, i, j));
      } catch (e) {
        return luaRejection(e);
      }
    },
    description:
      "Concatenates table elements from `i` through `j` using an optional separator.",
    parameters: [
      { name: "table", type: "table" },
      { name: "sep", type: "string", optional: true },
      { name: "i", type: "integer", optional: true },
      { name: "j", type: "integer", optional: true },
    ],
    returns: [{ type: "string" }],
  }),

  /**
   * Inserts an element into a table at a specified position.
   * @param tbl - The table to insert the element into.
   * @param posOrValue - The position or value to insert.
   * @param value - The value to insert.
   */
  insert: new LuaBuiltinFunction({
    callback: (
      sf,
      tbl: LuaTable | any[],
      posOrValue: number | any,
      value?: any,
    ) => {
      try {
        if (Array.isArray(tbl)) {
          // Since we're inserting/appending to a native JS array, we'll also convert the value to a JS value on the fly
          // this seems like a reasonable heuristic
          if (value === undefined) {
            tbl.push(luaValueToJS(posOrValue, sf));
          } else {
            tbl.splice(posOrValue - 1, 0, luaValueToJS(value, sf));
          }
          return LUA_NONE;
        }

        if (!(tbl instanceof LuaTable)) {
          return LUA_NONE;
        }

        // Appending to a table without a metatable: what insertBody does
        // when there is no __len or __newindex to call
        if (value === undefined && tbl.metatable === null) {
          const set = tbl.rawSet(tbl.length + 1, posOrValue);
          return isPromise(set) ? set.then(() => LUA_NONE) : LUA_NONE;
        }

        return rpRun(insertBody(sf, tbl, posOrValue, value));
      } catch (e) {
        return luaRejection(e);
      }
    },
    description:
      "Inserts a value at a position, shifting later elements, or appends it when no position is supplied.",
    signatures: [
      "table.insert(table, value)",
      "table.insert(table, pos, value)",
    ],
    parameters: [
      { name: "table", type: "table" },
      {
        name: "posOrValue",
        description: "Insertion position or appended value.",
      },
      {
        name: "value",
        description: "Value for positional insertion.",
        optional: true,
      },
    ],
    examples: [
      {
        code: 'local fruits = {"apple", "orange"}\ntable.insert(fruits, 2, "banana")\nprint(table.concat(fruits, ", "))',
      },
    ],
  }),

  /**
   * Removes an element from a table at a specified position.
   * @param tbl - The table to remove the element from.
   * @param pos - The position of the element to remove.
   */
  remove: new LuaBuiltinFunction({
    callback: (sf, tbl: LuaTable | any[], pos?: number) => {
      try {
        if (Array.isArray(tbl)) {
          const n = tbl.length;
          const p = pos ?? n;
          checkRemovePosition(sf, p, n);
          if (p < 1 || p > n) return null;
          const idx = p - 1;
          const v = tbl[idx];
          tbl.splice(idx, 1);
          return v;
        }

        if (!(tbl instanceof LuaTable)) {
          return null;
        }

        return rpRun(removeBody(sf, tbl, pos));
      } catch (e) {
        return luaRejection(e);
      }
    },
    description:
      "Removes and returns an element, shifting later elements down.",
    parameters: [
      { name: "table", type: "table" },
      {
        name: "pos",
        type: "integer",
        description: "Position. Defaults to the last element.",
        optional: true,
      },
    ],
    returns: [{ description: "Removed value, or `nil` if there was none." }],
  }),

  /**
   * Moves elements from table a1 into table a2 (defaults to a1).
   * Equivalent to: `for i = f, e do a2[t+(i-f)] = a1[i] end`
   * Handles overlapping ranges within the same table correctly.
   * @param a1 - Source table.
   * @param f - First source index (inclusive).
   * @param e - Last source index (inclusive).
   * @param t - Destination start index.
   * @param a2 - Destination table (defaults to a1).
   * @returns a2.
   */
  move: new LuaBuiltinFunction({
    callback: (
      sf,
      a1: LuaTable | any[],
      f: number,
      e: number,
      t: number,
      a2?: LuaTable | any[],
    ) => {
      try {
        return rpRun(moveBody(sf, a1, f, e, t, a2));
      } catch (err) {
        return luaRejection(err);
      }
    },
    description:
      "Moves an inclusive element range to a destination table while handling overlaps.",
    parameters: [
      { name: "a1", type: "table", description: "Source table." },
      { name: "f", type: "integer", description: "First source index." },
      { name: "e", type: "integer", description: "Last source index." },
      { name: "t", type: "integer", description: "Destination start index." },
      {
        name: "a2",
        type: "table",
        description: "Destination table. Defaults to `a1`.",
        optional: true,
      },
    ],
    returns: [{ type: "table", description: "Destination table." }],
  }),

  /**
   * Sorts a table.
   * @param tbl - The table to sort.
   * @param comp - The comparison function.
   * @returns The sorted table.
   */
  sort: new LuaBuiltinFunction({
    callback: (sf, tbl: LuaTable | any[], comp?: ILuaFunction) => {
      try {
        return rpRun(sortBody(sf, tbl, comp));
      } catch (e) {
        return luaRejection(e);
      }
    },
    description:
      "Sorts a table in place using ascending order or an optional comparison function.",
    parameters: [
      { name: "table", type: "table" },
      { name: "comp", type: "function", optional: true },
    ],
    returns: [{ type: "table", description: "The sorted table in Space Lua." }],
    examples: [
      {
        code: "local numbers = {3, 1, 2}\ntable.sort(numbers, function(a, b) return a > b end)",
      },
    ],
  }),

  /**
   * Returns the keys of a table.
   * Note: Space Lua specific
   * @param tbl - The table to get the keys from.
   * @returns The keys of the table.
   */
  keys: new LuaBuiltinFunction({
    callback: (_sf, tbl: LuaTable | LuaEnv | any) => {
      if (tbl.keys) {
        return tbl.keys();
      }
      return Object.keys(tbl);
    },
    description:
      "Returns an array containing all keys of a table or JavaScript object.",
    parameters: [{ name: "table", type: "table" }],
    returns: [{ type: "table", description: "Array of keys." }],
  }),

  /**
   * Checks if a table (used as an array) contains a value.
   * Note: Space Lua specific
   * @param tbl - The table to check.
   * @param value - The value to check for.
   * @returns True if the value is in the table, false otherwise.
   */
  includes: new LuaBuiltinFunction({
    callback: (sf, tbl: LuaTable | any[], value: LuaValue) => {
      if (!tbl) {
        return false;
      }
      if (tbl instanceof LuaTable) {
        for (const key of tbl.keys()) {
          if (luaEquals(tbl.get(key), value)) {
            return true;
          }
        }
        return false;
      }
      if (Array.isArray(tbl)) {
        return !!tbl.find((item) => luaEquals(item, value));
      }
      throw new LuaRuntimeError(
        `Cannot use includes on a non-table or non-array value`,
        sf,
      );
    },
    description:
      "Returns whether any table value is Lua-equal to a requested value.",
    parameters: [
      { name: "table", type: "table" },
      { name: "value", description: "Value to find." },
    ],
    returns: [{ type: "boolean" }],
  }),

  /**
   * Returns a new table from an old one, only with selected keys
   * @param tbl a Lua table or JS object
   * @param keys a list of keys to select from the table, if keys[0] is a table or array, assumed to contain the keys to select
   * @returns a new table with only the selected keys
   */
  select: new LuaBuiltinFunction({
    callback: (
      sf,
      tbl: LuaTable | Record<string, any>,
      ...keys: LuaValue[]
    ) => {
      if (Array.isArray(keys[0])) {
        keys = keys[0];
      } else if (keys[0] instanceof LuaTable) {
        keys = keys[0].toJSArray();
      }
      const resultTable = new LuaTable();
      const setPromises: (void | Promise<void>)[] = [];
      for (const key of keys) {
        setPromises.push(resultTable.set(key, luaGet(tbl, key, null, sf)));
      }
      const promised = evalPromiseValues(setPromises);
      if (promised instanceof Promise) {
        return promised.then(() => resultTable);
      }
      return resultTable;
    },
    description: "Copies selected keys from a table into a new table.",
    signatures: [
      "table.select(table, ...keys): table",
      "table.select(table, keys): table",
    ],
    parameters: [
      { name: "table", type: "table" },
      {
        name: "keys",
        description: "Individual keys or one array-like table of keys.",
      },
    ],
    returns: [{ type: "table" }],
    examples: [
      {
        code: '${query[[\n  from p = index.pages()\n  limit 3\n  select table.select(p, "name", "lastModified")\n]]}',
        language: "markdown",
      },
    ],
  }),

  /**
   * Returns a new table with all arguments stored in keys 1, 2, ..., n
   * and t.n = n (the total number of arguments).
   */
  pack: new LuaBuiltinFunction({
    callback: (sf, ...args: any[]) => {
      try {
        return rpRun(packBody(sf, args));
      } catch (e) {
        return luaRejection(e);
      }
    },
    description:
      "Packs all arguments into a table with a count stored in field `n`.",
    signatures: ["table.pack(...): table"],
    returns: [
      {
        type: "table",
        description: "Arguments at integer keys plus field `n`.",
      },
    ],
  }),

  /**
   * Returns all values t[i], t[i+1], ..., t[j].
   * i defaults to 1, j defaults to #t (honors __len).
   * Empty range returns no values (null), not an empty multi-res.
   */
  unpack: new LuaBuiltinFunction({
    callback: (sf, tbl: LuaTable | any[], i?: number, j?: number) => {
      try {
        return rpRun(unpackBody(sf, tbl, i, j));
      } catch (e) {
        return luaRejection(e);
      }
    },
    description:
      "Returns the table values from index `i` through `j` as separate results.",
    parameters: [
      { name: "table", type: "table" },
      { name: "i", type: "integer", optional: true },
      { name: "j", type: "integer", optional: true },
    ],
    returns: [{ description: "One result per selected element." }],
    examples: [
      { code: 'local second, third = table.unpack({"a", "b", "c"}, 2, 3)' },
    ],
  }),

  // Non-standard Lua functions
  /**
   * Finds an element in a table that matches a criteria function. Returns the first matching element.
   * @param tbl - The table to search.
   * @param criteriaFn - The criteria function.
   * @param fromIndex - The index to start searching from.
   * @returns Lua multi value of index, value, or nil if no element is found.
   */
  find: new LuaBuiltinFunction({
    callback: (
      sf,
      tbl: LuaTable | any[],
      criteriaFn: ILuaFunction,
      fromIndex = 1,
    ) => {
      try {
        return rpRun(findBody(sf, tbl, criteriaFn, fromIndex));
      } catch (e) {
        return luaRejection(e);
      }
    },
    description:
      "Finds the first array element accepted by a predicate and returns its index and value.",
    parameters: [
      { name: "table", type: "table" },
      {
        name: "criteriaFn",
        type: "function",
        description: "Predicate called with each value.",
      },
      { name: "fromIndex", type: "integer", optional: true },
    ],
    returns: [
      { type: "integer|nil", description: "Matching index or `nil`." },
      { description: "Matching value." },
    ],
    examples: [
      {
        code: "local index, value = table.find({1, 2, 3, 4}, function(n) return n % 2 == 0 end)",
      },
    ],
  }),
});
