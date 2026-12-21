// @vitest-environment happy-dom
import { expect, test } from "vitest";
import type { Client } from "../../../client.ts";
import { renderRowMarkdown } from "./row_markdown.tsx";

/** Just enough of a client for inline Markdown with wiki links. */
function fakeClient(shortWikiLinks: boolean): Client {
  return {
    currentName: () => "index",
    config: {
      get: (key: string, fallback: unknown) =>
        key === "shortWikiLinks" ? shortWikiLinks : fallback,
    },
    space: {},
    clientSystem: { spaceLuaEnv: {} },
    ui: { viewState: { allPages: [] } },
  } as unknown as Client;
}

test("wiki links follow the space's shortWikiLinks setting by default", async () => {
  const el = await renderRowMarkdown(
    fakeClient(true),
    "See [[Shared/Team Roadmap]]",
  );
  expect(el?.textContent).toContain("Team Roadmap");
  expect(el?.textContent).not.toContain("Shared/Team Roadmap");
});

test("shortWikiLinks: false shows the full page path", async () => {
  const el = await renderRowMarkdown(
    fakeClient(true),
    "See [[Shared/Team Roadmap]]",
    undefined,
    { shortWikiLinks: false },
  );
  expect(el?.textContent).toContain("Shared/Team Roadmap");
});
