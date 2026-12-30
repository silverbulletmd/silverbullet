import type { Ref } from "@silverbulletmd/silverbullet/lib/ref";
import type { LuaDocumentEditorOpenFn } from "@silverbulletmd/silverbullet/type/client";
import type { DocumentMeta } from "@silverbulletmd/silverbullet/type/index";
import type { Client } from "./client.ts";
import type { ActiveDocumentEditor } from "./document_editor.ts";
import {
  type DocumentEditorResolution,
  findLuaDocumentEmbed,
  getLuaDocumentEditors,
  isLuaOrJsCallable,
} from "./document_editor_resolver.ts";
import { isLocalURL } from "@silverbulletmd/silverbullet/lib/resolve";
import {
  jsToLuaValue,
  LuaNativeJSFunction,
  LuaStackFrame,
  LuaTable,
  luaCall,
  luaValueToJS,
} from "./space_lua/runtime.ts";

function getHandleMethod(handle: unknown, key: string): unknown {
  if (!handle || typeof handle !== "object") {
    return undefined;
  }
  if (handle instanceof LuaTable) {
    return handle.rawGet(key) ?? undefined;
  }
  return (handle as Record<string, unknown>)[key];
}

function getStackFrame(client: Client): LuaStackFrame {
  const env = client.clientSystem?.spaceLuaEnv?.env;
  return env ? LuaStackFrame.createWithGlobalEnv(env) : LuaStackFrame.lostFrame;
}

function callLuaOrJs(
  client: Client,
  fn: unknown,
  args: unknown[],
  luaArgs?: unknown[],
): unknown {
  if (typeof fn === "function") {
    return fn(...args);
  }
  if (isLuaOrJsCallable(fn)) {
    return luaCall(fn, luaArgs ?? args, {}, getStackFrame(client));
  }
  return undefined;
}

export async function tryRenderLuaDocumentEmbed(
  client: Client,
  transclusion: {
    url: string;
    alias: string;
    dimension?: { width?: number | string; height?: number | string };
  },
): Promise<Record<string, unknown> | null> {
  if (!isLocalURL(transclusion.url)) {
    return null;
  }
  const luaEmbed = findLuaDocumentEmbed(
    transclusion.url,
    getLuaDocumentEditors(client.config),
  );
  if (!luaEmbed) {
    return null;
  }
  const embedOpts = {
    alias: transclusion.alias,
    dimension: transclusion.dimension,
    url: transclusion.url,
  };
  const sf = getStackFrame(client);
  const rawResult = await callLuaOrJs(
    client,
    luaEmbed.embed,
    [luaEmbed.path, embedOpts],
    [luaEmbed.path, jsToLuaValue(embedOpts)],
  );
  const resolved = luaValueToJS(rawResult, sf);
  if (typeof resolved === "string") {
    return { markdown: resolved };
  }
  if (resolved && typeof resolved === "object") {
    return resolved as Record<string, unknown>;
  }
  throw new Error(`Document editor "${luaEmbed.name}" embed returned nothing`);
}

export class LuaDocumentEditor implements ActiveDocumentEditor {
  readonly needsBytes = true;
  readonly handlesExternalReload = true;
  name = "";
  extension = "";
  currentPath: string | null = null;
  private open?: LuaDocumentEditorOpenFn;
  private container?: HTMLDivElement;
  private handle?: unknown;
  private opened = false;

  constructor(
    readonly parent: HTMLElement,
    readonly client: Client,
    readonly saveMethod: (
      path: string,
      content: Uint8Array,
    ) => Promise<void> | void,
    readonly markDirtyMethod: () => void,
  ) {}

  init(resolution: Extract<DocumentEditorResolution, { kind: "lua" }>): void {
    this.name = resolution.name;
    this.extension = resolution.extension;
    this.open = resolution.open;
    const container = document.createElement("div");
    container.className = "sb-lua-document-editor";
    this.parent.appendChild(container);
    this.container = container;
  }

  async openFile(
    data: Uint8Array | undefined,
    meta: DocumentMeta,
    details: Ref["details"],
  ): Promise<void> {
    this.currentPath = meta.name;
    this.extension = meta.extension.toLowerCase();

    if (this.opened) {
      const reuseOpenFile = getHandleMethod(this.handle, "openFile");
      if (reuseOpenFile !== undefined && reuseOpenFile !== null) {
        await callLuaOrJs(
          this.client,
          reuseOpenFile,
          [data, meta, details],
          [data, jsToLuaValue(meta), jsToLuaValue(details)],
        );
        return;
      }
      await this.destroyHandle();
      if (this.container) {
        this.container.innerHTML = "";
      }
    }

    const readOnly = meta.perm === "ro" || this.client.bootConfig.readOnly;
    const markDirty = () => this.markDirtyMethod();
    const save = (bytes: Uint8Array) =>
      this.currentPath
        ? Promise.resolve(this.saveMethod(this.currentPath, bytes))
        : Promise.resolve();

    const ctx = {
      container: this.container,
      data,
      meta,
      details,
      readOnly,
      markDirty,
      save,
    };

    if (typeof this.open === "function") {
      this.handle = await this.open(ctx);
    } else if (isLuaOrJsCallable(this.open)) {
      // Build LuaTable directly so container stays a real HTMLElement (jsToLuaValue
      // would enumerate DOM properties into a table).
      const luaCtx = new LuaTable({
        container: this.container,
        data,
        meta: jsToLuaValue(meta),
        details: jsToLuaValue(details),
        readOnly,
        markDirty: new LuaNativeJSFunction(markDirty),
        save: new LuaNativeJSFunction(save),
      });
      this.handle = await luaCall(
        this.open,
        [luaCtx],
        {},
        getStackFrame(this.client),
      );
    }
    this.opened = true;
  }

  async requestSave(): Promise<void> {
    const fn = getHandleMethod(this.handle, "requestSave");
    if (fn !== undefined && fn !== null) {
      await callLuaOrJs(this.client, fn, []);
    }
  }

  focus(): void {
    this.invokeHandleVoid("focus", "focusing");
  }

  updateTheme(): void {
    this.invokeHandleVoid("updateTheme", "updating theme in");
  }

  async destroy(): Promise<void> {
    try {
      await this.destroyHandle();
    } finally {
      this.container?.remove();
      this.opened = false;
    }
  }

  private invokeHandleVoid(
    method: "focus" | "updateTheme",
    actionLabel: string,
  ): void {
    const fn = getHandleMethod(this.handle, method);
    if (fn === undefined || fn === null) {
      return;
    }
    try {
      const result = callLuaOrJs(this.client, fn, []);
      if (result instanceof Promise) {
        result.catch((e) =>
          console.error(
            `Error ${actionLabel} document editor ${this.name}:`,
            e,
          ),
        );
      }
    } catch (e) {
      console.error(`Error ${actionLabel} document editor ${this.name}:`, e);
    }
  }

  private async destroyHandle(): Promise<void> {
    const handle = this.handle;
    this.handle = undefined;
    const fn = getHandleMethod(handle, "destroy");
    if (fn !== undefined && fn !== null) {
      try {
        await callLuaOrJs(this.client, fn, []);
      } catch (e) {
        console.error(`Error destroying document editor ${this.name}:`, e);
      }
    }
  }
}
