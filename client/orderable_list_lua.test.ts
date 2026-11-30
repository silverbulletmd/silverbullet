// @vitest-environment happy-dom
import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeAll, expect, test } from "vitest";
import { evalStatement } from "./space_lua/eval.ts";
import { parseBlock } from "./space_lua/parse.ts";
import {
  jsToLuaValue,
  LuaEnv,
  LuaStackFrame,
  luaValueToJS,
} from "./space_lua/runtime.ts";
import { luaBuildStandardEnv } from "./space_lua/stdlib.ts";
import { extractSpaceLuaFromPageText } from "./space_lua_blocks_test_util.ts";

const env = new LuaEnv(luaBuildStandardEnv());
const updatesLog: { target: any; patch: any }[] = [];
const flashes: { msg: string; kind?: string }[] = [];
// object.update throws once this many writes have gone through
let failAfter = Number.POSITIVE_INFINITY;
// Lua DOM event handlers run asynchronously
const flush = () => new Promise((r) => setTimeout(r, 0));

async function libraryCode(libPath: string) {
  const source = await readFile(
    path.resolve(`libraries/Library/${libPath}.md`),
    "utf8",
  );
  return extractSpaceLuaFromPageText(source);
}

async function lua(code: string) {
  const block = parseBlock(code);
  const frame = LuaStackFrame.createWithGlobalEnv(env, block.ctx);
  try {
    await evalStatement(block, new LuaEnv(env), frame);
  } catch (e: any) {
    throw new Error(String(e?.message ?? e));
  }
  return luaValueToJS(env.get("out"), frame);
}

async function luaRaw(code: string) {
  const block = parseBlock(code);
  const frame = LuaStackFrame.createWithGlobalEnv(env, block.ctx);
  try {
    await evalStatement(block, new LuaEnv(env), frame);
  } catch (e: any) {
    throw new Error(String(e?.message ?? e));
  }
  return env.get("out");
}

beforeAll(async () => {
  // widget.htmlBlock validates its spec through the jsonschema syscall
  env.set("jsonschema", jsToLuaValue({ validateObject: () => undefined }));
  env.set(
    "icon",
    jsToLuaValue({
      svg: (name: string) =>
        name === "grip-vertical"
          ? '<svg class="lucide lucide-grip-vertical"></svg>'
          : null,
    }),
  );
  env.set(
    "object",
    jsToLuaValue({
      update: (target: unknown, patch: unknown) => {
        if (updatesLog.length >= failAfter) throw new Error("disk full");
        updatesLog.push({
          target: luaValueToJS(target, LuaStackFrame.lostFrame),
          patch: luaValueToJS(patch, LuaStackFrame.lostFrame),
        });
      },
    }),
  );
  env.set(
    "editor",
    jsToLuaValue({
      flashNotification: (msg: string, kind?: string) => {
        flashes.push({ msg, kind });
      },
    }),
  );
  await lua(await libraryCode("Std/APIs/DOM"));
  await lua(await libraryCode("Std/APIs/Widget"));
  await lua(await libraryCode("Std/Widgets/Orderable List"));
});

/**
 * Drags row `from` to position `to` (1-based) in a list of `items` (a Lua
 * table literal), returning the rows' order after the drop and the writes
 */
async function dragMove(items: string, from: number, to: number) {
  updatesLog.length = 0;
  failAfter = Number.POSITIVE_INFINITY;
  const widget = await luaRaw(`
    out = widgets.orderableList {
      items = ${items},
      render = function(i) return i.name end,
    }
  `);
  const el = widget.rawGet("html") as HTMLElement;
  document.body.appendChild(el);
  try {
    const rows = Array.from(
      el.querySelectorAll(".sb-orderable-row"),
    ) as HTMLElement[];
    const target = rows[to - 1];
    target.getBoundingClientRect = () =>
      ({ top: 0, height: 30, bottom: 30 }) as DOMRect;
    // Onto the top half of the target row when moving up, the bottom half when moving down
    const clientY = to < from ? 5 : 25;
    rows[from - 1].dispatchEvent(
      new window.Event("dragstart", { bubbles: true }),
    );
    target.dispatchEvent(
      new window.MouseEvent("dragover", {
        bubbles: true,
        cancelable: true,
        clientY,
      }),
    );
    target.dispatchEvent(
      new window.MouseEvent("drop", {
        bubbles: true,
        cancelable: true,
        clientY,
      }),
    );
    await flush();
    return {
      next: Array.from(el.querySelectorAll(".sb-orderable-body")).map(
        (n) => n.textContent,
      ),
      updates: updatesLog.map((u) => ({
        name: u.target.name,
        rank: u.patch.rank,
      })),
    };
  } finally {
    el.remove();
  }
}

