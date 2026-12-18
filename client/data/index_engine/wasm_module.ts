import { SnapshotCorruptError } from "./index_store.ts";
import { toWellFormed } from "./query_plan.ts";
import type { BroadcastChannelLike } from "./store_sync.ts";

// The build's service worker cache name (build/build_client.ts)
declare const __SB_CACHE_NAME__: string | undefined;

/** What the engine reports about itself (`getStats`). */
export type IndexStats = {
  generation: number;
  pages: number;
  live_docs: number;
  total_slots: number;
  unique_strings: number;
  fields: number;
  bitmap_bytes: number;
  forward_bytes: number;
  string_bytes: number;
  scalar_slots: number;
  arr_slots: number;
  dead_scalar_slots: number;
  dead_arr_slots: number;
  tag_sets: number;
  delta_strings: number;
};

export type LocalWasmTransportOptions = {
  maxCacheBytes?: number;
  desiredIndexVersion?: number;
  walCompactionThreshold?: number;
  walCompactionBytes?: number;
  autoCompact?: boolean;
  compactionIdleDelayMs?: number;
  wasmBytes?: Uint8Array | ArrayBuffer;
  wasmLoader?: () => Promise<Uint8Array | ArrayBuffer>;
  createBroadcastChannel?: (name: string) => BroadcastChannelLike;
};

type WasmExports = {
  memory: WebAssembly.Memory;
  alloc: (len: number) => number;
  dealloc: (ptr: number, len: number) => void;
  last_result_ptr: () => number;
  last_result_len: () => number;
  reset: () => void;
  apply: (ptr: number, len: number) => number;
  get_by_ref: (ptr: number, len: number) => number;
  execute_query: (ptr: number, len: number) => number;
  section_count: () => number;
  save_snapshot: (full: number) => number;
  load_snapshot_section: (ptr: number, len: number) => number;
  finish_snapshot: () => number;
  get_stats: () => number;
};

export type WasmInstanceWrapper = {
  exports: WasmExports;
  readLastBytes: () => Uint8Array;
  readLastText: () => string;
  readLastJson: <T>() => T;
  callJson: <T>(
    fn: (ptr: number, len: number) => number,
    payload: unknown,
  ) => T;
  loadSnapshot: (sections: Uint8Array[]) => void;
  saveSnapshot: (full: boolean) => { index: number; bytes: Uint8Array }[];
};

let cachedDefaultModulePromise: Promise<WebAssembly.Module> | undefined;

/**
 * The Wasm's URL. With the build's cache name it is the very URL the service
 * worker precaches, so on a first visit, before the worker controls the page,
 * the worker's install revalidates the browser's copy instead of downloading
 * it again.
 */
function wasmPath(): string {
  const path = ".client/silverbullet_index.wasm";
  return typeof __SB_CACHE_NAME__ === "string"
    ? `${path}?v=${__SB_CACHE_NAME__}`
    : path;
}

async function loadDefaultWasmBytes(): Promise<Uint8Array> {
  if (typeof document !== "undefined" && typeof fetch === "function") {
    const url = new URL(wasmPath(), document.baseURI);
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(`Failed to fetch Wasm (${resp.status}): ${url}`);
    }
    return new Uint8Array(await resp.arrayBuffer());
  }
  if (typeof fetch === "function" && typeof location !== "undefined") {
    const url = new URL(wasmPath(), location.href);
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(`Failed to fetch Wasm (${resp.status}): ${url}`);
    }
    return new Uint8Array(await resp.arrayBuffer());
  }

  // Non-literal dynamic import keeps ESBuild browser bundles free of node:* shims.
  const fsModule = "node:fs/promises";
  const pathModule = "node:path";
  // Typed by hand: this file is also checked without Node's types (Desktop).
  const { readFile } = (await import(/* @vite-ignore */ fsModule)) as {
    readFile(path: string): Promise<Uint8Array>;
  };
  const { resolve } = (await import(/* @vite-ignore */ pathModule)) as {
    resolve(...segments: string[]): string;
  };
  const cwd = (globalThis as { process?: { cwd(): string } }).process?.cwd();
  if (cwd === undefined) {
    throw new Error("No way to load silverbullet_index.wasm here");
  }

  const candidates = [
    resolve(cwd, "dist/silverbullet_index.wasm"),
    resolve(cwd, "client_bundle/client/.client/silverbullet_index.wasm"),
  ];
  let lastErr: unknown;
  for (const path of candidates) {
    try {
      return new Uint8Array(await readFile(path));
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `Could not load silverbullet_index.wasm from ${candidates.join(", ")}: ${String(lastErr)}`,
  );
}

