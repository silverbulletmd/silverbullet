---
references:
- client/document_editor.ts
- client/document_editor_resolver.ts
- client/text_document_editor.ts
- client/media_document_viewer.ts
- plugs/html-viewer/viewer.ts
- plugs/html-viewer/sandbox.ts
---
Document editors let you view or edit files other than Markdown pages.

# Usage
Open a file from the [[Space Tree]] or run ${widgets.commandButton("Navigate: Document Picker")}. SilverBullet uses an installed editor for its file type when available. Otherwise it uses the built-in media viewer or text editor, or opens the file externally. Available media formats depend on your browser.

## Editing text documents
Text documents up to 5 MiB use the same CodeMirror editor as pages. Known formats such as Rust, JavaScript, JSON, XML and LaTeX receive syntax highlighting. Other valid UTF-8 files open as plain text.

## Viewing HTML documents
HTML documents (`.html`, `.htm`) open in the built-in HTML viewer, which renders them with their scripts but **isolated from SilverBullet**, so a document made by a tool or someone else can't touch your space:

* The document runs in an iframe sandboxed without `allow-same-origin`, which gives it a unique origin of its own. It can't reach SilverBullet's page, your session cookie or browser storage, and its requests are never authenticated.
* By default it is also offline: a Content Security Policy allows inline scripts, styles and `data:`/`blob:` media only. **Allow network** lifts that for the current view, for example to load a charting library from a CDN, and the sandbox still applies.
* **Source** shows the HTML as text. The viewer is read-only: edit HTML documents outside SilverBullet.

Because of the sandbox, the document can't use cookies or storage, can't navigate SilverBullet itself, and relative links to other files in the space don't load. Self-contained HTML (inline CSS, scripts and images) works best.

## Viewing media documents
The built-in browser fallback displays safe images, audio, video and PDFs supported by the browser. An installed image-viewer plug provides its own pan, zoom and rotation controls for its declared extensions.

# Available editors
Optional document-editor plugs are installed through the [[Workbench/Libraries|Library Manager]]:

* [PDF viewer](https://github.com/MrMugame/silverbullet-pdf/)
* [Excalidraw](https://github.com/LogeshG5/silverbullet-excalidraw)

# Development
For plug manifests, resolution rules, iframe messaging and save handling, see [[Reference/Internals/Plugs/Plug Document Editors]].
