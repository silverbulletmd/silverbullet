import { FONT_VARIABLES } from "@silverbulletmd/silverbullet/lib/fonts";
import {
  findFrontmatter,
  findToolBlocks,
  hasLazyMarker,
  isLibraryPage,
} from "@silverbulletmd/silverbullet/lib/library_pages";
import {
  getNameFromPath,
  type Path,
  parseToRef,
} from "@silverbulletmd/silverbullet/lib/ref";
import {
  lookupIndex,
  resolvePath,
} from "@silverbulletmd/silverbullet/lib/resolve_path";
import {
  isMetaTag,
  normalizeTagList,
} from "@silverbulletmd/silverbullet/lib/tags";
import { THEME_TAG } from "@silverbulletmd/silverbullet/lib/themes";
import {
  findNodeOfType,
  renderToText,
  traverseTree,
  traverseTreeAsync,
} from "@silverbulletmd/silverbullet/lib/tree";
import {
  config,
  index,
  lua,
  space,
} from "@silverbulletmd/silverbullet/syscalls";
import type {
  LintDiagnostic,
  LintEvent,
} from "@silverbulletmd/silverbullet/type/client";
import YAML from "js-yaml";
import {
  isInvalidAliasesValue,
  normalizeAliases,
} from "../../plug-api/lib/aliases.ts";
import {
  unwrap,
  type YamlSourceEntry,
  type YamlSourceNode,
  yamlTopLevelEntries,
} from "../../plug-api/lib/yaml_source.ts";
import { loadAliasIndex } from "./alias_index.ts";
import { isValidAnchorName } from "./anchor.ts";
import { type ResolveAnchorResult, resolveAnchor } from "./api.ts";
import { shadowsBuiltinTag, splitYamlDocuments } from "./data.ts";
import { extractFrontMatter } from "./frontmatter.ts";
import { allIndexers } from "./indexer.ts";
import { isPositionRef } from "./object_edit.ts";

/**
 * Lint YAML syntax in frontmatter and fenced code blocks
 */
export function lintYAML({ tree, name }: LintEvent): LintDiagnostic[] {
  const diagnostics: LintDiagnostic[] = [];
  // The `name` frontmatter attribute is only required to match the page path
  // for library pages, where it acts as the import name. Read tags straight
  // from the tree so edits in progress take effect immediately, rather than
  // waiting for the indexer to refresh pageMeta.
  const frontmatter = extractFrontMatter(tree);
  const declaresLibrary = frontmatter.tags?.includes("meta/library") ?? false;

  traverseTree(tree, (node) => {
    if (node.type === "FrontMatterCode") {
      const yamlText = renderToText(node);
      const lintResult = lintYamlBlock(
        yamlText,
        node.from!,
        declaresLibrary ? name : undefined,
      );
      if (lintResult) {
        diagnostics.push(lintResult);
      }
      return true;
    }
    if (node.type === "FencedCode") {
      const codeInfo = findNodeOfType(node, "CodeInfo")!;
      if (!codeInfo) {
        return true;
      }
      const codeLang = codeInfo.children![0].text!;
      if (shadowsBuiltinTag(codeLang)) {
        diagnostics.push({
          from: codeInfo.from!,
          to: codeInfo.to!,
          severity: "error",
          message: `"${codeLang.slice(1)}" is a built-in tag, so this data block is not indexed. Pick another name.`,
        });
        return true;
      }
      const isDataBlock = codeLang === "data" || codeLang.startsWith("#");
      // All known YAML formats
      if (codeLang === "yaml" || isDataBlock) {
        const codeText = findNodeOfType(node, "CodeText");
        if (!codeText) {
          return true;
        }
        const yamlCode = renderToText(codeText);
        // Data blocks are split into documents exactly as the indexer does
        // (see splitYamlDocuments), so lint flags what indexing would reject.
        const parts = isDataBlock
          ? splitYamlDocuments(yamlCode)
          : [{ text: yamlCode, offset: 0 }];
        for (const part of parts) {
          const lintResult = lintYamlBlock(
            part.text,
            codeText.from! + part.offset,
            undefined,
            isDataBlock,
          );
          if (lintResult) {
            diagnostics.push(lintResult);
          }
        }
        return true;
      }
    }
    return false;
  });
  return withSource("yaml", diagnostics);
}

