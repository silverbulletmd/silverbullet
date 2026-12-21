import { describe, expect, it, vi } from "vitest";
import { registerSaveOnHide } from "./save_on_hide.ts";

function setup(unsaved: boolean) {
  const doc = Object.assign(new EventTarget(), {
    visibilityState: "visible" as DocumentVisibilityState,
  });
  const win = new EventTarget();
  const save = vi.fn(async () => {});
  registerSaveOnHide(doc as any, win as any, () => unsaved, save);
  return { doc, win, save };
}

describe("registerSaveOnHide", () => {
  it("saves pending edits as soon as the page is hidden", () => {
    const { doc, save } = setup(true);
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(save).not.toHaveBeenCalled();
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("saves on pagehide and does nothing without pending edits", () => {
    const pending = setup(true);
    pending.win.dispatchEvent(new Event("pagehide"));
    expect(pending.save).toHaveBeenCalledTimes(1);
    const clean = setup(false);
    clean.doc.visibilityState = "hidden";
    clean.doc.dispatchEvent(new Event("visibilitychange"));
    clean.win.dispatchEvent(new Event("pagehide"));
    expect(clean.save).not.toHaveBeenCalled();
  });
});
