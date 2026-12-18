import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { expect, test } from "vitest";

const WASM_PATH = resolve(
  process.cwd(),
  "client_bundle/client/.client/silverbullet_index.wasm",
);

// The next 8 KiB above the measured size (171.6 KiB, wasm-opt -O3).
const MAX_GZIPPED_BYTES = 176 * 1024;

type WasmExports = {
  memory: WebAssembly.Memory;
  alloc: (len: number) => number;
  dealloc: (ptr: number, len: number) => void;
  last_result_ptr: () => number;
  last_result_len: () => number;
  reset: () => void;
  replace_pages_batch: (ptr: number, len: number) => number;
  upsert_page_objects: (ptr: number, len: number) => number;
  clear_page: (ptr: number, len: number) => number;
  delete_object: (ptr: number, len: number) => number;
  get_by_ref: (ptr: number, len: number) => number;
  execute_query: (ptr: number, len: number) => number;
  snapshot_section_count: () => number;
  dirty_sections: () => number;
  clear_dirty_sections: () => void;
  save_snapshot_section: (sectionIdx: number) => number;
  load_snapshot_section: (
    sectionIdx: number,
    ptr: number,
    len: number,
  ) => number;
  compact_if_needed: () => number;
  get_stats: () => number;
};

type WasmHelper = {
  exports: WasmExports;
  writeBytes: (bytes: Uint8Array) => { ptr: number; len: number };
  readLastBytes: () => Uint8Array;
  readLastText: () => string;
  readLastJson: <T>() => T;
  callJson: <T>(
    fn: (ptr: number, len: number) => number,
    payload: unknown,
  ) => T;
  callStr: <T>(fn: (ptr: number, len: number) => number, value: string) => T;
};

async function instantiateWasm(): Promise<{
  rawBytes: Uint8Array;
  gzipBytes: Uint8Array;
  wasm: WasmHelper;
}> {
  const rawBytes = readFileSync(WASM_PATH);
  const gzipBytes = gzipSync(rawBytes);
  const { instance } = await WebAssembly.instantiate(rawBytes, {});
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
        throw new Error(`Wasm call failed (${rc}): ${readLastText()}`);
      }
      return readLastJson<T>();
    } finally {
      exports.dealloc(ptr, len);
    }
  };

  const callJson = <T>(
    fn: (ptr: number, len: number) => number,
    payload: unknown,
  ): T => callBytes<T>(fn, encoder.encode(JSON.stringify(payload)));

  const callStr = <T>(
    fn: (ptr: number, len: number) => number,
    value: string,
  ): T => callBytes<T>(fn, encoder.encode(value));

  return {
    rawBytes,
    gzipBytes,
    wasm: {
      exports,
      writeBytes,
      readLastBytes,
      readLastText,
      readLastJson,
      callJson,
      callStr,
    },
  };
}

