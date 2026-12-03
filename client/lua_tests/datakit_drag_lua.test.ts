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

test("dataKit.drag.newMarker keeps at most one active indicator class without clearing unrelated classes", async () => {
  const a = document.createElement("div");
  a.className = "sb-cal-day sb-today";
  const b = document.createElement("div");
  b.className = "sb-cal-day";
  (globalThis as any).__markerEls = { a, b };

  try {
    const res = await env.lua(`
      local m = dataKit.drag.newMarker()
      local a, b = js.window.__markerEls.a, js.window.__markerEls.b
      m.show(a, "sb-drop-over")
      local s1 = { a = a.className, b = b.className }
      m.show(b, "sb-drop-over")
      local s2 = { a = a.className, b = b.className }
      m.unmark(a) -- unrelated to b, leaves b marked
      local s3 = b.classList.contains("sb-drop-over")
      m.unmark(b)
      local s4 = b.classList.contains("sb-drop-over")
      m.show(a, "sb-drop-before")
      m.clear()
      local s5 = { a = a.className, has = a.classList.contains("sb-drop-before") }
      out = { s1 = s1, s2 = s2, s3 = s3, s4 = s4, s5 = s5 }
    `);

    expect(res.s1.a).toContain("sb-cal-day");
    expect(res.s1.a).toContain("sb-today");
    expect(res.s1.a).toContain("sb-drop-over");
    expect(res.s2.a).not.toContain("sb-drop-over");
    expect(res.s2.a).toContain("sb-today");
    expect(res.s2.b).toContain("sb-drop-over");
    expect(res.s3).toBe(true);
    expect(res.s4).toBe(false);
    expect(res.s5.has).toBe(false);
    expect(res.s5.a).toContain("sb-cal-day");
    expect(res.s5.a).toContain("sb-today");
  } finally {
    delete (globalThis as any).__markerEls;
  }
});

test("dataKit.drag.setMoveTransfer configures effectAllowed, text/plain data, and dragImage", async () => {
  const dragImg = document.createElement("div");
  let setDataArgs: [string, string] | null = null;
  let setImgArgs: [Element, number, number] | null = null;
  const fakeEvent = {
    dataTransfer: {
      effectAllowed: "none",
      setData: (type: string, val: string) => {
        setDataArgs = [type, val];
      },
      setDragImage: (el: Element, x: number, y: number) => {
        setImgArgs = [el, x, y];
      },
    },
  };
  (globalThis as any).__fakeDrag = { fakeEvent, dragImg };

  try {
    await env.lua(`
      dataKit.drag.setMoveTransfer(js.window.__fakeDrag.fakeEvent, js.window.__fakeDrag.dragImg)
    `);
    expect(fakeEvent.dataTransfer.effectAllowed).toBe("move");
    expect(setDataArgs).toEqual(["text/plain", ""]);
    expect(setImgArgs).toEqual([dragImg, 0, 0]);
  } finally {
    delete (globalThis as any).__fakeDrag;
  }
});
