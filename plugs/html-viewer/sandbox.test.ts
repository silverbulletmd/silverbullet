// @vitest-environment happy-dom
import { describe, expect, test, vi } from "vitest";
import { SANDBOX_FLAGS, STRICT_CSP, sandboxedSrcdoc } from "./sandbox.ts";

vi.mock("@silverbulletmd/silverbullet/lib/panel_styles", () => ({
  panelStyles: async () => "<style>/* panel styles */</style>",
}));

function parse(srcdoc: string) {
  return new DOMParser().parseFromString(srcdoc, "text/html");
}

describe("HTML viewer sandbox", () => {
  test("the nested iframe never shares the app's origin", () => {
    const flags = SANDBOX_FLAGS.split(/\s+/);
    expect(flags).toContain("allow-scripts");
    expect(flags).not.toContain("allow-same-origin");
    expect(flags).not.toContain("allow-top-navigation");
    expect(flags).not.toContain("allow-popups-to-escape-sandbox");
  });

  test("the strict policy allows no network requests", () => {
    expect(STRICT_CSP).toContain("default-src 'none'");
    expect(STRICT_CSP).not.toMatch(/https?:|\*/);
  });

  test("the policy is the first element of <head>, before the document's own scripts", () => {
    const doc = parse(
      sandboxedSrcdoc(
        "<html><head><script>steal()</script></head><body><p>hi</p></body></html>",
        STRICT_CSP,
      ),
    );
    const first = doc.head.firstElementChild!;
    expect(first.tagName).toBe("META");
    expect(first.getAttribute("http-equiv")).toBe("Content-Security-Policy");
    expect(first.getAttribute("content")).toBe(STRICT_CSP);
    expect(doc.head.querySelector("script")!.textContent).toBe("steal()");
    expect(doc.body.textContent).toBe("hi");
  });

  test("a fragment without <head> still gets the policy", () => {
    const srcdoc = sandboxedSrcdoc("<h1>Report</h1>", STRICT_CSP);
    expect(srcdoc.startsWith("<!DOCTYPE html>\n")).toBe(true);
    const doc = parse(srcdoc);
    expect(doc.head.firstElementChild!.getAttribute("content")).toBe(
      STRICT_CSP,
    );
    expect(doc.querySelector("h1")!.textContent).toBe("Report");
  });

  test("with network allowed, no policy is injected", () => {
    const doc = parse(sandboxedSrcdoc("<p>x</p>", null));
    expect(
      doc.querySelector('meta[http-equiv="Content-Security-Policy"]'),
    ).toBeNull();
  });

  test("the inlined helper works on its own", () => {
    // The viewer inlines sandboxedSrcdoc with toString(), so it must not
    // depend on anything else in this module.
    const inlined = new Function(`return (${sandboxedSrcdoc.toString()})`)();
    const doc = parse(inlined("<p>x</p>", STRICT_CSP));
    expect(doc.head.firstElementChild!.getAttribute("content")).toBe(
      STRICT_CSP,
    );
  });

  test("the viewer renders the document only inside the sandboxed iframe", async () => {
    const { viewer } = await import("./viewer.ts");
    const { html } = await viewer();
    expect(html).toContain(
      `const SANDBOX_FLAGS = ${JSON.stringify(SANDBOX_FLAGS)};`,
    );
    expect(html).toContain('frame.setAttribute("sandbox", SANDBOX_FLAGS);');
    expect(html).toContain("frame.srcdoc = sandboxedSrcdoc(");
    // Source view uses textContent, never innerHTML.
    expect(html).toContain("pre.textContent = html;");
    expect(html).not.toContain("innerHTML");
  });
});
