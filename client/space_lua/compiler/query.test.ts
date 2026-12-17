// Integrated queries: the result or error of each clause combination,
// including aggregates, async calls in clauses and multiple return values.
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

// What each case returns, or the error it raises
const expected: Record<string, string> = {
  "where + select":
    '[{"lua":[{"n":"item5","v":10},{"n":"item6","v":12},{"n":"item11","v":8},{"n":"item12","v":10},{"n":"item13","v":12},{"n":"item18","v":8},{"n":"item19","v":10},{"n":"item20","v":12},{"n":"item25","v":8},{"n":"item26","v":10},{"n":"item27","v":12},{"n":"item32","v":8},{"n":"item33","v":10},{"n":"item34","v":12},{"n":"item39","v":8},{"n":"item40","v":10}]}]',
  "unbound fields":
    '[{"lua":["item4","item6","item12","item18","item20","item26","item32","item34","item40"]}]',
  "row-invariant call is memoized": "[6,1]",
  "order by desc, nulls first, multiple keys":
    '[{"lua":["item1","item10","item11","item13","item14","item15","item17","item18","item19","item2","item21","item22","item23","item25","item26","item27","item29","item3","item30","item31","item33","item34","item35","item37","item38","item39","item5","item6","item7","item9","item40","item36","item32","item28","item24","item20","item16","item12","item8","item4"]}]',
  "order by using":
    '[{"lua":["item1","item2","item3","item4","item5","item6","item7","item8","item9","item10"]}]',
  "group by, having, aggregates":
    '[{"lua":[{"k":"k0","n":13,"s":42,"m":6},{"k":"k1","n":14,"s":42,"m":6},{"k":"k2","n":13,"s":36,"m":6}]}]',
  "implicit group": '[{"lua":[{"n":23,"avg":4.434782608695652}]}]',
  "nested query in where":
    '[{"lua":["item1","item4","item7","item10","item13","item16","item19","item22","item25","item28","item31","item34","item37","item40"]}]',
  "outer locals in clauses":
    '[{"lua":["item4!","item5!","item6!","item11!","item12!","item13!","item18!","item19!","item20!","item25!","item26!","item27!","item32!","item33!","item34!","item39!","item40!"]}]',
  "async call in where":
    '[{"lua":["item2","item9","item16","item23","item30","item37"]}]',
  "limit and offset":
    '[{"lua":["item12","item13","item14","item15","item16"]}]',
  "select with nil field":
    '[{"lua":[{"n":"item1","m":null},{"n":"item2","m":null},{"n":"item3","m":null},{"n":"item4","m":4},{"n":"item5","m":null},{"n":"item6","m":null},{"n":"item7","m":null},{"n":"item8","m":8},{"n":"item9","m":null},{"n":"item10","m":null},{"n":"item11","m":null},{"n":"item12","m":12},{"n":"item13","m":null},{"n":"item14","m":null},{"n":"item15","m":null},{"n":"item16","m":16},{"n":"item17","m":null},{"n":"item18","m":null},{"n":"item19","m":null},{"n":"item20","m":20},{"n":"item21","m":null},{"n":"item22","m":null},{"n":"item23","m":null},{"n":"item24","m":24},{"n":"item25","m":null},{"n":"item26","m":null},{"n":"item27","m":null},{"n":"item28","m":28},{"n":"item29","m":null},{"n":"item30","m":null},{"n":"item31","m":null},{"n":"item32","m":32},{"n":"item33","m":null},{"n":"item34","m":null},{"n":"item35","m":null},{"n":"item36","m":36},{"n":"item37","m":null},{"n":"item38","m":null},{"n":"item39","m":null},{"n":"item40","m":40}]}]',
  "error in where": "error: attempt to perform arithmetic on a table value @34",
  "error in select": "error: attempt to index a nil value (field 'nope') @35",
  "string methods in clauses":
    '[{"lua":["ITEM1","ITEM10","ITEM11","ITEM12","ITEM13","ITEM14","ITEM15","ITEM16","ITEM17","ITEM18","ITEM19","ITEM21","ITEM31"]}]',
  "from a function call":
    '[{"lua":["item1","item8","item15","item22","item29","item36"]}]',
  "from a call returning two values":
    '[{"lua":["item2","item9","item16","item23","item30","item37"]}]',
  "from without a variable, async source":
    '[{"lua":["item3","item10","item17","item24","item31","item38"]}]',
  "nil collection": "error: Collection is nil @7",
  "cross join": '[{"lua":[{"a":1,"b":"x"},{"a":2,"b":"x"},{"a":2,"b":"y"}]}]',
  "cross join with a nil source": "error: Cross-join source 'b' is nil @14",
  "limit and offset from locals and calls":
    '[{"lua":["item11","item12","item13","item14"]},{"lua":["item11","item12","item13","item14"]},2]',
  "query inside a function":
    '[{"lua":["item1","item4","item7","item10","item13","item16","item19","item22","item25","item28","item31","item34","item37","item40"]},{"lua":["item2","item5","item8","item11","item14","item17","item20","item23","item26","item29","item32","item35","item38"]}]',
  "query assigned to an outer local in a clause": "[3,1]",
  "filtered aggregate":
    '[{"lua":[{"k":"k0","n":6},{"k":"k1","n":6},{"k":"k2","n":5}]}]',
  "aggregate order by outside a query":
    "error: 'order by' is not allowed in non-aggregate function calls @7",
};

for (const [name, src] of Object.entries(cases)) {
  test(`query: ${name}`, async () => {
    const result = await run(src);
    if (process.env.PEEK) console.log(name, "=>", result.slice(0, 160));
    expect(result).toBe(expected[name]);
  });
}
