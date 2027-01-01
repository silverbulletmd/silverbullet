import {
  docText,
  expectLineHandleOn,
  lineHandle,
  lineMenuItem,
  lineMenus,
  openLineMenu,
} from "../fixtures/actions.ts";
import {
  expect,
  gotoSilverBulletPage,
  test,
  waitForPersistedContent,
} from "../fixtures/core.ts";

const spaceFiles = {
  "Tasks.md":
    "# Tasks\n\n- [ ] Order supplies\n- [ ] Draft agenda\n  - [ ] Book room\n- [x] Archive notes\n",
};

test.describe("list item drag reordering", () => {
  test.use({ spaceFiles });

  test("dragging a task handle moves the item and its children, persists, and keeps click-to-menu", async ({
    page,
    sbServer,
  }) => {
    await gotoSilverBulletPage(page, sbServer, "Tasks");
    const source = page.locator(".cm-line", { hasText: "Draft agenda" });
    await source.hover();
    await expectLineHandleOn(page, 4);
    const handle = (await lineHandle(page).boundingBox())!;
    const target = (await page
      .locator(".cm-line", { hasText: "Archive notes" })
      .boundingBox())!;
    await page.mouse.move(
      handle.x + handle.width / 2,
      handle.y + handle.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(target.x + 40, target.y + target.height, {
      steps: 8,
    });
    await expect(page.locator(".sb-list-drop-line")).toBeVisible();
    await page.mouse.up();
    await expect
      .poll(() => docText(page))
      .toBe(
        "# Tasks\n\n- [ ] Order supplies\n- [x] Archive notes\n- [ ] Draft agenda\n  - [ ] Book room\n",
      );
    await waitForPersistedContent(
      sbServer,
      "Tasks.md",
      /Archive notes\n- \[ \] Draft agenda/,
    );
    await openLineMenu(page, "Draft agenda", 5);
    await expect(lineMenuItem(page, "Move up")).toBeVisible();
  });

  test("Escape cancels a drag and leaves the document unchanged", async ({
    page,
    sbServer,
  }) => {
    await gotoSilverBulletPage(page, sbServer, "Tasks");
    await page.locator(".cm-line", { hasText: "Order supplies" }).hover();
    await expectLineHandleOn(page, 3);
    const before = await docText(page);
    const handle = (await lineHandle(page).boundingBox())!;
    const target = (await page
      .locator(".cm-line", { hasText: "Archive notes" })
      .boundingBox())!;
    await page.mouse.move(
      handle.x + handle.width / 2,
      handle.y + handle.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(target.x + 40, target.y + target.height, {
      steps: 8,
    });
    await expect(page.locator(".sb-list-drop-line")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".sb-list-drop-line")).toHaveCount(0);
    await page.mouse.up();
    await expect.poll(() => docText(page)).toBe(before);
    await expect(lineMenus(page)).toHaveCount(0);
  });
});
