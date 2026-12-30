import type { DocumentMeta } from "@silverbulletmd/silverbullet/type/index";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Client } from "./client.ts";
import { LuaDocumentEditor } from "./lua_document_editor.ts";
import {
  LuaBuiltinFunction,
  LuaStackFrame,
  LuaTable,
  luaCall,
} from "./space_lua/runtime.ts";

class TestElement {
  readonly tagName: string;
  className = "";
  children: TestElement[] = [];
  parentElement: TestElement | null = null;
  private _innerHTML = "";

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(value: string) {
    this._innerHTML = value;
    if (value === "") {
      this.children = [];
    }
  }

  appendChild(child: TestElement) {
    this.children.push(child);
    child.parentElement = this;
    return child;
  }

  remove() {
    if (this.parentElement) {
      this.parentElement.children = this.parentElement.children.filter(
        (c) => c !== this,
      );
      this.parentElement = null;
    }
  }
}

function makeDocMeta(name: string, perm: "rw" | "ro" = "rw"): DocumentMeta {
  return {
    name,
    contentType: "application/json",
    size: 42,
    extension: name.split(".").pop() ?? "",
    created: "",
    lastModified: "",
    perm,
    ref: name,
    tag: "document",
  };
}

function setupEnv(bootReadOnly = false) {
  const parent = new TestElement("div");
  vi.stubGlobal("document", {
    createElement: (tag: string) => new TestElement(tag),
  });
  const saveMethod = vi.fn(async () => {});
  const markDirtyMethod = vi.fn();
  const client = {
    bootConfig: { readOnly: bootReadOnly },
  } as unknown as Client;
  const editor = new LuaDocumentEditor(
    parent as unknown as HTMLElement,
    client,
    saveMethod,
    markDirtyMethod,
  );
  return { parent, client, editor, saveMethod, markDirtyMethod };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("LuaDocumentEditor", () => {
  test("mounts container and passes full ctx to open", async () => {
    const { parent, editor, saveMethod, markDirtyMethod } = setupEnv(false);
    let receivedCtx: any;
    const open = vi.fn(async (ctx: any) => {
      receivedCtx = ctx;
      return {};
    });

    editor.init({
      kind: "lua",
      name: "DiagramEditor",
      extension: "diagram",
      open,
      needsBytes: true,
    });

    expect(editor.needsBytes).toBe(true);
    expect(editor.name).toBe("DiagramEditor");
    expect(editor.extension).toBe("diagram");
    expect(parent.children).toHaveLength(1);
    expect(parent.children[0].className).toBe("sb-lua-document-editor");

    const data = new TextEncoder().encode('{"nodes":[]}');
    const meta = makeDocMeta("drawings/arch.diagram", "rw");
    const details = { type: "position" as const, pos: 5 };
    await editor.openFile(data, meta, details);

    expect(open).toHaveBeenCalledOnce();
    expect(receivedCtx.container).toBe(parent.children[0]);
    expect(receivedCtx.data).toBe(data);
    expect(receivedCtx.meta).toBe(meta);
    expect(receivedCtx.details).toBe(details);
    expect(receivedCtx.readOnly).toBe(false);

    receivedCtx.markDirty();
    expect(markDirtyMethod).toHaveBeenCalledOnce();

    const updated = new TextEncoder().encode('{"nodes":[1]}');
    await receivedCtx.save(updated);
    expect(saveMethod).toHaveBeenCalledWith("drawings/arch.diagram", updated);
  });

  test("sets readOnly when meta.perm is ro or bootConfig.readOnly is true", async () => {
    const first = setupEnv(false);
    let firstReadOnly: boolean | undefined;
    first.editor.init({
      kind: "lua",
      name: "DiagramEditor",
      extension: "diagram",
      open: (ctx) => {
        firstReadOnly = ctx.readOnly;
        return {};
      },
      needsBytes: true,
    });
    await first.editor.openFile(
      new Uint8Array(),
      makeDocMeta("a.diagram", "ro"),
      undefined,
    );
    expect(firstReadOnly).toBe(true);

    const second = setupEnv(true);
    let secondReadOnly: boolean | undefined;
    second.editor.init({
      kind: "lua",
      name: "DiagramEditor",
      extension: "diagram",
      open: (ctx) => {
        secondReadOnly = ctx.readOnly;
        return {};
      },
      needsBytes: true,
    });
    await second.editor.openFile(
      new Uint8Array(),
      makeDocMeta("b.diagram", "rw"),
      undefined,
    );
    expect(secondReadOnly).toBe(true);
  });

  test("reuses handle via handle.openFile when present", async () => {
    const { editor, saveMethod } = setupEnv(false);
    const handleOpenFile = vi.fn(async () => {});
    let savedCtx: any;
    const open = vi.fn((ctx) => {
      savedCtx = ctx;
      return { openFile: handleOpenFile };
    });

    editor.init({
      kind: "lua",
      name: "DiagramEditor",
      extension: "diagram",
      open,
      needsBytes: true,
    });

    const data1 = new Uint8Array([1]);
    const meta1 = makeDocMeta("one.diagram");
    await editor.openFile(data1, meta1, undefined);
    expect(open).toHaveBeenCalledTimes(1);
    expect(handleOpenFile).not.toHaveBeenCalled();

    const data2 = new Uint8Array([2]);
    const meta2 = makeDocMeta("two.diagram");
    const details2 = { type: "header" as const, header: "top" };
    await editor.openFile(data2, meta2, details2);
    expect(open).toHaveBeenCalledTimes(1);
    expect(handleOpenFile).toHaveBeenCalledWith(data2, meta2, details2);

    await savedCtx.save(new Uint8Array([3]));
    expect(saveMethod).toHaveBeenCalledWith("two.diagram", new Uint8Array([3]));
  });

  test("destroys previous handle and reopens when handle.openFile is absent", async () => {
    const { parent, editor } = setupEnv(false);
    const firstDestroy = vi.fn(async () => {});
    const secondDestroy = vi.fn(async () => {});
    let calls = 0;
    const open = vi.fn((ctx) => {
      calls++;
      ctx.container.innerHTML = `<div data-call="${calls}"></div>`;
      return { destroy: calls === 1 ? firstDestroy : secondDestroy };
    });

    editor.init({
      kind: "lua",
      name: "DiagramEditor",
      extension: "diagram",
      open,
      needsBytes: true,
    });

    await editor.openFile(
      new Uint8Array([1]),
      makeDocMeta("one.diagram"),
      undefined,
    );
    expect(parent.children[0].innerHTML).toBe('<div data-call="1"></div>');

    await editor.openFile(
      new Uint8Array([2]),
      makeDocMeta("two.diagram"),
      undefined,
    );
    expect(firstDestroy).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledTimes(2);
    expect(parent.children[0].innerHTML).toBe('<div data-call="2"></div>');

    await editor.destroy();
    expect(secondDestroy).toHaveBeenCalledOnce();
    expect(parent.children).toHaveLength(0);
  });

  test("forwards requestSave, focus, updateTheme, and destroy to handle", async () => {
    const { parent, editor } = setupEnv(false);
    const requestSave = vi.fn(async () => {});
    const focus = vi.fn();
    const updateTheme = vi.fn();
    const destroy = vi.fn(async () => {});

    editor.init({
      kind: "lua",
      name: "DiagramEditor",
      extension: "diagram",
      open: () => ({ requestSave, focus, updateTheme, destroy }),
      needsBytes: true,
    });
    await editor.openFile(
      new Uint8Array(),
      makeDocMeta("a.diagram"),
      undefined,
    );

    await editor.requestSave();
    expect(requestSave).toHaveBeenCalledOnce();

    editor.focus();
    expect(focus).toHaveBeenCalledOnce();

    editor.updateTheme();
    expect(updateTheme).toHaveBeenCalledOnce();

    await editor.destroy();
    expect(destroy).toHaveBeenCalledOnce();
    expect(parent.children).toHaveLength(0);
  });

  test("removes container even when handle.destroy throws, and catches focus/updateTheme errors", async () => {
    const { parent, editor } = setupEnv(false);
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    editor.init({
      kind: "lua",
      name: "DiagramEditor",
      extension: "diagram",
      open: () => ({
        focus: () => {
          throw new Error("focus boom");
        },
        updateTheme: () => {
          throw new Error("theme boom");
        },
        destroy: async () => {
          throw new Error("destroy boom");
        },
      }),
      needsBytes: true,
    });
    await editor.openFile(
      new Uint8Array(),
      makeDocMeta("a.diagram"),
      undefined,
    );

    expect(() => editor.focus()).not.toThrow();
    expect(() => editor.updateTheme()).not.toThrow();
    await expect(editor.destroy()).resolves.toBeUndefined();
    expect(parent.children).toHaveLength(0);
    expect(consoleError).toHaveBeenCalled();
  });

  test("bridges Space Lua ILuaFunction open and LuaTable handle methods", async () => {
    const { parent, editor, saveMethod, markDirtyMethod } = setupEnv(false);
    const events: string[] = [];

    const openFn = new LuaBuiltinFunction(async (sf, ctx: LuaTable) => {
      expect(ctx).toBeInstanceOf(LuaTable);
      expect(ctx.rawGet("container")).toBe(parent.children[0]);
      expect(ctx.rawGet("data")).toBeInstanceOf(Uint8Array);
      expect(ctx.rawGet("meta").rawGet("name")).toBe("first.diagram");
      expect(ctx.rawGet("readOnly")).toBe(false);

      await luaCall(ctx.rawGet("markDirty"), [], {}, sf);
      await luaCall(ctx.rawGet("save"), [new Uint8Array([9])], {}, sf);

      return new LuaTable({
        openFile: new LuaBuiltinFunction((_sf2, _data, meta: LuaTable) => {
          events.push(`openFile:${meta.rawGet("name")}`);
        }),
        requestSave: new LuaBuiltinFunction(async () => {
          events.push("requestSave");
        }),
        focus: new LuaBuiltinFunction(() => {
          events.push("focus");
        }),
        updateTheme: new LuaBuiltinFunction(() => {
          events.push("updateTheme");
        }),
        destroy: new LuaBuiltinFunction(async () => {
          events.push("destroy");
        }),
      });
    });

    editor.init({
      kind: "lua",
      name: "LuaNativeEditor",
      extension: "diagram",
      open: openFn as any,
      needsBytes: true,
    });

    await editor.openFile(
      new Uint8Array([1, 2]),
      makeDocMeta("first.diagram"),
      undefined,
    );
    expect(markDirtyMethod).toHaveBeenCalledOnce();
    expect(saveMethod).toHaveBeenCalledWith(
      "first.diagram",
      new Uint8Array([9]),
    );

    await editor.openFile(
      new Uint8Array([3, 4]),
      makeDocMeta("second.diagram"),
      undefined,
    );
    await editor.requestSave();
    editor.focus();
    editor.updateTheme();
    await editor.destroy();

    expect(events).toEqual([
      "openFile:second.diagram",
      "requestSave",
      "focus",
      "updateTheme",
      "destroy",
    ]);
    expect(parent.children).toHaveLength(0);
    // Reference LuaStackFrame to ensure runtime compatibility in type checks
    expect(LuaStackFrame.lostFrame).toBeDefined();
  });
});
