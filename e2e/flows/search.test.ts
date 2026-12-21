import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentPage, navInput, openPicker } from "../fixtures/actions.ts";
import {
  ADMIN_PASSWORD,
  ADMIN_USER,
  expect,
  gotoSilverBulletPage,
  shiftChord,
  test,
} from "../fixtures/core.ts";

test.describe("search", () => {
  test.use({
    spaceFiles: {
      "index.md": "# Welcome\n",
      "Garden.md": "# Garden\nWater the basil every morning.\n",
      "Kitchen.md":
        "# Kitchen\nPesto needs garlic. See [[index]] and [[Garden]].\n",
      "Library/Mine/Tooling.md": "# Tooling\nThe pruning shears live here.\n",
    },
  });

  test("finds a page by its words and opens it at the match", async ({
    sbPage: page,
  }) => {
    const related = page.locator('[data-view="std.relatedPages"]');
    await expect(related.getByRole("link", { name: "Garden" })).toHaveAttribute(
      "data-ref",
      "Garden@9",
    );
    await expect(
      related.getByRole("link", { name: "Kitchen" }),
    ).toHaveAttribute("data-ref", "Kitchen@34");
    const frame = await openPicker(page, shiftChord("f"), "Content");
    await navInput(page).fill("basil morning");
    const row = frame.locator(".sb-nav-row", { hasText: "Garden" }).first();
    await expect(row).toBeVisible({ timeout: 20_000 });
    await expect(row.locator(".sb-nav-description mark").first()).toBeVisible();
    await expect(
      frame.locator(".sb-nav-row", { hasText: "Kitchen" }),
    ).toHaveCount(0);
    await row.click();
    await expect(currentPage(page)).toHaveValue("Garden");

    // Reopening brings back the query, selected, and its results.
    const again = await openPicker(page, shiftChord("f"), "Content");
    const input = navInput(page);
    await expect(input).toHaveValue("basil morning");
    await expect(
      again.locator(".sb-nav-row", { hasText: "Garden" }).first(),
    ).toBeVisible({ timeout: 20_000 });
    await expect
      .poll(() =>
        input.evaluate((el: HTMLInputElement) => [
          el.selectionStart,
          el.selectionEnd,
        ]),
      )
      .toEqual([0, "basil morning".length]);
  });

  test("each segment searches its own scope: Library finds Library pages", async ({
    sbPage: page,
  }) => {
    const frame = await openPicker(page, shiftChord("f"), "Content");
    await frame.getByRole("radio", { name: "Library" }).click();
    await navInput(page).fill("pruning shears");
    await expect(
      frame.locator(".sb-nav-row", { hasText: "Tooling" }).first(),
    ).toBeVisible({ timeout: 20_000 });
    await expect(frame.locator(".sb-nav-error")).toHaveCount(0);
    // Content leaves Library pages out
    await frame.getByRole("radio", { name: "Content" }).click();
    await expect(
      frame.locator(".sb-nav-row", { hasText: "Tooling" }),
    ).toHaveCount(0);
    await expect(frame.locator(".sb-nav-error")).toHaveCount(0);
  });
});