function withSource(
  source: string,
  diagnostics: LintDiagnostic[],
): LintDiagnostic[] {
  return diagnostics.map((d) => ({ ...d, source }));
}

const errorRegex = /\((\d+):(\d+)\)/;

/**
 * Lint a YAML block
 * @param yamlText - The YAML text to lint
 * @param startPos - The start position of the YAML block
 * @param pageName - The page name to check against
 * @param flagUnpositioned - Also report errors whose message carries no
 *   position, over the whole block. Only for data blocks: a plain ```yaml
 *   block may legitimately hold several documents.
 * @returns A LintDiagnostic if there is an error, undefined otherwise
 */
function lintYamlBlock(
  yamlText: string,
  startPos: number,
  pageName?: string,
  flagUnpositioned = false,
): LintDiagnostic | undefined {
  try {
    const parsed = YAML.load(yamlText) as any;
    if (pageName && parsed?.name && parsed.name !== pageName) {
      return {
        from: startPos,
        to: startPos + yamlText.length,
        severity: "error",
        message:
          "For library pages, the 'name' attribute must match the page path",
      };
    }
  } catch (e: any) {
    const errorMatch = errorRegex.exec(e.message);
    if (errorMatch) {
      console.log("YAML error", e.message);
      const line = parseInt(errorMatch[1], 10) - 1;
      const yamlLines = yamlText.split("\n");
      let pos = startPos;
      for (let i = 0; i < line; i++) {
        pos += yamlLines[i].length + 1;
      }
      const endPos = pos + yamlLines[line]?.length || pos;

      return {
        from: pos,
        to: endPos,
        severity: "error",
        message: e.message,
      };
    }
    // No position in the message (e.g. "expected a single document in the
    // stream"): the indexer rejects this block, so flag all of it.
    if (!flagUnpositioned) {
      return;
    }
    return {
      from: startPos,
      to: startPos + yamlText.length,
      severity: "error",
      message: e.message,
    };
  }
}

/**
 * Lint Lua code in fenced code blocks
 * @returns A list of LintDiagnostics for any errors found
 */
export async function lintLua({
  tree,
  name,
}: LintEvent): Promise<LintDiagnostic[]> {
  const diagnostics: LintDiagnostic[] = [];
  await traverseTreeAsync(tree, async (node) => {
    if (node.type === "FencedCode") {
      const codeInfo = findNodeOfType(node, "CodeInfo")!;
      if (!codeInfo) {
        return true;
      }
      const codeLang = codeInfo.children![0].text!;
      // space-lua only runs on Library Pages; elsewhere it is an example, and
      // fragments like a bare query[[...]] are not valid chunks.
      if (codeLang !== "space-lua" || !isLibraryPage(name)) {
        return true;
      }
      const codeText = findNodeOfType(node, "CodeText");
      if (!codeText) {
        return true;
      }
      const luaCode = renderToText(codeText);
      try {
        await lua.parseBlock(luaCode);
      } catch (e: any) {
        const offset = codeText.from!;
        let from = codeText.from!;
        let to = codeText.to!;
        let message = e.message;
        if (message.includes("Parse error")) {
          const pos = +message.slice("Parse error at pos ".length);
          from = offset + pos;
          to = offset + pos;
          message = "Parse error";
        }
        diagnostics.push({
          from,
          to,
          severity: "error",
          message,
        });
        console.log("Lua error", e);
        return true;
      }
      if (hasLazyMarker(luaCode)) {
        for (const w of await lua.lazyWarnings(luaCode, name)) {
          diagnostics.push({
            from: codeText.from! + w.from,
            to: codeText.from! + w.to,
            severity: "warning",
            message: w.message,
          });
        }
      }
      return true;
    }

    return false;
  });
  return withSource("lua", diagnostics);
}

