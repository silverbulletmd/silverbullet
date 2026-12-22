import { expect, test } from "vitest";
import {
  jsToLuaValue,
  LuaBuiltinFunction,
  LuaEnv,
  LuaMultiRes,
  LuaNativeJSFunction,
  LuaStackFrame,
  LuaTable,
  luaLen,
  luaToString,
  luaValueToJS,
  singleResult,
} from "./runtime.ts";
import { isTaggedFloat, makeLuaFloat } from "./numeric.ts";
import { SLIQ_NULL } from "./sliq_null.ts";

test("Test Lua Rutime", async () => {
  expect(new LuaMultiRes([]).flatten().values).toEqual([]);
  expect(new LuaMultiRes([1, 2, 3]).flatten().values).toEqual([1, 2, 3]);
  expect(
    new LuaMultiRes([1, new LuaMultiRes([2, 3])]).flatten().values,
  ).toEqual([1, 2, 3]);

  expect(jsToLuaValue(1)).toEqual(1);
  expect(jsToLuaValue("hello")).toEqual("hello");
  let luaVal = jsToLuaValue([1, 2, 3]);
  expect(luaLen(luaVal)).toEqual(3);
  expect(luaVal.get(1)).toEqual(1);
  luaVal = jsToLuaValue({ name: "Pete", age: 10 });
  expect(luaVal.get("name")).toEqual("Pete");
  expect(luaVal.get("age")).toEqual(10);
  // Missing values are not keys; JSON's own "__proto__" is an ordinary key
  luaVal = jsToLuaValue({ name: "Pete", age: undefined, nick: null });
  expect(luaVal.keys()).toEqual(["name"]);
  luaVal = jsToLuaValue(JSON.parse('{"__proto__": 1}'));
  expect(luaVal.get("__proto__")).toEqual(1);
  expect(luaVal.get("constructor")).toEqual(null);
  luaVal = jsToLuaValue({ name: "Pete", list: [1, 2, 3] });
  expect(luaVal.get("name")).toEqual("Pete");
  expect(luaLen(luaVal.get("list"))).toEqual(3);
  expect(luaVal.get("list").get(2)).toEqual(2);
  luaVal = jsToLuaValue([{ name: "Pete" }, { name: "John" }]);
  expect(luaLen(luaVal)).toEqual(2);
  expect(luaVal.get(1).get("name")).toEqual("Pete");
  expect(luaVal.get(2).get("name")).toEqual("John");
  luaVal = jsToLuaValue({ name: "Pete", first: (l: any[]) => l[0] });
  expect(luaVal.get("first").call(LuaStackFrame.lostFrame, [1, 2, 3])).toEqual(
    1,
  );

  expect(await luaToString(new Promise((resolve) => resolve(1)))).toEqual("1");
  expect(await luaToString({ a: 1 })).toEqual("{a = 1}");
  expect(await luaToString([{ a: 1 }])).toEqual("{{a = 1}}");
  expect(luaToString(10)).toEqual("10");
  const circular: any = {};
  circular.self = circular;
  expect(await luaToString(circular)).toEqual("{self = <circular reference>}");
});

test("Lua functions accept documented definition objects", () => {
  const builtin = new LuaBuiltinFunction({
    callback: (_sf, value) => value,
    description: "Returns the provided value.",
  });
  expect(builtin.call(LuaStackFrame.lostFrame, "value")).toBe("value");
  expect(builtin.info).toEqual({
    kind: "builtin",
    description: "Returns the provided value.",
  });

  const native = new LuaNativeJSFunction({
    callback: (value) => value,
    kind: "syscall",
    name: "demo.echo",
    description: "Returns the provided value.",
  });
  expect(native.call(LuaStackFrame.lostFrame, "value")).toBe("value");
  expect(native.info).toEqual({
    kind: "syscall",
    name: "demo.echo",
    description: "Returns the provided value.",
  });
});

test("jsToLuaValue keeps tagged floats as numbers", () => {
  const two = makeLuaFloat(2);
  expect(jsToLuaValue(two)).toBe(two);
  const list = jsToLuaValue([1.5, two]);
  expect(list).toBeInstanceOf(LuaTable);
  expect(list.get(1)).toBe(1.5);
  expect(isTaggedFloat(list.get(2))).toBe(true);
  expect(jsToLuaValue({ n: two }).get("n")).toBe(two);
});

