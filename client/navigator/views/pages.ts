import {
  isMarkdownPath,
  isValidName,
  type Path,
  parseToRef,
} from "@silverbulletmd/silverbullet/lib/ref";
import { isLibraryPage } from "@silverbulletmd/silverbullet/lib/library_pages";
import {
  editor,
  index,
  space,
  system,
} from "@silverbulletmd/silverbullet/syscalls";
import type { DocumentCapability } from "@silverbulletmd/silverbullet/type/client";
import type {
  DocumentMeta,
  ObjectValue,
} from "@silverbulletmd/silverbullet/type/index";
import { resolveAlias } from "@silverbulletmd/silverbullet/lib/resolve_path";
import { loadAliasIndex } from "../../../plugs/index/alias_index.ts";
import { parsePageMetaLastModified } from "../../lib/page_meta.ts";
import { expandRefreshTriggers } from "../refresh_triggers.ts";
import type { Decoration } from "../types.ts";
import { type BuiltinView, baseMeta } from "./types.ts";

/** A page or document from the index (or its pre-index file-listing
 * fallback), or a synthesized aspiring-page row (see `aspiringRows`) -- both
 * carry `ref`/`tag`, and freely carry whatever else a page/document
 * decoration adds. */
type PageObj = ObjectValue<Record<string, any>>;

/** Whether a row lives under `Library/`: a Library page, or a file that comes
 * with one (a font library's font files, say). Location alone decides. Also
 * used by `space_tree.ts`, whose synthesized folders have only a `name`. */
export function inLibrary(obj: { name?: string }): boolean {
  return obj.name !== undefined && isLibraryPage(obj.name);
}

/** Also used by `space_tree.ts`: a page hidden from navigation is hidden
 * there too. Loosely typed for the same reason `inLibrary` is --
 * `space_tree.ts` calls it with a synthesized tree folder as well. */
export function isHiddenPage(obj: Record<string, any>): boolean {
  return obj.pageDecoration?.hide === true;
}

/** Dims a hidden row where it does show: in All, the one segment that keeps
 * hidden rows. Shared with `space_tree.ts`. */
export const HIDDEN_ROW_CLASS = "sb-nav-hidden";

/** Names of the pages a Space Lua page decoration hides
 * (`pageDecoration.hide`), which only the client knows. Empty until the page
 * list is `loaded` from the index, so results then pass unfiltered. */
export function hiddenPageNames(
  loaded: boolean,
  pages: Record<string, any>[],
): Set<string> {
  if (!loaded) return new Set();
  return new Set(pages.filter(isHiddenPage).map((p) => p.name));
}

/** What the segment predicates read of a row; the picker's index rows carry
 * no typed `name`, so it is not required here. */
type PageClassFields = {
  name?: string;
  tag?: string;
  tags?: string[];
  pageDecoration?: { hide?: boolean };
};

export type PageInfo = PageClassFields & { name: string };

/** The picker's segments other than All, which takes every row. Location
 * decides first: anything under `Library/` is Library, whatever its kind.
 * Server search classifies pages by the same tags but can't see page
 * decorations, so the client drops hidden pages from its results. */
export const pageScopes = {
  pages: (p: PageClassFields) =>
    p.tag === "page" && !inLibrary(p) && !isHiddenPage(p),
  documents: (p: PageClassFields) =>
    p.tag === "document" && !inLibrary(p) && !isHiddenPage(p),
  library: (p: PageClassFields) => inLibrary(p) && !isHiddenPage(p),
} satisfies Record<string, (p: PageInfo) => boolean>;

let documentCapabilities = new Map<string, DocumentCapability>();

function canViewDocument(name: string): boolean {
  const capability = documentCapabilities.get(name);
  return capability !== undefined && capability.kind !== "external";
}

/**
 * Pages and documents from the index when there is one and from the space's
 * file listing when there isn't.
 *
 * The fallback is deliberately the same trade the client's own page-list
 * cache makes (`Client.updatePageListCache`): raw file metadata, no tags, no
 * page decorations, no aspiring pages -- but a picker that lists the space
 * rather than an empty one. `refreshOn` picks up the real thing as indexing
 * delivers it, and `refreshOnOpen` guarantees it by the next open.
 *
 * Also `space_tree.ts`'s own source: it wants the identical set, just sorted
 * differently.
 */