test("silverbullet_index.wasm exists, fits within 176 KiB gzipped, and round-trips mutations, queries, and snapshots", async () => {
  const { rawBytes, gzipBytes, wasm } = await instantiateWasm();
  expect(rawBytes.byteLength).toBeGreaterThan(0);
  expect(gzipBytes.byteLength).toBeLessThanOrEqual(MAX_GZIPPED_BYTES);

  const { exports } = wasm;
  exports.reset();

  // Verify initial empty stats
  exports.get_stats();
  const emptyStats = wasm.readLastJson<{
    generation: number;
    pages: number;
    live_docs: number;
  }>();
  expect(emptyStats.generation).toBe(0);
  expect(emptyStats.live_docs).toBe(0);

  // Batch insert pages
  const batchRes = wasm.callJson<{
    generation: number;
    changed_tags: string[];
  }>(exports.replace_pages_batch, [
    {
      page: "Projects/Alpha",
      entries: [
        {
          object: {
            ref: "Projects/Alpha",
            tag: "page",
            name: "Projects/Alpha",
            status: "active",
            priority: 1,
          },
          indexed_tags: ["page"],
        },
        {
          object: {
            ref: "Projects/Alpha@10",
            tag: "task",
            page: "Projects/Alpha",
            name: "Ship Wasm index",
            done: false,
            priority: 2,
          },
          indexed_tags: ["task"],
        },
      ],
    },
    {
      page: "Projects/Beta",
      entries: [
        {
          object: {
            ref: "Projects/Beta",
            tag: "page",
            name: "Projects/Beta",
            status: "archived",
            priority: 3,
          },
          indexed_tags: ["page"],
        },
      ],
    },
  ]);
  expect(batchRes.generation).toBeGreaterThan(0);
  expect(batchRes.changed_tags).toContain("page");
  expect(batchRes.changed_tags).toContain("task");

  // Upsert additional object on Projects/Alpha
  const upsertRes = wasm.callJson<{
    generation: number;
    changed_tags: string[];
  }>(exports.upsert_page_objects, {
    page: "Projects/Alpha",
    entries: [
      {
        object: {
          ref: "Projects/Alpha@25",
          tag: "task",
          page: "Projects/Alpha",
          name: "Verify snapshot",
          done: true,
          priority: 1,
        },
        indexed_tags: ["task"],
      },
    ],
  });
  expect(upsertRes.generation).toBeGreaterThan(batchRes.generation);
  expect(upsertRes.changed_tags).toEqual(["task"]);

  // get_by_ref hit and miss
  const found = wasm.callJson<{
    doc_id: number;
    page: string;
    tag: string;
    ref: string;
  } | null>(exports.get_by_ref, {
    page: "Projects/Alpha",
    tag: "task",
    ref: "Projects/Alpha@10",
  });
  expect(found).toMatchObject({
    page: "Projects/Alpha",
    tag: "task",
    ref: "Projects/Alpha@10",
  });

  const missing = wasm.callJson<unknown>(exports.get_by_ref, {
    page: "Projects/Alpha",
    tag: "task",
    ref: "Projects/Alpha@999",
  });
  expect(missing).toBeNull();

  // execute_query
  const queryRes = wasm.callJson<{
    kind: string;
    total_matched: number;
    docs: Array<{ page: string; tag: string; ref: string }>;
  }>(exports.execute_query, {
    kind: "single",
    pred: {
      kind: "and",
      preds: [
        { kind: "tag", tag: "task" },
        { kind: "eq", field: "done", value: false },
      ],
    },
    order_by: [{ field: "priority", desc: false }],
  });
  expect(queryRes.kind).toBe("locators");
  expect(queryRes.total_matched).toBe(1);
  expect(queryRes.docs).toHaveLength(1);
  expect(queryRes.docs[0]).toMatchObject({
    page: "Projects/Alpha",
    tag: "task",
    ref: "Projects/Alpha@10",
  });

  // Snapshot round-trip
  const sectionCount = exports.snapshot_section_count() >>> 0;
  expect(sectionCount).toBeGreaterThanOrEqual(2);

  exports.dirty_sections();
  const dirty = wasm.readLastJson<number[]>();
  expect(dirty.length).toBe(sectionCount);

  const sections: Uint8Array[] = [];
  for (let i = 0; i < sectionCount; i++) {
    const len = exports.save_snapshot_section(i);
    expect(len).toBeGreaterThan(0);
    sections.push(wasm.readLastBytes());
  }

  exports.clear_dirty_sections();
  exports.dirty_sections();
  expect(wasm.readLastJson<number[]>()).toEqual([]);

  exports.reset();
  exports.get_stats();
  expect(wasm.readLastJson<{ live_docs: number }>().live_docs).toBe(0);

  // Corrupt section returns -1 and populates error message in LAST_RESULT
  const corrupt = new Uint8Array([0, 1, 2, 3, 4]);
  const badWrite = wasm.writeBytes(corrupt);
  try {
    const errRc = exports.load_snapshot_section(0, badWrite.ptr, badWrite.len);
    expect(errRc).toBe(-1);
    expect(wasm.readLastText()).toContain("snapshot");
  } finally {
    exports.dealloc(badWrite.ptr, badWrite.len);
  }

  // Load valid sections back
  for (let i = 0; i < sectionCount; i++) {
    const buf = sections[i];
    const { ptr, len } = wasm.writeBytes(buf);
    try {
      const rc = exports.load_snapshot_section(i, ptr, len);
      expect(rc).toBeGreaterThanOrEqual(0);
    } finally {
      exports.dealloc(ptr, len);
    }
  }

  const restoredQuery = wasm.callJson<{
    kind: string;
    total_matched: number;
    docs: Array<{ page: string; tag: string; ref: string }>;
  }>(exports.execute_query, {
    kind: "single",
    pred: {
      kind: "and",
      preds: [
        { kind: "tag", tag: "task" },
        { kind: "eq", field: "done", value: false },
      ],
    },
  });
  expect(restoredQuery.total_matched).toBe(1);
  expect(restoredQuery.docs[0]).toMatchObject({
    page: "Projects/Alpha",
    tag: "task",
    ref: "Projects/Alpha@10",
  });

  // delete_object, clear_page, compact_if_needed
  const delRes = wasm.callJson<{
    generation: number;
    changed_tags: string[];
  }>(exports.delete_object, {
    page: "Projects/Alpha",
    tag: "task",
    ref: "Projects/Alpha@10",
  });
  expect(delRes.changed_tags).toContain("task");

  const clearRes = wasm.callStr<{
    generation: number;
    changed_tags: string[];
  }>(exports.clear_page, "Projects/Beta");
  expect(clearRes.changed_tags).toContain("page");

  const compacted = exports.compact_if_needed();
  expect(compacted === 0 || compacted === 1).toBe(true);

  exports.get_stats();
  const finalStats = wasm.readLastJson<{ live_docs: number; pages: number }>();
  expect(finalStats.live_docs).toBe(2);
  expect(finalStats.pages).toBe(1);
});
