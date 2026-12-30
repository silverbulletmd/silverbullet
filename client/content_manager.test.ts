import { hashSHA256 } from "@silverbulletmd/silverbullet/lib/crypto";
import { language } from "@codemirror/language";
import {
  Compartment,
  EditorSelection,
  EditorState,
  type TransactionSpec,
} from "@codemirror/state";
import {
  notFoundError,
  offlineError,
} from "@silverbulletmd/silverbullet/constants";
import type {
  DocumentMeta,
  PageMeta,
} from "@silverbulletmd/silverbullet/type/index";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Client } from "./client.ts";
import type { EditorMode } from "./codemirror/editor_state.ts";
import { loadLanguageFor } from "./languages.ts";
import type { MediaCapabilities } from "./media.ts";
import type { PageReconcileResult } from "./space.ts";
import { MediaDocumentViewer } from "./media_document_viewer.ts";
import { MediaTestElement, mediaTestDocument } from "./test_media_dom.ts";

const editorStateSpies = vi.hoisted(() => ({
  inactiveEditors: [] as string[],
  inactiveReadOnly: [] as Array<boolean | undefined>,
}));

// Mock the editor extension chain because it touches document at module
// load; ContentManager itself runs against real EditorState transactions.
vi.mock("./codemirror/editor_state.ts", async () => {
  const {
    Annotation,
    EditorState: RealEditorState,
    Facet,
  } = await import("@codemirror/state");
  const { buildExtendedMarkdownLanguage } = await import(
    "./markdown_parser/parser.ts"
  );
  const inactiveEditor = Facet.define<boolean, boolean>({
    combine: (values) => values.some((v) => v),
  });
  const buildEditorExtensions = (
    _client: unknown,
    mode: EditorMode,
    readOnly: boolean,
  ) => [
    RealEditorState.readOnly.of(readOnly),
    mode.kind === "text-document" ? (mode.language ?? []) : [],
  ];
  return {
    buildMarkdownLanguageExtension: () => [buildExtendedMarkdownLanguage()],
    buildEditorExtensions,
    inactiveEditor,
    createEditorState: (
      _client: unknown,
      mode: EditorMode,
      text: string,
      readOnly: boolean,
      selection?: EditorSelection,
    ) =>
      RealEditorState.create({
        doc: text,
        selection,
        extensions: buildEditorExtensions(_client, mode, readOnly),
      }),
    createInactiveEditorState: (
      client: { contentManager?: { documentEditor?: { name?: string } } },
      sourceState: EditorState,
      readOnly?: boolean,
    ) => {
      editorStateSpies.inactiveEditors.push(
        client.contentManager?.documentEditor?.name ?? "",
      );
      editorStateSpies.inactiveReadOnly.push(readOnly);
      return RealEditorState.create({
        doc: sourceState.doc,
        selection: sourceState.selection,
        extensions: [
          RealEditorState.readOnly.of(true),
          inactiveEditor.of(true),
        ],
      });
    },
    externalUpdate: Annotation.define<boolean>(),
    forceParseVisibleRegion: () => {},
  };
});

const { ContentManager } = await import("./content_manager.ts");
const { IFrameDocumentEditor } = await import("./document_editor.ts");
const { LuaDocumentEditor } = await import("./lua_document_editor.ts");
const { TextDocumentEditor } = await import("./text_document_editor.ts");

const editorParent = {
  children: [] as Element[],
  classList: { add() {}, remove() {} },
};

// Provide the DOM shape used by the enriched-meta decoration refresh.
(
  globalThis as unknown as {
    document: { body: unknown; baseURI: string; getElementById: () => unknown };
  }
).document = {
  baseURI: "http://example.test/",
  getElementById: () => editorParent,
  body: {
    className: "",
    removeAttribute(this: { className: string }, name: string) {
      if (name === "class") this.className = "";
    },
  },
};

// Minimal stand-in for EditorView: real EditorState + real transaction
// application (state.update), so ChangeSet/annotation semantics are
// genuine -- just no DOM rendering.
function makeEditorViewStub(initialDoc: string) {
  let state = EditorState.create({ doc: initialDoc });
  const scrollDOM = Object.assign(new EventTarget(), {
    scrollTop: 0,
    scrollLeft: 0,
    clientHeight: 100,
    style: { visibility: "" },
  });
  const dispatched: TransactionSpec[] = [];
  return {
    get state() {
      return state;
    },
    setState(newState: EditorState) {
      state = newState;
      scrollDOM.scrollTop = 0;
      scrollDOM.scrollLeft = 0;
    },
    dispatch(spec: TransactionSpec) {
      dispatched.push(spec);
      state = state.update(spec).state;
    },
    dispatched,
    contentDOM: { blur() {} },
    dom: {},
    focus() {},
    scrollDOM,
    lineBlockAt: () => ({ top: 0, bottom: 20 }),
  };
}

type ReadPageResult = { text: string; meta: PageMeta };
type ReadDocumentResult = {
  data: Uint8Array;
  meta: DocumentMeta;
};

function makeClientStub(opts: {
  initialDoc: string;
  readPage: () => Promise<ReadPageResult>;
  readDocument?: (path: string) => Promise<ReadDocumentResult>;
  getDocumentMeta?: (path: string) => Promise<DocumentMeta>;
  writeDocument?: (path: string, data: Uint8Array) => Promise<DocumentMeta>;
  writePage?: (name: string, text: string) => Promise<PageMeta>;
  reconcilePage?: (
    name: string,
    baseText: string,
    text: string,
  ) => Promise<PageReconcileResult | null>;
  hasFullIndexCompleted?: () => Promise<boolean>;
  getObjectByRef?: () => Promise<PageMeta | undefined>;
  flashNotification?: (message: string, type?: string) => void;
  documentExtensions?: string[];
  luaDocumentEditors?: Record<string, unknown>;
}) {
  const editorView = makeEditorViewStub(opts.initialDoc);
  const viewState: {
    current?: { path: string; meta?: PageMeta };
    unsavedChanges: boolean;
  } = {
    current: undefined,
    unsavedChanges: false,
  };
  let currentPathValue = "";
  const dispatchedEvents: { name: string; args: unknown[] }[] = [];
  const viewDispatched: { type: string; [key: string]: unknown }[] = [];
  const watchedFiles: string[] = [];
  const unwatchedFiles: string[] = [];

  const declaredBases: { path: string; baseText: string }[] = [];
  // Set by a test that needs the declare to stay in flight while it does
  // something else (e.g. navigate away).
  let blockDeclare: Promise<void> | undefined;

  const luaDocumentEditors: Record<string, unknown> = {
    ...(opts.luaDocumentEditors ?? {}),
  };

  const client = {
    contentManager: undefined as unknown as InstanceType<typeof ContentManager>,
    systemReady: true,
    rebuildEditorState: () => client.contentManager.rebuildEditorState(),
    save: (immediate = false) => client.contentManager.save(immediate),
    bootConfig: { readOnly: false },
    config: {
      get: (key: string, defaultValue?: unknown) =>
        key === "documentEditors" ? luaDocumentEditors : defaultValue,
    },
    luaDocumentEditors,
    editorView,
    markdownLanguageCompartment: new Compartment(),
    viewState,
    declaredBases,
    watchedFiles,
    unwatchedFiles,
    set blockDeclareOn(p: Promise<void>) {
      blockDeclare = p;
    },
    declareDivergentBase: async (path: string, baseText: string) => {
      declaredBases.push({ path, baseText });
      if (blockDeclare) await blockDeclare;
    },
    set currentPathValue(v: string) {
      currentPathValue = v;
    },
    ui: {
      viewState,
      flashNotification: opts.flashNotification ?? (() => {}),
      viewDispatch: (action: {
        type: string;
        path?: string;
        meta?: PageMeta;
      }) => {
        viewDispatched.push(action);
        if (
          (action.type === "page-loaded" ||
            action.type === "document-editor-loaded") &&
          action.path
        ) {
          viewState.current = { path: action.path, meta: action.meta };
          currentPathValue = action.path;
        }
        if (action.type === "document-editor-changed")
          viewState.unsavedChanges = true;
        if (action.type === "document-editor-saved")
          viewState.unsavedChanges = false;
        if (action.type === "update-current-page-meta" && viewState.current) {
          viewState.current = { ...viewState.current, meta: action.meta };
        }
      },
    },
    space: {
      readPage: opts.readPage,
      readDocument: opts.readDocument,
      getDocumentMeta:
        opts.getDocumentMeta ??
        (async (path: string) =>
          documentMeta(
            path,
            path.endsWith(".zip") ? "application/zip" : "application/pdf",
          )),
      writeDocument:
        opts.writeDocument ?? (async (path: string) => documentMeta(path)),
      writePage:
        opts.writePage ?? (async () => pageMeta("2026-01-01T00:00:00.000")),
      reconcilePage: opts.reconcilePage ?? (async () => null),
      unwatchFile: (path: string) => unwatchedFiles.push(path),
      watchFile: (path: string) => watchedFiles.push(path),
      spacePrimitives: {
        fetchListing: async () => ({
          files: [],
          folders: ["Shared"],
          readOnlyFolders: ["Shared"],
        }),
      },
    },
    objectIndex: {
      hasFullIndexCompleted: opts.hasFullIndexCompleted ?? (async () => false),
      getObjectByRef: opts.getObjectByRef ?? (async () => undefined),
    },
    widgetCache: { clearPrewarm: () => {} },
    pageMetaAugmenter: { setAugmentation: async () => {} },
    clientSystem: {
      documentEditorHook: {
        documentEditors: new Map([
          [
            "test",
            {
              extensions: opts.documentExtensions ?? ["pdf"],
              callback: async () => ({ html: "" }),
            },
          ],
        ]),
      },
    },
    eventHook: {
      dispatchEvent: async (name: string, ...args: unknown[]) => {
        dispatchedEvents.push({ name, args });
        return [];
      },
    },
    canDeferExternalUpdate: () => true,
    recentOriginLabel: () => "Bob",
    isReadOnlyMode: () => false,
    currentPageMeta: () => viewState.current?.meta,
    dispatchAppEvent: async (_name: string, ..._args: unknown[]) => [],
    openUrl: vi.fn(),
    currentPath: () => currentPathValue,
    currentName: () => currentPathValue.replace(/\.md$/, ""),
    dispatchedEvents,
    viewDispatched,
  };
  return client;
}

function documentMeta(
  name: string,
  contentType = "application/octet-stream",
  size = 20,
): DocumentMeta {
  return {
    name,
    contentType,
    size,
    extension: name.split(".").pop()!,
    created: "",
    lastModified: "",
    perm: "rw",
    ref: name,
    tag: "document",
  };
}

