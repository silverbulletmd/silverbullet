import type { DocumentMeta } from "@silverbulletmd/silverbullet/type/index";
import { expect, test } from "vitest";
import {
  collectLuaDocumentEditors,
  findLuaDocumentEmbed,
  type MediaCapabilities,
  resolveDocumentCapability,
  resolveDocumentEditor,
} from "./document_editor_resolver.ts";

const noPlugins = new Map();
const capabilities: MediaCapabilities = { supports: () => true };

function meta(name: string, contentType: string, size = 20): DocumentMeta {
  return {
    name,
    extension: name.split(".").pop()!,
    contentType,
    size,
    created: "",
    lastModified: "",
    perm: "rw",
    ref: name,
    tag: "document",
  };
}

test.each([
  ["sample.rs", "application/octet-stream"],
  ["sample.pdf", "application/pdf"],
])("a matching plug owns %s before built-in handlers", (name, contentType) => {
  const callback = async () => ({ html: "<p>Example</p>" });
  const plugins = new Map([
    ["ExampleEditor", { extensions: ["RS", "PDF"], callback }],
  ]);
  expect(
    resolveDocumentEditor(
      meta(name, contentType, 6_000_000),
      plugins,
      capabilities,
    ),
  ).toEqual(
    expect.objectContaining({
      kind: "plug",
      name: "ExampleEditor",
      callback,
      needsBytes: true,
    }),
  );
});

test.each([
  ["sample.RS", "application/octet-stream", "rs", false],
  ["sample.tex", "application/octet-stream", "tex", false],
  ["notes.xyz", "TEXT/X-EXAMPLE; charset=UTF-8", null, false],
  ["notes.xyz", "application/problem+json", null, false],
  ["notes.xyz", "application/xml", null, false],
  ["sample.svg", "image/svg+xml", null, false],
  ["sample.html", "text/html", "html", false],
  ["notes.xyz", "application/x-unknown", null, true],
  ["notes.bin", "application/octet-stream", null, true],
])(
  "%s (%s) resolves as a text candidate",
  (name, contentType, languageName, requiresUtf8Probe) => {
    expect(
      resolveDocumentEditor(meta(name, contentType), noPlugins, capabilities),
    ).toEqual(
      expect.objectContaining({
        kind: "text",
        languageName,
        requiresUtf8Probe,
        needsBytes: true,
      }),
    );
  },
);

test.each([true, false])(
  "index.ts resolves as TypeScript even when video MIME support is %s",
  (supported) => {
    expect(
      resolveDocumentEditor(
        meta("index.ts", "video/vnd.dlna.mpeg-tts"),
        noPlugins,
        { supports: () => supported },
      ),
    ).toEqual(
      expect.objectContaining({
        kind: "text",
        languageName: "ts",
        needsBytes: true,
      }),
    );
  },
);

test.each(["text/plain", "application/octet-stream"])(
  "the text limit accepts 5 MiB and rejects one byte more (%s)",
  (contentType) => {
    expect(
      resolveDocumentEditor(
        meta("sample.rs", contentType, 5_242_880),
        noPlugins,
        capabilities,
      ).kind,
    ).toBe("text");
    expect(
      resolveDocumentEditor(
        meta("sample.rs", contentType, 5_242_881),
        noPlugins,
        capabilities,
      ),
    ).toEqual(
      expect.objectContaining({ kind: "external", reason: "too-large" }),
    );
  },
);

test.each([
  ["image/png", "image"],
  ["audio/ogg", "audio"],
  ["video/mp4", "video"],
  ["application/pdf", "pdf"],
])("safe supported %s is media without bytes", (contentType, mediaType) => {
  const seen: unknown[] = [];
  expect(
    resolveDocumentEditor(
      meta("sample.bin", contentType, 90_000_000),
      noPlugins,
      {
        supports: (kind, mime) => {
          seen.push([kind, mime]);
          return true;
        },
      },
    ),
  ).toEqual(
    expect.objectContaining({
      kind: "media",
      mediaType,
      contentType,
      needsBytes: false,
    }),
  );
  expect(seen).toEqual([[mediaType, contentType]]);
  expect(
    resolveDocumentEditor(meta("sample.bin", contentType), noPlugins, {
      supports: () => false,
    }),
  ).toEqual(
    expect.objectContaining({ kind: "external", reason: "unsupported-media" }),
  );
});

test("known binary content is external even when small", () => {
  expect(
    resolveDocumentEditor(
      meta("archive.zip", "application/zip"),
      noPlugins,
      capabilities,
    ),
  ).toEqual(expect.objectContaining({ kind: "external", reason: "binary" }));
});

test("active text formats never reach the media capability hook", () => {
  for (const contentType of [
    "image/svg+xml",
    "text/html",
    "application/xhtml+xml",
    "application/xml",
  ]) {
    expect(
      resolveDocumentEditor(meta("sample.xyz", contentType), noPlugins, {
        supports: () => {
          throw new Error("active content reached media");
        },
      }).kind,
    ).toBe("text");
  }
});