test.describe("semantic search on a multi-user server", () => {
  let root: string;
  let models: Server;
  // Read by the `serverEnv` fixture, which runs after `beforeAll`.
  let modelEnv: Record<string, string> = {};

  test.beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "sb-semantic-"));
    const modelDir = join(root, "model");
    execFileSync("./target/debug/examples/write_tiny_model", [modelDir], {
      cwd: join(import.meta.dirname, "../.."),
      stdio: "pipe",
    });
    // The tiny model is served from here: the journey never touches the network.
    models = createServer(async (req, res) => {
      const name = (req.url ?? "").replace(/^\/test\/tiny\/resolve\/0\//, "");
      if (
        !["model.safetensors", "tokenizer.json", "config.json"].includes(name)
      ) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200).end(await readFile(join(modelDir, name)));
    });
    await new Promise<void>((resolve) =>
      models.listen(0, "127.0.0.1", resolve),
    );
    modelEnv = {
      SB_SEARCH_TEST_MODEL_DIR: modelDir,
      SB_SEARCH_TEST_MODEL_URL: `http://127.0.0.1:${(models.address() as AddressInfo).port}`,
    };
  });

  test.afterAll(async () => {
    await new Promise<void>((resolve) => models?.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  test.use({
    provisionAdmin: true,
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads a fixture's dependencies from this pattern.
    serverEnv: async ({}, use) => use(modelEnv),
    spaceFiles: {
      "spaces.json": JSON.stringify({
        garden: {
          name: "Garden",
          folder: "garden",
          binding: { prefix: "/garden" },
          indexPage: "index",
        },
      }),
      "garden/index.md": "# Garden\n",
      "garden/Basil.md": "# Basil\nWater the basil every morning.\n",
      "garden/Pesto.md": "# Pesto\nPesto needs garlic.\n",
    },
  });

  test("an administrator turns on semantic search and finds a page by meaning", async ({
    sbServer,
    page,
  }) => {
    const base = sbServer.url;
    test.setTimeout(120_000);
    await page.goto(`${base}/.dashboard/login`);
    await page.getByLabel("Username").fill(ADMIN_USER);
    await page.getByLabel("Password", { exact: true }).fill(ADMIN_PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL(`${base}/.dashboard/`);

    // Make the fixture the default so enabling search cannot download real weights.
    await page.route("**/.dashboard/api/admin/search", async (route) => {
      const response = await route.fetch();
      const overview = await response.json();
      overview.catalog = overview.catalog.filter(
        (model: { id: string }) => model.id === "test-tiny",
      );
      await route.fulfill({ response, json: overview });
    });
    await page.goto(`${base}/.dashboard/settings?section=search`);
    const toggle = page.getByLabel("Enable semantic search");
    await expect(page.getByText(/Tiny test model/)).toBeVisible();
    page.once("dialog", (dialog) => void dialog.dismiss());
    await toggle.click();
    await expect(toggle).not.toBeChecked();

    const question = new Promise<string>((resolve) =>
      page.once("dialog", async (dialog) => {
        resolve(dialog.message());
        await dialog.accept();
      }),
    );
    await toggle.click();
    await expect(toggle).toBeChecked();
    expect(await question).toContain("Turn on semantic search");
    const card = page.locator(".sb-search-model-card");
    await expect(card.getByText("Ready", { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await expect(
      page.getByRole("link", { name: "Model page ↗" }),
    ).toHaveAttribute("href", "https://example.com/test-tiny");
    // Index progress is on the Status page, one link away.
    await expect(page.locator(".sb-search-spaces")).toHaveCount(0);
    await page.getByRole("link", { name: "Status → Search" }).click();
    await expect(page).toHaveURL(`${base}/.dashboard/status?section=search`);
    // The spaces table shows the garden space building both indexes.
    const row = page.locator(".sb-search-spaces tr", { hasText: "Garden" });
    await expect(row).toBeVisible();
    await expect(row.locator('td[data-kind="fullText"]')).toContainText(
      "Ready",
      { timeout: 60_000 },
    );
    await expect(row.locator('td[data-kind="semantic"]')).toContainText(
      "Ready",
      {
        timeout: 60_000,
      },
    );

    // The garden space follows the server's default: semantic search is on.
    await page.goto(`${base}/.dashboard/garden?section=search`);
    await expect(
      page.getByText(
        "On by default for this server's search model (Tiny test model).",
      ),
    ).toBeVisible();
    await expect(page.getByLabel("Semantic search")).toBeChecked();
    const status = page.getByRole("status");
    await expect(status.getByText("Semantic index")).toBeVisible();
    await expect(
      status.locator('[data-kind="semantic"]').getByText(/^Ready · 3 pages/),
    ).toBeVisible({
      timeout: 60_000,
    });

    page.once("dialog", (dialog) => {
      expect(dialog.message()).toBe(
        "Are you sure you want to rebuild the search index?",
      );
      void dialog.accept();
    });
    await page.getByRole("button", { name: "Rebuild search index" }).click();
    await expect(status.getByText(/^Ready · 3 pages/)).toHaveCount(2, {
      timeout: 60_000,
    });

    await gotoSilverBulletPage(
      page,
      { ...sbServer, url: `${base}/garden` },
      "index",
    );
    const frame = await openPicker(page, shiftChord("f"), "Content");
    await expect(frame.locator("select.sb-nav-dropdown option")).toHaveText([
      "Semantic",
      "All words",
      "Exact phrase",
    ]);
    await navInput(page).fill("basil morning");
    await expect(
      frame.locator(".sb-nav-row", { hasText: "Basil" }).first(),
    ).toBeVisible({ timeout: 20_000 });

    // The Related Pages panel at the bottom of a page lists the pages
    // closest in meaning to it, never the page itself.
    await gotoSilverBulletPage(
      page,
      { ...sbServer, url: `${base}/garden` },
      "Basil",
    );
    const related = page.locator(
      '.sb-page-slot-page-bottom [data-view="std.relatedPages"]',
    );
    await expect(related.getByRole("link", { name: "Pesto" })).toBeVisible({
      timeout: 20_000,
    });
    await expect(related).toContainText("Similar topic");
    await expect(related.getByRole("link", { name: "Basil" })).toHaveCount(0);
  });
});
