import { createHash, randomBytes } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import { adminApi, test } from "../fixtures/authenticated.ts";
import {
  ADMIN_PASSWORD,
  ADMIN_USER,
  expect,
  getFreePort,
  waitForEditorReady,
} from "../fixtures/core.ts";

test.skip(
  !!process.env.SB_E2E_HOST,
  "MCP loopback redirects are not part of LAN HTTP mode.",
);

const base64url = (bytes: Buffer) => bytes.toString("base64url");

async function mcpCall(
  origin: string,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
) {
  const response = await fetch(`${origin}/.mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  return {
    status: response.status,
    text: response.ok ? await response.text() : "",
  };
}

const mcpHelp = (origin: string, token: string) =>
  mcpCall(origin, token, "help");

/** A self-registered app, and the consent URL for it with a fresh PKCE pair. */
async function startAuthorization(origin: string) {
  const redirectUri = `http://127.0.0.1:${await getFreePort()}/callback`;
  const registration = await fetch(`${origin}/.auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Self-registered app",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  expect(registration.status).toBe(201);
  const { client_id: clientId } = await registration.json();
  const verifier = base64url(randomBytes(32));
  const state = base64url(randomBytes(12));
  const authorizeUrl = `${origin}/.auth/mcp/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    scope: "mcp",
    resource: `${origin}/.mcp`,
    code_challenge: base64url(createHash("sha256").update(verifier).digest()),
    code_challenge_method: "S256",
  })}`;
  return { clientId, redirectUri, verifier, state, authorizeUrl };
}

async function exchangeCode(
  origin: string,
  app: { clientId: string; redirectUri: string; verifier: string },
  code: string,
): Promise<string> {
  const exchange = await fetch(`${origin}/.auth/mcp/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: app.verifier,
      redirect_uri: app.redirectUri,
      client_id: app.clientId,
      resource: `${origin}/.mcp`,
    }),
  });
  expect(exchange.status).toBe(200);
  return (await exchange.json()).access_token;
}

