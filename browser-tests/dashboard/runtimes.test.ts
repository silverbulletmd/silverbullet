import { expect, origin, test } from "../fixtures.ts";

type Row = {
  id: string;
  spaceId: string;
  spaceName: string;
  kind: string;
  shared: boolean;
  username: string | null;
  status: string;
  cpuPercent: number | null;
  memoryBytes: number | null;
  diskBytes: number | null;
};

test("runtime metrics, stop, reset, and errors refresh the list", async ({
  page,
}) => {
  let rows: Row[] = [
    {
      id: "runtime-one",
      spaceId: "fieldnotes",
      spaceName: "Field Notes",
      kind: "Browser",
      shared: false,
      username: null,
      status: "running",
      cpuPercent: 125.5,
      memoryBytes: 1048576,
      diskBytes: 2048,
    },
    {
      id: "runtime-shared",
      spaceId: "fieldnotes",
      spaceName: "Field Notes",
      kind: "Server",
      shared: true,
      username: null,
      status: "running",
      cpuPercent: null,
      memoryBytes: null,
      diskBytes: null,
    },
  ];
  let failReset = true;
  await page.route("**/.dashboard/api/admin/runtimes**", async (route) => {
    const request = route.request();
    if (request.method() === "GET") return route.fulfill({ json: rows });
    if (request.url().endsWith("/runtime-one/stop")) {
      rows = rows.map((row) => ({
        ...row,
        status: "stopped",
        cpuPercent: 0,
        memoryBytes: 0,
      }));
      return route.fulfill({ status: 204 });
    }
    if (request.url().endsWith("/runtime-one/reset")) {
      if (failReset)
        return route.fulfill({
          status: 500,
          json: { errors: [{ field: "", message: "Profile cleanup failed" }] },
        });
      rows = [];
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto(`${origin}/.dashboard/status?section=runtimes`);
  await expect(page).toHaveURL(`${origin}/.dashboard/status?section=runtimes`);
  const shared = page.getByRole("row").filter({ hasText: "Server" });
  await expect(shared).toContainText("Everyone");
  const row = page.getByRole("row").filter({ hasText: "Browser" });
  await expect(row).toContainText("Field Notes");
  await expect(row).toContainText("Accountless");
  await expect(row).toContainText("125.5%");
  await expect(row).toContainText("1 MiB");
  await expect(row).toContainText("2 KiB");
  await row.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(row).toContainText("stopped");
  await expect(
    row.getByRole("button", { name: "Stop", exact: true }),
  ).toBeDisabled();
  const prompts: string[] = [];
  page.once("dialog", (dialog) => {
    prompts.push(dialog.message());
    void dialog.dismiss();
  });
  await row.getByRole("button", { name: "Reset", exact: true }).click();
  await expect.poll(() => prompts.length).toBe(1);
  expect(prompts[0]).toContain("deletes its index");
  await expect(row).toContainText("stopped");
  page.on("dialog", (dialog) => void dialog.accept());
  await row.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(page.getByText("Profile cleanup failed")).toBeVisible();
  failReset = false;
  await row.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(page.getByText("No runtimes have been started.")).toBeVisible();
});
