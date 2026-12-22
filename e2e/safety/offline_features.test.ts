import {
  expect,
  localContent,
  openLivePage,
  test,
} from "../fixtures/offline.ts";

const notes = Object.fromEntries(
  Array.from({ length: 520 }, (_, i) => [`Test${i}.md`, `Offline page ${i}\n`]),
);
test.use({ spaceFiles: { "Notes.md": "Offline notes\n", ...notes } });
test.skip(
  ({ browserName }) => browserName !== "chromium",
  "Live service-worker synchronization is validated in Chromium",
);

// Features whose code loads on first use must still work offline when they
// were never opened online.
test("features loaded on demand work offline after the first load", async ({
  page,
  sbServer,
}) => {
  const context = page.context();
  const batches: string[][] = [];
  let resume = false;
  await context.route("**/.sync/pull", async (route) => {
    const paths = route.request().postDataJSON().paths;
    batches.push(paths);
    if (!resume && batches.length > 1) await route.abort();
    else await route.continue();
  });
  const session = await context.newCDPSession(page);
  let worker: string | undefined;
  session.on("ServiceWorker.workerVersionUpdated", ({ versions }) => {
    for (const version of versions) {
      if (
        version.scriptURL.startsWith(sbServer.url) &&
        version.status === "activated"
      )
        worker = version.versionId;
    }
  });
  await session.send("ServiceWorker.enable");
  await page.goto(`${sbServer.url}/Notes`);
  await expect.poll(() => batches.length).toBeGreaterThan(1);
  await expect.poll(() => worker).toBeTruthy();
  await page.goto("about:blank");
  await session.send("ServiceWorker.stopWorker", { versionId: worker! });
  const restart = batches.length;
  resume = true;
  await openLivePage(page, `${sbServer.url}/Notes`, "Offline notes");
  await page.waitForFunction(async () => {
    const registration = await navigator.serviceWorker.ready;
    return registration.active?.state === "activated";
  });
  const remaining = new Set(batches.slice(restart).flat());
  expect(batches[1].every((path) => remaining.has(path))).toBe(true);
  expect(batches[0].some((path) => remaining.has(path))).toBe(false);
  // Stopping the server also cuts off the service worker, which
  // context.setOffline does not
  await sbServer.stop();
  for (const batch of batches.slice(0, 2)) {
    const path = batch.find((path) => path in notes)!;
    expect(await localContent(page, path)).toBe(notes[path]);
  }
  await page.reload();
  await expect(page.locator("#sb-editor .cm-content")).toContainText(
    "Offline notes",
  );

  await page.evaluate(() =>
    (window as any).client.runCommandByName("Workbench: Toggle"),
  );
  await expect(page.locator(".sb-wb-tabs")).toBeAttached();
  await expect
    .poll(() =>
      page.evaluate(() =>
        [...document.styleSheets].some((s) =>
          s.href?.endsWith("workbench.css"),
        ),
      ),
    )
    .toBe(true);
  await page.evaluate(() =>
    (window as any).client.runCommandByName("Workbench: Toggle"),
  );

  await page.evaluate(() =>
    (window as any).client.runCommandByName("Editor: Find in Page"),
  );
  await expect(page.locator(".cm-panel.cm-search")).toBeVisible();
  await page.keyboard.press("Escape");

  await page.evaluate(() => {
    const view = (window as any).client.editorView;
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    const data = new DataTransfer();
    data.setData("text/html", "<p><strong>Pasted</strong> offline</p>");
    data.setData("text/plain", "Pasted offline");
    view.contentDOM.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await expect(page.locator("#sb-editor .cm-content")).toContainText(
    "Pasted offline",
  );
  expect(
    await page.evaluate(() =>
      (window as any).client.editorView.state.doc.toString(),
    ),
  ).toContain("**Pasted** offline");
});
