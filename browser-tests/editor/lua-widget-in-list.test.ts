import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";

// #1860: a block widget in a nested list item inherited the line's negative
// text-indent, so its first row started left of its frame and was clipped.
test("a block widget in a list item starts its first row inside its frame", async ({
  page,
}) => {
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("../../client/", import.meta.url)),
      contents: `
        import { EditorState, Prec } from "@codemirror/state";
        import { Decoration, EditorView, WidgetType } from "@codemirror/view";
        import { forceParsing } from "@codemirror/language";
        import { buildExtendedMarkdownLanguage } from "./markdown_parser/parser.ts";
        import { listIndentPlugin } from "./codemirror/editing/list_indent.ts";
        import { lineWrapper } from "./codemirror/syntax/line_wrapper.ts";
        import { listBulletPlugin } from "./codemirror/syntax/list.ts";
        import { decoratorStateField } from "./codemirror/util.ts";
        const source = "$" + "{x}";
        const doc = "* Item\\n  * " + source;
        // The same wrapper and block frame a rendered Lua list gets
        class FixtureWidget extends WidgetType {
          toDOM() {
            const wrapper = document.createElement("span");
            wrapper.className = "sb-lua-wrapper";
            wrapper.innerHTML = '<div class="sb-lua-directive-block"><div><div class="content"><ul><li>Hello</li><li>There</li></ul></div></div></div>';
            return wrapper;
          }
        }
        const from = doc.indexOf(source);
        const widgets = decoratorStateField(() =>
          Decoration.set([
            Decoration.replace({ widget: new FixtureWidget() }).range(from, from + source.length),
          ]));
        const view = new EditorView({
          parent: document.querySelector("#sb-editor"),
          state: EditorState.create({
            doc,
            extensions: [
              buildExtendedMarkdownLanguage(),
              EditorView.lineWrapping,
              lineWrapper([
                { selector: "ListItem", class: "sb-line-li", nesting: true },
              ]),
              listBulletPlugin(),
              Prec.lowest(listIndentPlugin()),
              widgets,
            ],
          }),
        });
        forceParsing(view, view.state.doc.length, 5000);
      `,
    },
    bundle: true,
    write: false,
    format: "iife",
    logLevel: "silent",
  });
  await page.route("http://layout.test/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><head></head><body><div id="sb-main" style="width:560px"><div id="sb-editor"></div></div></body></html>`,
    }),
  );
  await page.goto("http://layout.test/");
  await page.addStyleTag({ path: "client_bundle/client/.client/main.css" });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const [frameLeft, firstLeft, secondLeft] = await page.evaluate(() => {
    const range = document.createRange();
    const lefts = [...document.querySelectorAll(".sb-lua-wrapper li")].map(
      (li) => {
        range.selectNodeContents(li);
        return range.getBoundingClientRect().left;
      },
    );
    const frame = document.querySelector(".sb-lua-wrapper .content")!;
    return [frame.getBoundingClientRect().left, ...lefts];
  });
  expect(firstLeft).toBeGreaterThanOrEqual(frameLeft);
  expect(Math.abs(firstLeft - secondLeft)).toBeLessThan(0.5);
});