/**
 * Lint objects in the page
 */
export async function lintObjects({
  tree,
  pageMeta: meta,
  text,
  name,
}: LintEvent): Promise<LintDiagnostic[]> {
  if (!meta) {
    return [];
  }

  const frontmatter = extractFrontMatter(tree);

  const allObjects = (
    await Promise.all(
      allIndexers.map((indexer) => {
        return indexer(meta, frontmatter, tree, text);
      }),
    )
  ).flat();
  const result = await index.validateObjects(name, allObjects);
  if (result?.object?.range) {
    return [
      {
        from: result.object.range[0],
        to: result.object.range[1],
        severity: "error",
        message: result.error,
        source: "objects",
      },
    ];
  }
  return [];
}

/**
 * Lint anchor-related issues on the current page.
 *
 * Six rules:
 * – Invalid anchor name
 * – Multiple NamedAnchor nodes inside a single host block
 * – Anchor defined on this page also exists on another page (cross-page duplicate)
 * – Same anchor name defined twice on this page in different blocks
 * – WikiLink whose ref targets a missing anchor
 * – WikiLink whose ref targets an ambiguous (duplicate) anchor
 */
export async function lintAnchors({
  tree,
  name: pageName,
}: LintEvent): Promise<LintDiagnostic[]> {
  const diagnostics: LintDiagnostic[] = [];

  const anchorNodesByName = new Map<
    string,
    Array<{ from: number; to: number }>
  >();
  const allAnchorNodes: Array<{ name: string; from: number; to: number }> = [];

  traverseTree(tree, (node) => {
    if (node.type === "NamedAnchor") {
      const literal = renderToText(node);
      const anchorName = literal.slice(1); // strip leading $
      const entry = { from: node.from!, to: node.to! };
      allAnchorNodes.push({ name: anchorName, ...entry });
      if (!anchorNodesByName.has(anchorName)) {
        anchorNodesByName.set(anchorName, []);
      }
      anchorNodesByName.get(anchorName)!.push(entry);
      return true; // NamedAnchor has no interesting children
    }
    return false;
  });

  // Page-level anchor from frontmatter $ref. Track it so duplicate
  // checks (rules C and C2) include this page's anchor name.
  const frontmatter = extractFrontMatter(tree);
  const fmAnchor = (frontmatter as any).$ref;
  if (typeof fmAnchor === "string" && isValidAnchorName(fmAnchor)) {
    const fmNode = findNodeOfType(tree, "FrontMatter");
    const fmRange = fmNode
      ? { from: fmNode.from!, to: fmNode.to! }
      : { from: 0, to: 0 };
    if (!anchorNodesByName.has(fmAnchor)) {
      anchorNodesByName.set(fmAnchor, []);
    }
    anchorNodesByName.get(fmAnchor)!.push(fmRange);
  }

  for (const node of allAnchorNodes) {
    if (!isValidAnchorName(node.name)) {
      diagnostics.push({
        from: node.from,
        to: node.to,
        severity: "error",
        message: `Invalid anchor name: "$${node.name}"`,
      });
    }
  }

  const hostTypes = new Set([
    "Paragraph",
    "ListItem",
    "Task",
    "ATXHeading1",
    "ATXHeading2",
    "ATXHeading3",
    "ATXHeading4",
    "ATXHeading5",
    "ATXHeading6",
  ]);

  traverseTree(tree, (node) => {
    if (!hostTypes.has(node.type!)) {
      return false;
    }

    // Collect NamedAnchor descendants without crossing into nested ListItems
    const anchorsInHost: Array<{ from: number; to: number; name: string }> = [];

    traverseTree(node, (child) => {
      // Don't descend into nested list items (avoid double-counting)
      if (child !== node && child.type === "ListItem") {
        return true; // stop recursion into nested list items
      }
      if (child.type === "NamedAnchor") {
        const literal = renderToText(child);
        anchorsInHost.push({
          from: child.from!,
          to: child.to!,
          name: literal.slice(1),
        });
        return true;
      }
      return false;
    });

    for (let i = 1; i < anchorsInHost.length; i++) {
      const extra = anchorsInHost[i];
      diagnostics.push({
        from: extra.from,
        to: extra.to,
        severity: "error",
        message: `Multiple anchors in the same block: "$${extra.name}" is the ${i + 1}st anchor here. A block may only carry one anchor.`,
      });
    }

    return true;
  });

  const definedAnchorNames = new Set(anchorNodesByName.keys());

  type AnchorLinkRef = {
    name: string;
    /** The page part as written */
    page?: string;
    /** The page the link opens, which anchors are looked up on */
    lookupPage?: string;
    from: number;
    to: number;
  };
  const anchorLinks: AnchorLinkRef[] = [];

  traverseTree(tree, (node) => {
    if (node.type === "WikiLink") {
      const wikiLinkPage = findNodeOfType(node, "WikiLinkPage");
      if (!wikiLinkPage) return true;
      const url = wikiLinkPage.children![0].text!;
      const ref = parseToRef(url);
      if (ref?.details?.type === "anchor") {
        const linkedPage = ref.path ? getNameFromPath(ref.path) : undefined;
        anchorLinks.push({
          name: ref.details.name,
          page: linkedPage || undefined,
          lookupPage: linkedPage || undefined,
          from: node.from!,
          to: node.to!,
        });
      }
      return true;
    }
    return false;
  });

  // Key format: "name" for bare anchors, "page\0name" for page-qualified
  type LookupKey = string;
  const toResolve = new Map<LookupKey, { name: string; page?: string }>();

  for (const name of definedAnchorNames) {
    // Bare lookup — finds duplicates across all pages
    const key: LookupKey = name;
    if (!toResolve.has(key)) {
      toResolve.set(key, { name });
    }
  }

  // The page part of `[[Old Name$x]]` resolves like any link target, aliases
  // included, so the anchor is looked up on the page the link opens.
  const linkedPages = [
    ...new Set(anchorLinks.flatMap((l) => (l.page ? [l.page] : []))),
  ];
  if (linkedPages.length > 0) {
    const paths = linkedPages.map((p) => `${p}.md` as Path);
    const pathIndex = lookupIndex(await space.lookupPaths(paths));
    const aliases = await loadAliasIndex();
    const fromPage = `${pageName}.md` as Path;
    const resolvedPage = new Map<string, string>();
    for (const page of linkedPages) {
      const resolution = resolvePath(
        `${page}.md` as Path,
        fromPage,
        pathIndex,
        aliases,
      );
      if (resolution.exists && !resolution.ambiguous) {
        resolvedPage.set(page, getNameFromPath(resolution.path));
      }
    }
    for (const link of anchorLinks) {
      if (link.page) {
        link.lookupPage = resolvedPage.get(link.page) ?? link.page;
      }
    }
  }

  for (const link of anchorLinks) {
    const key: LookupKey = link.lookupPage
      ? `${link.lookupPage}\0${link.name}`
      : link.name;
    if (!toResolve.has(key)) {
      toResolve.set(key, { name: link.name, page: link.lookupPage });
    }
  }

  const resolved = new Map<LookupKey, ResolveAnchorResult>();
  await Promise.all(
    [...toResolve.entries()].map(async ([key, { name, page }]) => {
      const result = await resolveAnchor(name, page);
      resolved.set(key, result);
    }),
  );

  // The index storage key collapses same-page same-name records, so rule C
  // (cross-page) can't catch this. Detect from the tree directly.
  for (const [anchorName, nodes] of anchorNodesByName) {
    if (nodes.length > 1) {
      for (const node of nodes) {
        diagnostics.push({
          from: node.from,
          to: node.to,
          severity: "error",
          message: `Duplicate anchor "$${anchorName}" — defined ${nodes.length} times on this page.`,
        });
      }
    }
  }

  for (const anchorName of definedAnchorNames) {
    const key: LookupKey = anchorName;
    const result = resolved.get(key);
    if (result && !result.ok && result.reason === "duplicate") {
      const otherPages = result.hits
        .filter((h) => h.page !== pageName)
        .map((h) => h.page);
      const nodes = anchorNodesByName.get(anchorName) ?? [];
      for (const node of nodes) {
        diagnostics.push({
          from: node.from,
          to: node.to,
          severity: "error",
          message: `Duplicate anchor "$${anchorName}" — also defined on: ${otherPages.join(", ")}`,
        });
      }
    }
  }

  for (const link of anchorLinks) {
    const key: LookupKey = link.lookupPage
      ? `${link.lookupPage}\0${link.name}`
      : link.name;
    const result = resolved.get(key);
    if (!result || result.ok) {
      continue; // resolved fine — no diagnostic
    }

    if (result.reason === "missing") {
      diagnostics.push({
        from: link.from,
        to: link.to,
        severity: "error",
        message: `Anchor not found: "$${link.name}"${link.page ? ` on page "${link.page}"` : ""}`,
      });
    } else if (result.reason === "duplicate") {
      const pages = result.hits.map((h) => h.page).join(", ");
      diagnostics.push({
        from: link.from,
        to: link.to,
        severity: "error",
        message: `Ambiguous anchor "$${link.name}" — found on multiple pages: ${pages}`,
      });
    }
  }

  return withSource("anchors", diagnostics);
}

