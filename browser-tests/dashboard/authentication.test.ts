import {
  expect,
  origin as insecureOrigin,
  secureOrigin as origin,
  test,
} from "../fixtures.ts";

const protection = {
  values: {
    enabled: true,
    limit: 10,
    time: 60,
    ipLimit: 30,
    ipTime: 60,
    pairLimit: 5,
    pairTime: 1,
    maxTime: 480,
    maxConcurrent: 4,
    maxKeys: 32768,
    trustedProxies: [] as string[],
  },
  managed: { ipLimit: "SB_LOCKOUT_IP_LIMIT" },
  possibleTunnel: "127.0.0.1",
};

test.beforeEach(async ({ page }) => {
  await page.route("**/api/admin/login-protection", (route) =>
    route.fulfill({ json: protection }),
  );
});

test("login protection respects managed fields, confirms proxy trust and restores defaults", async ({
  page,
}) => {
  const updates: unknown[] = [];
  await page.route("**/api/admin/login-protection", (route) => {
    if (route.request().method() === "GET") return route.fallback();
    const update = route.request().postDataJSON();
    updates.push(update);
    return route.fulfill({
      json: {
        ...protection,
        values: { ...protection.values, ...update.changes },
      },
    });
  });
  await page.goto(
    `${insecureOrigin}/.dashboard/settings?section=authentication`,
  );
  await expect(page.getByLabel("Failures per IP address")).toBeDisabled();
  await expect(page.getByText("SB_LOCKOUT_IP_LIMIT")).toBeVisible();
  await page.getByLabel("Failures per account", { exact: true }).fill("8");
  await page.getByText("Advanced settings").click();
  await expect(page.getByLabel("Counter entries")).toHaveCount(0);
  await page.getByLabel("Concurrent password checks").fill("3");
  await page.getByRole("button", { name: "Add 127.0.0.1" }).click();
  const save = page.getByRole("button", { name: "Save and trust proxies" });
  await expect(save).toBeEnabled();
  await page.getByLabel("Proxy IP addresses").fill("127.0.0.1, ::1");
  await expect(save).toBeEnabled();
  await expect(page.getByLabel(/I control these proxies/)).toHaveCount(0);
  await page.getByLabel("Proxy IP addresses").press("Enter");
  expect(updates).toHaveLength(0);
  await save.click();
  await expect(page.getByText("Login protection saved.")).toBeVisible();
  expect(updates).toEqual([
    {
      changes: {
        limit: 8,
        maxConcurrent: 3,
        trustedProxies: ["127.0.0.1", "::1"],
      },
      confirmProxies: true,
    },
  ]);
  await page.getByLabel("Failures per account", { exact: true }).fill("9");
  await page.getByRole("button", { name: "Restore defaults" }).click();
  await expect(page.getByText(/remove manually trusted proxies/)).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(updates).toHaveLength(1);
  await expect(
    page.getByLabel("Failures per account", { exact: true }),
  ).toHaveValue("9");
  await page.getByRole("button", { name: "Restore defaults" }).click();
  await page.getByRole("button", { name: "Confirm restore" }).click();
  await expect(
    page.getByLabel("Failures per account", { exact: true }),
  ).toHaveValue("10");
  expect(updates[1]).toEqual({ reset: true });
});

test("environment-managed Cloudflare and manual proxies are shown separately", async ({
  page,
}) => {
  await page.route("**/api/admin/login-protection", (route) =>
    route.fulfill({
      json: {
        values: {
          ...protection.values,
          trustedProxies: ["cloudflare", "127.0.0.1"],
        },
        managed: { trustedProxies: "SB_TRUSTED_PROXIES" },
      },
    }),
  );
  await page.goto(
    `${insecureOrigin}/.dashboard/settings?section=authentication`,
  );
  await page.getByText("Trusted proxies", { exact: true }).click();
  const cloudflare = page.getByLabel("Trust Cloudflare Proxy");
  await expect(cloudflare).toBeChecked();
  await expect(cloudflare).toBeDisabled();
  await expect(page.getByLabel("Proxy IP addresses")).toHaveValue("127.0.0.1");
  await expect(page.getByLabel("Proxy IP addresses")).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Save changes" }),
  ).toBeDisabled();
});

