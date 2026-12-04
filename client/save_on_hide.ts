/**
 * Saves at once when the page goes to the background. Phones freeze or kill
 * a background tab without warning, so an edit still waiting on the autosave
 * delay would otherwise be lost (or, if the tab survives, held back until it
 * comes to the foreground again).
 */
export function registerSaveOnHide(
  doc: Pick<Document, "addEventListener" | "visibilityState">,
  win: Pick<Window, "addEventListener">,
  hasUnsaved: () => boolean,
  saveNow: () => Promise<void>,
) {
  const flush = () => {
    if (hasUnsaved()) saveNow().catch(console.error);
  };
  doc.addEventListener("visibilitychange", () => {
    if (doc.visibilityState === "hidden") flush();
  });
  // Safari doesn't always fire visibilitychange when a tab is closed
  win.addEventListener("pagehide", flush);
}