/**
 * Warn about frontmatter `aliases` that can't work as link targets: a
 * non-list value (ignored by the indexer), an alias some page already answers
 * to by path or basename/suffix (it can never be reached, since aliases rank
 * below page names), and an alias another page also declares (links to it
 * are ambiguous). Meta pages are skipped: their aliases don't resolve links.
 */
export async function lintAliases({
  tree,
  name,
  pageMeta: meta,
}: LintEvent): Promise<LintDiagnostic[]> {
  const fmNode = findNodeOfType(tree, "FrontMatterCode");
  if (!fmNode) {
    return [];
  }
  const yamlText = renderToText(fmNode);
  let entries: YamlSourceEntry[];
  try {
    entries = yamlTopLevelEntries(yamlText);
  } catch {
    return []; // lintYAML reports the syntax error
  }
  const tagsEntry = entries.find((e) => e.key === "tags");
  const tags = [
    ...normalizeTagList(tagsEntry?.valueNode.value),
    ...normalizeTagList(meta?.tags),
  ];
  if (tags.some(isMetaTag)) {
    return [];
  }
  const aliasesEntry = entries.find((e) => e.key === "aliases");
  if (!aliasesEntry) {
    return [];
  }
  const valueNode = unwrap(aliasesEntry.valueNode);
  const fmFrom = fmNode.from!;
  const rangeOf = (node: YamlSourceNode) =>
    node.to > node.from
      ? { from: fmFrom + node.from, to: fmFrom + node.to }
      : { from: fmFrom, to: fmNode.to! };

  if (isInvalidAliasesValue(valueNode.value)) {
    return withSource("aliases", [
      {
        ...rangeOf(valueNode),
        severity: "warning",
        message: "aliases must be a list, so these are ignored",
      },
    ]);
  }
  if (!Array.isArray(valueNode.value)) {
    return [];
  }

  // Each normalized alias with the source node it came from (first occurrence)
  const located = new Map<string, YamlSourceNode | undefined>();
  const children =
    valueNode.kind === "sequence" ? valueNode.children.map(unwrap) : [];
  for (const child of children) {
    const [alias] = normalizeAliases([child.value]);
    if (alias !== undefined && !located.has(alias)) {
      located.set(alias, child);
    }
  }
  for (const alias of normalizeAliases(valueNode.value)) {
    if (!located.has(alias)) {
      located.set(alias, undefined);
    }
  }

  const aliasPaths = new Map<string, Path>();
  for (const alias of located.keys()) {
    const path = parseToRef(alias)?.path;
    if (path) {
      aliasPaths.set(alias, path);
    }
  }
  if (aliasPaths.size === 0) {
    return [];
  }

  const pagePath = `${name}.md` as Path;
  const pathIndex = lookupIndex(
    await space.lookupPaths([...new Set(aliasPaths.values())]),
  );
  const aliasIndex = await loadAliasIndex();

  const diagnostics: LintDiagnostic[] = [];
  for (const [alias, path] of aliasPaths) {
    const node = located.get(alias);
    const range = node ? rangeOf(node) : { from: fmFrom, to: fmNode.to! };
    // Page steps only: an alias never wins over a page name.
    const shadow = resolvePath(path, pagePath, pathIndex);
    if (shadow.exists && shadow.path !== pagePath) {
      diagnostics.push({
        ...range,
        severity: "warning",
        message: `Alias "${alias}" can't be reached: [[${alias}]] opens ${getNameFromPath(shadow.path)}`,
      });
      continue;
    }
    const others = aliasIndex
      .targets(path)
      .filter((p) => p !== pagePath)
      .map(getNameFromPath);
    if (others.length > 0) {
      diagnostics.push({
        ...range,
        severity: "warning",
        message: `Alias "${alias}" is also declared by ${others.join(", ")}, so [[${alias}]] is ambiguous`,
      });
    }
  }
  return withSource("aliases", diagnostics);
}

