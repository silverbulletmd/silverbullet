import { expect, openLivePage, test } from "../fixtures/offline.ts";

test.use({ spaceFiles: { "Notes.md": "Offline notes\n" } });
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
  await openLivePage(page, `${sbServer.url}/Notes`, "Offline notes");
  await page.waitForFunction(async () => {
    const registration = await navigator.serviceWorker.ready;
    return registration.active?.state === "activated";
  });
  // Stopping the server also cuts off the service worker, which
  // context.setOffline does not
  await sbServer.stop();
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