export async function spaceContents(): Promise<PageObj[]> {
  if (await index.isAvailable()) {
    const [pages, documents] = await Promise.all([
      index.queryLuaObjects("page", {} as any),
      index.queryLuaObjects<DocumentMeta>("document", {} as any),
    ]);
    return [
      ...pages,
      ...documents.filter((document) => !document.name.startsWith("_")),
    ] as PageObj[];
  }
  const [pages, documents] = await Promise.all([
    space.listPages(),
    space.listDocuments(),
  ]);
  return [
    ...pages.map((page) => ({ ...page, tag: "page", tags: [] })),
    ...documents.map((document) => ({ ...document, tag: "document" })),
  ];
}

/** Linked-to pages that don't exist yet, one row per target rather than per link. */
async function aspiringRows(): Promise<PageObj[]> {
  if (!(await index.isAvailable())) return [];
  const [names, aliases] = await Promise.all([
    index.queryLuaObjects<string>("aspiring-page", {
      select: { type: "Variable", name: "name", ctx: {} } as any,
      distinct: true,
    } as any),
    loadAliasIndex(),
  ]);
  // A name that resolves through an alias already opens a page, so it is not
  // offered for creation (the index may not have cleared it yet).
  const unresolved = names.filter((name) => {
    const path = parseToRef(name)?.path;
    return !path || !resolveAlias(path, "" as Path, aliases).exists;
  });
  // Aspiring pages use the reference they would be created under.
  return unresolved.map((name) => ({
    name,
    ref: name,
    tag: "page",
    isAspiring: true,
  }));
}

function lastActivityOf(obj: PageObj, opened: Record<string, number>): number {
  const modified =
    typeof obj.lastModified === "string"
      ? parsePageMetaLastModified(obj.lastModified)
      : undefined;
  return Math.max(opened[obj.name] ?? 0, modified ?? 0);
}

async function pagePickerSource(): Promise<PageObj[]> {
  const [opened, path, mode, contents, aspiring] = await Promise.all([
    editor.getLastOpenedMap(),
    editor.getCurrentPath(),
    system.getMode(),
    spaceContents(),
    aspiringRows(),
  ]);
  const documents = contents.filter((obj) => obj.tag === "document");
  const capabilities = await editor.getDocumentCapabilities(
    documents.map(({ name, extension, contentType, size }) => ({
      name,
      extension,
      contentType,
      size,
    })),
  );
  documentCapabilities = new Map(
    documents.map((document, index) => [
      document.name,
      capabilities[index] ?? { kind: "external", reason: "unavailable" },
    ]),
  );
  const readOnly =
    mode === "ro" || (await editor.getUiOption("forcedROMode")) === true;

  const active: PageObj[] = [];
  const current: PageObj[] = [];
  const unopenable: PageObj[] = [];
  for (const obj of contents) {
    const isDocument = obj.tag === "document";
    if (isDocument && !canViewDocument(obj.name)) {
      // Nothing on this client can render it. Still listed, so it can be
      // renamed or deleted -- but not in read-only mode, where there is
      // nothing left to do with it at all.
      if (!readOnly) unopenable.push(obj);
    } else if (path === (isDocument ? obj.name : `${obj.name}.md`)) {
      // The page you are looking at is the one you are least likely to want.
      current.push(obj);
    } else {
      active.push(obj);
    }
  }
  const activityByRow = new Map(
    active.map((obj) => [obj, lastActivityOf(obj, opened)]),
  );
  active.sort(
    (a, b) => (activityByRow.get(b) ?? 0) - (activityByRow.get(a) ?? 0),
  );
  return [...active, ...current, ...aspiring, ...unopenable];
}

function hashtagChips(obj: PageObj): Decoration[] {
  const tags: unknown = obj.tags;
  if (!Array.isArray(tags)) return [];
  return tags
    .filter((tag): tag is string => typeof tag === "string")
    .map((tag) => ({
      text: `#${tag}`,
      position: "right" as const,
      cssClass: "sb-hashtag",
    }));
}