test("a drag writes the fewest ranks it can", async () => {
  // Unranked list: the moved item alone gets a rank
  expect(
    await dragMove(`{ { name = "a" }, { name = "b" }, { name = "c" } }`, 3, 1),
  ).toEqual({
    next: ["c", "a", "b"],
    updates: [{ name: "c", rank: 1000 }],
  });

  const ranked = `{ { name = "a", rank = 1000 }, { name = "b", rank = 2000 }, { name = "c", rank = 3000 } }`;
  // Between two ranks: their midpoint
  expect(await dragMove(ranked, 3, 2)).toEqual({
    next: ["a", "c", "b"],
    updates: [{ name: "c", rank: 1500 }],
  });
  // Past the end: one step further
  expect(await dragMove(ranked, 1, 3)).toEqual({
    next: ["b", "c", "a"],
    updates: [{ name: "a", rank: 4000 }],
  });

  // Below the last ranked item, above unranked ones: one step past it
  expect(
    await dragMove(
      `{ { name = "a", rank = 1000 }, { name = "b", rank = 2000 }, { name = "c" }, { name = "d" } }`,
      4,
      3,
    ),
  ).toEqual({
    next: ["a", "b", "d", "c"],
    updates: [{ name: "d", rank: 3000 }],
  });

  // All unranked, moving down: an unranked item can't anchor, so the items
  // up to the drop point get ranks
  expect(
    await dragMove(`{ { name = "a" }, { name = "b" }, { name = "c" } }`, 1, 2),
  ).toEqual({
    next: ["b", "a", "c"],
    updates: [
      { name: "b", rank: 1000 },
      { name: "a", rank: 2000 },
    ],
  });

  // No whole number between 1000 and 1001: the neighbors are spread out
  const tight = await dragMove(
    `{ { name = "a", rank = 1000 }, { name = "b", rank = 1001 }, { name = "c", rank = 2000 } }`,
    3,
    2,
  );
  expect(tight.next).toEqual(["a", "c", "b"]);
  const ranks: Record<string, number> = { a: 1000, b: 1001, c: 2000 };
  for (const u of tight.updates) {
    expect(Number.isInteger(u.rank)).toBe(true);
    ranks[u.name] = u.rank;
  }
  expect(ranks.a).toBeLessThan(ranks.c);
  expect(ranks.c).toBeLessThan(ranks.b);

  // Dropping a row on itself writes nothing
  expect(await dragMove(`{ { name = "a" }, { name = "b" } }`, 1, 1)).toEqual({
    next: ["a", "b"],
    updates: [],
  });
});

test("widgets.orderableList rolls back a failed drag", async () => {
  updatesLog.length = 0;
  flashes.length = 0;
  failAfter = Number.POSITIVE_INFINITY;

  const widget = await luaRaw(`
    out = widgets.orderableList {
      items = {
        { name = "Issues/ISS-1", displayName = "First", rank = 1000 },
        { name = "Issues/ISS-2", displayName = "Second", rank = 2000 },
        { name = "Issues/ISS-3", displayName = "Third", rank = 3000 },
      },
      render = function(i) return dom.span { dom.text(i.displayName) } end,
    }
  `);

  const el = widget.rawGet("html") as HTMLElement;
  document.body.appendChild(el);
  try {
    const rowLabels = () =>
      Array.from(el.querySelectorAll(".sb-orderable-body")).map(
        (n) => n.textContent,
      );
    expect(rowLabels()).toEqual(["First", "Second", "Third"]);
    expect(el.querySelectorAll(".sb-orderable-handle svg").length).toBe(3);
    // Rows hold only the handle and the body
    expect(el.querySelector(".sb-in-more")).toBeNull();

    // A failed save puts the rows back and flashes an error
    failAfter = 0;
    const rows = Array.from(
      el.querySelectorAll(".sb-orderable-row"),
    ) as HTMLElement[];
    rows[0].getBoundingClientRect = () =>
      ({
        top: 0,
        height: 30,
        bottom: 30,
        left: 0,
        right: 200,
        width: 200,
      }) as DOMRect;
    rows[2].dispatchEvent(new window.Event("dragstart", { bubbles: true }));
    await flush();
    rows[0].dispatchEvent(
      new window.MouseEvent("dragover", {
        bubbles: true,
        cancelable: true,
        clientY: 5,
      }),
    );
    await flush();
    rows[0].dispatchEvent(
      new window.Event("drop", { bubbles: true, cancelable: true }),
    );
    await flush();
    expect(rowLabels()).toEqual(["First", "Second", "Third"]);
    expect(updatesLog).toEqual([]);
    expect(flashes.length).toBe(1);
    expect(flashes[0].kind).toBe("error");
    failAfter = Number.POSITIVE_INFINITY;
  } finally {
    el.remove();
  }
});

