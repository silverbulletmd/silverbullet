import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";
import { renderToText } from "../../plug-api/lib/tree.ts";
import { parseMarkdown } from "../markdown_parser/parser.ts";
import { evalStatement } from "../space_lua/eval.ts";
import { parseBlock } from "../space_lua/parse.ts";
import {
  jsToLuaValue,
  LuaEnv,
  LuaStackFrame,
  luaValueToJS,
} from "../space_lua/runtime.ts";
import { luaBuildStandardEnv } from "../space_lua/stdlib.ts";
import { extractSpaceLuaFromPageText } from "../space_lua_blocks_test_util.ts";

async function run(env: LuaEnv, code: string) {
  const block = parseBlock(code);
  await evalStatement(
    block,
    env,
    LuaStackFrame.createWithGlobalEnv(env, block.ctx),
  );
}

async function formatTableWithStd(input: string, cursor = 2): Promise<string> {
  const source = await readFile(
    new URL("../../libraries/Library/Std/Editor/Table.md", import.meta.url),
    "utf8",
  );
  const env = new LuaEnv(luaBuildStandardEnv());
  let text = input;
  let registeredRun: any = null;

  env.set(
    "command",
    jsToLuaValue({
      define: (spec: any) => {
        registeredRun = spec.run;
      },
    }),
  );
  env.set(
    "editor",
    jsToLuaValue({
      getCursor: () => cursor,
      getText: () => text,
      replaceRange: (from: number, to: number, replacement: string) => {
        text = text.slice(0, from) + replacement + text.slice(to);
      },
      flashNotification: () => {},
    }),
  );
  env.set(
    "markdown",
    jsToLuaValue({
      parseMarkdown: (md: string) => parseMarkdown(md),
      renderParseTree: (tree: any) =>
        renderToText(luaValueToJS(tree, LuaStackFrame.lostFrame)),
    }),
  );

  await run(env, extractSpaceLuaFromPageText(source));
  expect(registeredRun).toBeDefined();
  try {
    await registeredRun.call(LuaStackFrame.lostFrame);
  } catch (e: any) {
    throw new Error(String(e?.message ?? e));
  }
  return text;
}

test("Table: Format preserves wiki links and markdown links (#1525)", async () => {
  const wikiInput = "| foo |\n| --- |\n| [[bar]] |";
  expect(await formatTableWithStd(wikiInput)).toBe(
    "| foo |\n| ------- |\n| [[bar]] |",
  );

  const mixedInput = [
    "| col1 | col2 | col3 |",
    "| :--- | :---: | ---: |",
    "| [[Page|Alias]] | [Example](https://example.com) | **bold** and `code` |",
    "| [[Other]] | plain | |",
  ].join("\n");
  expect(await formatTableWithStd(mixedInput)).toBe(
    [
      "| col1 | col2 | col3 |",
      "| :------------- | :----------------------------: | ------------------: |",
      "| [[Page|Alias]] | [Example](https://example.com) | **bold** and `code` |",
      "| [[Other]] | plain |",
    ].join("\n"),
  );
});