function pickerDescription(obj: PageObj): string | undefined {
  const parts: string[] = [];
  const aliases: string[] = [];
  if (obj.displayName) aliases.push(obj.displayName);
  if (Array.isArray(obj.aliases)) aliases.push(...obj.aliases);
  if (aliases.length > 0) parts.push(`(a.k.a. ${aliases.join(", ")})`);
  if (obj.description) parts.push(String(obj.description).slice(0, 200));
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function spaceIcon(obj: PageObj): string {
  if (obj.isAspiring) return "file-plus";
  const decorated = obj.pageDecoration?.icon;
  if (typeof decorated === "string" && decorated !== "") return decorated;
  if (obj.tag === "document") {
    return String(obj.contentType ?? "").startsWith("image/")
      ? "image"
      : "file";
  }
  return "file-text";
}

export const pagePicker: BuiltinView<PageObj> = {
  meta: baseMeta({
    title: "Pages",
    label: "Open",
    helpText: "Press Shift-Enter to create a new page with this exact name.",
    supportedDocks: ["modal", "lhs", "rhs", "bhs"],
    hasCreate: true,
    createIcon: "file-text",
    refreshOn: expandRefreshTriggers(["index"]),
    refreshOnOpen: true,
    pathCompletion: true,
    hashtagFilter: true,
    prefixViews: { $: "std.anchors", "#": "std.tags" },
    // Ranked against the raw name, not the drawn one: a page decorated with
    // an emoji prefix shouldn't have to be found by typing the emoji.
    filterFields: {
      name: { weight: 1.0, segments: true },
      description: 0.5,
    },
  }),
  segments: [
    {
      label: "Pages",
      icon: "file-text",
      placeholder: "Page",
      default: true,
      where: pageScopes.pages,
    },
    {
      label: "Documents",
      icon: "file",
      placeholder: "Document",
      helpText:
        "Press Shift-Enter to create a new document with this exact name.",
      where: pageScopes.documents,
    },
    {
      label: "Library",
      icon: "wrench",
      placeholder: "Library page",
      helpText:
        "Press Shift-Enter to create a new Library page with this exact name.",
      prefix: "^",
      where: pageScopes.library,
    },
    // The one segment that keeps hidden pages.
    { label: "All", icon: "layers", placeholder: "Page or document" },
  ],
  row: {
    primary: (obj) =>
      obj.pageDecoration?.prefix
        ? `${obj.pageDecoration.prefix}${obj.name}`
        : obj.name,
    description: pickerDescription,
    decorations: (obj) => {
      if (obj.isAspiring) {
        return [
          { text: "Create", position: "right", cssClass: "sb-nav-chip-hint" },
        ];
      }
      const chips = hashtagChips(obj);
      if (obj.tag === "document" && obj.extension) {
        chips.push({
          text: String(obj.extension).toUpperCase(),
          position: "right",
          // Grayed out when this client has no editor for it: the row is still
          // selectable, it just isn't an offer.
          cssClass: canViewDocument(obj.name)
            ? undefined
            : "sb-nav-chip-inactive",
        });
      }
      return chips.length > 0 ? chips : undefined;
    },
    cssClass: (obj) => {
      if (obj.isAspiring) return "sb-nav-aspiring";
      const classes = Array.isArray(obj.pageDecoration?.cssClasses)
        ? obj.pageDecoration.cssClasses
            .join(" ")
            .replaceAll(/[^a-zA-Z0-9-_ ]/g, "")
        : "";
      const hidden = isHiddenPage(obj) ? HIDDEN_ROW_CLASS : "";
      return [classes, hidden].filter(Boolean).join(" ") || undefined;
    },
    icon: spaceIcon,
  },
  source: pagePickerSource,
  // `open`, not the default `navigate`: picking a page you were just on puts
  // you back where you left it. A create is a fresh page and has nothing to
  // restore.
  onSelect: (obj) => editor.open(obj.ref ?? obj.name),
  onCreate: async (phrase) => {
    if (isValidName(phrase)) {
      const path = parseToRef(phrase)!.path;
      if (!isMarkdownPath(path) && !(await space.fileExists(path))) {
        await space.writeDocument(path, new Uint8Array());
      }
    }
    await editor.navigate(phrase);
  },
};