type RefSlot = { tag?: string; list: boolean };

function refSlot(prop: any): RefSlot | undefined {
  // schema.nullable(...) wraps the type as anyOf { typ, { type = "null" } }
  if (Array.isArray(prop?.anyOf)) {
    const branches = prop.anyOf.filter((b: any) => b?.type !== "null");
    if (branches.length !== 1) {
      return undefined;
    }
    prop = branches[0];
  }
  if (prop?.format === "ref") {
    return { tag: prop.tag, list: false };
  }
  if (prop?.type === "array" && prop.items?.format === "ref") {
    return { tag: prop.items.tag, list: true };
  }
}

/**
 * A ref target is valid when an object in the tag (default: any page or
 * anchor) has `ref == target` and is a page or an anchored object. Returns
 * undefined when the target does not exist at all, which other lint reports.
 */
async function refTargetMatchesTag(
  target: string,
  tagName: string | undefined,
  where: Awaited<ReturnType<typeof lua.parseExpression>>,
): Promise<boolean | undefined> {
  const isAnchor = target.startsWith("$");
  const name = isAnchor ? target.slice(1) : target;
  const exists =
    (
      await index.queryLuaObjects(
        isAnchor ? "anchor" : "page",
        { objectVariable: "_", where },
        { name },
      )
    ).length > 0;
  if (!exists) {
    return undefined;
  }
  if (!tagName) {
    return true;
  }
  const hits = await index.queryLuaObjects<any>(
    tagName,
    { objectVariable: "_", where },
    { name },
  );
  return hits.some((o) => o.tag === "page" || !isPositionRef(o.ref));
}