export async function getDefaultCompiledModule(): Promise<WebAssembly.Module> {
  if (!cachedDefaultModulePromise) {
    cachedDefaultModulePromise = loadDefaultWasmBytes()
      .then((bytes) => WebAssembly.compile(bytes as BufferSource))
      .catch((err) => {
        cachedDefaultModulePromise = undefined;
        throw err;
      });
  }
  return cachedDefaultModulePromise;
}

/**
 * The engine refused a call's input (it couldn't parse or accept it). Unlike a
 * `WebAssembly.RuntimeError`, the instance is unharmed and keeps its state.
 */
export class WasmInputError extends Error {}

function wellFormedReplacer(_key: string, value: unknown): unknown {
  if (typeof value === "string") return toWellFormed(value);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.some((k) => toWellFormed(k) !== k)) {
      return Object.fromEntries(
        keys.map((k) => [
          toWellFormed(k),
          (value as Record<string, unknown>)[k],
        ]),
      );
    }
  }
  return value;
}

/**
 * JSON for the engine. Lua strings can hold lone UTF-16 surrogates (say, a
 * `string.sub` that cuts an emoji in half). `JSON.stringify` escapes those as
 * `\udXXX`, which the engine's JSON parser rejects, so they become U+FFFD,
 * in values and keys alike. Paired surrogates are emitted as raw characters,
 * so JSON without a `\ud` escape is already fine and takes the fast path.
 */
export function wellFormedJson(payload: unknown): string {
  const json = JSON.stringify(payload);
  if (json === undefined || !json.includes("\\ud")) return json;
  return JSON.stringify(payload, wellFormedReplacer);
}

export function wrapWasmInstance(
  instance: WebAssembly.Instance,
): WasmInstanceWrapper {
  const exports = instance.exports as unknown as WasmExports;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const writeBytes = (bytes: Uint8Array) => {
    const ptr = exports.alloc(bytes.length) >>> 0;
    if (bytes.length > 0) {
      new Uint8Array(exports.memory.buffer, ptr, bytes.length).set(bytes);
    }
    return { ptr, len: bytes.length };
  };

  const readLastBytes = () => {
    const ptr = exports.last_result_ptr() >>> 0;
    const len = exports.last_result_len() >>> 0;
    return new Uint8Array(exports.memory.buffer, ptr, len).slice();
  };

  const readLastText = () => decoder.decode(readLastBytes());

  const readLastJson = <T>() => JSON.parse(readLastText()) as T;

  const callBytes = <T>(
    fn: (ptr: number, len: number) => number,
    bytes: Uint8Array,
  ): T => {
    const { ptr, len } = writeBytes(bytes);
    try {
      const rc = fn(ptr, len);
      if (rc < 0) {
        throw new WasmInputError(`Wasm call failed (${rc}): ${readLastText()}`);
      }
      return readLastJson<T>();
    } finally {
      exports.dealloc(ptr, len);
    }
  };

  const callJson = <T>(
    fn: (ptr: number, len: number) => number,
    payload: unknown,
  ): T => callBytes<T>(fn, encoder.encode(wellFormedJson(payload)));

  const loadSnapshot = (sections: Uint8Array[]): void => {
    for (const section of sections) {
      const { ptr, len } = writeBytes(section);
      try {
        if (exports.load_snapshot_section(ptr, len) < 0) {
          throw new SnapshotCorruptError(readLastText());
        }
      } finally {
        exports.dealloc(ptr, len);
      }
    }
    if (exports.finish_snapshot() < 0) {
      throw new SnapshotCorruptError(readLastText());
    }
  };

  /** Decodes `save_snapshot`'s `[count]([index][length][bytes])*` frame. */
  const saveSnapshot = (full: boolean) => {
    exports.save_snapshot(full ? 1 : 0);
    const buf = readLastBytes();
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const sections: { index: number; bytes: Uint8Array }[] = [];
    let pos = 4;
    for (let i = view.getUint32(0, true); i > 0; i--) {
      const index = view.getUint32(pos, true);
      const len = view.getUint32(pos + 4, true);
      sections.push({ index, bytes: buf.subarray(pos + 8, pos + 8 + len) });
      pos += 8 + len;
    }
    return sections;
  };

  return {
    exports,
    readLastBytes,
    readLastText,
    readLastJson,
    callJson,
    loadSnapshot,
    saveSnapshot,
  };
}

export function createInstanceId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `tab-${Math.random().toString(36).slice(2)}-${Date.now()}`;
}