test("widgets.orderableList supports drag-and-drop reordering, readOnly, and empty state", async () => {
  updatesLog.length = 0;
  failAfter = Number.POSITIVE_INFINITY;

  const widget = await luaRaw(`
    out = widgets.orderableList {
      items = {
        { name = "P/1", displayName = "Alpha", rank = 1000 },
        { name = "P/2", displayName = "Beta", rank = 2000 },
        { name = "P/3", displayName = "Gamma", rank = 3000 },
      },
      render = function(i) return i.displayName end,
    }
  `);
  const el = widget.rawGet("html") as HTMLElement;
  document.body.appendChild(el);
  try {
    const rows = () =>
      Array.from(el.querySelectorAll(".sb-orderable-row")) as HTMLElement[];
    const rowLabels = () =>
      Array.from(el.querySelectorAll(".sb-orderable-body")).map(
        (n) => n.textContent,
      );

    // Drag Gamma (index 2) onto top half of Beta (index 1) -> Alpha, Gamma, Beta
    const r = rows();
    r[1].getBoundingClientRect = () =>
      ({
        top: 100,
        height: 30,
        bottom: 130,
        left: 0,
        right: 200,
        width: 200,
      }) as DOMRect;
    r[2].dispatchEvent(new window.Event("dragstart", { bubbles: true }));
    await flush();
    expect(r[2].classList.contains("sb-orderable-dragging")).toBe(true);

    const overEvent = new window.MouseEvent("dragover", {
      bubbles: true,
      cancelable: true,
      clientY: 105,
    });
    r[1].dispatchEvent(overEvent);
    await flush();
    expect(overEvent.defaultPrevented).toBe(true);
    expect(r[1].classList.contains("sb-orderable-drop-before")).toBe(true);

    r[1].dispatchEvent(
      new window.Event("drop", { bubbles: true, cancelable: true }),
    );
    await flush();
    expect(rowLabels()).toEqual(["Alpha", "Gamma", "Beta"]);
    expect(updatesLog).toEqual([
      {
        // The item as queried: its rank is left alone, so object.update can
        // check it against the index
        target: { name: "P/3", displayName: "Gamma", rank: 3000 },
        patch: { rank: 1500 },
      },
    ]);
  } finally {
    el.remove();
  }

  // readOnly hides drag handles
  const roWidget = await luaRaw(`
    out = widgets.orderableList {
      items = { { name = "P/1", displayName = "Alpha" } },
      render = function(i) return i.displayName end,
      readOnly = true,
    }
  `);
  const roEl = roWidget.rawGet("html") as HTMLElement;
  expect(roEl.querySelector(".sb-orderable-handle")).toBeNull();

  // empty state renders message
  const emptyWidget = await luaRaw(`
    out = widgets.orderableList { items = {}, empty = "Nothing here." }
  `);
  const emptyEl = emptyWidget.rawGet("html") as HTMLElement;
  expect(emptyEl.classList.contains("sb-orderable-empty")).toBe(true);
  expect(emptyEl.textContent).toBe("Nothing here.");
});

