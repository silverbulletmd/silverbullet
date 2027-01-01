import type { AliasEntry } from "./aliases.ts";
import type { Path } from "./ref.ts";
import { fileName, folderName } from "./resolve.ts";

export type ResolveResult = {
  path: Path;
  exists: boolean;
  ambiguous: boolean;
  candidates?: Path[];
  /** True when an alias step (not a page path) decided the result. */
  viaAlias?: boolean;
};

export type PathIndex = {
  has(path: string): boolean;
  candidates(basename: string): Path[];
};

export class BasenameIndex implements PathIndex {
  private paths = new Set<string>();
  private byBasename = new Map<string, Set<string>>();
  // Keys whose bucket holds more than one path, maintained incrementally so a
  // snapshot of every collision costs O(collisions), not a walk of the space.
  private collidingKeys = new Set<string>();

  rebuild(paths: Iterable<string>): void {
    this.clear();
    for (const path of paths) {
      this.add(path);
    }
  }

  clear(): void {
    this.paths.clear();
    this.byBasename.clear();
    this.collidingKeys.clear();
  }

  add(path: string): void {
    if (this.paths.has(path)) {
      return;
    }
    this.paths.add(path);
    const key = basenameKey(path);
    let bucket = this.byBasename.get(key);
    if (!bucket) {
      bucket = new Set();
      this.byBasename.set(key, bucket);
    }
    bucket.add(path);
    if (bucket.size > 1) {
      this.collidingKeys.add(key);
    }
  }

  delete(path: string): void {
    if (!this.paths.delete(path)) {
      return;
    }
    const key = basenameKey(path);
    const bucket = this.byBasename.get(key);
    if (!bucket) {
      return;
    }
    bucket.delete(path);
    if (bucket.size < 2) {
      this.collidingKeys.delete(key);
    }
    if (bucket.size === 0) {
      this.byBasename.delete(key);
    }
  }

  has(path: string): boolean {
    return this.paths.has(path);
  }

  get size(): number {
    return this.paths.size;
  }

  candidates(basename: string): Path[] {
    const bucket = this.byBasename.get(basename.toLowerCase());
    return bucket ? ([...bucket] as Path[]) : [];
  }

  /**
   * Every basename carried by more than one file, with the files that carry
   * it. Under the "a bare link exists iff its basename is unique" invariant
   * collisions are rare, so this is a small snapshot of a large space — which
   * is what makes it cheap to ship across the sandbox boundary.
   */
  collidingBuckets(): Record<string, Path[]> {
    const result: Record<string, Path[]> = {};
    for (const key of this.collidingKeys) {
      result[key] = [...this.byBasename.get(key)!] as Path[];
    }
    return result;
  }
}

function basenameKey(path: string): string {
  return fileName(path).toLowerCase();
}

/**
 * Page aliases as link targets: alias path to the pages declaring it. `targets`
 * is exact and case-sensitive, like a page path; `candidates` is keyed by the
 * alias's lower-cased basename, like {@link BasenameIndex}, for the suffix step.
 */
export class AliasIndex {
  private byAlias = new Map<string, Set<Path>>();
  private byBasename = new Map<string, AliasEntry[]>();
  private count = 0;

  constructor(entries: Iterable<AliasEntry> = []) {
    for (const entry of entries) {
      let pages = this.byAlias.get(entry.alias);
      if (!pages) {
        pages = new Set();
        this.byAlias.set(entry.alias, pages);
      }
      if (pages.has(entry.page)) {
        continue;
      }
      pages.add(entry.page);
      this.count++;
      const key = basenameKey(entry.alias);
      let bucket = this.byBasename.get(key);
      if (!bucket) {
        bucket = [];
        this.byBasename.set(key, bucket);
      }
      bucket.push({ alias: entry.alias, page: entry.page });
    }
  }

  targets(alias: Path): Path[] {
    const pages = this.byAlias.get(alias);
    return pages ? [...pages] : [];
  }

  candidates(basename: string): AliasEntry[] {
    return [...(this.byBasename.get(basename.toLowerCase()) ?? [])];
  }

  /**
   * Every page with an alias `path` reaches on its own: equal to it, or ending
   * in it as a case-insensitive suffix. Unlike {@link resolveAlias}, no page
   * is ranked out, so this says whose aliases a link depends on.
   */
  pagesMatching(path: Path): Set<Path> {
    const pages = new Set(this.targets(path));
    const suffix = `/${path.toLowerCase()}`;
    for (const { alias, page } of this.byBasename.get(basenameKey(path)) ??
      []) {
      if (`/${alias.toLowerCase()}`.endsWith(suffix)) {
        pages.add(page);
      }
    }
    return pages;
  }

  /** Number of distinct (alias, page) entries. */
  get size(): number {
    return this.count;
  }
}

/** The alias index of a space without aliases, for page-only resolution. */
export const NO_ALIASES = new AliasIndex();

