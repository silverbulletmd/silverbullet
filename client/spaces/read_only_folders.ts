import type { SpacePrimitives } from "./space_primitives.ts";

/**
 * Whether `path` lies in one of `folders`: folders the server reports this
 * user can't write (folders other spaces mount), where a new page would be
 * refused. `""` is the space root (a whole read-only space): every path.
 */
export function inReadOnlyFolder(path: string, folders: string[]): boolean {
  return folders.some((folder) => inFolder(path, folder));
}

/** Whether `path` lies in `folder` (`""` is the root: every path). */
export function inFolder(path: string, folder: string): boolean {
  return folder === "" || path.startsWith(`${folder}/`);
}

/**
 * Whether deleting `folder` (`""` for the root) would remove anything in
 * one of `folders`: it lies in one, is one, or holds one.
 */
export function blocksFolderDelete(folder: string, folders: string[]): boolean {
  return folders.some(
    (listed) =>
      inFolder(`${folder}/`, listed) ||
      folder === "" ||
      listed.startsWith(`${folder}/`),
  );
}

/**
 * `inReadOnlyFolder`, with the folders from `space`'s listing (in a synced
 * space, as of the last sync). Only a space that keeps folders reports them.
 */
export async function inListedReadOnlyFolder(
  space: SpacePrimitives,
  path: string,
): Promise<boolean> {
  try {
    const { readOnlyFolders = [] } = await space.fetchListing();
    return inReadOnlyFolder(path, readOnlyFolders);
  } catch (e: any) {
    console.warn("Could not check for read-only folders", e.message);
    return false;
  }
}
