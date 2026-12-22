import { getNameFromPath, type Path, parseToRef } from "./ref.ts";
import { AliasIndex } from "./resolve_path.ts";
import { isMetaTag, normalizeTagList } from "./tags.ts";

/** One alias a page answers to, both sides as link paths (`Old Plan.md`). */
export type AliasEntry = { alias: Path; page: Path };

/**
 * Whether a frontmatter `aliases` value is set but not a list. Such a value
 * declares no aliases ({@link normalizeAliases} gives none); lint warns about
 * it, and nothing that rewrites `aliases` may replace it.
 */
export function isInvalidAliasesValue(value: unknown): boolean {
  return value !== undefined && value !== null && !Array.isArray(value);
}

/**
 * A frontmatter `aliases` value as a list of alias names. Every alias source
 * (editor, index, server catalog) reads aliases this way: a non-list gives
 * nothing, strings are trimmed, YAML numbers and booleans become strings (so
 * `aliases: [429]` is the alias "429"), anything else is dropped, and
 * duplicates are removed keeping the first occurrence.
 */
export function normalizeAliases(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const result: string[] = [];
  for (const item of value) {
    let alias: string;
    if (typeof item === "string") {
      alias = item.trim();
    } else if (typeof item === "number" || typeof item === "boolean") {
      alias = String(item);
    } else {
      continue;
    }
    if (alias !== "" && !result.includes(alias)) {
      result.push(alias);
    }
  }
  return result;
}

/**
 * The aliases a page contributes to link resolution. Aliases are absolute
 * names, normalized the way link targets are. Pages with a `meta` or `meta/…`
 * tag contribute none: slash templates share trigger words as aliases, and
 * `[[callout]]` must not become ambiguous because of them.
 */
export function aliasEntriesOf(page: {
  name: string;
  aliases?: unknown;
  tags?: unknown;
}): AliasEntry[] {
  if (normalizeTagList(page.tags).some(isMetaTag)) {
    return [];
  }
  const pagePath = `${page.name}.md` as Path;
  const entries: AliasEntry[] = [];
  for (const alias of normalizeAliases(page.aliases)) {
    const path = parseToRef(alias)?.path;
    if (path) {
      entries.push({ alias: path, page: pagePath });
    }
  }
  return entries;
}

/**
 * One alias as the index stores it (`page-alias` objects): both sides as page
 * names, like every indexed object's `page` (`Old Plan`, not `Old Plan.md`).
 */
export type PageAliasRecord = { page: string; name: string };

export function aliasRecordOf(entry: AliasEntry): PageAliasRecord {
  return {
    page: getNameFromPath(entry.page),
    name: getNameFromPath(entry.alias),
  };
}

/**
 * The alias index of stored alias records: the one way every reader (plugs,
 * the editor) turns `page-alias` objects into link targets. `exclude` drops
 * the records of these page names; `extra` adds entries on top.
 */
export function aliasIndexOf(
  records: PageAliasRecord[],
  {
    exclude = [],
    extra = [],
  }: { exclude?: Iterable<string>; extra?: AliasEntry[] } = {},
): AliasIndex {
  const excluded = new Set(exclude);
  const entries: AliasEntry[] = [];
  for (const record of records) {
    const alias = parseToRef(record.name)?.path;
    if (alias && !excluded.has(record.page)) {
      entries.push({ alias, page: `${record.page}.md` as Path });
    }
  }
  return new AliasIndex([...entries, ...extra]);
}
