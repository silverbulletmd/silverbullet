import { panelStyles } from "@silverbulletmd/silverbullet/lib/panel_styles";
import { SANDBOX_FLAGS, STRICT_CSP, sandboxedSrcdoc } from "./sandbox.ts";

export async function viewer(): Promise<{ html: string }> {
  return {
    html: `<!DOCTYPE html>
<html>
<head>
${await panelStyles()}
<style>
html, body {
  margin: 0;
  height: 100%;
}
body {
  display: flex;
  flex-direction: column;
  background-color: var(--root-background-color);
  color: var(--root-color);
}
#toolbar {
  display: flex;
  gap: 0.5rem;
  align-items: center;
  padding: 0.4rem 0.75rem;
  border-bottom: 1px solid var(--button-border-color);
  flex: none;
}
#name {
  margin-right: auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
}
#status {
  opacity: 0.7;
}
.ui-button {
  padding: 0.2rem 0.7rem;
  cursor: pointer;
  border: 1px solid var(--button-border-color);
  background-color: var(--button-background-color);
  border-radius: 5px;
  color: var(--button-color);
}
.ui-button[aria-pressed="true"] {
  outline: 2px solid var(--button-border-color);
}
#view {
  flex: 1;
  min-height: 0;
  position: relative;
}
#view iframe {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  border: 0;
  background-color: #fff;
}
#source {
  position: absolute;
  inset: 0;
  margin: 0;
  padding: 0.75rem;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: var(--editor-font, monospace);
}
</style>
</head>
<body>
<div id="toolbar">
  <span id="name"></span>
  <span id="status"></span>
  <button class="ui-button" id="show-rendered" aria-pressed="true">Rendered</button>
  <button class="ui-button" id="show-source" aria-pressed="false">Source</button>
  <button class="ui-button" id="toggle-network" aria-pressed="false" title="Let the document load from the network. It stays sandboxed and never gets your session.">Allow network</button>
</div>
<div id="view"></div>
<script>
const SANDBOX_FLAGS = ${JSON.stringify(SANDBOX_FLAGS)};
const STRICT_CSP = ${JSON.stringify(STRICT_CSP)};
const sandboxedSrcdoc = ${sandboxedSrcdoc.toString()};

const view = document.getElementById("view");
const buttons = {
  rendered: document.getElementById("show-rendered"),
  source: document.getElementById("show-source"),
  network: document.getElementById("toggle-network"),
};
let data = new Uint8Array();
let html = "";
let mode = "rendered";
let network = false;

function render() {
  buttons.rendered.setAttribute("aria-pressed", String(mode === "rendered"));
  buttons.source.setAttribute("aria-pressed", String(mode === "source"));
  buttons.network.setAttribute("aria-pressed", String(network));
  document.getElementById("status").textContent =
    "Sandboxed, " + (network ? "network allowed" : "offline");
  view.replaceChildren();
  if (mode === "source") {
    const pre = document.createElement("pre");
    pre.id = "source";
    pre.textContent = html;
    view.appendChild(pre);
    return;
  }
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", SANDBOX_FLAGS);
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.srcdoc = sandboxedSrcdoc(html, network ? null : STRICT_CSP);
  view.appendChild(frame);
}

buttons.rendered.addEventListener("click", () => {
  mode = "rendered";
  render();
});
buttons.source.addEventListener("click", () => {
  mode = "source";
  render();
});
buttons.network.addEventListener("click", () => {
  network = !network;
  mode = "rendered";
  render();
});

globalThis.silverbullet.addEventListener("file-open", (event) => {
  data = event.detail.data;
  html = new TextDecoder().decode(data);
  document.getElementById("name").textContent = event.detail.meta.name;
  network = false;
  render();
});

// Read-only viewer: a save request gets the unchanged bytes back.
globalThis.silverbullet.addEventListener("request-save", () => {
  globalThis.silverbullet.sendMessage("file-saved", { data });
});

globalThis.silverbullet.addEventListener("focus", () => {
  globalThis.focus();
});
</script>
</body>
</html>
`,
  };
}
