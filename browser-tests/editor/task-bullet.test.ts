import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";

// #1223: a task's checkbox replaces its bullet; plain items keep theirs.
test("task items show a checkbox without a bullet", async ({ page }) => {
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("../../client/", import.meta.url)),
      contents: `
        import { EditorState, Prec } from "@codemirror/state";
        import { EditorView } from "@codemirror/view";
        import { forceParsing } from "@codemirror/language";
        import { buildExtendedMarkdownLanguage } from "./markdown_parser/parser.ts";
        import { listIndentPlugin } from "./codemirror/editing/list_indent.ts";
        import { blockquotePlugin } from "./codemirror/syntax/block_quote.ts";
        import { lineWrapper } from "./codemirror/syntax/line_wrapper.ts";
        import { listBulletPlugin } from "./codemirror/syntax/list.ts";
        import { taskListPlugin } from "./codemirror/syntax/task.ts";
        let view;
        view = new EditorView({
          parent: document.querySelector("#sb-editor"),
          state: EditorState.create({
            doc: "* [ ] Task\\n* Plain\\n  * [x] Nested task\\n> * [ ] Quoted task\\n\\nEnd",
            extensions: [
              buildExtendedMarkdownLanguage(),
              lineWrapper([
                { selector: "ListItem", class: "sb-line-li", nesting: true },
                { selector: "Blockquote", class: "sb-line-blockquote", nesting: true },
                { selector: "Task", class: "sb-line-task" },
              ]),
              blockquotePlugin(),
              taskListPlugin({ onCheckboxClick: () => {}, getView: () => view }),
              listBulletPlugin(),
              Prec.lowest(listIndentPlugin()),
            ],
          }),
        });
        forceParsing(view, view.state.doc.length, 5000);
        globalThis.view = view;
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
  const bullets = () =>
    page.evaluate(() =>
      [...document.querySelectorAll(".cm-line")]
        .filter((line) => line.querySelector(".cm-list-bullet"))
        .map(
          (line) =>
            `${line.textContent!.replace(/[•\u2060]/g, "").trim()}: ${getComputedStyle(line.querySelector(".cm-list-bullet")!).visibility}`,
        ),
    );
  // Cursor on the last line, away from every marker
  await page.evaluate(() => {
    const view = (globalThis as any).view;
    view.dispatch({ selection: { anchor: view.state.doc.length } });
  });
  expect(await bullets()).toEqual([
    "Task: hidden",
    "Plain: visible",
    "Nested task: hidden",
    "Quoted task: hidden",
  ]);
  // With the cursor on `[ ]`, the task shows as source next to its bullet
  await page.evaluate(() => {
    (globalThis as any).view.dispatch({ selection: { anchor: 3 } });
  });
  expect((await bullets())[0]).toBe("[ ] Task: visible");
});
