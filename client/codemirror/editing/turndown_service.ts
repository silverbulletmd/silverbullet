// @ts-expect-error - No type definitions available for this package
import { tables, taskListItems } from "@joplin/turndown-plugin-gfm";
import TurndownService from "turndown";

export function createTurndownService(): { turndown(html: string): string } {
  const svc = new TurndownService({
    hr: "---",
    codeBlockStyle: "fenced",
    headingStyle: "atx",
    emDelimiter: "*",
    bulletListMarker: "*", // Duh!
    strongDelimiter: "**",
    linkStyle: "inlined",
  });
  svc.use(taskListItems);
  svc.use(tables);
  return svc;
}