/**
 * Warn when a frontmatter ref points at an object outside the tag its schema
 * declares for that property.
 */
export async function lintRefTags({
  tree,
  pageMeta: meta,
}: LintEvent): Promise<LintDiagnostic[]> {
  const fmNode = findNodeOfType(tree, "FrontMatterCode");
  if (!fmNode) {
    return [];
  }
  const frontmatter = extractFrontMatter(tree);
  const tags = new Set<string>([
    ...(frontmatter.tags ?? []),
    ...(meta?.tags ?? []),
  ]);
  const slots = new Map<string, RefSlot>();
  for (const t of tags) {
    const schema = await config.get<any>(["tags", t, "schema"], undefined);
    for (const [key, prop] of Object.entries(schema?.properties ?? {})) {
      const slot = refSlot(prop);
      if (slot && !slots.has(key)) {
        slots.set(key, slot);
      }
    }
  }
  if (slots.size === 0) {
    return [];
  }

  const yamlText = renderToText(fmNode);
  let entries: YamlSourceEntry[];
  try {
    entries = yamlTopLevelEntries(yamlText);
  } catch {
    return []; // lintYAML reports the syntax error
  }
  type Candidate = { from: number; to: number; target: string; tag?: string };
  const candidates: Candidate[] = [];
  for (const { key, valueNode } of entries) {
    const slot = slots.get(key);
    if (!slot) {
      continue;
    }
    const nodes =
      slot.list && valueNode.kind === "sequence"
        ? valueNode.children
        : [valueNode];
    for (const node of nodes) {
      const v = node.value;
      const link =
        typeof v === "string" ? /^\[\[([^\]|]+)(\|[^\]]*)?\]\]$/.exec(v) : null;
      if (!link) {
        continue;
      }
      // Past an opening quote
      const at = node.from + yamlText.slice(node.from, node.to).indexOf("[[");
      candidates.push({
        from: fmNode.from! + at,
        to: fmNode.from! + at + link[0].length,
        target: link[1],
        tag: slot.tag,
      });
    }
  }

  const where = await lua.parseExpression("_.ref == name");
  const lookups = new Map<string, Promise<boolean | undefined>>();
  for (const c of candidates) {
    const key = `${c.tag ?? ""}\0${c.target}`;
    if (!lookups.has(key)) {
      lookups.set(key, refTargetMatchesTag(c.target, c.tag, where));
    }
  }
  const diagnostics: LintDiagnostic[] = [];
  for (const c of candidates) {
    if ((await lookups.get(`${c.tag ?? ""}\0${c.target}`)) === false) {
      diagnostics.push({
        from: c.from,
        to: c.to,
        severity: "warning",
        message: `[[${c.target}]] is not a #${c.tag}`,
      });
    }
  }
  return withSource("ref-tags", diagnostics);
}

