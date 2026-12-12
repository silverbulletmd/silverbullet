import { expect, test } from "vitest";
import type { McpGrant, McpGrantableSpace } from "./api.ts";
import {
  attributionPreview,
  grantEditChange,
  grantEditState,
  mcpEndpointUrl,
  mcpSetupSnippets,
} from "./mcp.ts";

const ORIGIN = "https://notes.example.test";

test("the endpoint is /.mcp on the page origin", () => {
  expect(mcpEndpointUrl(ORIGIN)).toBe("https://notes.example.test/.mcp");
});

test("setup snippets point clients at the endpoint", () => {
  const url = mcpEndpointUrl(ORIGIN);
  expect(mcpSetupSnippets(url)).toEqual({
    codex: `codex mcp add silverbullet --url ${url}\ncodex mcp login silverbullet`,
    claudeCode: `claude mcp add --transport http silverbullet ${url}`,
    connector: `In Claude.ai or ChatGPT, add a custom connector with the URL ${url}. The server must be reachable over HTTPS.`,
  });
});

const GRANT: McpGrant = {
  id: "g1",
  username: "ada",
  person: "Ada Lovelace",
  clientName: "Notes Helper",
  clientKind: "cimd",
  verifiedHost: "helper.example.test",
  redirectHost: "helper.example.test",
  spaces: [
    { id: "s-notes", name: "Notes", access: "write" },
    { id: "s-wiki", name: "Wiki", access: "write" },
  ],
  scope: "mcp",
  attribution: { show: true, label: "Notes Helper" },
  createdAt: "2026-12-01T10:00:00Z",
  lastUsedAt: null,
};

const OFFERED: McpGrantableSpace[] = [
  { id: "s-notes", name: "Notes", writable: true },
  { id: "s-recipes", name: "Recipes", writable: true },
  { id: "s-wiki", name: "Wiki", writable: false },
];

test("the edit form starts from the grant, within what can be granted", () => {
  expect(grantEditState(GRANT, OFFERED)).toEqual({
    spaces: [
      {
        id: "s-notes",
        name: "Notes",
        writable: true,
        chosen: true,
        access: "write",
      },
      {
        id: "s-recipes",
        name: "Recipes",
        writable: true,
        chosen: false,
        access: "write",
      },
      {
        id: "s-wiki",
        name: "Wiki",
        writable: false,
        chosen: true,
        access: "read",
      },
    ],
    show: true,
    label: "Notes Helper",
  });
});

test("switching a space to read and renaming the label builds the change", () => {
  const state = grantEditState(GRANT, OFFERED);
  state.spaces[0].access = "read";
  state.spaces[1].chosen = true;
  state.label = "Kitchen Helper";
  expect(grantEditChange(state)).toEqual({
    spaces: [
      { id: "s-notes", access: "read" },
      { id: "s-recipes", access: "write" },
      { id: "s-wiki", access: "read" },
    ],
    attribution: { show: true, label: "Kitchen Helper" },
  });
});

test("the preview names the person, with the label only when shown", () => {
  expect(attributionPreview("ada", true, " Notes Helper ")).toBe(
    "ada (Notes Helper)",
  );
  expect(attributionPreview("ada", false, "Notes Helper")).toBe("ada");
  expect(attributionPreview("ada", true, "  ")).toBe("ada");
});