test("SSO is unavailable on an insecure HTTP origin", async ({ page }) => {
  await page.goto(
    `${insecureOrigin}/.dashboard/settings?section=authentication`,
  );
  expect(await page.evaluate(() => globalThis.isSecureContext)).toBe(false);
  await expect(page.getByText(/SSO requires HTTPS or localhost/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Set up SSO" })).toHaveCount(0);
});

test("wizard UI tests a saved draft before activation and preserves the local administrator", async ({
  page,
}) => {
  let draft: any = null;
  let active: any = null;
  const changes: string[] = [];
  const submittedSecrets: string[] = [];
  let testOutcome = "error";
  await page.route(`${origin}/.dashboard/**`, async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (pathname.endsWith("/api/admin/authentication") && method === "GET")
      return route.fulfill({
        json: {
          revision: draft ? 1 : 0,
          enabled: !!active,
          active,
          draft,
          tested: false,
        },
      });
    if (pathname.endsWith("/authentication/draft")) {
      changes.push("save");
      const submitted = route.request().postDataJSON();
      expect(submitted).not.toHaveProperty("preset");
      submittedSecrets.push(submitted.clientSecret);
      draft = {
        ...submitted,
        clientSecret: "",
        hasClientSecret: true,
        providerId: "fixture-provider",
      };
      return route.fulfill({ json: { revision: 1 } });
    }
    if (pathname.endsWith("/authentication/test") && method === "POST") {
      changes.push("test");
      return route.fulfill({
        json: {
          id: "fixture-test",
          proof: "fixture-proof",
          url: `${origin}/provider-test`,
        },
      });
    }
    if (pathname.endsWith("/authentication/test/fixture-test"))
      return route.fulfill({
        json: {
          status: testOutcome,
          error: testOutcome === "error" ? "Email is not verified" : undefined,
          email: "fixture-user@example.test",
          emailVerified: true,
          admissionAllowed: true,
          provisionedUsername: null,
        },
      });
    if (pathname.endsWith("/authentication/activate")) {
      expect(route.request().postDataJSON().revision).toBe(1);
      changes.push("activate");
      active = draft;
      return route.fulfill({ json: {} });
    }
    return route.fallback();
  });
  await page.goto(`${origin}/.dashboard/settings?section=authentication`);
  expect(await page.evaluate(() => globalThis.isSecureContext)).toBe(true);
  await page.getByRole("button", { name: "Set up SSO" }).click();
  await expect(
    page.getByLabel("Provider", { exact: true }).locator("option"),
  ).toHaveText(["Google Workspace", "Microsoft Entra ID", "OpenID Connect"]);
  await page.getByLabel("Provider", { exact: true }).selectOption("entra");
  await page
    .getByLabel("Tenant ID")
    .fill("11111111-2222-3333-4444-555555555555");
  await expect(page.getByLabel("Issuer URL")).toHaveValue(
    "https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0",
  );
  await expect(page.getByLabel("Issuer URL")).toHaveAttribute("readonly", "");
  await page.getByLabel("Provider", { exact: true }).selectOption("oidc");
  await page.getByLabel("Issuer URL").fill("https://provider.test");
  await page.getByLabel("Server address").fill(origin);
  await page.getByLabel("Client ID", { exact: true }).fill("fixture-client");
  await page
    .getByLabel("Client secret", { exact: true })
    .fill("fixture-secret");
  await expect(page.getByLabel("Callback URL")).toHaveValue(
    `${origin}/.auth/central/oidc/callback`,
  );
  await expect(page.getByRole("button", { name: "Enable SSO" })).toHaveCount(0);
  await page.getByRole("button", { name: "Save and test sign-in" }).click();
  await expect(
    page.getByText("Email is not verified", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Enable SSO" })).toHaveCount(0);
  expect(changes).toEqual(["save", "test"]);
  testOutcome = "success";
  await page.getByRole("button", { name: "Save and test sign-in" }).click();
  await expect(
    page.getByText("fixture-user@example.test", { exact: true }),
  ).toBeVisible();
  expect(changes).toEqual(["save", "test", "save", "test"]);
  await page
    .getByLabel("Sign-in button label")
    .fill("Continue with Example SSO");
  await expect(page.getByRole("button", { name: "Enable SSO" })).toHaveCount(0);
  await page.getByRole("button", { name: "Save and test sign-in" }).click();
  await expect(page.getByRole("button", { name: "Enable SSO" })).toBeVisible();
  await expect(
    page.getByText("Only accounts added by an administrator can sign in.", {
      exact: true,
    }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Enable SSO" }).click();
  await expect(
    page.getByText("SSO is enabled.", { exact: true }),
  ).toBeVisible();
  expect(changes).toEqual([
    "save",
    "test",
    "save",
    "test",
    "save",
    "test",
    "activate",
  ]);
  expect(submittedSecrets).toEqual(["fixture-secret", "", ""]);
  await page.getByRole("button", { name: "Profile menu" }).click();
  await expect(page.getByText("fixture-admin", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(page.getByLabel("Client secret", { exact: true })).toHaveValue(
    "",
  );
  await expect(
    page.getByLabel("Client secret", { exact: true }),
  ).toHaveAttribute("placeholder", "Saved secret — leave blank to keep");
});
