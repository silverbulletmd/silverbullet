import { notFoundError } from "@silverbulletmd/silverbullet/constants";
import type { FileMeta } from "@silverbulletmd/silverbullet/type/index";
import type { SpacePrimitives } from "./space_primitives.ts";

/**
 * The local state a sync decision was based on, re-checked immediately before
 * acting on it: the listing it came from can be much older.
 */
export type ExpectedLocal =
  | { type: "absent" }
  | { type: "unchanged"; lastModified: number };

export async function localStillExpected(
  primary: SpacePrimitives,
  path: string,
  expected: ExpectedLocal,
): Promise<boolean> {
  let current: FileMeta | undefined;
  try {
    current = await primary.getFileMeta(path);
  } catch (e: any) {
    if (e.message !== notFoundError.message) {
      throw e;
    }
  }
  return expected.type === "absent"
    ? current === undefined
    : current?.lastModified === expected.lastModified;
}
