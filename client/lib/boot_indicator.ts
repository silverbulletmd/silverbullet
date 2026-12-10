// Drives the `#sb-boot-indicator` element in index.html, which covers the
// stretch of a cold boot where nothing else shows progress.

function indicator(): HTMLElement | null {
  return globalThis.document?.getElementById("sb-boot-indicator") ?? null;
}

export function setBootStatus(label: string): void {
  const labelEl = indicator()?.querySelector(".sb-boot-label");
  if (labelEl) labelEl.textContent = label;
}

// Its `body:has(.cm-content…)` rule makes Safari restyle the whole page on
// every editor update, which throws wheel-mouse scrolling back hundreds of
// pixels: it goes with the indicator.
export function hideBootIndicator(): void {
  indicator()?.remove();
  globalThis.document?.getElementById("sb-boot-indicator-style")?.remove();
}
