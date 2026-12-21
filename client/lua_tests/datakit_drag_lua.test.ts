// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { setupTableEnv, type TableEnv } from "./table_lua_test_util.ts";

let env: TableEnv;
const mounted: HTMLElement[] = [];

function mountContainer(): HTMLElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  mounted.push(container);
  return container;
}

beforeAll(async () => {
  env = await setupTableEnv();
});

beforeEach(() => {
  env.reset();
});

afterEach(() => {
  while (mounted.length > 0) {
    mounted.pop()!.remove();
  }
});

test("dataKit.drag.isInteractive rejects interactive descendants inside rootEl and ignores outer contenteditable", async () => {
  const outer = mountContainer();
  outer.setAttribute("contenteditable", "true");

  const root = document.createElement("div");
  const plainSpan = document.createElement("span");
  const refLink = document.createElement("a");
  refLink.setAttribute("data-ref", "[[Page]]");
  const btn = document.createElement("button");
  const btnChild = document.createElement("span");
  btn.appendChild(btnChild);
  const input = document.createElement("input");
  const editorBox = document.createElement("div");
  editorBox.className = "sb-data-editor";
  const editorInner = document.createElement("span");
  editorBox.appendChild(editorInner);

  root.append(plainSpan, refLink, btn, input, editorBox);
  outer.appendChild(root);

  (globalThis as any).__dragTargets = {
    root,
    plainSpan,
    refLink,
    btn,
    btnChild,
    input,
    editorInner,
  };

  try {
    const res = await env.lua(`
      local t = js.window.__dragTargets
      out = {
        plain = dataKit.drag.isInteractive(t.plainSpan, t.root),
        refLink = dataKit.drag.isInteractive(t.refLink, t.root),
        btn = dataKit.drag.isInteractive(t.btn, t.root),
        btnChild = dataKit.drag.isInteractive(t.btnChild, t.root),
        input = dataKit.drag.isInteractive(t.input, t.root),
        editorInner = dataKit.drag.isInteractive(t.editorInner, t.root),
        nilTarget = dataKit.drag.isInteractive(nil, t.root),
      }
    `);

    expect(res).toEqual({
      plain: false,
      refLink: true,
      btn: true,
      btnChild: true,
      input: true,
      editorInner: true,
      nilTarget: false,
    });
  } finally {
    delete (globalThis as any).__dragTargets;
  }
});
