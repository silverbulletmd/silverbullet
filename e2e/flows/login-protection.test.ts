import { adminApi, test } from "../fixtures/authenticated.ts";
import { expect } from "../fixtures/core.ts";

test("admin login protection changes persist across reloads", async ({
  adminPage: page,
  sbServer,
}) => {
  await page.goto(`${sbServer.url}/.dashboard/settings?section=authentication`);
  const limit = page.getByLabel("Failures per account", { exact: true });
  await expect(limit).toHaveValue("10");
  await expect(page.getByLabel("Proxy IP addresses")).toBeHidden();
  await expect(page.getByLabel("Concurrent password checks")).toBeHidden();
  await limit.fill("7");
  await page.getByText("Trusted proxies", { exact: true }).click();
  const cf = page.getByLabel("Trust Cloudflare Proxy");
  await expect(cf).not.toBeChecked();
  await cf.check();
  await expect(page.getByLabel(/I confirm that these proxies/)).toHaveCount(0);
  await cf.uncheck();
  await expect(
    page.getByRole("button", { name: "Save changes" }),
  ).toBeEnabled();
  await cf.check();
  await page.getByRole("button", { name: "Save and trust proxies" }).click();
  await expect(page.getByText("Login protection saved.")).toBeVisible();
  await page.reload();
  await expect(limit).toHaveValue("7");
  await expect(cf).toBeChecked();
  expect(
    (await adminApi(page, sbServer, "GET", "login-protection")).values
      .trustedProxies,
  ).toEqual(["cloudflare"]);
  await expect(page.getByLabel("Failures per IP address")).toHaveValue("21");
  await page.getByRole("button", { name: "Restore defaults" }).click();
  await page.getByRole("button", { name: "Confirm restore" }).click();
  await expect(limit).toHaveValue("10");
  const { values } = await adminApi(page, sbServer, "GET", "login-protection");
  expect(values.ipLimit).toBe(30);
  expect(values.trustedProxies).toEqual([]);
});
