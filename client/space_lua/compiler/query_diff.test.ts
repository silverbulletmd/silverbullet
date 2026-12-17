// Queries: each must give the same result or error as the interpreter did.
// The snapshot holds the interpreter's results, recorded before it was
// removed; do not regenerate it, fix the compiler instead.
import { expect, test } from "vitest";
import { parseBlock } from "../parse.ts";
import { LuaBuiltinFunction, LuaEnv, LuaStackFrame } from "../runtime.ts";
import { luaBuildStandardEnv } from "../stdlib.ts";
import { evalStatement } from "./compile.ts";

const prelude = `
rows = {}
for i = 1, 40 do
  rows[i] = {name = "item" .. i, value = i % 7, kind = "k" .. (i % 3),
             tags = i % 2 == 0 and {"a", "b"} or {"c"}, maybe = i % 4 == 0 and i or nil}
end
calls = 0
function counted(x) calls = calls + 1 return x end
`;

const cases: Record<string, string> = {
  "where + select": `return query[[from p = rows where p.value > 3 and p.name ~= "item4" select {n = p.name, v = p.value * 2}]]`,
  "unbound fields": `return query[[from rows where value > 3 and #tags == 2 select name]]`,
  "row-invariant call is memoized": `
    calls = 0
    local r = query[[from p = rows where p.value == counted(3)]]
    return #r, calls`,
  "order by desc, nulls first, multiple keys": `return query[[from p = rows order by p.maybe desc nulls first, p.name select p.name]]`,
  "order by using": `return query[[from p = rows order by p.name using function(a, b) return #a < #b end select p.name limit 10]]`,
  "group by, having, aggregates": `return query[[from p = rows group by p.kind having count() > 5 order by key select {k = key, n = count(), s = sum(p.value), m = max(p.value)}]]`,
  "implicit group": `return query[[from p = rows where p.value > 2 select {n = count(), avg = avg(p.value)}]]`,
  "nested query in where": `return query[[from p = rows where #query[[from q = rows where q.kind == p.kind]] > 13 select p.name]]`,
  "outer locals in clauses": `
    local threshold, suffix = 4, "!"
    local function shout(s) return s .. suffix end
    return query[[from p = rows where p.value >= threshold select shout(p.name)]]`,
  "async call in where": `return query[[from p = rows where asyncEcho(p.value) == 2 select p.name]]`,
  "limit and offset": `return query[[from p = rows order by p.name limit 5, 3 select p.name]]`,
  "select with nil field": `return query[[from p = rows select {n = p.name, m = p.maybe}]]`,
  "error in where": `return query[[from p = rows where p.value + {} > 1]]`,
  "error in select": `return query[[from p = rows select p.nope.deeper]]`,
  "string methods in clauses": `return query[[from p = rows where p.name:find("1") select p.name:upper()]]`,
  "from a function call": `
    local function get() return rows end
    return query[[from p = get() where p.value == 1 select p.name]]`,
  "from a call returning two values": `
    local function two() return rows, 5 end
    return query[[from p = two() where p.value == 2 select p.name]]`,
  "from without a variable, async source": `return query[[from asyncEcho(rows) where value == 3 select name]]`,
  "nil collection": `return query[[from p = missing]]`,
  "cross join": `return query[[from a = {1, 2}, b = {"x", "y"} where a > 1 or b == "x" select {a = a, b = b}]]`,
  "cross join with a nil source": `return query[[from a = {1, 2}, b = missing select a]]`,
  "limit and offset from locals and calls": `
    local n, log = 4, {}
    local function off() table.insert(log, "off") return 2 end
    local r1 = query[[from p = rows order by p.name limit n offset off() select p.name]]
    local r2 = query[[from p = rows order by p.name limit n, off() select p.name]]
    return r1, r2, #log`,
  "query inside a function": `
    local function byKind(k) return query[[from p = rows where p.kind == k select p.name]] end
    return byKind("k1"), byKind("k2")`,
  "query assigned to an outer local in a clause": `
    local seen = 0
    local r = query[[from p = rows where (function() seen = seen + 1 return true end)() select p.name limit 3]]
    return #r, seen`,
  "filtered aggregate": `return query[[from p = rows group by p.kind order by key select {k = key, n = count(p.name) filter(where p.value > 3)}]]`,
  "aggregate order by outside a query": `return count(1 order by 1)`,
};

async function run(src: string) {
  const std = luaBuildStandardEnv();
  std.setLocal(
    "asyncEcho",
    new LuaBuiltinFunction((_sf, v) => Promise.resolve(v)),
  );
  const env = new LuaEnv(std);
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  try {
    await evalStatement(parseBlock(prelude, {}), env, sf);
    const r: any = await evalStatement(parseBlock(src, {}), env, sf);
    return JSON.stringify(r?.values ?? r, (_k, v) =>
      v && typeof v === "object" && "toJSArray" in v
        ? { lua: v.toJSON?.() ?? v.toJSArray?.() }
        : v,
    );
  } catch (e: any) {
    return `error: ${e?.message} @${e?.sf?.astCtx?.from}`;
  }
}

for (const [name, src] of Object.entries(cases)) {
  test(`query (matches the recorded interpreter result): ${name}`, async () => {
    const result = await run(src);
    if (process.env.PEEK) console.log(name, "=>", result.slice(0, 160));
    expect(result).toMatchSnapshot();
  });
}
