import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";

const doc = "Some text\n\n[link](https://example.com) #tag [[Wiki]]\n";
const linkPos = doc.indexOf("link");

async function mountEditor(page: Page, readOnly = false) {
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("../../client/", import.meta.url)),
      contents: `
        import { EditorState } from "@codemirror/state";
        import { EditorView } from "@codemirror/view";
        import { BasenameIndex } from "../plug-api/lib/resolve_path.ts";
        import { extendedMarkdownLanguage } from "./markdown_parser/parser.ts";
        import { hashtagPlugin } from "./codemirror/syntax/hashtag.ts";
        import { linkPlugin } from "./codemirror/syntax/link.ts";
        import { cleanWikiLinkPlugin } from "./codemirror/syntax/wiki_link.ts";
        import { middleClickLinks } from "./codemirror/middle_click_link.ts";
        const client = {
          currentName: () => "Page", currentPath: () => "Page.md",
          config: { get: (_key, fallback) => fallback },
          clientSystem: { allKnownFiles: new BasenameIndex(), knownFilesLoaded: true },
          ui: { viewState: { uiOptions: { markdownSyntaxRendering: false }, allPages: [] } },
        };
        globalThis.opened = [];
        const view = new EditorView({
          parent: document.body,
          state: EditorState.create({
            doc: ${JSON.stringify(doc)},
            selection: { anchor: 0 },
            extensions: [
              extendedMarkdownLanguage,
              linkPlugin(client),
              hashtagPlugin(client),
              cleanWikiLinkPlugin(client),
              middleClickLinks((pos) => globalThis.opened.push(pos)),
              ${readOnly ? "EditorState.readOnly.of(true), EditorView.editable.of(false)," : ""}
            ],
          }),
        });
        client.editorView = view;
        globalThis.view = view;
        view.focus();
      `,
    },
    bundle: true,
    write: false,
    format: "iife",
    jsx: "automatic",
    jsxImportSource: "preact",
    logLevel: "silent",
  });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
}

async function center(page: Page, selector: string) {
  const box = (await page.locator(selector).first().boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** What opened, the document and the cursor. */
function editorState(page: Page) {
  return page.evaluate(() => {
    const view = (globalThis as any).view;
    return {
      opened: (globalThis as any).opened as number[],
      doc: view.state.doc.toString() as string,
      cursor: view.state.selection.main.head as number,
    };
  });
}

/**
 * Sends a middle-button press, release and auxclick to the elements matching
 * the selectors (the auxclick only when both are the same element, as in a
 * browser), and reports which of them the editor canceled.
 */
function middleButton(
  page: Page,
  downOn: string,
  upOn = downOn,
  init: { altKey?: boolean } = {},
) {
  return page.evaluate(
    ({ downOn, upOn, init }) => {
      const send = (type: string, selector: string) => {
        const event = new MouseEvent(type, {
          button: 1,
          bubbles: true,
          cancelable: true,
          ...init,
        });
        document.querySelector(selector)!.dispatchEvent(event);
        return event.defaultPrevented;
      };
      const canceled = [send("mousedown", downOn), send("mouseup", upOn)];
      if (downOn === upOn) canceled.push(send("auxclick", upOn));
      return canceled;
    },
    { downOn, upOn, init },
  );
}

test("middle-clicking a link opens it without editing or moving into it", async ({
  page,
}) => {
  await mountEditor(page);
  const link = await center(page, "a.sb-link");
  await page.mouse.click(link.x, link.y, { button: "middle" });
  expect(await editorState(page)).toEqual({
    opened: [linkPos],
    doc,
    cursor: 0,
  });
  // The same click again opens it again, and still nothing else.
  await page.mouse.click(link.x, link.y, { button: "middle" });
  expect(await editorState(page)).toEqual({
    opened: [linkPos, linkPos],
    doc,
    cursor: 0,
  });
});

test("a middle-click cancels the native paste only on links", async ({
  page,
}) => {
  await mountEditor(page);
  expect(await middleButton(page, "a.sb-link")).toEqual([true, true, true]);
  expect(await middleButton(page, "a.sb-hashtag")).toEqual([true, true, true]);
  expect(await middleButton(page, ".cm-line")).toEqual([false, false, false]);
  expect((await editorState(page)).opened).toEqual([
    linkPos,
    doc.indexOf("#tag"),
  ]);
});

test("a middle-click on plain text still places the cursor there", async ({
  page,
}) => {
  await mountEditor(page);
  const link = await center(page, "a.sb-link");
  await page.mouse.click(link.x, link.y, { button: "middle" });
  const line = (await page.locator(".cm-line").first().boundingBox())!;
  await page.mouse.click(line.x + 30, line.y + line.height / 2, {
    button: "middle",
  });
  const state = await editorState(page);
  expect(state.opened).toEqual([linkPos]);
  expect(state.doc).toBe(doc);
  expect(state.cursor).toBeGreaterThan(0);
  expect(state.cursor).toBeLessThan(doc.indexOf("\n"));
});

test("a middle button pressed on a link and released elsewhere opens nothing and pastes nothing", async ({
  page,
}) => {
  await mountEditor(page);
  expect(await middleButton(page, "a.sb-link", ".cm-line")).toEqual([
    true,
    true,
  ]);
  expect(await middleButton(page, "a.sb-link", "a.sb-hashtag")).toEqual([
    true,
    true,
  ]);
  // The other way around is a plain-text middle-click that ends on a link.
  expect(await middleButton(page, ".cm-line", "a.sb-link")).toEqual([
    false,
    false,
  ]);
  expect((await editorState(page)).opened).toEqual([]);
});

test("Alt, the left button and wiki links are left alone", async ({ page }) => {
  await mountEditor(page);
  expect(
    await middleButton(page, "a.sb-link", "a.sb-link", { altKey: true }),
  ).toEqual([false, false, false]);
  // A wiki link is a widget with its own href: the browser opens it.
  expect(await middleButton(page, "a.sb-wiki-link")).toEqual([
    false,
    false,
    false,
  ]);
  // A left-click still goes to the editor, which puts the cursor in the link.
  const link = await center(page, "a.sb-link");
  await page.mouse.click(link.x, link.y);
  const state = await editorState(page);
  expect(state.opened).toEqual([]);
  expect(state.cursor).toBeGreaterThan(linkPos);
  expect(state.cursor).toBeLessThan(linkPos + 4);
});

test("middle-clicking a link opens it in a read-only editor", async ({
  page,
}) => {
  await mountEditor(page, true);
  const link = await center(page, "a.sb-link");
  await page.mouse.click(link.x, link.y, { button: "middle" });
  expect(await editorState(page)).toEqual({
    opened: [linkPos],
    doc,
    cursor: 0,
  });
});