/**
 * Warn about space-lua and space-style blocks that are never loaded because
 * the page is not a Library page. Commented-out blocks are disabled on purpose.
 */
export async function lintInactiveBlocks({
  tree,
  name,
  text,
}: LintEvent): Promise<LintDiagnostic[]> {
  if (isLibraryPage(name) || !(await config.get("lint.inactiveBlocks", true))) {
    return [];
  }
  return withSource(
    "tooling",
    findToolBlocks(tree).map(({ from, to }): LintDiagnostic => {
      const lineEnd = text.indexOf("\n", from);
      return {
        from,
        to: lineEnd === -1 || lineEnd > to ? to : lineEnd,
        severity: "warning",
        message:
          "Not loaded: scripts and styles only run from pages under Library/.",
      };
    }),
  );
}

const fontVariableDeclaration = new RegExp(
  `(?:${Object.values(FONT_VARIABLES).join("|")})\\s*:`,
  "g",
);

/**
 * Warn when a theme's `space-style` sets a font variable: that would override
 * the space's own font choice, which is what the `fonts` frontmatter avoids.
 */
export function lintThemeFonts({ tree }: LintEvent): LintDiagnostic[] {
  if (!normalizeTagList(findFrontmatter(tree).tags).includes(THEME_TAG)) {
    return [];
  }
  const diagnostics: LintDiagnostic[] = [];
  for (const block of findToolBlocks(tree)) {
    if (block.fence !== "space-style") continue;
    for (const match of block.code.matchAll(fontVariableDeclaration)) {
      diagnostics.push({
        from: block.codeFrom + match.index,
        to: block.codeFrom + match.index + match[0].length - 1,
        severity: "warning",
        message:
          'Themes suggest fonts in frontmatter ("fonts:") instead of setting font variables',
      });
    }
  }
  return withSource("theme", diagnostics);
}
