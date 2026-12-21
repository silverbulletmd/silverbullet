import { isLibraryPage } from "@silverbulletmd/silverbullet/lib/library_pages";
import type { FileMeta } from "@silverbulletmd/silverbullet/type/index";
import type { SpacePrimitives } from "../spaces/space_primitives.ts";
import type { ToolingFile } from "../tooling.ts";

/** Every Library `.md` file meta, sorted by path. */
export async function listLibraryMetas(
  space: SpacePrimitives,
): Promise<FileMeta[]> {
  const metas: FileMeta[] = [];
  for (const meta of await space.fetchFileList()) {
    if (meta.name.endsWith(".md") && isLibraryPage(meta.name.slice(0, -3))) {
      metas.push(meta);
    }
  }
  return metas.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Weak-free content fingerprint over the sorted Library file metadata, so the
 * service worker can answer `If-None-Match` with `304 Not Modified` without
 * reading any Library page contents from IndexedDB.
 */
export function toolingEtag(metas: FileMeta[]): string {
  // Two independent 32-bit FNV-1a lanes for a fast 64-bit hex fingerprint.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (const m of metas) {
    const s = `${m.name}\0${m.lastModified}\0${m.size}\n`;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ c, 0x85ebca6b);
    }
  }
  const hex = `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
  return `"local-${hex}"`;
}

/**
 * Local counterpart of the server's `/.tooling` endpoint: the text of every
 * Library page in the synced space, sorted by path.
 */
export async function buildToolingPayload(
  space: SpacePrimitives,
  metas?: FileMeta[],
): Promise<ToolingFile[]> {
  const list = metas ?? (await listLibraryMetas(space));
  const decoder = new TextDecoder();
  return Promise.all(
    list.map(async (meta) => {
      const { data } = await space.readFile(meta.name);
      return {
        path: meta.name,
        lastModified: meta.lastModified,
        text: decoder.decode(data),
      };
    }),
  );
}