test("widgets.orderableList keeps the writes that went through when a later one fails", async () => {
  updatesLog.length = 0;
  flashes.length = 0;
  // Gaps of 1 leave no room: moving C between A and B renumbers all three
  const widget = await luaRaw(`
    out = widgets.orderableList {
      items = {
        { name = "P/A", rank = 1 },
        { name = "P/B", rank = 2 },
        { name = "P/C", rank = 3 },
      },
      render = function(i) return i.name end,
    }
  `);
  const el = widget.rawGet("html") as HTMLElement;
  document.body.appendChild(el);
  try {
    const rowLabels = () =>
      Array.from(el.querySelectorAll(".sb-orderable-body")).map(
        (n) => n.textContent,
      );
    const rows = Array.from(
      el.querySelectorAll(".sb-orderable-row"),
    ) as HTMLElement[];
    rows[1].getBoundingClientRect = () =>
      ({
        top: 0,
        height: 30,
        bottom: 30,
        left: 0,
        right: 200,
        width: 200,
      }) as DOMRect;
    failAfter = 1;
    rows[2].dispatchEvent(new window.Event("dragstart", { bubbles: true }));
    await flush();
    rows[1].dispatchEvent(
      new window.MouseEvent("dragover", {
        bubbles: true,
        cancelable: true,
        clientY: 5,
      }),
    );
    await flush();
    rows[1].dispatchEvent(
      new window.Event("drop", { bubbles: true, cancelable: true }),
    );
    await flush();

    // One write landed, the second failed: the rows show the ranks on disk
    expect(updatesLog).toHaveLength(1);
    const written = updatesLog[0];
    const ranks: Record<string, number> = { "P/A": 1, "P/B": 2, "P/C": 3 };
    ranks[written.target.name] = written.patch.rank;
    const expected = Object.keys(ranks).sort(
      (a, b) => ranks[a] - ranks[b] || a.localeCompare(b),
    );
    expect(rowLabels()).toEqual(expected);
    expect(flashes).toHaveLength(1);
    expect(flashes[0].kind).toBe("error");
  } finally {
    failAfter = Number.POSITIVE_INFINITY;
    el.remove();
  }
});

test("rankField stores the order in another attribute", async () => {
  // Decoy `rank`s in the opposite order show which attribute is read
  updatesLog.length = 0;
  failAfter = Number.POSITIVE_INFINITY;
  const widget = await luaRaw(`
    out = widgets.orderableList {
      items = {
        { name = "P/1", priority = 1000, rank = 3 },
        { name = "P/2", priority = 2000, rank = 2 },
        { name = "P/3", priority = 3000, rank = 1 },
      },
      render = function(i) return i.name end,
      rankField = "priority",
    }
  `);
  const el = widget.rawGet("html") as HTMLElement;
  document.body.appendChild(el);
  try {
    const rows = Array.from(
      el.querySelectorAll(".sb-orderable-row"),
    ) as HTMLElement[];
    rows[1].getBoundingClientRect = () =>
      ({ top: 100, height: 30, bottom: 130 }) as DOMRect;
    rows[2].dispatchEvent(new window.Event("dragstart", { bubbles: true }));
    rows[1].dispatchEvent(
      new window.MouseEvent("dragover", {
        bubbles: true,
        cancelable: true,
        clientY: 105,
      }),
    );
    rows[1].dispatchEvent(
      new window.Event("drop", { bubbles: true, cancelable: true }),
    );
    await flush();
    expect(
      Array.from(el.querySelectorAll(".sb-orderable-body")).map(
        (n) => n.textContent,
      ),
    ).toEqual(["P/1", "P/3", "P/2"]);
    expect(updatesLog.map((u) => u.patch)).toEqual([{ priority: 1500 }]);
  } finally {
    el.remove();
  }
});

test("widgets.orderableList sorts its items by rank, keeping the given order for ties", async () => {
  const widget = await luaRaw(`
    out = widgets.orderableList {
      items = {
        { name = "u1" },
        { name = "r3", rank = 3000 },
        { name = "u2" },
        { name = "r1", rank = 1000 },
        { name = "r2", rank = 2000 },
      },
      render = function(i) return i.name end,
    }
  `);
  const el = widget.rawGet("html") as HTMLElement;
  expect(
    Array.from(el.querySelectorAll(".sb-orderable-body")).map(
      (n) => n.textContent,
    ),
  ).toEqual(["r1", "r2", "r3", "u1", "u2"]);
});
