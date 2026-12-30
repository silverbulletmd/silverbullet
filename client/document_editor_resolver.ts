import type {
  DocumentCapability,
  DocumentCapabilityDescriptor,
  DocumentEditorCallback,
  LuaDocumentEditorEmbedFn,
  LuaDocumentEditorOpenFn,
} from "@silverbulletmd/silverbullet/type/client";
import type { DocumentMeta } from "@silverbulletmd/silverbullet/type/index";
import { languageNameForExtension } from "./languages.ts";
import { isILuaFunction, LuaTable } from "./space_lua/runtime.ts";
import { isInlineSafeContentType } from "./lib/inline_safe.ts";
import {
  type MediaCapabilities,
  type MediaKind,
  mediaKindFor,
} from "./media.ts";

export const TEXT_DOCUMENT_LIMIT = 5 * 1024 * 1024;

export type DocumentMediaType = MediaKind;
export type { MediaCapabilities } from "./media.ts";

export type PlugDocumentEditors = ReadonlyMap<
  string,
  { extensions: readonly string[]; callback: DocumentEditorCallback }
>;

export type LuaDocumentEditorEntry = {
  extensions: readonly string[];
  open: LuaDocumentEditorOpenFn;
  embed?: LuaDocumentEditorEmbedFn;
};

export type LuaDocumentEditors = ReadonlyMap<string, LuaDocumentEditorEntry>;

export type DocumentEditorResolution =
  | {
      kind: "lua";
      name: string;
      extension: string;
      open: LuaDocumentEditorOpenFn;
      needsBytes: true;
    }
  | {
      kind: "plug";
      name: string;
      extension: string;
      callback: DocumentEditorCallback;
      needsBytes: true;
    }
  | {
      kind: "text";
      extension: string;
      languageName: string | null;
      requiresUtf8Probe: boolean;
      needsBytes: true;
    }
  | {
      kind: "media";
      extension: string;
      mediaType: DocumentMediaType;
      contentType: string;
      needsBytes: false;
    }
  | {
      kind: "external";
      extension: string;
      reason: "too-large" | "unsupported-media" | "binary";
      needsBytes: false;
    };

const textualContentTypes = new Set([
  "application/json",
  "application/javascript",
  "application/ecmascript",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/sql",
]);

const binaryContentTypes = new Set([
  "application/zip",
  "application/gzip",
  "application/x-gzip",
  "application/x-tar",
  "application/x-7z-compressed",
  "application/vnd.rar",
  "application/x-rar-compressed",
  "application/wasm",
  "application/x-executable",
  "application/x-sharedlib",
]);

export function isLuaOrJsCallable(value: unknown): boolean {
  return (
    typeof value === "function" ||
    isILuaFunction(value) ||
    (value instanceof LuaTable && Boolean(value.metatable?.rawGet("__call")))
  );
}

export function collectLuaDocumentEditors(
  raw: Record<string, unknown> | undefined,
): LuaDocumentEditors {
  const editors = new Map<string, LuaDocumentEditorEntry>();
  if (!raw || typeof raw !== "object") {
    return editors;
  }
  for (const [name, entry] of Object.entries(raw)) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const record = entry as Record<string, unknown>;
    if (!Array.isArray(record.extensions) || !isLuaOrJsCallable(record.open)) {
      continue;
    }
    const extensions = record.extensions.filter(
      (ext: unknown): ext is string =>
        typeof ext === "string" && ext.length > 0,
    );
    if (extensions.length === 0) {
      continue;
    }
    editors.set(name, {
      extensions,
      open: record.open as LuaDocumentEditorOpenFn,
      embed: isLuaOrJsCallable(record.embed)
        ? (record.embed as LuaDocumentEditorEmbedFn)
        : undefined,
    });
  }
  return editors;
}

export function getLuaDocumentEditors(
  config: { get<T>(key: string, defaultValue: T): T } | undefined,
): LuaDocumentEditors {
  return collectLuaDocumentEditors(
    config?.get<Record<string, unknown>>("documentEditors", {}),
  );
}