describe("ContentManager document resolution and host lifecycle", () => {
  function setupDocuments(
    options: Partial<Parameters<typeof makeClientStub>[0]> = {},
    capabilities: MediaCapabilities = { supports: () => false },
  ) {
    editorStateSpies.inactiveEditors.length = 0;
    editorStateSpies.inactiveReadOnly.length = 0;
    const client = makeClientStub({
      initialDoc: "Current page",
      readPage: async () => ({ text: "Next page", meta: pageMeta("") }),
      getDocumentMeta: async (path) => documentMeta(path),
      readDocument: async (path) => ({
        data: new TextEncoder().encode("fn main() {}"),
        meta: documentMeta(path),
      }),
      documentExtensions: [],
      ...options,
    });
    client.currentPathValue = "Current.md";
    client.viewState.current = { path: "Current.md", meta: pageMeta("") };
    const cm = new ContentManager(client as unknown as Client, capabilities);
    client.contentManager = cm;
    return { client, cm };
  }

  test("host media reads metadata only and reloads the same kind with a fresh URL", async () => {
    const dom = mediaTestDocument();
    vi.stubGlobal("document", { ...document, ...dom });
    let modified = "first";
    const readDocument = vi.fn(async () => {
      throw new Error("must not read bytes");
    });
    const { client, cm } = setupDocuments(
      {
        getDocumentMeta: async (path) => ({
          ...documentMeta(path, "video/mp4", 100_000_000),
          lastModified: modified,
        }),
        readDocument,
      },
      { supports: () => true },
    );
    try {
      await cm.loadDocumentEditor({ path: "clip.mp4" });
      const viewer = cm.documentEditor;
      expect(viewer).toBeInstanceOf(MediaDocumentViewer);
      expect(cm.hostEditorMode).toBeNull();
      expect(editorStateSpies.inactiveEditors).toContain("MediaViewer");
      expect(dom.parent.classList.contains("hide-cm")).toBe(true);
      expect(dom.parent.find("video")?.getAttribute("src")).toContain(
        "clip.mp4?v=first",
      );
      modified = "second";
      await cm.loadDocumentEditor({ path: "clip.mp4" });
      expect(cm.documentEditor).toBe(viewer);
      expect(dom.parent.children).toHaveLength(1);
      expect(dom.parent.find("video")?.getAttribute("src")).toContain(
        "clip.mp4?v=second",
      );
      expect(readDocument).not.toHaveBeenCalled();
      expect(client.watchedFiles).toEqual(["clip.mp4", "clip.mp4"]);
      expect(client.dispatchedEvents).toContainEqual({
        name: "editor:documentReloaded",
        args: ["clip.mp4", "clip.mp4"],
      });
      cm.switchToPageEditor();
      expect(dom.parent.children).toHaveLength(0);
      expect(dom.parent.classList.contains("hide-cm")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("media waits for an active iframe save before replacing its DOM", async () => {
    const dom = mediaTestDocument();
    vi.stubGlobal("document", { ...document, ...dom });
    const { client, cm } = setupDocuments(
      { getDocumentMeta: async (path) => documentMeta(path, "image/png") },
      { supports: () => true },
    );
    const previous = new IFrameDocumentEditor(
      dom.parent as unknown as HTMLElement,
      client as unknown as Client,
      () => {},
    );
    previous.name = "Previous";
    const frame = new MediaTestElement("iframe");
    previous.iframe = frame as unknown as HTMLIFrameElement;
    dom.parent.appendChild(frame);
    previous.savePromise = Promise.withResolvers<void>();
    cm.documentEditor = previous;
    const destroy = vi.spyOn(previous, "destroy");
    try {
      const opening = cm.loadDocumentEditor({ path: "sample.png" }).then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.waitFor(() => expect(destroy).toHaveBeenCalledOnce());
      expect(dom.parent.children).toEqual([frame]);
      previous.savePromise.resolve();
      expect(await opening).toBeUndefined();
      expect(dom.parent.find("iframe")).toBeUndefined();
      expect(dom.parent.find("img")).toBeDefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("the image-viewer plug retains precedence over browser image support", async () => {
    const { client, cm } = setupDocuments(
      {
        documentExtensions: ["png"],
        getDocumentMeta: async (path) => documentMeta(path, "image/png"),
        readDocument: async (path) => ({
          data: new Uint8Array([1]),
          meta: documentMeta(path, "image/png"),
        }),
      },
      { supports: () => true },
    );
    const init = vi
      .spyOn(IFrameDocumentEditor.prototype, "init")
      .mockImplementation(async function (
        this: InstanceType<typeof IFrameDocumentEditor>,
        resolution,
      ) {
        this.name = resolution.name;
        this.extension = resolution.extension;
        this.iframe = {
          contentWindow: { postMessage() {} },
          remove() {},
        } as unknown as HTMLIFrameElement;
      });
    try {
      await cm.loadDocumentEditor({ path: "sample.png" });
      expect(cm.documentEditor).toBeInstanceOf(IFrameDocumentEditor);
      expect(client.currentPath()).toBe("sample.png");
    } finally {
      init.mockRestore();
    }
  });

  test.each(["valid", "invalid"])(
    "%s text validation precedes the active iframe's save and teardown",
    async (content) => {
      await loadLanguageFor("rs");
      vi.useFakeTimers();
      const { client, cm } = setupDocuments({
        readDocument: async (path) => ({
          data:
            content === "valid"
              ? new TextEncoder().encode("fn main() {}")
              : new Uint8Array([0xff]),
          meta: documentMeta(path),
        }),
      });
      const messages: unknown[] = [];
      const frame = {
        contentWindow: {
          postMessage: (message: unknown) => messages.push(message),
        },
        remove: vi.fn(() => {
          editorParent.children = editorParent.children.filter(
            (child) => child !== (frame as unknown as Element),
          );
        }),
      };
      const previous = new IFrameDocumentEditor(
        editorParent as unknown as HTMLElement,
        client as unknown as Client,
        () => {},
      );
      previous.name = "ExampleEditor";
      previous.iframe = frame as unknown as HTMLIFrameElement;
      client.currentPathValue = "drawing.custom";
      client.viewState.current = {
        path: "drawing.custom",
        meta: documentMeta("drawing.custom"),
      };
      editorParent.children = [
        client.editorView.dom as HTMLElement,
        previous.iframe,
      ];
      cm.documentEditor = previous;
      cm.hostEditorMode = null;
      client.viewState.unsavedChanges = true;
      const destroy = vi.spyOn(previous, "destroy");
      try {
        const opening = cm.loadDocumentEditor({ path: "sample.rs" });
        const outcome = opening.then(
          () => "opened",
          (error: Error) => error.message,
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(frame.remove).not.toHaveBeenCalled();
        expect(cm.documentEditor).toBe(previous);
        expect(client.editorView.state.doc.toString()).toBe("Current page");
        expect(messages).toEqual([{ type: "request-save", internal: false }]);
        if (content === "valid") {
          expect(destroy).toHaveBeenCalledOnce();
          previous.savePromise!.resolve();
          expect(await outcome).toBe("opened");
          expect(frame.remove).toHaveBeenCalledOnce();
          expect(cm.documentEditor?.name).toBe("TextEditor");
          expect(client.editorView.state.doc.toString()).toBe("fn main() {}");
        } else {
          expect(await outcome).toBe("Opened externally");
          expect(destroy).not.toHaveBeenCalled();
          expect(cm.hostEditorMode).toBeNull();
          previous.savePromise!.resolve();
        }
      } finally {
        editorParent.children = [];
        vi.useRealTimers();
      }
    },
  );

  test.each([
    ["archive.bin", "application/octet-stream", 6_000_000],
    ["clip.mp4", "video/mp4", 20],
    ["archive.zip", "application/zip", 20],
  ])(
    "%s fetches metadata but never fetches external bytes",
    async (path, mime, size) => {
      const getDocumentMeta = vi.fn(async () => documentMeta(path, mime, size));
      const readDocument = vi.fn(async () => {
        throw new Error("must not read bytes");
      });
      const { client, cm } = setupDocuments({ getDocumentMeta, readDocument });
      await expect(
        cm.loadDocumentEditor({ path: path as `${string}.${string}` }),
      ).rejects.toThrow("Opened externally");
      expect(getDocumentMeta).toHaveBeenCalledWith(path, "cheap");
      expect(readDocument).not.toHaveBeenCalled();
      expect(client.openUrl).toHaveBeenCalledOnce();
      expect(client.editorView.state.doc.toString()).toBe("Current page");
      expect(client.unwatchedFiles).toEqual([]);
    },
  );

  test("an invalid UTF-8 candidate preserves a prior text editor and never writes replacement characters", async () => {
    const writeDocument = vi.fn(async (path: string) => documentMeta(path));
    const { client, cm } = setupDocuments({
      readDocument: async (path) => ({
        data:
          path === "sample.rs"
            ? new TextEncoder().encode("fn main() {}")
            : new Uint8Array([0xff]),
        meta: documentMeta(path),
      }),
      writeDocument,
    });
    await cm.loadDocumentEditor({ path: "sample.rs" });
    const editor = cm.documentEditor;
    const state = client.editorView.state;
    await expect(cm.loadDocumentEditor({ path: "binary.rs" })).rejects.toThrow(
      "Opened externally",
    );
    expect(cm.documentEditor).toBe(editor);
    expect(client.editorView.state).toBe(state);
    expect(cm.hostEditorMode).toEqual(
      expect.objectContaining({ path: "sample.rs" }),
    );
    expect(client.viewState.current?.path).toBe("sample.rs");
    expect(client.unwatchedFiles).not.toContain("sample.rs");
    expect(writeDocument).not.toHaveBeenCalled();
  });

  test("a newly matched plug claims a formerly text extension and its failure surfaces", async () => {
    const { client, cm } = setupDocuments();
    await cm.loadDocumentEditor({ path: "sample.rs" });
    const editor = cm.documentEditor;
    const callback = vi.fn(async () => {
      throw new Error("Couldn't find plug resource");
    });
    client.clientSystem.documentEditorHook.documentEditors.set(
      "SpecialEditor",
      { extensions: ["rs"], callback },
    );
    await expect(cm.loadDocumentEditor({ path: "sample.rs" })).rejects.toThrow(
      "Couldn't find plug resource",
    );
    expect(callback).toHaveBeenCalledOnce();
    expect(client.openUrl).not.toHaveBeenCalled();
    expect(cm.documentEditor).toBe(editor);
  });

  test("plug reuse follows callback identity rather than extension", async () => {
    const { client, cm } = setupDocuments();
    const messages: unknown[] = [];
    const init = vi
      .spyOn(IFrameDocumentEditor.prototype, "init")
      .mockImplementation(async function (
        this: InstanceType<typeof IFrameDocumentEditor>,
        resolution,
      ) {
        this.name = resolution.name;
        this.extension = resolution.extension;
        this.iframe = {
          contentWindow: {
            postMessage: (message: unknown) => messages.push(message),
          },
          remove() {},
        } as unknown as HTMLIFrameElement;
      });
    try {
      const callback = async () => ({ html: "" });
      client.clientSystem.documentEditorHook.documentEditors.set(
        "SpecialEditor",
        { extensions: ["rs", "txt"], callback },
      );
      await cm.loadDocumentEditor({ path: "sample.rs" });
      expect(editorStateSpies.inactiveEditors).toContain("SpecialEditor");
      const first = cm.documentEditor;
      await cm.loadDocumentEditor({ path: "sample.txt" });
      expect(cm.documentEditor).toBe(first);
      expect(init).toHaveBeenCalledTimes(1);
      client.clientSystem.documentEditorHook.documentEditors.set(
        "SpecialEditor",
        { extensions: ["txt"], callback: async () => ({ html: "new" }) },
      );
      await cm.loadDocumentEditor({ path: "sample.txt" });
      expect(cm.documentEditor).not.toBe(first);
      expect(init).toHaveBeenCalledTimes(2);
      expect(messages).toContainEqual(
        expect.objectContaining({
          type: "file-open",
          data: expect.objectContaining({
            meta: expect.objectContaining({ name: "sample.txt" }),
          }),
        }),
      );
    } finally {
      init.mockRestore();
    }
  });

  test("leaving text waits for the write before replacing the host state", async () => {
    const writing = Promise.withResolvers<DocumentMeta>();
    const writeDocument = vi.fn(() => writing.promise);
    const { client, cm } = setupDocuments({ writeDocument });
    await cm.loadDocumentEditor({ path: "sample.rs" });
    client.editorView.dispatch({ changes: { from: 12, insert: " // saved" } });
    client.viewState.unsavedChanges = true;
    const navigation = cm.loadPage({ path: "Next.md" }, false);
    await vi.waitFor(() => expect(writeDocument).toHaveBeenCalledOnce());
    expect(client.viewState.current?.path).toBe("sample.rs");
    expect(client.editorView.state.doc.toString()).toBe(
      "fn main() {} // saved",
    );
    writing.resolve(documentMeta("sample.rs"));
    await navigation;
    expect(client.editorView.state.doc.toString()).toBe("Next page");
    expect(cm.documentEditor).toBeNull();
    expect(cm.hostEditorMode).toEqual({ kind: "page", pageName: "Next" });
    expect(writeDocument).toHaveBeenCalledWith(
      "sample.rs",
      new TextEncoder().encode("fn main() {} // saved"),
    );
  });

  test("a rejected text write rejects save and blocks navigation", async () => {
    const { client, cm } = setupDocuments({
      writeDocument: async () => {
        throw new Error("storage unavailable");
      },
    });
    await cm.loadDocumentEditor({ path: "sample.rs" });
    client.viewState.unsavedChanges = true;
    try {
      await expect(cm.loadPage({ path: "Next.md" }, false)).rejects.toThrow(
        "storage unavailable",
      );
      expect(client.viewState.current?.path).toBe("sample.rs");
      expect(client.editorView.state.doc.toString()).toBe("fn main() {}");
    } finally {
      clearTimeout(cm.saveTimeout);
    }
  });

  test("navigation also flushes edits made while the first text write is pending", async () => {
    const writing = Promise.withResolvers<DocumentMeta>();
    const writeDocument = vi.fn(() => writing.promise);
    const { client, cm } = setupDocuments({ writeDocument });
    await cm.loadDocumentEditor({ path: "sample.rs" });
    client.viewState.unsavedChanges = true;
    const navigation = cm.loadPage({ path: "Next.md" }, false);
    await vi.waitFor(() => expect(writeDocument).toHaveBeenCalledOnce());
    client.editorView.dispatch({
      changes: { from: 12, insert: " // during save" },
    });
    writing.resolve(documentMeta("sample.rs"));
    await navigation;
    expect(writeDocument).toHaveBeenLastCalledWith(
      "sample.rs",
      new TextEncoder().encode("fn main() {} // during save"),
    );
    expect(client.viewState.unsavedChanges).toBe(false);
  });

  test.each(["navigation", "save", "concurrent saves"])(
    "%s drains alpha → beta → alpha before returning",
    async (operation) => {
      let diskText = "alpha";
      const writes: { text: string; finish: () => void }[] = [];
      const { client, cm } = setupDocuments({
        readDocument: async (path) => ({
          data: new TextEncoder().encode(diskText),
          meta: documentMeta(path),
        }),
        writeDocument: (path, bytes) => {
          const write = Promise.withResolvers<DocumentMeta>();
          const text = new TextDecoder().decode(bytes);
          writes.push({
            text,
            finish: () => {
              diskText = text;
              write.resolve(documentMeta(path));
            },
          });
          return write.promise;
        },
      });
      try {
        await cm.loadDocumentEditor({ path: "sample.txt" });
        vi.useFakeTimers();
        const editor = cm.documentEditor!;
        client.viewState.unsavedChanges = true;
        let boundaryFinished = false;
        const alphaSave =
          operation !== "navigation"
            ? cm.save(true)
            : Promise.resolve(editor.requestSave());
        let boundary =
          operation !== "navigation"
            ? alphaSave.then(() => {
                boundaryFinished = true;
              })
            : undefined;
        await vi.advanceTimersByTimeAsync(0);
        client.editorView.dispatch({
          changes: { from: 0, to: 5, insert: "beta" },
        });
        client.viewState.unsavedChanges = true;
        const betaSave =
          operation === "concurrent saves"
            ? cm.save(true)
            : editor.requestSave();
        await vi.advanceTimersByTimeAsync(0);
        client.editorView.dispatch({
          changes: { from: 0, to: 4, insert: "alpha" },
        });
        client.viewState.unsavedChanges = true;
        writes[0].finish();
        await vi.advanceTimersByTimeAsync(0);
        if (operation === "navigation") {
          boundary = cm.loadPage({ path: "Next.md" }, false).then(() => {
            boundaryFinished = true;
          });
          await vi.advanceTimersByTimeAsync(0);
        }
        const returnedBeforeQueuedWrite = boundaryFinished;
        writes[1].finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(writes.map((write) => write.text)).toEqual([
          "alpha",
          "beta",
          "alpha",
        ]);
        writes[2].finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(boundaryFinished).toBe(true);
        await Promise.all([alphaSave, betaSave, boundary]);

        expect(diskText).toBe("alpha");
        expect(returnedBeforeQueuedWrite).toBe(false);
        expect(writes.map((write) => write.text)).toEqual([
          "alpha",
          "beta",
          "alpha",
        ]);
        expect(client.viewState.unsavedChanges).toBe(false);
        expect(client.viewState.current?.path).toBe(
          operation === "navigation" ? "Next.md" : "sample.txt",
        );
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test("opens LuaDocumentEditor when config claims extension and wires markDirty and save", async () => {
    const dom = mediaTestDocument();
    vi.stubGlobal("document", { ...document, ...dom });
    const writeDocument = vi.fn(async (path: string) => documentMeta(path));
    const appEvents: { name: string; args: unknown[] }[] = [];
    let editorCtx: any;
    const open = vi.fn((ctx) => {
      editorCtx = ctx;
      return {
        requestSave: async () => {
          await ctx.save(new TextEncoder().encode("saved-payload"));
        },
      };
    });
    const { client, cm } = setupDocuments({
      writeDocument,
      luaDocumentEditors: {
        DiagramEditor: { extensions: ["diagram"], open },
      },
      readDocument: async (path) => ({
        data: new TextEncoder().encode("initial"),
        meta: documentMeta(path, "application/json"),
      }),
      getDocumentMeta: async (path) => documentMeta(path, "application/json"),
    });
    client.dispatchAppEvent = async (name: string, ...args: unknown[]) => {
      appEvents.push({ name, args });
      return [];
    };
    try {
      await cm.loadDocumentEditor({ path: "arch.diagram" });
      expect(cm.documentEditor).toBeInstanceOf(LuaDocumentEditor);
      expect(editorStateSpies.inactiveEditors).toContain("DiagramEditor");
      expect(dom.parent.classList.contains("hide-cm")).toBe(true);
      expect(open).toHaveBeenCalledOnce();

      editorCtx.markDirty();
      expect(client.viewState.unsavedChanges).toBe(true);
      await cm.save(true);
      expect(writeDocument).toHaveBeenCalledWith(
        "arch.diagram",
        new TextEncoder().encode("saved-payload"),
      );
      expect(client.viewState.unsavedChanges).toBe(false);
      expect(appEvents).toContainEqual(
        expect.objectContaining({
          name: "editor:documentSaved",
          args: expect.arrayContaining(["arch.diagram"]),
        }),
      );
    } finally {
      clearTimeout(cm.saveTimeout);
      vi.unstubAllGlobals();
    }
  });

  test("skips pre-reload save when reloading the same path on LuaDocumentEditor while dirty, but saves when navigating away", async () => {
    const dom = mediaTestDocument();
    vi.stubGlobal("document", { ...document, ...dom });
    const requestSave = vi.fn(async () => {});
    const handleOpenFile = vi.fn(async () => {});
    const open = vi.fn(() => ({
      openFile: handleOpenFile,
      requestSave,
    }));
    const { client, cm } = setupDocuments({
      luaDocumentEditors: {
        DiagramEditor: { extensions: ["diagram"], open },
      },
      readDocument: async (path) => ({
        data: new TextEncoder().encode("from-disk"),
        meta: documentMeta(path, "application/json"),
      }),
      getDocumentMeta: async (path) => documentMeta(path, "application/json"),
    });
    try {
      await cm.loadDocumentEditor({ path: "arch.diagram" });
      expect(cm.documentEditor).toBeInstanceOf(LuaDocumentEditor);

      // Mark dirty and reload the SAME path (external file:changed)
      client.viewState.unsavedChanges = true;
      await cm.loadDocumentEditor({ path: "arch.diagram" });
      expect(requestSave).not.toHaveBeenCalled();
      expect(handleOpenFile).toHaveBeenCalledOnce();

      // Navigating to a DIFFERENT path MUST flush save
      await cm.loadPage({ path: "Next.md" }, false);
      expect(requestSave).toHaveBeenCalledOnce();
    } finally {
      clearTimeout(cm.saveTimeout);
      vi.unstubAllGlobals();
    }
  });

  test("upgradeDocumentEditorIfAvailable upgrades clean TextDocumentEditor to LuaDocumentEditor and skips when dirty", async () => {
    const dom = mediaTestDocument();
    vi.stubGlobal("document", { ...document, ...dom });
    const open = vi.fn(() => ({}));
    const { client, cm } = setupDocuments({
      readDocument: async (path) => ({
        data: new TextEncoder().encode('{"type":"excalidraw"}'),
        meta: documentMeta(path, "application/json"),
      }),
      getDocumentMeta: async (path) => documentMeta(path, "application/json"),
    });
    try {
      // Open before Space Lua registers the editor -> falls back to TextDocumentEditor
      await cm.loadDocumentEditor({ path: "sketch.excalidraw" });
      expect(cm.documentEditor).toBeInstanceOf(TextDocumentEditor);

      // Late-register the Lua document editor
      client.luaDocumentEditors.Excalidraw = {
        extensions: ["excalidraw"],
        open,
      };

      // Dirty TextDocumentEditor must NOT be upgraded
      client.viewState.unsavedChanges = true;
      await cm.upgradeDocumentEditorIfAvailable();
      expect(cm.documentEditor).toBeInstanceOf(TextDocumentEditor);
      expect(open).not.toHaveBeenCalled();

      // Clean TextDocumentEditor MUST upgrade to LuaDocumentEditor
      client.viewState.unsavedChanges = false;
      await cm.upgradeDocumentEditorIfAvailable();
      expect(cm.documentEditor).toBeInstanceOf(LuaDocumentEditor);
      expect(open).toHaveBeenCalledOnce();
    } finally {
      clearTimeout(cm.saveTimeout);
      vi.unstubAllGlobals();
    }
  });
});

describe("ContentManager host editor rebuilds", () => {
  test("retains text language, selection, read-only and scroll on rebuild", async () => {
    const client = makeClientStub({
      initialDoc: "fn main() {}",
      readPage: async () => {
        throw new Error("unexpected read");
      },
    });
    const cm = new ContentManager(client as unknown as Client);
    const rust = await loadLanguageFor("rs");
    cm.hostEditorMode = {
      kind: "text-document",
      path: "sample.rs",
      language: rust,
    };
    client.viewState.current = {
      path: "sample.rs",
      meta: { ...pageMeta(""), perm: "ro" },
    };
    client.editorView.dispatch({ selection: EditorSelection.range(3, 7) });
    client.editorView.scrollDOM.scrollTop = 150;
    client.editorView.scrollDOM.scrollLeft = 80;

    cm.rebuildEditorState();

    expect(client.editorView.state.sliceDoc()).toBe("fn main() {}");
    expect(client.editorView.state.facet(language)).toBe(rust);
    expect(client.editorView.state.selection.main.anchor).toBe(3);
    expect(client.editorView.state.selection.main.head).toBe(7);
    expect(client.editorView.state.readOnly).toBe(true);
    expect(client.editorView.scrollDOM.scrollTop).toBe(150);
    expect(client.editorView.scrollDOM.scrollLeft).toBe(80);
  });
});

describe("ContentManager failed loads", () => {
  test("offline page navigation leaves the current editor untouched", async () => {
    const client = makeClientStub({
      initialDoc: "Keep this page\n",
      readPage: async () => {
        throw offlineError;
      },
    });
    client.currentPathValue = "Current.md";
    client.viewState.current = {
      path: "Current.md",
      meta: pageMeta("2026-01-01T00:00:00.000"),
    };
    const cm = new ContentManager(client as unknown as Client);

    await expect(cm.loadPage({ path: "Other.md" }, false)).rejects.toThrow(
      offlineError.message,
    );

    expect(client.editorView.state.sliceDoc()).toBe("Keep this page\n");
    expect(client.viewState.current.path).toBe("Current.md");
    expect(client.viewDispatched).not.toContainEqual(
      expect.objectContaining({ type: "page-loaded", path: "Other.md" }),
    );
    expect(client.unwatchedFiles).not.toContain("Current.md");
  });

  test("a confirmed missing page still opens as a new empty page", async () => {
    const client = makeClientStub({
      initialDoc: "Previous page\n",
      readPage: async () => {
        throw notFoundError;
      },
    });
    client.currentPathValue = "New.md";
    const cm = new ContentManager(client as unknown as Client);

    await cm.loadPage({ path: "New.md" }, false);

    expect(client.editorView.state.sliceDoc()).toBe("");
    expect(cm.hostEditorMode).toEqual({ kind: "page", pageName: "New" });
    expect(client.viewDispatched).toContainEqual(
      expect.objectContaining({ type: "page-loaded", path: "New.md" }),
    );
  });

  test("a failed document read does not switch away from the current editor", async () => {
    const client = makeClientStub({
      initialDoc: "Keep this page\n",
      readPage: async () => ({
        text: "Keep this page\n",
        meta: pageMeta("2026-01-01T00:00:00.000"),
      }),
      readDocument: async () => {
        throw offlineError;
      },
    });
    client.currentPathValue = "Current.md";
    const cm = new ContentManager(client as unknown as Client);
    const switchEditor = vi
      .spyOn(cm, "switchToDocumentEditor")
      .mockImplementation(async () => {
        cm.documentEditor = {
          openFile: () => {},
        } as unknown as typeof cm.documentEditor;
      });

    await expect(
      cm.loadDocumentEditor({ path: "Attachment.pdf" }),
    ).rejects.toThrow(offlineError.message);

    expect(switchEditor).not.toHaveBeenCalled();
    expect(client.editorView.state.sliceDoc()).toBe("Keep this page\n");
  });
});

function pageMeta(lastModified: string): PageMeta {
  return {
    name: "index",
    tags: ["page"],
    created: "",
    lastModified,
    perm: "rw",
  } as PageMeta;
}

describe("ContentManager read-only missing pages", () => {
  test("shows a read-only error linking home, and can then open an existing page", async () => {
    const writePage = vi.fn();
    const client = makeClientStub({
      initialDoc: "Previous page",
      readPage: async () => {
        throw notFoundError;
      },
      writePage,
    });
    client.bootConfig.readOnly = true;
    client.isReadOnlyMode = () => client.bootConfig.readOnly;
    Object.assign(client, {
      getIndexRef: () => ({ path: "Welcome Notes.md" }),
    });
    const cm = new ContentManager(client as unknown as Client);
    await cm.loadPage({ path: "Missing.md" }, false);
    expect(client.editorView.state.sliceDoc()).toContain("# Page not found");
    expect(client.editorView.state.sliceDoc()).toContain(
      "[[Welcome Notes|Go to home]]",
    );
    expect(client.editorView.state.readOnly).toBe(true);
    client.viewState.unsavedChanges = true;
    await cm.save(true);
    expect(writePage).not.toHaveBeenCalled();

    client.space.readPage = async () => ({
      text: "# Existing page",
      meta: pageMeta(""),
    });
    await cm.loadPage({ path: "Existing.md" }, false);
    expect(client.editorView.state.sliceDoc()).toBe("# Existing page");
  });

  test("in a read-only space, whose listing marks the whole space read-only, it still shows Page not found", async () => {
    const client = makeClientStub({
      initialDoc: "Previous page",
      readPage: async () => {
        throw notFoundError;
      },
    });
    Object.assign(client, {
      bootConfig: { readOnly: true, folders: true },
      getIndexRef: () => ({ path: "index.md" }),
    });
    client.space.spacePrimitives.fetchListing = async () => ({
      files: [],
      folders: [],
      readOnlyFolders: [""],
    });
    client.isReadOnlyMode = () => true;
    const cm = new ContentManager(client as unknown as Client);
    await cm.loadPage({ path: "Missing.md" }, false);
    expect(client.editorView.state.sliceDoc()).toContain("# Page not found");
  });

  test("preserves content supplied by a virtual-page handler", async () => {
    const client = makeClientStub({
      initialDoc: "",
      readPage: async () => {
        throw notFoundError;
      },
    });
    client.bootConfig.readOnly = true;
    Object.assign(client, {
      dispatchAppEvent: async () => [
        { text: "# Virtual content", perm: "ro" as const },
      ],
    });
    const cm = new ContentManager(client as unknown as Client);
    await cm.loadPage({ path: "Virtual.md" }, false);
    expect(client.editorView.state.sliceDoc()).toBe("# Virtual content");
    expect(client.editorView.state.readOnly).toBe(true);
  });
});

describe("ContentManager missing pages in read-only folders", () => {
  function setup(current?: string) {
    const notices: string[] = [];
    const client = makeClientStub({
      initialDoc: "Current page\n",
      readPage: async () => {
        throw notFoundError;
      },
      flashNotification: (message) => notices.push(message),
    });
    if (current) {
      client.currentPathValue = current;
      client.viewState.current = {
        path: current,
        meta: pageMeta("2026-01-01T00:00:00.000"),
      };
    }
    const navigate = vi.fn(async () => {});
    const open = vi.fn(async () => {});
    Object.assign(client, {
      navigate,
      open,
      getIndexRef: () => ({ path: "Home.md" }),
      bootConfig: { readOnly: false, folders: true },
    });
    const cm = new ContentManager(client as unknown as Client);
    return { client, cm, notices, navigate, open };
  }

  test("a new page in a folder the user may only read goes back to the page it came from", async () => {
    const { client, cm, notices, navigate, open } = setup("Notes.md");
    await cm.loadPage({ path: "Shared/hello 3.md" }, false);
    expect(notices).toEqual([
      "You can only read this folder, so new pages can't be created here",
    ]);
    // Replacing the new page's history entry
    expect(open).toHaveBeenCalledWith({ path: "Notes.md" }, true);
    expect(navigate).not.toHaveBeenCalled();
    expect(
      client.viewDispatched.filter((a) => a.type === "page-loaded"),
    ).toEqual([]);
    expect(client.editorView.state.sliceDoc()).toBe("Current page\n");
  });

  test("opened directly, it goes to the index page instead", async () => {
    const { cm, navigate, open } = setup();
    await cm.loadPage({ path: "Shared/hello 3.md" }, false);
    expect(navigate).toHaveBeenCalledWith({ path: "Home.md" }, true);
    expect(open).not.toHaveBeenCalled();
  });

  test("a new page elsewhere still opens", async () => {
    const { client, cm, open, navigate } = setup("Notes.md");
    await cm.loadPage({ path: "Elsewhere.md" }, false);
    expect(open).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(client.viewDispatched).toContainEqual(
      expect.objectContaining({ type: "page-loaded", path: "Elsewhere.md" }),
    );
  });
});

describe("ContentManager permission changes", () => {
  test("the open page switches between read-only and editable in place", async () => {
    const writePage = vi.fn(async () => pageMeta("2026-01-02T00:00:00.000"));
    const client = makeClientStub({
      initialDoc: "",
      readPage: async () => ({
        text: "# Plan\n",
        meta: { ...pageMeta("2026-01-01T00:00:00.000"), name: "Shared/Plan" },
      }),
      writePage,
    });
    // As the real client decides it: from the open page's perm
    client.isReadOnlyMode = () => client.viewState.current?.meta?.perm === "ro";
    const cm = new ContentManager(client as unknown as Client);
    client.contentManager = cm;
    await cm.loadPage({ path: "Shared/Plan.md" }, false);
    // As in the real UI, the view state only updates on the next render
    const dispatch = client.ui.viewDispatch;
    const pending: (() => void)[] = [];
    client.ui.viewDispatch = (action) => {
      pending.push(() => dispatch(action));
    };
    const render = () => {
      for (const apply of pending.splice(0)) apply();
    };
    expect(client.editorView.state.readOnly).toBe(false);

    cm.applyPermission("Other.md", "ro");
    expect(client.editorView.state.readOnly).toBe(false);

    cm.applyPermission("Shared/Plan.md", "ro");
    expect(client.editorView.state.readOnly).toBe(true);
    render();
    expect(client.viewState.current?.meta?.perm).toBe("ro");
    expect(client.editorView.state.readOnly).toBe(true);
    expect(client.editorView.state.sliceDoc()).toBe("# Plan\n");

    cm.applyPermission("Shared/Plan.md", "rw");
    expect(client.editorView.state.readOnly).toBe(false);
    render();
    expect(client.viewState.current?.meta?.perm).toBe("rw");
    expect(client.editorView.state.readOnly).toBe(false);
  });
});

describe("ContentManager missing pages that are aliases", () => {
  function aliasPage(name: string, aliases: string[]): PageMeta {
    return { ...pageMeta(""), ref: name, name, aliases };
  }

  function setup(
    allPages: PageMeta[],
    opts: { current?: string; pick?: string } = {},
  ) {
    const client = makeClientStub({
      initialDoc: "Current page\n",
      readPage: async () => {
        throw notFoundError;
      },
    });
    if (opts.current) {
      client.currentPathValue = opts.current;
      client.viewState.current = {
        path: opts.current,
        meta: pageMeta("2026-01-01T00:00:00.000"),
      };
    }
    const dispatchAppEvent = vi.fn(async () => []);
    const navigate = vi.fn(async () => {});
    const open = vi.fn(async () => {});
    const filterBox = vi.fn(
      async (_label: string, options: { path?: string }[]) =>
        options.find((o) => o.path === opts.pick),
    );
    Object.assign(client, {
      dispatchAppEvent,
      navigate,
      open,
      getIndexRef: () => ({ path: "Home.md" }),
    });
    Object.assign(client.ui, { filterBox });
    Object.assign(client.viewState, { allPages });
    const cm = new ContentManager(client as unknown as Client);
    return { client, cm, dispatchAppEvent, navigate, open, filterBox };
  }

  function expectNoPageCreated(
    client: ReturnType<typeof setup>["client"],
    dispatchAppEvent: ReturnType<typeof setup>["dispatchAppEvent"],
    cm: ReturnType<typeof setup>["cm"],
  ) {
    expect(dispatchAppEvent).not.toHaveBeenCalled();
    expect(
      client.viewDispatched.filter((a) => a.type === "page-loaded"),
    ).toEqual([]);
    expect(cm.hostEditorMode).not.toEqual(
      expect.objectContaining({ kind: "page", pageName: "Old Plan" }),
    );
  }

  test("loading a missing page that is an alias redirects with replaceState", async () => {
    const { client, cm, dispatchAppEvent, navigate, filterBox } = setup([
      aliasPage("Projects/Plan", ["Old Plan"]),
    ]);

    await cm.loadPage(
      { path: "Old Plan.md", details: { type: "header", header: "Goals" } },
      false,
    );

    expect(navigate).toHaveBeenCalledWith(
      {
        path: "Projects/Plan.md",
        details: { type: "header", header: "Goals" },
      },
      true,
    );
    expect(filterBox).not.toHaveBeenCalled();
    expectNoPageCreated(client, dispatchAppEvent, cm);
  });

  test("on a fresh load, before the page list is filled, the index's aliases redirect", async () => {
    const { client, cm, dispatchAppEvent, navigate } = setup([]);
    const queryLuaObjects = vi.fn(async (tag: string) =>
      tag === "page-alias"
        ? [{ tag: "page-alias", page: "Projects/Plan", name: "Old Plan" }]
        : [],
    );
    Object.assign(client, { queryLuaObjects });

    await cm.loadPage({ path: "Old Plan.md" }, false);

    expect(queryLuaObjects).toHaveBeenCalledWith("page-alias", {});
    expect(navigate).toHaveBeenCalledWith({ path: "Projects/Plan.md" }, true);
    expectNoPageCreated(client, dispatchAppEvent, cm);
  });

  test("an ambiguous alias asks which page, then redirects to the pick", async () => {
    const { client, cm, dispatchAppEvent, navigate, filterBox } = setup(
      [
        aliasPage("Projects/Plan", ["Old Plan"]),
        aliasPage("Notes/Foo", ["Old Plan"]),
      ],
      { current: "Notes/Bar.md", pick: "Notes/Foo.md" },
    );

    await cm.loadPage({ path: "Old Plan.md" }, false);

    expect(filterBox).toHaveBeenCalledOnce();
    const [label, options] = filterBox.mock.calls[0];
    expect(label).toBe("Which page?");
    expect(options.map((o) => o.path).sort()).toEqual([
      "Notes/Foo.md",
      "Projects/Plan.md",
    ]);
    expect(navigate).toHaveBeenCalledWith({ path: "Notes/Foo.md" }, true);
    expectNoPageCreated(client, dispatchAppEvent, cm);
  });

  test("dismissing the picker stays on the current page", async () => {
    const { client, cm, dispatchAppEvent, navigate, open } = setup(
      [
        aliasPage("Projects/Plan", ["Old Plan"]),
        aliasPage("Notes/Foo", ["Old Plan"]),
      ],
      { current: "Notes/Bar.md" },
    );

    await cm.loadPage({ path: "Old Plan.md" }, false);

    // The alias's history entry is replaced by the current page's ref.
    expect(open).toHaveBeenCalledWith({ path: "Notes/Bar.md" }, true);
    expect(navigate).not.toHaveBeenCalled();
    expect(client.editorView.state.sliceDoc()).toBe("Current page\n");
    expectNoPageCreated(client, dispatchAppEvent, cm);
  });

  test("dismissing the picker while on the missing page itself opens the index page", async () => {
    // Reloading an unsaved "Old Plan" mock page: reopening it would hit
    // not-found again and show the picker in a loop.
    const { client, cm, dispatchAppEvent, navigate, open } = setup(
      [
        aliasPage("Projects/Plan", ["Old Plan"]),
        aliasPage("Notes/Foo", ["Old Plan"]),
      ],
      { current: "Old Plan.md" },
    );

    await cm.loadPage({ path: "Old Plan.md" }, false);

    expect(navigate).toHaveBeenCalledWith({ path: "Home.md" }, true);
    expect(open).not.toHaveBeenCalled();
    expectNoPageCreated(client, dispatchAppEvent, cm);
  });
});

describe("ContentManager.loadPage base tracking (regression)", () => {
  test("same-page reload merges against the previous disk text, not the newly-fetched one", async () => {
    let diskText = "hello world\nsecond\nthird\n";
    let diskModified = "2026-01-01T00:00:00.000";
    const client = makeClientStub({
      initialDoc: "",
      readPage: async () => ({ text: diskText, meta: pageMeta(diskModified) }),
    });
    client.currentPathValue = "index.md";
    const cm = new ContentManager(client as unknown as Client);

    await cm.loadPage({ path: "index.md" }, false);
    expect(client.editorView.state.sliceDoc()).toBe(
      "hello world\nsecond\nthird\n",
    );

    // An unsaved local edit sits in the editor -- stale relative to the disk
    // change below, exactly the situation "Editor: Reload" or the
    // first-sync-complete auto-reload can hit. It rewrites the first line,
    // clear of the append below, so the two merge instead of deferring.
    client.editorView.dispatch({
      changes: { from: 0, to: 5, insert: "HELLO" },
    });
    expect(client.editorView.state.sliceDoc()).toBe(
      "HELLO world\nsecond\nthird\n",
    );

    diskText = "hello world\nsecond\nthird\nExternal line\n";
    diskModified = "2026-01-01T00:00:05.000";

    // Same-page reload (loadingDifferentPath stays false: previousPath ===
    // newPath, both "index.md").
    await cm.loadPage({ path: "index.md" }, false);

    // Must not no-op: if lastKnownDiskText was clobbered to the new disk
    // text before this merge runs, base === disk and the diff -- and thus
    // this assertion -- would be empty regardless of what changed on disk.
    expect(client.editorView.state.sliceDoc()).toContain("External line");
    expect(client.editorView.state.sliceDoc()).toContain("HELLO world");
  });
});

describe("ContentManager.reloadPageContent stale-navigation guard (regression)", () => {
  test("bails out if the current page changed while the read was in flight", async () => {
    let resolveReadPage!: (doc: ReadPageResult) => void;
    const pending = new Promise<ReadPageResult>((resolve) => {
      resolveReadPage = resolve;
    });
    const client = makeClientStub({
      initialDoc: "page A content\n",
      readPage: () => pending,
    });
    client.currentPathValue = "pageA.md";
    const cm = new ContentManager(client as unknown as Client);

    const reloadPromise = cm.reloadPageContent();

    client.currentPathValue = "pageB.md";
    client.editorView.setState(EditorState.create({ doc: "page B content\n" }));

    resolveReadPage({
      text: "page A content\nEXTERNAL EDIT\n",
      meta: pageMeta("2026-01-01T00:00:00.000"),
    });
    await reloadPromise;

    expect(client.editorView.state.sliceDoc()).toBe("page B content\n");
  });

  test("applies normally when the page hasn't changed during the fetch", async () => {
    // initialDoc "" matches ContentManager's default lastKnownDiskText, so
    // the merge is a clean append -- this test only guards against the
    // stale-navigation check above being overzealous, not the merge itself
    // (covered by external_merge.test.ts and the loadPage test above).
    const client = makeClientStub({
      initialDoc: "",
      readPage: async () => ({
        text: "hello\nexternal\n",
        meta: pageMeta("2026-01-01T00:00:00.000"),
      }),
    });
    client.currentPathValue = "index.md";
    const cm = new ContentManager(client as unknown as Client);

    await cm.reloadPageContent();

    expect(client.editorView.state.sliceDoc()).toBe("hello\nexternal\n");
  });
});

describe("ContentManager.applyExternalPatches monotonicity guard (regression)", () => {
  test("drops a stale apply when an older in-flight read resolves after a newer one", async () => {
    let resolveOlder!: (r: ReadPageResult) => void;
    let resolveNewer!: (r: ReadPageResult) => void;
    const olderPromise = new Promise<ReadPageResult>((resolve) => {
      resolveOlder = resolve;
    });
    const newerPromise = new Promise<ReadPageResult>((resolve) => {
      resolveNewer = resolve;
    });
    let call = 0;
    const client = makeClientStub({
      initialDoc: "",
      readPage: () => {
        call++;
        if (call === 1) {
          return Promise.resolve({
            text: "base\n",
            meta: pageMeta("2026-01-01T00:00:00.000"),
          });
        }
        return call === 2 ? olderPromise : newerPromise;
      },
    });
    client.currentPathValue = "index.md";
    const cm = new ContentManager(client as unknown as Client);

    await cm.loadPage({ path: "index.md" }, false);
    expect(client.editorView.state.sliceDoc()).toBe("base\n");

    const olderReload = cm.reloadPageContent();
    const newerReload = cm.reloadPageContent();

    resolveNewer({
      text: "base\nAGENT V2\n",
      meta: pageMeta("2026-01-01T00:00:10.000"),
    });
    await newerReload;
    expect(client.editorView.state.sliceDoc()).toBe("base\nAGENT V2\n");

    resolveOlder({
      text: "base\nAGENT V1\n",
      meta: pageMeta("2026-01-01T00:00:05.000"),
    });
    await olderReload;

    expect(client.editorView.state.sliceDoc()).toBe("base\nAGENT V2\n");
  });
});

describe("ContentManager.reloadPageContent editor:pageReloaded notification", () => {
  test("dispatches editor:pageReloaded after applying a real external patch", async () => {
    let diskText = "hello world\n";
    const client = makeClientStub({
      initialDoc: "",
      readPage: async () => ({
        text: diskText,
        meta: pageMeta("2026-01-01T00:00:00.000"),
      }),
    });
    client.currentPathValue = "index.md";
    const cm = new ContentManager(client as unknown as Client);

    await cm.loadPage({ path: "index.md" }, false);
    client.dispatchedEvents.length = 0;

    diskText = "hello world\nExternal line\n";
    await cm.reloadPageContent();

    const reloaded = client.dispatchedEvents.filter(
      (e) => e.name === "editor:pageReloaded",
    );
    expect(reloaded).toEqual([
      { name: "editor:pageReloaded", args: ["index", "index"] },
    ]);
  });
});

// The base only moves forward when a write's *response* arrives. A read that
// resolves before it sees content newer than the base it gets diffed against,
// and the merge re-inserts the difference into a document that already has it.
describe("ContentManager merge base vs. in-flight writes (regression: text duplicates while typing)", () => {
  // Lets the debounced save() timeout fire and promise chains settle.
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  function typeInto(
    client: ReturnType<typeof makeClientStub>,
    appended: string,
  ) {
    client.editorView.dispatch({
      changes: { from: client.editorView.state.doc.length, insert: appended },
    });
    client.viewState.unsavedChanges = true;
  }

  test("a fetch that returns content from a save still in flight does not duplicate it", async () => {
    let resolveRead!: (r: ReadPageResult) => void;
    let resolveWrite!: (meta: PageMeta) => void;
    let readCall = 0;
    const client = makeClientStub({
      initialDoc: "",
      readPage: () => {
        readCall++;
        if (readCall === 1) {
          return Promise.resolve({
            text: "one\n",
            meta: pageMeta("2026-01-01T00:00:00.000"),
          });
        }
        return new Promise<ReadPageResult>((resolve) => {
          resolveRead = resolve;
        });
      },
      writePage: () =>
        new Promise<PageMeta>((resolve) => {
          resolveWrite = resolve;
        }),
    });
    client.currentPathValue = "index.md";
    const cm = new ContentManager(client as unknown as Client);

    await cm.loadPage({ path: "index.md" }, false);
    typeInto(client, "two");

    // A foreign change is reported, so a fetch starts. No write in flight yet.
    const reload = cm.reloadPageContent();

    // Only now does the autosave fire, and the user keeps typing after it.
    void cm.save(true);
    await flush();
    typeInto(client, "three");

    // The fetch returns what that save is putting on disk...
    resolveRead({
      text: "one\ntwo",
      meta: pageMeta("2026-01-01T00:00:05.000"),
    });
    await flush();
    // ...and only then does the write's response carry the base forward.
    resolveWrite(pageMeta("2026-01-01T00:00:05.000"));
    await reload;

    expect(client.editorView.state.sliceDoc()).toBe("one\ntwothree");
  });

  test("two saves acknowledged out of order leave the base on the newer one", async () => {
    // save() does not wait for the previous write, and nothing orders the two
    // responses.
    const resolvers: ((meta: PageMeta) => void)[] = [];
    let diskText = "one\n";
    let diskModified = "2026-01-01T00:00:00.000";
    const client = makeClientStub({
      initialDoc: "",
      readPage: async () => ({ text: diskText, meta: pageMeta(diskModified) }),
      writePage: () =>
        new Promise<PageMeta>((resolve) => {
          resolvers.push(resolve);
        }),
    });
    client.currentPathValue = "index.md";
    const cm = new ContentManager(client as unknown as Client);

    await cm.loadPage({ path: "index.md" }, false);

    typeInto(client, "two");
    void cm.save(true);
    await flush();
    typeInto(client, "three");
    void cm.save(true);
    await flush();
    expect(resolvers).toHaveLength(2);

    // The later write is acknowledged first; the earlier one lands after.
    resolvers[1](pageMeta("2026-01-01T00:00:09.000"));
    await flush();
    resolvers[0](pageMeta("2026-01-01T00:00:05.000"));
    await flush();

    // Keeps the document ahead of disk, so the merge below is a real one
    // rather than a same-text no-op.
    typeInto(client, "four");

    // With the base dragged back to the earlier write, this re-inserts "three".
    diskText = "one\ntwothree";
    diskModified = "2026-01-01T00:00:09.000";
    await cm.reloadPageContent();

    expect(client.editorView.state.sliceDoc()).toBe("one\ntwothreefour");
  });
});

describe("ContentManager conflict-marker documents (regression)", () => {
  const markerDoc = [
    "Line1",
    "<<<<<<< SB sha256:aaaaaaaa",
    "Line2 changed by Remote",
    "||||||| SB BASE sha256:bbbbbbbb",
    "Line2 original",
    "=======",
    "Line2 changed by Tab1",
    ">>>>>>> SB sha256:cccccccc",
    "Line3",
    "",
  ].join("\n");

  test("a marker document lands verbatim on an editor holding its own side of the conflict", async () => {
    let diskText = "Line1\nLine2 original\nLine3\n";
    let diskModified = "2026-01-01T00:00:00.000";
    const client = makeClientStub({
      initialDoc: "",
      readPage: async () => ({ text: diskText, meta: pageMeta(diskModified) }),
    });
    client.currentPathValue = "index.md";
    const cm = new ContentManager(client as unknown as Client);

    await cm.loadPage({ path: "index.md" }, false);

    client.editorView.dispatch({
      changes: {
        from: "Line1\nLine2 ".length,
        to: "Line1\nLine2 original".length,
        insert: "changed by Tab1",
      },
    });
    expect(client.editorView.state.sliceDoc()).toBe(
      "Line1\nLine2 changed by Tab1\nLine3\n",
    );

    diskText = markerDoc;
    diskModified = "2026-01-01T00:00:05.000";
    await cm.reloadPageContent("sync");

    expect(client.editorView.state.sliceDoc()).toBe(markerDoc);
  });
});

// The autosave clobber: an external update that couldn't be merged was
// withheld, leaving the buffer a *sibling* of what storage holds rather than
// a descendant. Writing it plainly makes the sync engine push it as a clean
// fast-forward, and the withheld revision is gone with no conflict raised.
describe("ContentManager save after a withheld external update", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const BASE = "Line1\nLine2 original\nLine3\n";
  const REMOTE = "Line1\nLine2 changed by Remote\nLine3\n";
  const LOCAL = "Line1\nLine2 changed by Tab1\nLine3\n";

  function rewriteLine2(
    client: ReturnType<typeof makeClientStub>,
    text: string,
  ) {
    client.editorView.dispatch({
      changes: {
        from: "Line1\n".length,
        to: client.editorView.state.doc.line(2).to,
        insert: text,
      },
    });
    client.viewState.unsavedChanges = true;
  }

  async function setUpCollision() {
    let diskText = BASE;
    let diskModified = "2026-01-01T00:00:00.000";
    const written: string[] = [];
    const client = makeClientStub({
      initialDoc: "",
      readPage: async () => ({ text: diskText, meta: pageMeta(diskModified) }),
      writePage: async (_name, text) => {
        written.push(text);
        diskText = text;
        diskModified = "2026-01-01T00:00:10.000";
        return pageMeta(diskModified);
      },
    });
    client.currentPathValue = "index.md";
    const cm = new ContentManager(client as unknown as Client);
    await cm.loadPage({ path: "index.md" }, false);

    rewriteLine2(client, "Line2 changed by Tab1");
    expect(client.editorView.state.sliceDoc()).toBe(LOCAL);

    const setDisk = (text: string, modified: string) => {
      diskText = text;
      diskModified = modified;
    };
    setDisk(REMOTE, "2026-01-01T00:00:05.000");
    await cm.reloadPageContent();
    // Withheld, exactly as external_merge decided: the buffer keeps its own
    // line rather than being spliced with the remote's.
    expect(client.editorView.state.sliceDoc()).toBe(LOCAL);

    return { client, cm, written, setDisk };
  }

  test("declares the base the buffer descends from before writing over the pulled revision", async () => {
    const { client, cm, written } = await setUpCollision();

    await cm.save(true);
    await flush();

    // Not the pulled revision, and not the buffer either: the last revision
    // both sides shared, which is what makes the write reconcilable.
    expect(client.declaredBases).toEqual([
      { path: "index.md", baseText: BASE },
    ]);
    expect(written).toEqual([LOCAL]);
  });

  test("declares nothing for an ordinary save with no update outstanding", async () => {
    let diskText = "hello\n";
    const written: string[] = [];
    const client = makeClientStub({
      initialDoc: "",
      readPage: async () => ({
        text: diskText,
        meta: pageMeta("2026-01-01T00:00:00.000"),
      }),
      writePage: async (_name, text) => {
        written.push(text);
        diskText = text;
        return pageMeta("2026-01-01T00:00:10.000");
      },
    });
    client.currentPathValue = "index.md";
    const cm = new ContentManager(client as unknown as Client);
    await cm.loadPage({ path: "index.md" }, false);

    client.editorView.dispatch({
      changes: { from: client.editorView.state.doc.length, insert: "more" },
    });
    client.viewState.unsavedChanges = true;
    await cm.save(true);
    await flush();

    expect(client.declaredBases).toEqual([]);
    expect(written).toEqual(["hello\nmore"]);
  });

  test("applies the withheld update instead once the collision is gone", async () => {
    const { client, cm, written } = await setUpCollision();

    // The user backs their edit out before the autosave fires, so the two
    // sides no longer contest the line.
    rewriteLine2(client, "Line2 original");
    expect(client.editorView.state.sliceDoc()).toBe(BASE);

    await cm.save(true);
    await flush();

    // Retried at save time and merged in, so no round trip through the
    // server is needed and the editor is already current.
    expect(client.editorView.state.sliceDoc()).toBe(REMOTE);
    expect(client.declaredBases).toEqual([]);
    expect(written).toEqual([REMOTE]);
  });

  test("keeps merging a later external change against the base the buffer knows", async () => {
    const { client, cm, setDisk } = await setUpCollision();

    // A genuine second revision: the remote's contested rewrite plus an
    // appended line. The base must still be the one the buffer descends from
    // -- diffing against the withheld revision instead would treat the
    // remote's rewritten line as common ground the buffer never had, and the
    // collision would go unnoticed.
    setDisk(`${REMOTE}Line4 remote\n`, "2026-01-01T00:00:07.000");
    await cm.reloadPageContent();
    expect(client.editorView.state.sliceDoc()).toBe(LOCAL);

    await cm.save(true);
    await flush();
    expect(client.declaredBases).toEqual([
      { path: "index.md", baseText: BASE },
    ]);
  });

  // clearTimeout can't cancel a save callback that already suspended on the
  // declare, and leaveCurrentPage's own save(true) reschedules rather than
  // waiting for it -- so the stale callback resumes after the new page has
  // been loaded.
  test("drops the write when the page changes while the declare is in flight", async () => {
    const { client, cm, written } = await setUpCollision();

    let releaseDeclare!: () => void;
    client.blockDeclareOn = new Promise<void>((resolve) => {
      releaseDeclare = resolve;
    });

    const saving = cm.save(true);
    await flush();
    expect(client.declaredBases).toHaveLength(1);

    client.currentPathValue = "other.md";
    client.editorView.setState(EditorState.create({ doc: "other page\n" }));

    releaseDeclare();
    await saving;
    await flush();

    expect(written).toEqual([]);
  });
});

describe("ContentManager.save error handling", () => {
  function setUpFailingSave(writeError: unknown) {
    const flashes: { message: string; type?: string }[] = [];
    const client = makeClientStub({
      initialDoc: "hello",
      readPage: async () => ({
        text: "hello",
        meta: pageMeta("2026-01-01T00:00:00.000"),
      }),
      writePage: async () => {
        throw writeError;
      },
      flashNotification: (message, type) => flashes.push({ message, type }),
    });
    client.currentPathValue = "index.md";
    client.viewState.unsavedChanges = true;
    const cm = new ContentManager(client as unknown as Client);
    return { cm, flashes };
  }

  test("an ordinary write failure flashes the retry message and schedules a 10s retry", async () => {
    const { cm, flashes } = setUpFailingSave(new Error("network blip"));
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

    await expect(cm.save(true)).rejects.toThrow("network blip");

    expect(flashes).toEqual([
      {
        message: "Could not save page, retrying again in 10 seconds",
        type: "error",
      },
    ]);
    expect(setTimeoutSpy.mock.calls.some(([, delay]) => delay === 10000)).toBe(
      true,
    );

    setTimeoutSpy.mockRestore();
    // The catch scheduled a real 10s retry against this ContentManager;
    // clear it so it doesn't fire (and call save() again) after the test ends.
    clearTimeout(cm.saveTimeout);
  });
});

describe("ContentManager.saveOverDiskChanges (system.reboot after an external edit)", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  async function setUp(initial: string, canDefer = true) {
    let diskText = initial;
    let diskModified = "2026-01-01T00:00:00.000";
    const written: string[] = [];
    const client = makeClientStub({
      initialDoc: "",
      readPage: async () => ({ text: diskText, meta: pageMeta(diskModified) }),
      writePage: async (_name, text) => {
        written.push(text);
        diskText = text;
        diskModified = "2026-01-01T00:00:10.000";
        return pageMeta(diskModified);
      },
    });
    client.canDeferExternalUpdate = () => canDefer;
    client.currentPathValue = "index.md";
    const cm = new ContentManager(client as unknown as Client);
    await cm.loadPage({ path: "index.md" }, false);
    const writeExternally = (text: string) => {
      diskText = text;
      diskModified = "2026-01-01T00:00:05.000";
    };
    const edit = (from: number, to: number, insert: string) => {
      client.editorView.dispatch({ changes: { from, to, insert } });
      client.viewState.unsavedChanges = true;
    };
    return {
      client,
      cm,
      written,
      writeExternally,
      edit,
      disk: () => diskText,
    };
  }

  test("an unmodified buffer picks up the external edit and writes nothing", async () => {
    const { client, cm, written, writeExternally, disk } =
      await setUp("Line1\nLine2\n");
    writeExternally("Line1\nLine2 external\n");

    await cm.saveOverDiskChanges();
    await flush();

    expect(written).toEqual([]);
    expect(disk()).toBe("Line1\nLine2 external\n");
    expect(client.editorView.state.sliceDoc()).toBe("Line1\nLine2 external\n");
  });

  test("unsaved local edits are merged with the external edit, not written over it", async () => {
    const { client, cm, written, writeExternally, edit, disk } = await setUp(
      "Line1\nLine2\nLine3\n",
    );
    edit(0, "Line1".length, "Line1 local");
    writeExternally("Line1\nLine2\nLine3 external\n");

    await cm.saveOverDiskChanges();
    await flush();

    const merged = "Line1 local\nLine2\nLine3 external\n";
    expect(client.editorView.state.sliceDoc()).toBe(merged);
    expect(written).toEqual([merged]);
    expect(disk()).toBe(merged);
  });

  test("a colliding local edit is saved against the shared base, as for sync conflicts", async () => {
    const { client, cm, written, writeExternally, edit } =
      await setUp("Line1\nLine2\n");
    edit("Line1\n".length, "Line1\nLine2".length, "Line2 local");
    writeExternally("Line1\nLine2 external\n");

    await cm.saveOverDiskChanges();
    await flush();

    expect(client.declaredBases).toEqual([
      { path: "index.md", baseText: "Line1\nLine2\n" },
    ]);
    expect(written).toEqual(["Line1\nLine2 local\n"]);
  });

  test("a debounced save pending from before cannot write the stale buffer first", async () => {
    const { cm, written, writeExternally, edit } = await setUp(
      "Line1\nLine2\nLine3\n",
    );
    vi.useFakeTimers();
    try {
      edit(0, "Line1".length, "Line1 local");
      void cm.save();
      writeExternally("Line1\nLine2\nLine3 external\n");

      const saved = cm.saveOverDiskChanges();
      // Past the save debounce
      await vi.advanceTimersByTimeAsync(1100);
      await saved;
    } finally {
      vi.useRealTimers();
    }

    expect(written).toEqual(["Line1 local\nLine2\nLine3 external\n"]);
  });

  test("a page that does not exist on disk yet is simply saved", async () => {
    const { client, cm, written, edit } = await setUp("");
    client.space.readPage = async () => {
      throw notFoundError;
    };
    edit(0, 0, "new page");

    await cm.saveOverDiskChanges();
    await flush();

    expect(written).toEqual(["new page"]);
  });
});

describe("ContentManager save without a service worker (regression: concurrent saves overwrote each other)", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const BASE = "Line1\nLine2\nLine3\n";
  const LOCAL = "Line1\nLine2\nLine3 alice\n";
  // What the server's merge makes of LOCAL after Bob saved "Line1 bob"
  const MERGED = "Line1 bob\nLine2\nLine3 alice\n";

  async function setUp(
    reconcilePage: (
      name: string,
      baseText: string,
      text: string,
    ) => Promise<PageReconcileResult | null>,
  ) {
    const written: string[] = [];
    const client = makeClientStub({
      initialDoc: "",
      readPage: async () => ({
        text: BASE,
        meta: pageMeta("2026-01-01T00:00:00.000"),
      }),
      writePage: async (_name, text) => {
        written.push(text);
        return pageMeta("2026-01-01T00:00:10.000");
      },
      reconcilePage,
    });
    client.canDeferExternalUpdate = () => false;
    client.currentPathValue = "index.md";
    const cm = new ContentManager(client as unknown as Client);
    await cm.loadPage({ path: "index.md" }, false);
    const typeAtEnd = (insert: string, line = 3) => {
      const at = client.editorView.state.doc.line(line).to;
      client.editorView.dispatch({ changes: { from: at, insert } });
      client.viewState.unsavedChanges = true;
    };
    return { client, cm, written, typeAtEnd };
  }

  const merged = (text: string, modified: string): PageReconcileResult => ({
    status: "merged",
    text,
    meta: pageMeta(modified),
  });

  test("merges against the loaded text and brings the other edit into the buffer", async () => {
    const calls: { baseText: string; text: string }[] = [];
    const { client, cm, written, typeAtEnd } = await setUp(
      async (_name, baseText, text) => {
        calls.push({ baseText, text });
        return merged(MERGED, "2026-01-01T00:00:10.000");
      },
    );
    typeAtEnd(" alice");

    await cm.save(true);
    await flush();

    expect(calls).toEqual([{ baseText: BASE, text: LOCAL }]);
    expect(written).toEqual([]);
    expect(client.editorView.state.sliceDoc()).toBe(MERGED);
  });

  test("typing during the merge survives, and the next save builds on the merged buffer", async () => {
    const calls: { baseText: string; text: string }[] = [];
    let release!: () => void;
    const firstHeld = new Promise<void>((r) => (release = r));
    const { client, cm, typeAtEnd } = await setUp(
      async (_name, baseText, text) => {
        calls.push({ baseText, text });
        if (calls.length === 1) {
          await firstHeld;
          return merged(MERGED, "2026-01-01T00:00:10.000");
        }
        return {
          status: "applied",
          text,
          meta: pageMeta("2026-01-01T00:00:20.000"),
        };
      },
    );
    typeAtEnd(" alice");
    const first = cm.save(true);
    await flush();
    typeAtEnd(" again");
    const second = cm.save(true);
    await flush();
    release();
    await first;
    await second;
    await flush();

    const expected = "Line1 bob\nLine2\nLine3 alice again\n";
    expect(client.editorView.state.sliceDoc()).toBe(expected);
    // Bob's line is in the base and in what the second save proposes: it
    // must not read as something this editor deleted.
    expect(calls[1]).toEqual({ baseText: MERGED, text: expected });
  });

  test("falls back to a plain write when the storage can't merge", async () => {
    const { client, cm, written, typeAtEnd } = await setUp(async () => null);
    typeAtEnd(" alice");

    await cm.save(true);
    await flush();

    expect(written).toEqual([LOCAL]);
    expect(client.editorView.state.sliceDoc()).toBe(LOCAL);
  });
});

describe("ContentManager scroll restoration", () => {
  test("re-applies on late widget height growth and yields to user scroll gestures", async () => {
    vi.useFakeTimers();
    const prevMutationObserver = globalThis.MutationObserver;
    const prevRaf = globalThis.requestAnimationFrame;

    const observerState: { cb: MutationCallback | null } = { cb: null };
    class FakeMutationObserver {
      constructor(cb: MutationCallback) {
        observerState.cb = cb;
      }
      observe() {}
      disconnect() {
        observerState.cb = null;
      }
      takeRecords() {
        return [];
      }
    }
    globalThis.MutationObserver =
      FakeMutationObserver as unknown as typeof MutationObserver;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    }) as typeof requestAnimationFrame;

    try {
      const client = makeClientStub({
        initialDoc: "Initial\n",
        readPage: async () => ({
          text: "Home\n",
          meta: pageMeta("2026-01-01T00:00:00.000"),
        }),
      });
      // Clamp scrollTop to the current layout's max scroll, like a browser.
      const scrollDOM = client.editorView.scrollDOM;
      let rawScrollTop = 0;
      let maxScroll = 200;
      Object.defineProperty(scrollDOM, "scrollTop", {
        get: () => rawScrollTop,
        set: (v: number) => {
          rawScrollTop = Math.max(0, Math.min(maxScroll, v));
        },
      });

      const cm = new ContentManager(client as unknown as Client);
      await cm.loadPage({ path: "index.md", scrollTop: 700 }, true);

      // Initially clamped because widgets haven't expanded height yet
      expect(client.editorView.scrollDOM.scrollTop).toBe(200);

      // First late widget mounts at 150ms, well after the first frame
      await vi.advanceTimersByTimeAsync(150);
      maxScroll = 500;
      observerState.cb?.([], {} as MutationObserver);
      expect(client.editorView.scrollDOM.scrollTop).toBe(500);

      // Second late widget mounts at 350ms -> reaches target 700
      await vi.advanceTimersByTimeAsync(200);
      maxScroll = 1200;
      observerState.cb?.([], {} as MutationObserver);
      expect(client.editorView.scrollDOM.scrollTop).toBe(700);

      // A user scroll gesture must cancel restoration so late DOM shifts don't
      // yank the view back
      scrollDOM.dispatchEvent(new Event("wheel"));
      rawScrollTop = 320;
      await vi.advanceTimersByTimeAsync(100);
      maxScroll = 1600;
      observerState.cb?.([], {} as MutationObserver);
      expect(client.editorView.scrollDOM.scrollTop).toBe(320);
    } finally {
      globalThis.MutationObserver = prevMutationObserver;
      globalThis.requestAnimationFrame = prevRaf;
      vi.useRealTimers();
    }
  });
});

describe("ContentManager: the open page removed elsewhere", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  function setup(pages: Record<string, string>) {
    const notices: { message: string; actions?: any[] }[] = [];
    const writes: { name: string; text: string }[] = [];
    const client = makeClientStub({
      initialDoc: "",
      readPage: (async (name: string) => {
        if (!(name in pages)) throw new Error("Not found");
        return { text: pages[name], meta: pageMeta("2026-01-01T00:00:00.000") };
      }) as any,
      writePage: async (name: string, text: string) => {
        writes.push({ name, text });
        pages[name] = text;
        return pageMeta("2026-01-01T00:00:09.000");
      },
    });
    const anyClient = client as any;
    anyClient.ui.flashNotification = (
      message: string,
      _type?: string,
      options?: { actions?: any[] },
    ) => {
      notices.push({ message, actions: options?.actions });
      return notices.length;
    };
    anyClient.ui.dismissNotification = () => {};
    anyClient.canDeferExternalUpdate = () => false;
    const cm = new ContentManager(client as unknown as Client);
    client.contentManager = cm;
    anyClient.navigate = async (ref: { path: string }) => {
      await cm.loadPage({ path: ref.path as any }, false);
    };
    return { client, cm, notices, writes };
  }

  function typeInto(client: ReturnType<typeof makeClientStub>, text: string) {
    client.editorView.dispatch({
      changes: { from: client.editorView.state.doc.length, insert: text },
    });
    client.viewState.unsavedChanges = true;
  }

  test("a deleted page stops saving and offers to restore it", async () => {
    const pages: Record<string, string> = { Notes: "one\n" };
    const { client, cm, notices, writes } = setup(pages);
    client.currentPathValue = "Notes.md";
    await cm.loadPage({ path: "Notes.md" as any }, false);
    delete pages.Notes;

    cm.remoteDeleted("Notes.md", "Bob");
    vi.useFakeTimers();
    const removed = cm.onOpenPageRemoved("Notes.md" as any);
    // No rename announcement follows within the grace period
    await vi.advanceTimersByTimeAsync(3000);
    await removed;
    vi.useRealTimers();
    typeInto(client, "two\n");
    await cm.save(true);
    expect(writes).toEqual([]);
    expect(notices.at(-1)?.message).toContain("Bob deleted this page");

    notices.at(-1)!.actions![0].run();
    await flush();
    expect(writes).toEqual([{ name: "Notes", text: "one\ntwo\n" }]);
  });

  test("a renamed page is followed, merging local edits with the renamer's", async () => {
    const original = "one\n[[Notes]]\n";
    const pages: Record<string, string> = { Notes: original };
    const sourceHash = await hashSHA256(original);
    const { client, cm, notices } = setup(pages);
    client.currentPathValue = "Notes.md";
    await cm.loadPage({ path: "Notes.md" as any }, false);
    typeInto(client, "mine\n");
    // The rename copied the original and rewrote its link to the new name
    delete pages.Notes;
    pages.Renamed = "one\n[[Renamed]]\n";
    // Typing right after "mine"
    client.editorView.dispatch({ selection: { anchor: original.length + 4 } });

    // The deletion arrives first; the announcement follows it
    const removed = cm.onOpenPageRemoved("Notes.md" as any);
    cm.remoteRenamed("Notes.md" as any, {
      to: "Renamed.md",
      sourceHash,
      label: "Bob",
    });
    await removed;
    expect(client.currentPath()).toBe("Renamed.md");
    expect(client.editorView.state.sliceDoc()).toBe("one\n[[Renamed]]\nmine\n");
    // The cursor stays after "mine", shifted by the rewritten link
    expect(client.editorView.state.selection.main.head).toBe(
      "one\n[[Renamed]]\nmine".length,
    );
    expect(notices.at(-1)?.message).toBe("Bob renamed this page to Renamed");
  });

  // Their copy may lack text this editor saw (they renamed before receiving
  // it), so with no shared version to merge against, nothing is dropped.
  test("without a known base, the buffer is carried over whole", async () => {
    const pages: Record<string, string> = { Notes: "one\ntwo\n" };
    const { client, cm } = setup(pages);
    client.currentPathValue = "Notes.md";
    await cm.loadPage({ path: "Notes.md" as any }, false);
    delete pages.Notes;
    pages.Renamed = "one\n";

    const removed = cm.onOpenPageRemoved("Notes.md" as any);
    cm.remoteRenamed("Notes.md" as any, {
      to: "Renamed.md",
      sourceHash: "0".repeat(64),
      label: "Bob",
    });
    await removed;
    expect(client.currentPath()).toBe("Renamed.md");
    expect(client.editorView.state.sliceDoc()).toBe("one\ntwo\n");
  });

  test("an announcement ahead of the deletion is followed at once", async () => {
    const pages: Record<string, string> = { Notes: "one\n" };
    const { client, cm, notices } = setup(pages);
    client.currentPathValue = "Notes.md";
    await cm.loadPage({ path: "Notes.md" as any }, false);
    delete pages.Notes;
    pages.Renamed = "one\n";

    cm.remoteRenamed("Notes.md" as any, { to: "Renamed.md", label: "Bob" });
    await vi.waitFor(() => expect(client.currentPath()).toBe("Renamed.md"));
    expect(notices.at(-1)?.message).toBe("Bob renamed this page to Renamed");
    // The deletion noticed afterwards no longer concerns the open page
    await cm.onOpenPageRemoved("Notes.md" as any);
    expect(client.currentPath()).toBe("Renamed.md");
  });
});

describe("ContentManager autosave during continuous typing", () => {
  afterEach(() => vi.useRealTimers());

  test("saves within a few seconds even when every keystroke postpones it", async () => {
    const writes: string[] = [];
    const client = makeClientStub({
      initialDoc: "",
      readPage: async () => ({
        text: "",
        meta: pageMeta("2026-01-01T00:00:00.000"),
      }),
      writePage: async (_name: string, text: string) => {
        writes.push(text);
        return pageMeta("2026-01-01T00:00:01.000");
      },
    });
    client.currentPathValue = "index.md";
    const cm = new ContentManager(client as unknown as Client);
    await cm.loadPage({ path: "index.md" as any }, false);

    vi.useFakeTimers();
    // A keystroke every 400ms, each rescheduling the 1s autosave
    for (let i = 0; i < 10; i++) {
      client.editorView.dispatch({
        changes: { from: client.editorView.state.doc.length, insert: "x" },
      });
      client.viewState.unsavedChanges = true;
      void cm.save();
      await vi.advanceTimersByTimeAsync(400);
    }
    expect(writes.length).toBeGreaterThan(0);
    expect(writes[0].length).toBeLessThanOrEqual(8);
  });
});

describe("ContentManager retrying a failed save", () => {
  afterEach(() => vi.useRealTimers());

  test("retries at once when asked instead of after the retry delay", async () => {
    const writes: string[] = [];
    let offline = true;
    const client = makeClientStub({
      initialDoc: "",
      readPage: async () => ({
        text: "",
        meta: pageMeta("2026-01-01T00:00:00.000"),
      }),
      writePage: async (_name: string, text: string) => {
        if (offline) throw new Error("Offline");
        writes.push(text);
        return pageMeta("2026-01-01T00:00:01.000");
      },
    });
    client.currentPathValue = "index.md";
    const cm = new ContentManager(client as unknown as Client);
    await cm.loadPage({ path: "index.md" as any }, false);

    vi.useFakeTimers();
    client.editorView.dispatch({
      changes: { from: 0, insert: "typed offline" },
    });
    client.viewState.unsavedChanges = true;
    const failed = cm.save(true).catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    await failed;
    expect(writes).toEqual([]);

    offline = false;
    const retried = cm.retryFailedSave();
    await vi.advanceTimersByTimeAsync(0);
    await retried;
    expect(writes).toEqual(["typed offline"]);
    // Nothing failed since: nothing to retry
    client.viewState.unsavedChanges = true;
    const again = cm.retryFailedSave();
    await vi.advanceTimersByTimeAsync(0);
    await again;
    expect(writes).toEqual(["typed offline"]);
  });
});

describe("ContentManager edits during in-flight save", () => {
  afterEach(() => vi.useRealTimers());

  test("preserves unsavedChanges and saves edit made while previous write is in flight", async () => {
    const writes: string[] = [];
    let releaseFirstWrite: ((meta: PageMeta) => void) | undefined;

    const client = makeClientStub({
      initialDoc: "one",
      readPage: async () => ({
        text: "one",
        meta: pageMeta("2026-01-01T00:00:00.000"),
      }),
      writePage: (_name: string, text: string) => {
        writes.push(text);
        if (writes.length === 1) {
          return new Promise<PageMeta>((resolve) => {
            releaseFirstWrite = resolve;
          });
        }
        return Promise.resolve(pageMeta("2026-01-01T00:00:02.000"));
      },
    });
    client.currentPathValue = "index.md";
    const origDispatch = client.ui.viewDispatch;
    client.ui.viewDispatch = (action) => {
      origDispatch(action);
      if (action.type === "page-saved") {
        client.viewState.unsavedChanges = false;
      }
    };
    const cm = new ContentManager(client as unknown as Client);
    await cm.loadPage({ path: "index.md" as any }, false);

    vi.useFakeTimers();

    // First edit triggers autosave
    client.editorView.dispatch({
      changes: { from: client.editorView.state.doc.length, insert: "\ntwo" },
    });
    client.viewState.unsavedChanges = true;
    const firstSave = cm.save();
    await vi.advanceTimersByTimeAsync(1000);
    expect(writes).toEqual(["one\ntwo"]);

    // Second edit arrives while the first write is still in flight
    client.editorView.dispatch({
      changes: { from: client.editorView.state.doc.length, insert: "three" },
    });
    client.viewState.unsavedChanges = true;
    const secondSave = cm.save();

    // First write completes: must NOT clear unsavedChanges because editor already changed
    releaseFirstWrite!(pageMeta("2026-01-01T00:00:01.000"));
    await firstSave;
    expect(client.viewState.unsavedChanges).toBe(true);
    expect(
      client.viewDispatched.filter((a) => a.type === "page-saved"),
    ).toHaveLength(0);

    // Scheduled second save runs and writes the newer text, then clears unsavedChanges
    await vi.advanceTimersByTimeAsync(1000);
    await secondSave;
    expect(writes).toEqual(["one\ntwo", "one\ntwothree"]);
    expect(client.viewState.unsavedChanges).toBe(false);
    expect(
      client.viewDispatched.filter((a) => a.type === "page-saved"),
    ).toHaveLength(1);
  });
});
