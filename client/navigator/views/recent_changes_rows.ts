import type { FeedEntry } from "@silverbulletmd/silverbullet/type/revisions";
import type { Description } from "../../../plug-api/ui/description.ts";
import { PATH_SLASH } from "./revisions.ts";

export type ChangeRow = {
  /** Tree path: "<day label>/<entry key>", "<day label>" or "@more". */
  name: string;
  label: string;
  entry?: FeedEntry;
  /** Who made the change, as the people chip and preview header say it. */
  peopleText?: string;
  people?: string[];
};

export const MORE = "@more";

export const pageName = (path: string) => path.replace(/\.md$/, "");

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

/** Day heading for a unix-seconds timestamp, in local time. */
export function dayLabel(timestamp: number, now: Date): string {
  const d = new Date(timestamp * 1000);
  if (sameDay(d, now)) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(d, yesterday)) return "Yesterday";
  return d.toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}

export function peopleLabel(people: string[], me?: string): string {
  return people
    .map((p) =>
      p === "External" ? "outside SilverBullet" : p === me ? "you" : p,
    )
    .join(", ");
}

export function entryDescription(entry: FeedEntry): string | undefined {
  // A delete is one commit's act: no headings, and no burst to describe.
  if (entry.kind === "delete") return undefined;
  const parts: string[] = [];
  if (entry.headings.length) {
    parts.push(entry.headings.join(" · "));
    if (entry.moreHeadings > 0) parts.push(`+${entry.moreHeadings} more`);
  }
  if (entry.isNew) {
    parts.push("new page");
  } else if (entry.saves > 1) {
    const secs = entry.timestamp - entry.firstTimestamp;
    const span = secs < 60 ? "<1 min" : `${Math.round(secs / 60)} min`;
    parts.push(`${entry.saves} saves over ${span}`);
  }
  return parts.length ? parts.join(" · ") : undefined;
}

/** An added line without its leading Markdown marker (heading, bullet,
 * number, task box), so it reads as text in a one-line description. */
function plainLine(line: string): string {
  return line
    .trim()
    .replace(/^#{1,6}\s+/, "")
    .replace(/^(?:[*+-]|\d+[.)])\s+/, "")
    .replace(/^\[[ xX]\]\s+/, "");
}

/** The row's description: headings and burst note as its label, then the
 * first added lines. A tree row's `summary` would replace the page name, so
 * the excerpt goes here instead. */
export function rowDescription(entry: FeedEntry): Description | undefined {
  const note = entryDescription(entry);
  // An added heading already shows in the label.
  const excerpt = entry.excerpt
    .map(plainLine)
    .filter((line) => line && !entry.headings.includes(line))
    .join(" · ");
  if (note && excerpt) return { label: note, text: excerpt };
  return note ?? (excerpt || undefined);
}

export function entryLabel(entry: FeedEntry): string {
  if (entry.kind === "rename" && entry.from) {
    return `${pageName(entry.from)} → ${pageName(entry.path)}`;
  }
  return pageName(entry.path);
}

function credit(people: string[], me?: string) {
  const peopleText = peopleLabel(people, me);
  return { peopleText, people: [...people, peopleText] };
}

/** Day folder rows with their entry rows, then a load-more row if `more`.
 * `me` is the signed-in account's name, credited as "you". */
export function toRows(
  entries: FeedEntry[],
  more: boolean,
  now: Date,
  me?: string,
): ChangeRow[] {
  const rows: ChangeRow[] = [];
  let lastDay: string | undefined;
  for (const entry of entries) {
    const day = dayLabel(entry.timestamp, now);
    if (day !== lastDay) {
      rows.push({ name: day, label: day });
      lastDay = day;
    }
    // A commit that renames a page and edits it yields a rename and an edit
    // with the same revision and path, so the kind keeps their rows apart.
    rows.push({
      name: `${day}/${entry.toRev}:${entry.kind}:${entry.path.replaceAll("/", PATH_SLASH)}`,
      label: entryLabel(entry),
      entry,
      ...credit(entry.people, me),
    });
  }
  if (more) rows.push({ name: MORE, label: "Load more" });
  return rows;
}