async function signIn(page: Page) {
  await expect(page).toHaveURL(/\/\.dashboard\/login\?next=/);
  await page.getByLabel("Username", { exact: true }).fill(ADMIN_USER);
  await page.getByLabel("Password", { exact: true }).fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

test("an MCP client is connected to the ticked spaces only, then revoked", async ({
  adminPage: page,
  sbServer,
}) => {
  const origin = sbServer.url;
  await adminApi(page, sbServer, "PUT", "server-config", { mcp: true });
  await adminApi(page, sbServer, "POST", "spaces", {
    name: "Garden",
    binding: { prefix: "/garden" },
  });
  await adminApi(page, sbServer, "POST", "spaces", {
    name: "Recipes",
    binding: { prefix: "/recipes" },
  });
  await page.context().clearCookies();

  const app = await startAuthorization(origin);
  const { redirectUri, state } = app;
  await page.goto(app.authorizeUrl);
  await signIn(page);

  const consent = page.locator("main");
  await expect(consent).toContainText("Self-registered app");
  await expect(consent).toContainText("It will return to this computer");
  await expect(page.getByLabel("Garden", { exact: true })).toBeChecked();
  await page.getByLabel("Recipes", { exact: true }).uncheck();

  const callback = page.waitForRequest((request) =>
    request.url().startsWith(redirectUri),
  );
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  const returned = new URL((await callback).url());
  const code = returned.searchParams.get("code");
  expect(code).toBeTruthy();
  expect(returned.searchParams.get("state")).toBe(state);
  // No RFC 9207 `iss`: Claude.ai rejects callbacks that carry it.
  expect(returned.searchParams.has("iss")).toBe(false);

  const token = await exchangeCode(origin, app, code!);

  const help = await mcpHelp(origin, token);
  expect(help.status).toBe(200);
  expect(help.text).toContain("| Space | id | Runtime |");
  expect(help.text).toContain("Garden");
  expect(help.text).not.toContain("manual");
  expect(help.text).not.toContain("Recipes");

  await page.goto(`${origin}/.dashboard/profile`);
  await page.getByRole("link", { name: "Connected apps", exact: true }).click();
  const row = page.getByRole("row", { name: /Self-registered app/ });
  await expect(row).toContainText("Garden");
  page.once("dialog", (dialog) => void dialog.accept());
  await row.getByRole("button", { name: "Revoke" }).click();
  await expect(page.getByText("No apps are connected.")).toBeVisible();
  expect((await mcpHelp(origin, token)).status).toBe(401);
});

test("agent edits show under the person and label", async ({
  adminPage: page,
  sbServer,
}) => {
  test.setTimeout(90_000);
  const origin = sbServer.url;
  await adminApi(page, sbServer, "PUT", "server-config", { mcp: true });
  for (const name of ["Garden", "Recipes", "Journal"]) {
    await adminApi(page, sbServer, "POST", "spaces", {
      name,
      binding: { prefix: `/${name.toLowerCase()}` },
      revisions: "managed",
    });
  }
  await page.context().clearCookies();

  const app = await startAuthorization(origin);
  await page.goto(app.authorizeUrl);
  await signIn(page);

  const garden = page.getByLabel("Access to Garden");
  await expect(garden).toHaveValue("write");
  await garden.selectOption("read");
  await expect(page.getByLabel("Access to Recipes")).toHaveValue("write");
  await page.getByLabel("Journal", { exact: true }).uncheck();

  const show = page.getByLabel("Mark changes made by this app");
  const label = page.getByLabel("Shown as");
  const preview = page.locator("#sb-attribution-preview");
  await expect(show).toBeChecked();
  await expect(label).toHaveValue("Self-registered app");
  await expect(preview).toHaveText(`${ADMIN_USER} (Self-registered app)`);
  await show.uncheck();
  await expect(label).toBeDisabled();
  await expect(preview).toHaveText(ADMIN_USER);
  await show.check();
  await label.fill("Notes Helper");
  await expect(preview).toHaveText(`${ADMIN_USER} (Notes Helper)`);

  const callback = page.waitForRequest((request) =>
    request.url().startsWith(app.redirectUri),
  );
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  const code = new URL((await callback).url()).searchParams.get("code");
  const token = await exchangeCode(origin, app, code!);

  const help = await mcpHelp(origin, token);
  expect(help.text).toContain("Garden");
  expect(help.text).toContain("read-only for this connection");
  const refused = await mcpCall(origin, token, "write", {
    space: "Garden",
    page: "Planting",
    content: "Tomatoes\n",
  });
  expect(refused.text).toContain("read-only for this connection");
  const written = await mcpCall(origin, token, "write", {
    space: "Recipes",
    page: "Soup",
    content: "Leeks\n",
  });
  expect(written.text).toContain("Wrote Soup");

  const grants = await page.request.get(`${origin}/.dashboard/api/mcp/grants`);
  expect(grants.ok()).toBe(true);
  const [grant] = await grants.json();
  expect(grant.clientName).toBe("Self-registered app");
  expect(grant.attribution).toEqual({ show: true, label: "Notes Helper" });
  const spaces: { id: string; name: string; access: string }[] = grant.spaces;
  expect(spaces.map(({ name, access }) => [name, access]).sort()).toEqual([
    ["Garden", "read"],
    ["Recipes", "write"],
  ]);

  await page.goto(`${origin}/recipes/Soup?headless=1`);
  const editor = page.locator(".cm-content");
  await expect(editor).toContainText("Leeks");
  await waitForEditorReady(page);
  const caret = page.locator(".sb-external-caret");
  const latestAuthor = async () => {
    const snapshot = await page.request.post(`${origin}/recipes/.revisions/`);
    expect(snapshot.ok()).toBe(true);
    const log = await page.request.get(`${origin}/recipes/.revisions/Soup.md`);
    expect(log.ok()).toBe(true);
    return (await log.json()).revisions[0].author;
  };

  const edit = (oldText: string, newText: string) =>
    mcpCall(origin, token, "edit", {
      space: "Recipes",
      page: "Soup",
      edits: [{ oldText, newText }],
    });
  expect((await edit("Leeks", "Leeks and potatoes")).text).toContain(
    "Applied 1 edit(s) to Soup.",
  );
  await expect(editor).toContainText("Leeks and potatoes");
  await expect(caret).toHaveAttribute(
    "data-source",
    `${ADMIN_USER} (Notes Helper)`,
  );
  expect(await latestAuthor()).toBe(`${ADMIN_USER} (Notes Helper)`);

  // Later changes go through the grant editor under Account → Connected apps.
  const dashboard = await page.context().newPage();
  const editGrant = async (change: (form: Locator) => Promise<void>) => {
    await dashboard.goto(`${origin}/.dashboard/profile`);
    await dashboard
      .getByRole("link", { name: "Connected apps", exact: true })
      .click();
    await dashboard
      .getByRole("row", { name: /Self-registered app/ })
      .getByRole("button", { name: "Edit" })
      .click();
    const form = dashboard.getByRole("form", {
      name: "Edit Self-registered app",
    });
    await expect(form.getByLabel("Shown as")).toBeVisible();
    await change(form);
    await form.getByRole("button", { name: "Save" }).click();
    await expect(form).toBeHidden();
  };
  await editGrant(async (form) => {
    const show = form.getByLabel("Mark changes made by this app");
    await expect(show).toBeChecked();
    await expect(form.getByLabel("Shown as")).toHaveValue("Notes Helper");
    await expect(form.getByText("Changes will show as")).toContainText(
      `${ADMIN_USER} (Notes Helper)`,
    );
    await expect(form.getByLabel("Access to Garden")).toHaveValue("read");
    await show.uncheck();
    await expect(form.getByText("Changes will show as")).toHaveText(
      `Changes will show as ${ADMIN_USER}`,
    );
  });
  expect((await edit("potatoes", "potatoes and thyme")).text).toContain(
    "Applied 1 edit(s) to Soup.",
  );
  await expect(editor).toContainText("potatoes and thyme");
  await expect(caret).toHaveAttribute("data-source", ADMIN_USER);
  expect(await latestAuthor()).toBe(ADMIN_USER);

  const journal = { space: "Journal", page: "Today", content: "Rain\n" };
  expect((await mcpCall(origin, token, "write", journal)).text).toContain(
    "not available",
  );
  await editGrant(async (form) => {
    // The hidden label is kept for when it is shown again.
    await expect(
      form.getByLabel("Mark changes made by this app"),
    ).not.toBeChecked();
    await expect(form.getByLabel("Shown as")).toBeDisabled();
    await expect(form.getByLabel("Shown as")).toHaveValue("Notes Helper");
    await form.getByLabel("Journal", { exact: true }).check();
    await expect(form.getByLabel("Access to Journal")).toHaveValue("write");
  });
  expect((await mcpCall(origin, token, "write", journal)).text).toContain(
    "Wrote Today",
  );
});