test("luaValueToJS turns the SQL null sentinel into null, keeping the key", () => {
  const sf = LuaStackFrame.lostFrame;
  expect(luaValueToJS(SLIQ_NULL, sf)).toBeNull();
  const row = luaValueToJS(
    new LuaTable({ name: "Books/Beta", rating: SLIQ_NULL }),
    sf,
  );
  expect(row).toEqual({ name: "Books/Beta", rating: null });
  expect(Object.keys(row)).toEqual(["name", "rating"]);
  // Rows reach plugs through postMessage, which structured-clones them.
  expect(() => structuredClone(row)).not.toThrow();
  expect(luaValueToJS(new LuaTable([1, SLIQ_NULL, 3]), sf)).toEqual([
    1,
    null,
    3,
  ]);
});

test("boundary env captures undeclared assignments", () => {
  const space = new LuaEnv();
  space.setLocal("greeting", "hello");
  const page = new LuaEnv(space, { boundary: true });
  const block = new LuaEnv(page);

  block.set("salary", 500);
  expect(page.variables.get("salary")).toBe(500);
  expect(space.variables.has("salary")).toBe(false);

  // Reads fall through to the space env
  expect(block.get("greeting")).toBe("hello");

  // Assigning a space global shadows it inside the page only
  block.set("greeting", "hi");
  expect(page.get("greeting")).toBe("hi");
  expect(space.get("greeting")).toBe("hello");
});

test("boundary env still updates names declared below it", () => {
  const page = new LuaEnv(new LuaEnv(), { boundary: true });
  const block = new LuaEnv(page);
  block.setLocal("count", 1);
  block.set("count", 2);
  expect(block.variables.get("count")).toBe(2);
  expect(page.variables.has("count")).toBe(false);
});

test("non-boundary env keeps root-most assignment", () => {
  const root = new LuaEnv();
  const child = new LuaEnv(root);
  child.set("x", 1);
  expect(root.variables.get("x")).toBe(1);
});

test("singleResult unwraps multi-results and passes every other value through", () => {
  const t = new LuaTable();
  const fn = () => 1;
  const p = Promise.resolve(1);
  for (const v of [
    null,
    undefined,
    0,
    1.5,
    "",
    "s",
    true,
    false,
    t,
    fn,
    p,
    [],
  ]) {
    expect(singleResult(v)).toBe(v);
  }
  expect(singleResult(new LuaMultiRes([7, 8]))).toBe(7);
  expect(singleResult(new LuaMultiRes([]))).toBe(null);
  const inner = new LuaMultiRes([3, 4]);
  expect(singleResult(new LuaMultiRes([inner]))).toBe(inner);
});

test("flat multiple results need no copy, nested results expand one level", () => {
  const pair = new LuaMultiRes([1, false]);
  expect(pair.flatten()).toBe(pair);
  const nested = new LuaMultiRes([pair, new LuaMultiRes([pair]), null]);
  expect(nested.flatten().values).toEqual([1, false, pair, null]);
  expect(nested.values[0]).toBe(pair);
});

test("environment metadata follows local declarations and reassignment", () => {
  const parent = new LuaEnv();
  parent.setLocal("n", 2, "int");
  const child = new LuaEnv(parent);
  child.setLocal("row", "first");
  expect(child.getNumericType("n")).toBe("int");
  child.setLocal("n", 3, "float");
  expect(child.getNumericType("n")).toBe("float");
  child.set("n", 4, undefined, "int");
  expect(child.getNumericType("n")).toBe("int");
  child.set("row", 5, undefined, "float");
  expect(child.getNumericType("row")).toBe("float");
  child.set("row", "second");
  expect(child.getNumericType("row")).toBeUndefined();
  child.setLocalConst("limit", 6, "int");
  expect(child.getNumericType("limit")).toBe("int");
  expect(() => child.set("limit", 7)).toThrow("const variable 'limit'");
});
