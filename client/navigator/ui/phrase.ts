/**
 * Phrase-level mechanics of the filter input: hashtag pre-filtering, and the
 * two path-completion gestures. All pure, all off the panel's own state, so
 * they stay testable and stay out of the keystroke hot path's way.
 */

import { extractHashtag } from "../../../plug-api/lib/tags.ts";
import type { Row } from "../types.ts";

// The markdown tag syntax, copied rather than imported from
// `client/markdown_parser/constants.ts` so reading one regex doesn't pull the
// markdown parser into the panel.
const TAG_SOURCE =
  /#(?:(?:\d*[^\d\s!@#$%^&*(),.?":{}|<>\\][^\s!@#$%^&*(),.?":{}|<>\\]*)|(?:<[^>\n]+>))/
    .source;
const TAG_TOKEN_SOURCE = `!?(?:${TAG_SOURCE})`;
const tagTokenRegex = new RegExp(TAG_TOKEN_SOURCE, "g");

export type PhraseParts = {
  /** Bare tag names the phrase named, without their `#`. */
  tags: string[];
  /** Bare tag names prefixed with `!#` to exclude. */
  excludedTags: string[];
  /** What is left to rank against, with the tags taken out. */
  rest: string;
};

/**
 * Splits `meeting #work !#archive` into include/exclude tag filters and the
 * phrase to fuzzy-match.
 */
export function splitHashtags(phrase: string): PhraseParts {
  const matches = phrase.match(tagTokenRegex);
  if (!matches) return { tags: [], excludedTags: [], rest: phrase };
  const tags: string[] = [];
  const excludedTags: string[] = [];
  for (const match of matches) {
    if (match.startsWith("!")) {
      excludedTags.push(extractHashtag(match.slice(1)));
    } else {
      tags.push(extractHashtag(match));
    }
  }
  return {
    tags,
    excludedTags,
    rest: phrase.replaceAll(tagTokenRegex, "").trim(),
  };
}

/**
 * Whether a row carries every named tag and none of the excluded tags.
 * Prefix matching: `#meet` finds `#meeting`. A row with no tags at all fails
 * closed when include tags are given, so a tagged phrase never falls back to
 * the whole space.
 */
export function matchesTags(
  row: Row,
  tags: string[],
  excludedTags: string[] = [],
): boolean {
  if (tags.length === 0 && excludedTags.length === 0) return true;
  const own = row.obj?.tags;
  const rowTags = Array.isArray(own)
    ? own.filter((it: unknown): it is string => typeof it === "string")
    : undefined;
  if (tags.length > 0) {
    if (!rowTags) return false;
    if (!tags.every((tag) => rowTags.some((it) => it.startsWith(tag)))) {
      return false;
    }
  }
  if (excludedTags.length > 0 && rowTags) {
    if (excludedTags.some((tag) => rowTags.some((it) => it.startsWith(tag)))) {
      return false;
    }
  }
  return true;
}

/**
 * What `Space` on an empty phrase inserts: the folder the current path sits
 * in, or -- at the root, where there is no folder -- the current page's own
 * name as a folder.
 */
export function folderPrefix(path: string): string {
  const withoutExtension = path.replace(/\.md$/, "");
  const parts = withoutExtension.split("/");
  const folder = parts.slice(0, -1).join("/");
  return `${folder || parts[parts.length - 1] || ""}/`;
}

/**
 * Which row `Alt-Space` completes against. The top-ranked row is the natural
 * candidate, but once the phrase equals its name that row has nothing left to
 * offer -- and stopping there would strand the walk one level above a deeper
 * hierarchy. So the first row that can actually extend the phrase wins, and
 * the top row is only the fallback (which is also what keeps the "phrase
 * matches nothing by prefix" case working -- see `completeSegment`).
 */
export function completionCandidate(
  names: string[],
  value: string,
): string | undefined {
  const typed = value.trimEnd().toLowerCase();
  const deeper = names.find(
    (name) =>
      name.length > typed.length && name.toLowerCase().startsWith(typed),
  );
  return deeper ?? names[0];
}

/**
 * What `Alt-Space` completes the phrase to, given the candidate row's name:
 * the next `/`-separated segment of it, or -- when the phrase isn't a prefix
 * of that name at all -- the name's first segment. Returns undefined when
 * there is nothing to complete to.
 */
export function completeSegment(
  value: string,
  candidate: string | undefined,
): string | undefined {
  if (!candidate) return undefined;
  const typed = value.trimEnd();
  if (!candidate.toLowerCase().startsWith(typed.toLowerCase())) {
    return `${candidate.split("/")[0]}/`;
  }
  const nextSlash = candidate.indexOf("/", typed.length + 1);
  return nextSlash === -1 ? candidate : candidate.slice(0, nextSlash);
}
