import { hashSHA256 } from "@silverbulletmd/silverbullet/lib/crypto";
import type { FileMeta } from "@silverbulletmd/silverbullet/type/index";

export const pullMediaType = "application/vnd.silverbullet.pull";
export const maxPullPaths = 512;
export const maxPullRequestBytes = 256 * 1024;
const maxHeaderBytes = 64 * 1024;
const maxResponseBytes = 20 * 1024 * 1024;
export const maxPullBytes = 8 * 1024 * 1024;
export const pullBody = (paths: string[]) =>
  JSON.stringify({ version: 1, paths, include: ["files"] });
export type PulledFile = { meta: FileMeta; data: Uint8Array; revision: string };

export class InvalidPull extends Error {}

function check(valid: unknown): asserts valid {
  if (!valid) throw new InvalidPull("Invalid bulk sync response");
}

export async function decodePull(
  body: ReadableStream<Uint8Array>,
  paths: string[],
  onProgress?: () => void,
): Promise<PulledFile[]> {
  const reader = body.getReader();
  let chunk: Uint8Array = new Uint8Array();
  let remaining = maxResponseBytes;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  async function available() {
    while (!chunk.length) {
      const { value, done } = await reader.read();
      onProgress?.();
      if (done) return false;
      chunk = value;
    }
    return true;
  }
  async function read(length: number, skip = false) {
    remaining -= length;
    check(remaining >= 0);
    const out = new Uint8Array(skip ? 0 : length);
    let pos = 0;
    while (pos < length) {
      check(await available());
      const n = Math.min(length - pos, chunk.length);
      if (!skip) out.set(chunk.subarray(0, n), pos);
      chunk = chunk.subarray(n);
      pos += n;
    }
    return out;
  }
  const files: PulledFile[] = [];
  let i = 0;
  let fileBytes = 0;
  let revision: string | undefined;
  let started = false;
  try {
    while (true) {
      const prefix = new DataView((await read(8)).buffer);
      const headerLength = prefix.getUint32(0);
      const length = prefix.getUint32(4);
      check(
        headerLength > 0 &&
          headerLength <= maxHeaderBytes &&
          length <= maxPullBytes,
      );
      const bytes = await read(headerLength);
      let h;
      try {
        h = JSON.parse(decoder.decode(bytes));
      } catch {
        throw new InvalidPull("Invalid bulk sync header");
      }
      check(typeof h?.type === "string");
      if (!started) {
        check(
          h.type === "begin" &&
            !length &&
            h.count === paths.length &&
            h.version === 1 &&
            Array.isArray(h.include) &&
            h.include.length === 1 &&
            h.include[0] === "files",
        );
        started = true;
      } else if (h.type === "end") {
        check(
          !length &&
            h.count === i &&
            i === paths.length &&
            !(await available()),
        );
        return files;
      } else if (h.type === "file") {
        const meta = h.meta;
        fileBytes += length;
        check(
          i < paths.length &&
            h.i === i &&
            fileBytes <= maxPullBytes &&
            meta?.name === paths[i] &&
            meta.size === length &&
            Number.isSafeInteger(meta.created) &&
            Number.isSafeInteger(meta.lastModified) &&
            typeof meta.contentType === "string" &&
            (meta.perm === "ro" || meta.perm === "rw"),
        );
        const data = await read(length);
        revision = await hashSHA256(data);
        check(h.revision === revision);
        files.push({ meta, data, revision });
        i++;
      } else if (h.type === "defer") {
        check(
          !length &&
            i < paths.length &&
            h.i === i &&
            ["missing", "read", "size"].includes(h.reason),
        );
        revision = undefined;
        i++;
      } else {
        check(
          h.type !== "begin" &&
            h.optional === true &&
            revision &&
            h.i === i - 1 &&
            h.revision === revision,
        );
        await read(length, true);
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
