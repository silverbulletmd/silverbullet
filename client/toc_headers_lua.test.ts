import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { wikiLink } from "./lib/wiki_link.ts";
import { evalStatement } from "./space_lua/compiler/compile.ts";
import { parseBlock } from "./space_lua/parse.ts";
import {
  jsToLuaValue,
  LuaEnv,
  LuaRuntimeError,
  LuaStackFrame,
  luaValueToJS,
} from "./space_lua/runtime.ts";
import { luaBuildStandardEnv } from "./space_lua/stdlib.ts";
import { extractSpaceLuaFromPageText } from "./space_lua_blocks_test_util.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function loadSpaceLua(relPath: string): string {
  return extractSpaceLuaFromPageText(
    readFileSync(resolve(REPO_ROOT, relPath), "utf8"),
  );
}

async function setupTocEnv() {
  const env = new LuaEnv(luaBuildStandardEnv());
  env.set("jsonschema", jsToLuaValue({ validateObject: () => null }));
  env.set("view", jsToLuaValue({ define: () => {} }));
  env.set("editor", jsToLuaValue({ getCurrentPage: () => "Index" }));
  env.set(
    "markdown",
    jsToLuaValue({
      link: (target: unknown, alias?: string) =>
        wikiLink(luaValueToJS(target, LuaStackFrame.lostFrame), alias),
    }),
  );
  env.set("index", jsToLuaValue({ relations: () => jsToLuaValue([]) }));

  const run = async (lua: string) => {
    const block = parseBlock(lua);
    const frame = LuaStackFrame.createWithGlobalEnv(env, block.ctx);
    try {
      await evalStatement(block, env, frame);
    } catch (e: unknown) {
      if (e instanceof LuaRuntimeError) {
        throw new Error(e.toPrettyString(lua));
      }
      throw e instanceof Error ? new Error(e.message) : new Error(String(e));
    }
    return frame;
  };

  await run(loadSpaceLua("libraries/Library/Std/APIs/Widget.md"));
  await run(loadSpaceLua("libraries/Library/Std/APIs/Template.md"));
  await run(loadSpaceLua("libraries/Library/Std/Widgets/Widgets.md"));

  // tocHeaders only needs a parse tree with one heading whose second child
  // renders as the heading text, plus the shortWikiLinks setting.
  await run(`
    shortWikiLinksSetting = true
    config = {
      get = function(key, default)
        if key == "shortWikiLinks" then
          return shortWikiLinksSetting
        end
        return default
      end
    }
    markdown.parseMarkdown = function(text)
      return {
        children = {
          {
            type = "ATXHeading1",
            from = 0,
            children = { "# ", text }
          }
        }
      }
    end
    markdown.renderParseTree = function(child)
      return child
    end
  `);

  const headingName = async (text: string, shortWikiLinks: boolean) => {
    const frame = await run(`
      shortWikiLinksSetting = ${shortWikiLinks}
      tocName = widgets.tocHeaders(${JSON.stringify(text)})[1].name
    `);
    return luaValueToJS(env.get("tocName"), frame) as string;
  };

  return { headingName };
}

test("tocHeaders shows a wiki link alias instead of the full link", async () => {
  const { headingName } = await setupTocEnv();
  expect(await headingName("[[Foo/Bar|Alias]]", true)).toBe("Alias");
  expect(await headingName("[[Foo/Bar|Alias]]", false)).toBe("Alias");
});

test("tocHeaders respects shortWikiLinks for wiki links without an alias", async () => {
  const { headingName } = await setupTocEnv();
  expect(await headingName("[[Foo/Bar]]", true)).toBe("Bar");
  expect(await headingName("[[Foo/Bar]]", false)).toBe("Foo/Bar");
  expect(await headingName("See [[Foo/Bar]]", true)).toBe("See Bar");
});
