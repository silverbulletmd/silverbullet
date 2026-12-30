import { expect, gotoSilverBulletPage, test } from "../fixtures/core.ts";

// Regression test for the widget sandbox iframe accepting postMessage from any
// sender. A mounted widget frame's inline listener (client/sandbox/panel_html.ts)
// must only act on messages whose source is the window that hosts it. Without
// that check, any page (for example an opener that enumerates `app.frames` on a
// top-level navigation to the app) can post `{type:"html", script}` and have it
// eval same-origin with the app, as the signed-in user.
test.use({
  spaceFiles: {
    "Widget.md":
      '# Widget\n\n${widget.sandbox{ html = "<b>hi</b>", script = "globalThis.__ok = true" }}\n',
  },
});

test("a widget sandbox iframe ignores messages from a non-parent sender", async ({
  sbPage: page,
  sbServer,
}) => {
  await gotoSilverBulletPage(page, sbServer, "Widget");
  // The sandbox widget mounts exactly one child frame.
  await expect
    .poll(() => page.evaluate(() => window.frames.length), { timeout: 15_000 })
    .toBe(1);

  const result = await page.evaluate(async () => {
    const widget = window.frames[0] as any;
    // Clear any flag the widget's own mount script set, so we only observe the
    // effect of the foreign post below.
    widget.__ok = false;

    // A foreign sender: a separate same-origin frame that is NOT the widget
    // frame's parent. `source` is this frame, not `widget.parent`, which is
    // exactly the distinction a cross-window opener's post has.
    const attacker = document.createElement("iframe");
    attacker.style.display = "none";
    document.body.appendChild(attacker);
    await new Promise((r) => setTimeout(r, 100));
    (attacker.contentWindow as any).eval(`
      window.top.frames[0].postMessage(
        { type: "html", html: "<i>x</i>", script: "globalThis.__ok = true" },
        "*",
      );
    `);
    await new Promise((r) => setTimeout(r, 500));
    const foreignRan = widget.__ok === true;

    // The legitimate host (the app window, which is the frame's parent) still
    // drives the widget normally.
    widget.__ok = false;
    widget.postMessage(
      { type: "html", html: "<b>legit</b>", script: "globalThis.__ok = true" },
      "*",
    );
    await new Promise((r) => setTimeout(r, 500));
    return {
      foreignRan,
      parentRan: widget.__ok === true,
      body: widget.document.body.innerHTML,
    };
  });

  expect(result.foreignRan).toBe(false);
  expect(result.parentRan).toBe(true);
  expect(result.body).toContain("legit");
});
