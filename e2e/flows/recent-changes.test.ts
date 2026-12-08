import { platform } from "node:os";
import { runCommandViaPalette } from "../fixtures/actions.ts";
import {
  expect,
  gotoSilverBulletPage,
  mod,
  test,
  waitForPersistedContent,
} from "../fixtures/core.ts";

// Revision commands are hidden from anonymous visitors, so the space needs an account.
test.use({
  spaceAccount: { username: "river", password: "harbor-password" },
  spaceRevisions: "managed",
  // The seed and the edit land within one hour, so they fold into one entry
  // for a new page; its excerpt is the first three added lines.
  spaceFiles: {
    "index.md": "First.\n",
    "Notes.md": "# Notes\n\n## Plans\n",
  },
});

const recentChangesKey =
  platform() === "darwin" ? "Control+Alt+h" : "Control+Alt+u";

test("recent changes lists an edited page, opens it, and docks", async ({
  page,
  sbServer,
}) => {
  await page.goto(sbServer.url);
  await page.getByLabel("Username", { exact: true }).fill("river");
  await page.getByLabel("Password", { exact: true }).fill("harbor-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.locator(".cm-editor")).toBeVisible();

  await gotoSilverBulletPage(page, sbServer, "Notes");
  await page.locator(".cm-content").click();
  await page.keyboard.press(`${mod}+End`);
  await page.keyboard.insertText("new plan\n");
  await waitForPersistedContent(
    sbServer,
    "Notes.md",
    "# Notes\n\n## Plans\nnew plan\n",
    page.request,
  );
  await runCommandViaPalette(page, "Revision: Create snapshot");

  await page.keyboard.press(recentChangesKey);
  const modal = page.locator('.sb-nav-root[data-slot="modal"]');
  await expect(modal.locator(".sb-nav-title")).toHaveText("Recent Changes");
  const row = modal.locator(".sb-nav-row", { hasText: "Notes" });
  await expect(row.locator(".sb-nav-primary")).toContainText("Notes");
  await expect(row).toContainText("Plans");
  await expect(row).toContainText("new plan");

  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(modal).toBeHidden();
  await expect.poll(() => page.url()).toContain("/Notes");

  await page.keyboard.press(recentChangesKey);
  await expect(modal.locator(".sb-nav-title")).toHaveText("Recent Changes");
  await modal.locator(".sb-dock-button").click();
  await page
    .locator(".sb-dock-menu-item", { hasText: "Right sidebar" })
    .click();
  await expect(page.locator(".sb-nav-root-rhs")).toBeVisible();

  await page.reload();
  await expect(page.locator(".sb-nav-root-rhs .sb-nav-title")).toHaveText(
    "Recent Changes",
    { timeout: 20_000 },
  );
});