test("media capability checks retain codec parameters", () => {
  const seen: string[] = [];
  const resolution = resolveDocumentEditor(
    meta("clip.mp4", 'Video/MP4; codecs="unknown"'),
    noPlugins,
    {
      supports: (_kind, contentType) => {
        seen.push(contentType);
        return contentType === "video/mp4";
      },
    },
  );
  expect(seen).toEqual(['video/mp4; codecs="unknown"']);
  expect(resolution).toEqual(
    expect.objectContaining({ kind: "external", reason: "unsupported-media" }),
  );
});

test("metadata capability results defer the UTF-8 decision for small unknown files", () => {
  expect(
    resolveDocumentCapability(
      meta("notes.unknown", "application/octet-stream"),
      noPlugins,
      capabilities,
    ),
  ).toEqual({ kind: "text", reason: "probe-required" });
});

test("resolveDocumentEditor returns a Lua editor with case-insensitive extension matching", () => {
  const open = () => ({});
  const luaEditors = new Map([
    ["JSONCanvas", { extensions: ["CANVAS"], open }],
  ]);
  expect(
    resolveDocumentEditor(
      meta("board.canvas", "application/octet-stream"),
      noPlugins,
      capabilities,
      luaEditors,
    ),
  ).toEqual({
    kind: "lua",
    name: "JSONCanvas",
    extension: "canvas",
    open,
    needsBytes: true,
  });
  expect(
    resolveDocumentEditor(
      meta("board.CANVAS", "application/octet-stream"),
      noPlugins,
      capabilities,
      luaEditors,
    ),
  ).toEqual({
    kind: "lua",
    name: "JSONCanvas",
    extension: "canvas",
    open,
    needsBytes: true,
  });
});

test("resolveDocumentEditor prefers a Lua editor over plug, text, and media handlers", () => {
  const open = () => ({});
  const luaEditors = new Map([
    ["CustomLua", { extensions: ["canvas", "rs", "png"], open }],
  ]);
  const plugEditors = new Map([
    [
      "PlugCanvas",
      {
        extensions: ["canvas"],
        callback: async () => ({ html: "<p>Plug</p>" }),
      },
    ],
  ]);

  expect(
    resolveDocumentEditor(
      meta("board.canvas", "application/octet-stream"),
      plugEditors,
      capabilities,
      luaEditors,
    ),
  ).toEqual({
    kind: "lua",
    name: "CustomLua",
    extension: "canvas",
    open,
    needsBytes: true,
  });
  expect(
    resolveDocumentEditor(
      meta("main.rs", "text/rust"),
      noPlugins,
      capabilities,
      luaEditors,
    ).kind,
  ).toBe("lua");
  expect(
    resolveDocumentEditor(
      meta("diagram.png", "image/png", 20_000_000),
      noPlugins,
      capabilities,
      luaEditors,
    ).kind,
  ).toBe("lua");
});

test("collectLuaDocumentEditors extracts JS and ILuaFunction entries and ignores invalid ones", () => {
  const jsOpen = () => ({});
  const luaOpen = { call: () => ({}) };

  expect(collectLuaDocumentEditors(undefined).size).toBe(0);

  const collected = collectLuaDocumentEditors({
    JSONCanvas: { extensions: ["canvas"], open: jsOpen },
    LuaDiagram: { extensions: ["diag", "dg"], open: luaOpen },
    MissingOpen: { extensions: ["foo"] },
    MissingExtensions: { open: jsOpen },
    EmptyExtensions: { extensions: [], open: jsOpen },
    UnsetEntry: undefined,
    NullEntry: null,
    BadOpen: { extensions: ["bar"], open: "not-a-function" },
  });

  expect(Array.from(collected.keys())).toEqual(["JSONCanvas", "LuaDiagram"]);
  expect(collected.get("JSONCanvas")).toEqual({
    extensions: ["canvas"],
    open: jsOpen,
  });
  expect(collected.get("LuaDiagram")).toEqual({
    extensions: ["diag", "dg"],
    open: luaOpen,
  });
});

test("resolveDocumentCapability returns lua capability with editor name", () => {
  const open = () => ({});
  const luaEditors = new Map([
    ["JSONCanvas", { extensions: ["canvas"], open }],
  ]);
  expect(
    resolveDocumentCapability(
      meta("board.canvas", "application/octet-stream"),
      noPlugins,
      capabilities,
      luaEditors,
    ),
  ).toEqual({ kind: "lua", editor: "JSONCanvas" });
});

test("findLuaDocumentEmbed resolves matching extension with embed callback", () => {
  const open = () => ({});
  const embed = () => ({ markdown: "embedded" });
  const editors = collectLuaDocumentEditors({
    JSONCanvas: { extensions: ["canvas"], open, embed },
    NoEmbed: { extensions: ["foo"], open },
  });

  expect(findLuaDocumentEmbed("Boards/Roadmap.canvas#n1", editors)).toEqual({
    name: "JSONCanvas",
    extension: "canvas",
    path: "Boards/Roadmap.canvas",
    embed,
  });
  expect(findLuaDocumentEmbed("/Roadmap.CANVAS", editors)).toEqual({
    name: "JSONCanvas",
    extension: "canvas",
    path: "Roadmap.CANVAS",
    embed,
  });
  expect(findLuaDocumentEmbed("notes.foo", editors)).toBeUndefined();
  expect(findLuaDocumentEmbed("PlainPage", editors)).toBeUndefined();
});
