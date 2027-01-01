import { isValidPath } from "@silverbulletmd/silverbullet/lib/ref";
import type { FileMeta } from "@silverbulletmd/silverbullet/type/index";
import type {
  ReconcileRequest,
  ReconcileResponse,
} from "./http_space_primitives.ts";
import { blocksFolderDelete, inFolder } from "./read_only_folders.ts";
import type { SpaceListing, SpacePrimitives } from "./space_primitives.ts";

/**
 * Adds checks for two things:
 * 1. Allowed path names
 * 2. Permissions: the whole space, each existing file's own `perm`, and for
 *    paths without one, the read-only folders of the last listing that
 *    passed through
 */
export class CheckedSpacePrimitives implements SpacePrimitives {
  /** The server's read-only folders as of the last listing (`""` is the root). */
  private readOnlyFolders: string[] = [];

  constructor(
    private wrapped: SpacePrimitives,
    private readOnly: boolean,
  ) {}

  async fetchFileList(): Promise<FileMeta[]> {
    return (await this.wrapped.fetchFileList()).filter(({ name }) =>
      this.isReadable(name),
    );
  }

  async fetchListing(): Promise<SpaceListing> {
    const { files, folders, ...rest } = await this.wrappedListing();
    return {
      ...rest,
      files: files.filter(({ name }) => this.isReadable(name)),
      folders: folders?.filter((folder) => this.isReadable(folder)),
    };
  }

  /** The wrapped listing, keeping the read-only folders it carries. */
  private async wrappedListing(): Promise<SpaceListing> {
    const listing = await this.wrapped.fetchListing();
    // Absent means unknown (an unsynced service worker): keep what we know
    if (listing.readOnlyFolders) {
      this.readOnlyFolders = listing.readOnlyFolders;
    }
    return listing;
  }

  /**
   * The read-only folder of the last listing that covers `path`, if any:
   * `""` when the whole space is read-only.
   */
  readOnlyFolderFor(path: string): string | undefined {
    return this.readOnlyFolders.find((folder) => inFolder(path, folder));
  }

  /**
   * Lists the space to bring the read-only folders up to date. The browser's
   * periodic poll uses `fetchFileList`, which doesn't carry them. Resolves
   * to whether the listing knew them (an unsynced service worker doesn't).
   */
  async refreshReadOnlyFolders(): Promise<boolean> {
    return (await this.wrappedListing()).readOnlyFolders !== undefined;
  }

  /**
   * Whether `covered` still holds once the listing is refreshed: a cached
   * folder may be gone (a rule removed, the user made a writer). Only asked
   * when the cache says yes, so a space without rules never lists here. A
   * failed listing keeps the cached answer.
   */
  private async stillCovered(covered: () => boolean): Promise<boolean> {
    if (!covered()) {
      return false;
    }
    try {
      await this.refreshReadOnlyFolders();
    } catch (e: any) {
      console.warn("Could not refresh read-only folders", e.message);
    }
    return covered();
  }

  createFolder(path: string): Promise<void> {
    // A folder is a page namespace: valid wherever a page by that name is
    if (this.readOnly || !this.isReadable(path) || !isValidPath(`${path}.md`)) {
      throw new Error("Couldn't create folder, path is not writable");
    }
    const covered = () => this.readOnlyFolderFor(`${path}/`) !== undefined;
    if (!covered()) {
      return this.wrapped.createFolder(path);
    }
    return this.stillCovered(covered).then((refused) => {
      if (refused) {
        throw new Error("Couldn't create folder, path is not writable");
      }
      return this.wrapped.createFolder(path);
    });
  }

  deleteFolder(path: string, opts?: { recursive?: boolean }): Promise<void> {
    if (this.readOnly) {
      throw new Error("Couldn't delete folder, space is read-only");
    }
    // Refused when the folder lies in, is, or holds a read-only folder
    const covered = () => blocksFolderDelete(path, this.readOnlyFolders);
    if (!covered()) {
      return this.wrapped.deleteFolder(path, opts);
    }
    return this.stillCovered(covered).then((refused) => {
      if (refused) {
        throw new Error("Couldn't delete folder, it holds read-only files");
      }
      return this.wrapped.deleteFolder(path, opts);
    });
  }

  readFile(path: string): Promise<{ data: Uint8Array; meta: FileMeta }> {
    if (!this.isReadable(path)) {
      throw new Error("Couldn't read file, path isn't readable");
    }
    return this.wrapped.readFile(path);
  }

  getFileMeta(
    path: string,
    observing?: boolean,
    mode?: "cheap",
  ): Promise<FileMeta> {
    if (!this.isReadable(path)) {
      throw new Error("Couldn't get file meta, path isn't readable");
    }
    return this.wrapped.getFileMeta(path, observing, mode);
  }

  async writeFile(
    path: string,
    data: Uint8Array,
    meta?: FileMeta,
  ): Promise<FileMeta> {
    if (!(await this.isWritable(path))) {
      throw new Error("Couldn't write file, path is not writable");
    }
    return this.wrapped.writeFile(path, data, meta);
  }

  async writeFileStream(
    path: string,
    data: Blob,
    meta?: FileMeta,
  ): Promise<FileMeta> {
    if (!(await this.isWritable(path))) {
      throw new Error("Couldn't write file, path is not writable");
    }
    if (this.wrapped.writeFileStream) {
      return this.wrapped.writeFileStream(path, data, meta);
    }
    return this.wrapped.writeFile(
      path,
      new Uint8Array(await data.arrayBuffer()),
      meta,
    );
  }

  async reconcile(
    path: string,
    req: ReconcileRequest,
  ): Promise<ReconcileResponse | null> {
    if (!this.wrapped.reconcile) {
      return null;
    }
    if (!(await this.isWritable(path))) {
      throw new Error("Couldn't write file, path is not writable");
    }
    return this.wrapped.reconcile(path, req);
  }

  async deleteFile(path: string): Promise<void> {
    // We allow deletion of paths we can't write to. This is for the case when
    // the user has an invalidly named file in their space and they need to
    // remove it/rename it
    if (!(await this.isWritable(path))) {
      throw new Error("Couldn't delete file, path is not writable");
    }
    return this.wrapped.deleteFile(path);
  }

  private isReadable(path: string): boolean {
    return !path.startsWith(".");
  }

  /**
   * An existing file's own `perm` wins over a covering read-only folder
   * (Desktop keeps local-only files in a read-only remote writable); the
   * folder decides only for paths without one, such as new files.
   */
  private async isWritable(path: string): Promise<boolean> {
    if (this.readOnly || !this.isReadable(path) || !isValidPath(path)) {
      return false;
    }
    let perm: FileMeta["perm"] | undefined;
    try {
      perm = (await this.getFileMeta(path)).perm;
    } catch {
      // Assumption, not found, that's ok
    }
    if (perm) {
      return perm === "rw";
    }
    return !(await this.stillCovered(
      () => this.readOnlyFolderFor(path) !== undefined,
    ));
  }
}
