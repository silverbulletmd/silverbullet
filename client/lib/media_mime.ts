const MIME_BY_EXTENSION: Record<string, string> = {
  // Markdown
  md: "text/markdown",
  markdown: "text/markdown",
  mkd: "text/markdown",
  mdx: "text/markdown",
  // Images
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jfif: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
  apng: "image/apng",
  bmp: "image/bmp",
  ico: "image/x-icon",
  tif: "image/tiff",
  tiff: "image/tiff",
  heic: "image/heic",
  heif: "image/heif",
  // Audio
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/opus",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  weba: "audio/webm",
  mid: "audio/midi",
  midi: "audio/midi",
  // Video
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  ogv: "video/ogg",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  "3gp": "video/3gpp",
  // Documents & common text/data
  pdf: "application/pdf",
  txt: "text/plain",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  js: "text/javascript",
  mjs: "text/javascript",
  json: "application/json",
  xml: "application/xml",
  csv: "text/csv",
  yaml: "text/yaml",
  yml: "text/yaml",
};

/**
 * Lightweight MIME lookup for markdown and browser-renderable media extensions,
 * avoiding bundling the full IANA `mime` database (~38 KB) into the initial client.
 */
export function getMediaMimeType(extOrFilename: string): string | null {
  const trimmed = extOrFilename.trim().toLowerCase();
  if (!trimmed) return null;
  const lastDot = trimmed.lastIndexOf(".");
  const ext = lastDot >= 0 ? trimmed.slice(lastDot + 1) : trimmed;
  return Object.hasOwn(MIME_BY_EXTENSION, ext) ? MIME_BY_EXTENSION[ext] : null;
}