function folderSegments(path: Path): string[] {
  const folder = folderName(path);
  return folder === "" ? [] : folder.split("/");
}

function sharedDepth(a: string[], b: string[]): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) {
    i++;
  }
  return i;
}

/**
 * Ranks same-basename candidates relative to the linking page: deepest shared
 * folder prefix first, then shallowest, then lexicographic. Obsidian ranks the
 * vault root above the linking page's own folder; inverting that is deliberate
 * (see the design spec) — root-wins would resolve a link inside `docs/api/` to
 * a sibling project's root-level file whenever a space is opened at a wider
 * root. Root preference survives as the shallowest-path rule, since the root is
 * always depth 0.
 */
export function rankCandidates(candidates: Path[], fromPage: Path): Path[] {
  const from = folderSegments(fromPage);
  return [...candidates].sort((a, b) => {
    const aFolder = folderSegments(a);
    const bFolder = folderSegments(b);
    const proximity = sharedDepth(bFolder, from) - sharedDepth(aFolder, from);
    if (proximity !== 0) {
      return proximity;
    }
    const depth = aFolder.length - bFolder.length;
    if (depth !== 0) {
      return depth;
    }
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/**
 * What a sandboxed caller gets back for one requested path: whether that exact
 * path exists, plus every file sharing its basename. Ranking deliberately stays
 * out of the syscall — it runs in the caller, from the same pure function the
 * client uses, so there is only ever one implementation of it.
 */
export type PathLookup = {
  exact: boolean;
  candidates: Path[];
};

/**
 * Adapts a batch of lookups into a {@link PathIndex}. Exact-path answers stay
 * keyed by the requested path, while candidates are re-keyed by basename —
 * which is how both `resolvePath` and `writeLinkPath` ask for them. Keying
 * candidates by the requested path instead silently returns none for anything
 * in a folder.
 */
export function lookupIndex(lookups: Record<string, PathLookup>): PathIndex {
  const byBasename = new Map<string, Path[]>();
  for (const [path, lookup] of Object.entries(lookups)) {
    byBasename.set(basenameKey(path), lookup.candidates);
  }
  return {
    has: (path) => lookups[path]?.exact ?? false,
    candidates: (basename) => byBasename.get(basename.toLowerCase()) ?? [],
  };
}

/**
 * A {@link PathIndex} for *write-format decisions only*, built from just the
 * colliding buckets of {@link BasenameIndex.collidingBuckets}. Enough for
 * {@link writeLinkPath} on paths of files that exist: a basename outside the
 * buckets is unique by construction, so `candidates` answers with a
 * single-entry stand-in, and `has` only ever needs to look inside a bucket
 * (every exact path a suffix could be shadowed by shares the suffix's own
 * basename). Not a resolution index — do not hand it to `resolvePath` callers.
 */
export function collisionIndex(colliding: Record<string, Path[]>): PathIndex {
  return {
    has: (path) =>
      colliding[basenameKey(path)]?.includes(path as Path) ?? false,
    candidates: (basename) =>
      colliding[basename.toLowerCase()] ?? ([basename] as Path[]),
  };
}

export type LinkWriteFormat = "shortest" | "shortest-suffix" | "full-path";

/**
 * Renders a target path as link text. `shortest` writes the bare name only when
 * that name is unique in the space — the rule that maintains the "a bare link
 * exists iff its basename is unique" invariant on the write side — and the
 * full path otherwise. `shortest-suffix` differs only in the colliding case:
 * instead of the full path it writes the shortest path suffix that resolves
 * back to exactly this file, which keeps even disambiguated links independent
 * of where the space root sits.
 */
export function writeLinkPath(
  target: Path,
  format: LinkWriteFormat,
  index: PathIndex,
): Path {
  if (format === "full-path") {
    return target;
  }
  const bare = fileName(target);
  if (index.candidates(bare).length === 1) {
    return bare;
  }
  if (format === "shortest") {
    return target;
  }
  // Every rival a suffix could collide with shares the target's basename, so
  // the basename bucket is a complete rival list and resolvePath can verify
  // each candidate outright: rejected when it is another file's exact path,
  // ambiguous, or resolving elsewhere. fromPage is irrelevant — only
  // unambiguous resolutions are accepted, and those are page-independent.
  const segments = target.split("/");
  for (let i = segments.length - 2; i >= 1; i--) {
    const candidate = segments.slice(i).join("/") as Path;
    const resolution = resolvePath(candidate, "" as Path, index);
    if (
      resolution.exists &&
      !resolution.ambiguous &&
      resolution.path === target
    ) {
      return candidate;
    }
  }
  return target;
}

/**
 * Resolves a parsed ref path against the space. Exact paths always win, so
 * every link that resolves today keeps resolving to the same file. A bare name
 * falls back to a space-wide basename lookup; more than one survivor means the
 * "bare link iff unique basename" invariant is violated, which resolves
 * deterministically but is reported as ambiguous so callers can flag it.
 *
 * A qualified path with no exact match falls back to a path-suffix lookup:
 * `api/Auth` finds `docs/api/Auth.md` when that is the only file whose path
 * ends that way. This is what lets a space opened at a wider root — the parent
 * of the `docs/` folder it was authored in — keep its qualified links working,
 * not just its bare ones, and it matches Obsidian accepting partial paths as
 * linkpaths.
 */
export function resolvePath(
  path: Path,
  fromPage: Path,
  index: PathIndex,
  aliases: AliasIndex = NO_ALIASES,
): ResolveResult {
  if (path === "") {
    return { path, exists: true, ambiguous: false };
  }
  if (index.has(path)) {
    // An exact path match is fully determined by the link text, so it is never
    // reported ambiguous — even when other files share the basename. For a
    // root-level file the bare and qualified forms are the same string, so
    // there is nothing the author could write instead and the warning could
    // never be cleared.
    return { path, exists: true, ambiguous: false };
  }
  const candidates = index.candidates(fileName(path));
  // The overwhelmingly common case under the bare-iff-unique invariant, on
  // the per-rendered-link path: skip building suffix matches.
  if (
    candidates.length === 1 &&
    `/${candidates[0].toLowerCase()}`.endsWith(`/${path.toLowerCase()}`)
  ) {
    return { path: candidates[0], exists: true, ambiguous: false };
  }
  // Aliases only ever fill in for a missing page, so no link that resolves
  // to a real page changes target when an alias is added.
  return (
    matchSuffix(
      path,
      fromPage,
      candidates.map((candidate) => ({ name: candidate, target: candidate })),
    ) ?? resolveAlias(path, fromPage, aliases)
  );
}

/**
 * The alias steps of link resolution, for a path no page matched: (3) an exact
 * alias, then (4) the same basename/suffix step pages go through, on alias
 * names. Aliases are absolute names, so `fromPage` only ranks ambiguous
 * candidates.
 */
export function resolveAlias(
  path: Path,
  fromPage: Path,
  aliases: AliasIndex,
): ResolveResult {
  const exact = aliases.targets(path);
  const result =
    exact.length > 0
      ? pick(exact, exact, fromPage)
      : matchSuffix(
          path,
          fromPage,
          aliases
            .candidates(fileName(path))
            .map(({ alias, page }) => ({ name: alias, target: page })),
        );
  return result
    ? { ...result, viaAlias: true }
    : { path, exists: false, ambiguous: false };
}

/** A name a link can match (a page path or an alias) and the page it opens. */
type SuffixCandidate = { name: string; target: Path };

/**
 * The suffix step, shared by pages and aliases. A bare name is just the
 * degenerate suffix, so one matcher serves both lookups: a candidate matches
 * when, `/`-prefixed, its name ends with `/` plus the ref, ignoring case. Of
 * several matches, the ones matching in case win. Undefined when none match.
 */
function isLibraryPage(path: Path): boolean {
  return path.startsWith("Library/");
}

/**
 * Built-in pages live under `Library/` and ship with SilverBullet, so they are
 * not part of the user's space. When a name also matches a page the user
 * wrote, the built-in pages drop out of the clash: `[[Identity]]` means
 * `Custom/Identity`, not `Library/Std/APIs/Identity`. Two Library pages of the
 * same name still clash, and so do two pages the user wrote.
 */
function preferUserPages(paths: Path[]): Path[] {
  const userPages = paths.filter((path) => !isLibraryPage(path));
  return userPages.length > 0 ? userPages : paths;
}

function matchSuffix(
  path: Path,
  fromPage: Path,
  candidates: SuffixCandidate[],
): ResolveResult | undefined {
  const suffix = `/${path.toLowerCase()}`;
  const matches = candidates.filter(({ name }) =>
    `/${name.toLowerCase()}`.endsWith(suffix),
  );
  if (matches.length === 0) {
    return undefined;
  }
  const caseSuffix = `/${path}`;
  return pick(
    preferUserPages(distinctTargets(matches)),
    preferUserPages(
      distinctTargets(
        matches.filter(({ name }) => `/${name}`.endsWith(caseSuffix)),
      ),
    ),
    fromPage,
  );
}

/**
 * The result for a non-empty set of matching pages: the only one, else the
 * only exact-case one, else the best ranked of the exact-case ones (or of all,
 * when none match in case), reported ambiguous.
 */
function pick(all: Path[], exactCase: Path[], fromPage: Path): ResolveResult {
  if (all.length === 1) {
    return { path: all[0], exists: true, ambiguous: false };
  }
  if (exactCase.length === 1) {
    return { path: exactCase[0], exists: true, ambiguous: false };
  }
  const ranked = rankCandidates(
    exactCase.length > 0 ? exactCase : all,
    fromPage,
  );
  return { path: ranked[0], exists: true, ambiguous: true, candidates: ranked };
}

function distinctTargets(matches: SuffixCandidate[]): Path[] {
  return [...new Set(matches.map(({ target }) => target))];
}
