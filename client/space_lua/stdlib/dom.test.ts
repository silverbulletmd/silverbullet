// @vitest-environment happy-dom
import { afterEach, describe, expect, test, vi } from "vitest";
import { evalStatement } from "../compiler/compile.ts";
import { parseBlock } from "../parse.ts";
import {
  LuaEnv,
  LuaStackFrame,
  type LuaTable,
  luaValueToJS,
} from "../runtime.ts";
import { luaBuildStandardEnv } from "../stdlib.ts";

async function createLuaDomEnv() {
  const env = new LuaEnv(luaBuildStandardEnv());
  const run = async (lua: string) => {
    try {
      const block = parseBlock(lua);
      await evalStatement(
        block,
        env,
        LuaStackFrame.createWithGlobalEnv(env, block.ctx),
      );
    } catch (e: any) {
      throw new Error(String(e?.message ?? e));
    }
  };
  return { env, run };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("dom.trackPointer and dom.onConnected", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    document.body.style.cursor = "";
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test("dom.trackPointer coalesces pointermove via rAF, passes { dx, dy, clientX, clientY, startX, startY, target }, flushes final coords to onEnd on pointerup, and restores body cursor", async () => {
    vi.useFakeTimers();
    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      rafQueue.delete(id);
    });
    const flushAnimationFrames = async () => {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) {
        cb(performance.now());
      }
      await vi.runAllTimersAsync();
    };

    const { env, run } = await createLuaDomEnv();
    const handle = document.createElement("div");
    document.body.appendChild(handle);
    document.body.style.cursor = "pointer";

    const startEvent = new PointerEvent("pointerdown", {
      clientX: 100,
      clientY: 200,
      pointerId: 7,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(startEvent, "target", { value: handle });
    const setPointerCapture = vi.fn();
    (handle as any).setPointerCapture = setPointerCapture;

    env.set("startEvent", startEvent);

    await run(`
      moveCount = 0
      lastMove = nil
      endInfo = nil
      cancelCount = 0
      dom.trackPointer(startEvent, {
        cursor = "ew-resize",
        onMove = function(info)
          moveCount = moveCount + 1
          lastMove = info
        end,
        onEnd = function(info)
          endInfo = info
        end,
        onCancel = function()
          cancelCount = cancelCount + 1
        end
      })
    `);

    expect(startEvent.defaultPrevented).toBe(true);
    expect(setPointerCapture).toHaveBeenCalledWith(7);
    expect(document.body.style.cursor).toBe("ew-resize");

    // Two pointermoves in the same frame should coalesce into a single rAF callback.
    window.dispatchEvent(
      new PointerEvent("pointermove", { clientX: 112, clientY: 204 }),
    );
    window.dispatchEvent(
      new PointerEvent("pointermove", { clientX: 135, clientY: 215 }),
    );
    expect(env.get("moveCount")).toBe(0);
    expect(rafQueue.size).toBe(1);

    await flushAnimationFrames();

    expect(env.get("moveCount")).toBe(1);
    expect(
      luaValueToJS(env.get("lastMove"), LuaStackFrame.lostFrame),
    ).toMatchObject({
      dx: 35,
      dy: 15,
      clientX: 135,
      clientY: 215,
      startX: 100,
      startY: 200,
    });
    expect((env.get("lastMove") as LuaTable).rawGet("target")).toBeDefined();

    // Queue another move, then end before rAF fires: pending rAF must be canceled and onEnd gets final coords.
    window.dispatchEvent(
      new PointerEvent("pointermove", { clientX: 145, clientY: 225 }),
    );
    expect(rafQueue.size).toBe(1);

    const upEvent = new PointerEvent("pointerup", {
      clientX: 160,
      clientY: 240,
    });
    window.dispatchEvent(upEvent);
    await vi.runAllTimersAsync();

    expect(rafQueue.size).toBe(0);
    expect(env.get("moveCount")).toBe(1);
    expect(env.get("cancelCount")).toBe(0);
    expect(document.body.style.cursor).toBe("pointer");
    expect(
      luaValueToJS(env.get("endInfo"), LuaStackFrame.lostFrame),
    ).toMatchObject({
      dx: 60,
      dy: 40,
      clientX: 160,
      clientY: 240,
      startX: 100,
      startY: 200,
    });
    expect((env.get("endInfo") as LuaTable).rawGet("target")).toBeDefined();
  });

  test("dom.trackPointer cancels on Escape keydown, pointercancel, cancel(), or detached whileConnected node and invokes onCancel once", async () => {
    const startDrag = async (whileConnected?: Element) => {
      const { env, run } = await createLuaDomEnv();
      const startEvent = new PointerEvent("pointerdown", {
        clientX: 10,
        clientY: 20,
        cancelable: true,
      });
      env.set("startEvent", startEvent);
      env.set("host", whileConnected ?? null);
      await run(`
        cancelCalls = 0
        endCalls = 0
        moveCalls = 0
        cancelDrag = dom.trackPointer(startEvent, {
          cursor = "grabbing",
          whileConnected = host,
          onMove = function() moveCalls = moveCalls + 1 end,
          onEnd = function() endCalls = endCalls + 1 end,
          onCancel = function() cancelCalls = cancelCalls + 1 end,
        })
      `);
      return { env, run };
    };

    // 1. Escape keydown
    {
      document.body.style.cursor = "default";
      const { env } = await startDrag();
      expect(document.body.style.cursor).toBe("grabbing");
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      window.dispatchEvent(
        new PointerEvent("pointerup", { clientX: 50, clientY: 60 }),
      );
      await flushMicrotasks();
      expect(env.get("cancelCalls")).toBe(1);
      expect(env.get("endCalls")).toBe(0);
      expect(document.body.style.cursor).toBe("default");
    }

    // 2. pointercancel
    {
      document.body.style.cursor = "default";
      const { env } = await startDrag();
      window.dispatchEvent(new PointerEvent("pointercancel"));
      window.dispatchEvent(new PointerEvent("pointercancel"));
      await flushMicrotasks();
      expect(env.get("cancelCalls")).toBe(1);
      expect(document.body.style.cursor).toBe("default");
    }

    // 3. explicit cancel()
    {
      document.body.style.cursor = "default";
      const { env, run } = await startDrag();
      await run(`cancelDrag(); cancelDrag()`);
      window.dispatchEvent(
        new PointerEvent("pointerup", { clientX: 25, clientY: 35 }),
      );
      await flushMicrotasks();
      expect(env.get("cancelCalls")).toBe(1);
      expect(env.get("endCalls")).toBe(0);
      expect(document.body.style.cursor).toBe("default");
    }

    // 4. detached whileConnected node
    {
      document.body.style.cursor = "default";
      const host = document.createElement("div");
      document.body.appendChild(host);
      const { env } = await startDrag(host);
      host.remove();
      window.dispatchEvent(
        new PointerEvent("pointerup", { clientX: 30, clientY: 40 }),
      );
      await flushMicrotasks();
      expect(env.get("cancelCalls")).toBe(1);
      expect(env.get("endCalls")).toBe(0);
      expect(env.get("moveCalls")).toBe(0);
      expect(document.body.style.cursor).toBe("default");
    }
  });

  test("dom.onConnected runs immediately when node is already connected, defers until appendChild when disconnected, and respects cancel()", async () => {
    // happy-dom's requestAnimationFrame uses setImmediate (~0ms), burning 60 frames before a 30ms timer
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) =>
      setTimeout(() => cb(performance.now()), 16),
    );
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      clearTimeout(id);
    });

    // 1. Already connected
    {
      const { env, run } = await createLuaDomEnv();
      const el = document.createElement("div");
      document.body.appendChild(el);
      env.set("el", el);
      await run(`
        ran = 0
        dom.onConnected(el, function() ran = ran + 1 end)
        ranSync = ran
      `);
      expect(env.get("ranSync")).toBe(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(env.get("ran")).toBe(1);
    }

    // 2. Disconnected -> appendChild -> runs
    {
      const { env, run } = await createLuaDomEnv();
      const el = document.createElement("div");
      env.set("el", el);
      await run(`
        ran = 0
        dom.onConnected(el, function() ran = ran + 1 end)
      `);
      await vi.advanceTimersByTimeAsync(30);
      expect(env.get("ran")).toBe(0);

      document.body.appendChild(el);
      await vi.advanceTimersByTimeAsync(40);
      expect(env.get("ran")).toBe(1);
    }

    // 3. Respects cancel() for both connected (before microtask) and disconnected
    {
      const { env, run } = await createLuaDomEnv();
      const connectedEl = document.createElement("div");
      document.body.appendChild(connectedEl);
      const disconnectedEl = document.createElement("div");
      env.set("connectedEl", connectedEl);
      env.set("disconnectedEl", disconnectedEl);

      await run(`
        ranConnected = 0
        ranDisconnected = 0
        local c1 = dom.onConnected(connectedEl, function() ranConnected = ranConnected + 1 end)
        c1()
        local c2 = dom.onConnected(disconnectedEl, function() ranDisconnected = ranDisconnected + 1 end)
        c2()
      `);
      document.body.appendChild(disconnectedEl);
      await vi.advanceTimersByTimeAsync(40);
      expect(env.get("ranConnected")).toBe(0);
      expect(env.get("ranDisconnected")).toBe(0);
    }
  });
});
