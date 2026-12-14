import { expect, origin, test } from "../fixtures.ts";

test.use({ viewport: { width: 390, height: 844 } });

test("on a phone the section picker draws its arrow inside the box", async ({
  page,
}) => {
  await page.route("**/.dashboard/api/admin/server-config", (route) =>
    route.fulfill({
      json: {
        primaryUrl: null,
        serverName: "SilverBullet",
        runtimeApi: true,
        proxy: { allowHosts: [] },
      },
    }),
  );
  await page.goto(`${origin}/.dashboard/settings?section=advanced`);
  const picker = page.getByLabel("Settings section");
  await expect(picker).toHaveValue("advanced");
  const box = (await picker.boundingBox())!;
  const arrow = (await page.locator(".sb-section-select svg").boundingBox())!;
  // Vertically centred in the box, near its right edge
  expect(arrow.y).toBeGreaterThan(box.y);
  expect(arrow.y + arrow.height).toBeLessThan(box.y + box.height);
  expect(arrow.x + arrow.width).toBeLessThanOrEqual(box.x + box.width);
  expect(arrow.x).toBeGreaterThan(box.x + box.width / 2);
});
