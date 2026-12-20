import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";

test.use({ hasTouch: true });

test("touch browsing leaves prompts alone and resumes editing at the double tap", async ({
  page,
}) => {
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("../../client/", import.meta.url)),
      contents: `
        import { EditorView } from "@codemirror/view";
        import { touchEditing, installTouchMode } from "./codemirror/editing/touch_mode.ts";
        import { installKeyboardViewport } from "./lib/keyboard_viewport.ts";
        const keyboard = new EventTarget();
        keyboard.boundingRect = {height:0};
        Object.defineProperty(navigator, "virtualKeyboard", {value:keyboard});
        installKeyboardViewport();
        const view = new EditorView({
          parent:document.body, doc:"First line\\nSecond line",
          extensions:[touchEditing.of(EditorView.editable.of(true))]
        });
        installTouchMode({editorView:view,ui:{viewDispatch() {}}});
      `,
    },
    bundle: true,
    write: false,
    format: "iife",
  });
  await page.setContent("<input>");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const keyboard = (height: number) =>
    page.evaluate((height) => {
      const keyboard = (navigator as any).virtualKeyboard;
      keyboard.boundingRect.height = height;
      keyboard.dispatchEvent(new Event("geometrychange"));
    }, height);
  const editor = page.locator(".cm-content");
  await editor.focus();
  await keyboard(300);
  await page.locator("input").focus();
  await keyboard(0);
  await expect(editor).toHaveAttribute("contenteditable", "true");
  await editor.focus();
  await keyboard(300);
  await keyboard(0);
  await expect(editor).toHaveAttribute("contenteditable", "false");
  const line = page.locator(".cm-line").last();
  await line.tap({ position: { x: 12, y: 6 } });
  await expect(editor).not.toBeFocused();
  await line.tap({ position: { x: 12, y: 6 } });
  await expect(editor).toBeFocused();
  await page.keyboard.type("X");
  await expect(line).toContainText("X");
});
