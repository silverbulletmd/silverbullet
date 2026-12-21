import { expect, test } from "vitest";
import { RowEnv } from "./query_env.ts";
import { LuaEnv, LuaStackFrame, LuaTable } from "./runtime.ts";
import { SLIQ_NULL } from "./sliq_null.ts";

function setup() {
  const parent = new LuaEnv();
  parent.setLocal("name", "global");
  parent.setLocal("other", "outer");
  return { parent, sf: LuaStackFrame.createWithGlobalEnv(parent) };
}

test("unbound row env: own fields shadow outer names, read lazily", () => {
  const { parent, sf } = setup();
  const row = new LuaTable({ name: "row", gone: SLIQ_NULL });
  const env = new RowEnv(parent, sf, undefined, row);
  expect(env.get("_")).toBe(row);
  expect(env.get("name")).toBe("row");
  expect(env.get("gone")).toBe(null);
  expect(env.get("other")).toBe("outer");
  expect(env.has("gone")).toBe(true);
  expect(env.keys()).toContain("name");

  // JS objects: own, defined fields only
  env.rebind({ name: "js", missing: undefined });
  expect(env.get("name")).toBe("js");
  expect(env.has("missing")).toBe(false);
  expect(env.get("other")).toBe("outer");
});

test("assignments to row names stay local and rebind forgets them", () => {
  const { parent, sf } = setup();
  const env = new RowEnv(parent, sf, undefined, new LuaTable({ name: "a" }));
  env.set("name", "changed");
  env.set("other", "written");
  expect(env.get("name")).toBe("changed");
  expect(parent.get("other")).toBe("written");
  env.rebind(new LuaTable({ name: "b" }));
  expect(env.get("name")).toBe("b");
});

test("bound row env defines only its name", () => {
  const { parent, sf } = setup();
  const row = new LuaTable({ name: "row" });
  const env = new RowEnv(parent, sf, "p", row);
  expect(env.get("p")).toBe(row);
  expect(env.get("name")).toBe("global");
  expect(env.get("_")).toBe(null);
});

test("has avoids binding JS methods and set preserves const locals", () => {
  const { parent, sf } = setup();
  let binds = 0;
  const method = () => "ok";
  method.bind = function (...args: any[]): any {
    binds++;
    return Function.prototype.bind.apply(this, args as any);
  };
  const env = new RowEnv(parent, sf, undefined, { greet: method });
  expect(env.has("greet")).toBe(true);
  expect(binds).toBe(0);

  env.setLocalConst("fixed", 1);
  expect(() => env.set("fixed", 2, sf)).toThrow(/const/i);
  expect(env.get("fixed")).toBe(1);
});