export type LuaDocumentEmbedMatch = {
  name: string;
  extension: string;
  path: string;
  embed: LuaDocumentEditorEmbedFn;
};

export function findLuaDocumentEmbed(
  url: string,
  luaEditors: LuaDocumentEditors,
): LuaDocumentEmbedMatch | undefined {
  const path = url.split(/[#$@]/, 1)[0].replace(/^\/+/, "");
  const slashIdx = path.lastIndexOf("/");
  const fileName = slashIdx >= 0 ? path.slice(slashIdx + 1) : path;
  const dotIdx = fileName.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === fileName.length - 1) {
    return undefined;
  }
  const extension = fileName.slice(dotIdx + 1).toLowerCase();
  for (const [name, editor] of luaEditors) {
    if (
      editor.embed &&
      editor.extensions.some(
        (candidate) => candidate.toLowerCase() === extension,
      )
    ) {
      return { name, extension, path, embed: editor.embed };
    }
  }
  return undefined;
}

export function resolveDocumentEditor(
  meta: Pick<DocumentMeta, "extension" | "contentType" | "size">,
  plugEditors: PlugDocumentEditors,
  mediaCapabilities: MediaCapabilities,
  luaEditors?: LuaDocumentEditors,
): DocumentEditorResolution {
  const extension = meta.extension.toLowerCase();
  const contentType = meta.contentType.trim().toLowerCase();
  const mimeType = contentType.split(";")[0].trim();
  if (luaEditors) {
    for (const [name, editor] of luaEditors) {
      if (
        editor.extensions.some(
          (candidate) => candidate.toLowerCase() === extension,
        )
      ) {
        return {
          kind: "lua",
          name,
          extension,
          open: editor.open,
          needsBytes: true,
        };
      }
    }
  }
  for (const [name, editor] of plugEditors) {
    if (
      editor.extensions.some(
        (candidate) => candidate.toLowerCase() === extension,
      )
    ) {
      return {
        kind: "plug",
        name,
        extension,
        callback: editor.callback,
        needsBytes: true,
      };
    }
  }

  // Remote spaces may still label TypeScript .ts files as MPEG transport streams.
  if (isInlineSafeContentType(mimeType) && extension !== "ts") {
    const mediaType = mediaKindFor(contentType, mediaCapabilities);
    return mediaType
      ? { kind: "media", extension, mediaType, contentType, needsBytes: false }
      : {
          kind: "external",
          extension,
          reason: "unsupported-media",
          needsBytes: false,
        };
  }

  if (meta.size > TEXT_DOCUMENT_LIMIT) {
    return {
      kind: "external",
      extension,
      reason: "too-large",
      needsBytes: false,
    };
  }

  const languageName = languageNameForExtension(extension);
  const textual =
    mimeType.startsWith("text/") ||
    textualContentTypes.has(mimeType) ||
    mimeType.endsWith("+json") ||
    mimeType.endsWith("+xml");
  if (languageName || textual) {
    return {
      kind: "text",
      extension,
      languageName,
      requiresUtf8Probe: false,
      needsBytes: true,
    };
  }
  if (binaryContentTypes.has(mimeType)) {
    return { kind: "external", extension, reason: "binary", needsBytes: false };
  }
  return {
    kind: "text",
    extension,
    languageName: null,
    requiresUtf8Probe: true,
    needsBytes: true,
  };
}

export function resolveDocumentCapability(
  document: DocumentCapabilityDescriptor,
  plugEditors: PlugDocumentEditors,
  mediaCapabilities: MediaCapabilities,
  luaEditors?: LuaDocumentEditors,
): DocumentCapability {
  const resolution = resolveDocumentEditor(
    document,
    plugEditors,
    mediaCapabilities,
    luaEditors,
  );
  switch (resolution.kind) {
    case "lua":
      return { kind: "lua", editor: resolution.name };
    case "plug":
      return { kind: "plug", editor: resolution.name };
    case "text":
      return {
        kind: "text",
        reason: resolution.requiresUtf8Probe ? "probe-required" : undefined,
      };
    case "media":
      return { kind: "media" };
    case "external":
      return { kind: "external", reason: resolution.reason };
  }
}
