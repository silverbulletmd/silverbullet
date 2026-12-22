import { describe, expect, test } from "vitest";
import { parseBlock } from "../parse.ts";
import { lazyWarnings } from "./lazy_lint.ts";

describe("lazyWarnings", () => {
  const warn = (code: string, page = "Library/Test") =>
    lazyWarnings(parseBlock(code), code, page);

  test("registration calls at top level", () => {
    const calls = [
      "tag.define{}",
      "command.define{}",
      'config.define("x", {})',
      "config.defineCategory{}",
      "event.listen{}",
      "slashCommand.define{}",
      "actionButton.define{}",
      "service.define{}",
      "view.define{}",
      "auth.defineProvider{}",
      "a.b.listen{}",
    ];
    const code = `-- lazy: true\nfunction f() end\n${calls.join("\n")}`;
    const ws = warn(code);
    expect(ws).toHaveLength(calls.length);
    ws.forEach((w, i) => {
      expect(code.slice(w.from, w.to)).toBe(calls[i]);
    });
  });

  test("nested registration calls are fine", () => {
    expect(
      warn(`-- lazy: true
function f()
  command.define{}
  service.define{}
  view.define{}
  auth.defineProvider{}
end`),
    ).toEqual([]);
  });

  test("calls that only look like registrations are fine", () => {
    expect(
      warn(`-- lazy: true
function f() end
define{}
ns.defined{}
ns.definer{}
ns.listener{}
ns.redefine{}`),
    ).toEqual([]);
  });

  test("no names", () => {
    const code = "-- lazy: true\nlocal x = 1";
    const ws = warn(code);
    expect(ws).toHaveLength(1);
    expect(code.slice(ws[0].from, ws[0].to)).toBe("-- lazy: true");
  });

  test("lazy together with boot", () => {
    const code = "-- lazy: true\n-- boot: true\nfunction f() end";
    expect(warn(code)).toHaveLength(1);
    expect(
      warn("-- lazy: true\nfunction f() end", "Library/Config"),
    ).toHaveLength(1);
  });

  test("a root-level plain value means the block runs eagerly", () => {
    const code =
      "-- lazy: true\nfunction f() end\nversion = 3\nns = {}\nns.v = 1";
    const ws = warn(code);
    expect(ws).toHaveLength(1);
    expect(code.slice(ws[0].from, ws[0].to)).toBe("version = 3");
    expect(ws[0].message).toContain("version");
  });

  test("only direct functions and tables can be deferred in namespaces", () => {
    expect(warn("-- lazy: true\nm = m or {}\nm.v = 3")).toHaveLength(1);
    expect(warn("-- lazy: true\nm = m or {}\nm.v = {n=3}")).toEqual([]);
  });

  test("blocks without the marker get none", () => {
    expect(warn("command.define{}")).toEqual([]);
  });
});
