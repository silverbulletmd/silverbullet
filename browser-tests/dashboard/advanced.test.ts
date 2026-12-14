import { expect, origin, test } from "../fixtures.ts";

test("Advanced lists, validates, and saves each added or removed allowed internal host", async ({
  page,
}) => {
  let config = {
    primaryUrl: null,
    serverName: "SilverBullet",
    runtimeApi: true,
    proxy: { allowHosts: ["nas.test"] },
  };
  const saves: unknown[] = [];
  await page.route("**/.dashboard/api/admin/server-config", (route) => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON();
      saves.push(body);
      config = { ...config, ...body };
    }
    return route.fulfill({ json: config });
  });
  await page.goto(`${origin}/.dashboard/settings?section=advanced`);
  await expect(page.getByText("Allowed internal hosts").first()).toBeVisible();
  await expect(page.getByText("nas.test", { exact: true })).toBeVisible();

  await page.getByLabel("Add a host").fill("http://printer.test");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByText(/without a scheme or path/)).toBeVisible();

  await page.getByLabel("Add a host").fill("localhost");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByText(/every local port/)).toBeVisible();

  await page.getByLabel("Add a host").fill("192.168.1.20:11434");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByText("Added 192.168.1.20:11434.")).toBeVisible();
  await page.getByRole("button", { name: "Remove nas.test" }).click();
  await expect(page.getByText("Removed nas.test.")).toBeVisible();
  await page.screenshot({
    path: process.env.ADVANCED_SCREENSHOT ?? "test-results/advanced.png",
  });
  expect(saves).toEqual([
    { proxy: { allowHosts: ["nas.test", "192.168.1.20:11434"] } },
    { proxy: { allowHosts: ["192.168.1.20:11434"] } },
  ]);
  await expect(page.getByRole("button", { name: "Save" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Security" })).toHaveAttribute(
    "href",
    /Administration\/Server\/Security/,
  );
});
