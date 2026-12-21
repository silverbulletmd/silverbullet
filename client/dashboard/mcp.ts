import type {
  McpGrant,
  McpGrantAccess,
  McpGrantableSpace,
  McpGrantChange,
} from "./api.ts";

export function mcpEndpointUrl(origin: string): string {
  return `${origin}/.mcp`;
}

export function mcpSetupSnippets(url: string): {
  codex: string;
  claudeCode: string;
  connector: string;
} {
  return {
    codex: `codex mcp add silverbullet --url ${url}\ncodex mcp login silverbullet`,
    claudeCode: `claude mcp add --transport http silverbullet ${url}`,
    connector: `In Claude.ai or ChatGPT, add a custom connector with the URL ${url}. The server must be reachable over HTTPS.`,
  };
}

export type GrantEditSpace = {
  id: string;
  name: string;
  writable: boolean;
  chosen: boolean;
  access: McpGrantAccess;
};

export type GrantEditState = {
  spaces: GrantEditSpace[];
  show: boolean;
  label: string;
};

/**
 * The grant editor's starting values. Only spaces the person can grant now
 * are offered, and write is lowered to read where they can no longer write,
 * so saving never asks for more than the server allows.
 */
export function grantEditState(
  grant: McpGrant,
  offered: McpGrantableSpace[],
): GrantEditState {
  return {
    spaces: offered.map((space) => {
      const current = grant.spaces.find((s) => s.id === space.id);
      const access: McpGrantAccess = !space.writable
        ? "read"
        : (current?.access ?? "write");
      return { ...space, chosen: current !== undefined, access };
    }),
    show: grant.attribution.show,
    label: grant.attribution.label,
  };
}

export function grantEditChange(state: GrantEditState): McpGrantChange {
  return {
    spaces: state.spaces
      .filter((space) => space.chosen)
      .map((space) => ({ id: space.id, access: space.access })),
    attribution: { show: state.show, label: state.label },
  };
}

export function attributionPreview(
  person: string,
  show: boolean,
  label: string,
): string {
  const text = label.trim();
  return show && text ? `${person} (${text})` : person;
}
