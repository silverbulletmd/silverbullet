/**
 * The native part of the `dom` Space Lua API: DOM helpers that must run in
 * JavaScript to work well (`Library/Std/APIs/DOM` adds the element builders
 * to the same table).
 */
import { frameThrottle } from "../../lib/frame_throttle.ts";
import type { ASTCtx } from "../ast.ts";
import {
  isILuaFunction,
  LuaBuiltinFunction,
  LuaNativeJSFunction,
  LuaRuntimeError,
  type LuaStackFrame,
  LuaTable,
  luaCall,
} from "../runtime.ts";

type Callback = (...args: unknown[]) => void;

function isCallable(v: unknown): boolean {
  return (
    typeof v === "function" ||
    isILuaFunction(v) ||
    (v instanceof LuaTable && Boolean(v.metatable?.rawGet("__call")))
  );
}

/**
 * A Lua callable as a JS callback. Errors, also from an async callback, are
 * logged: there is no Lua caller to return them to.
 */
function callback(
  fn: unknown,
  name: string,
  sf: LuaStackFrame,
): Callback | undefined {
  if (fn === null || fn === undefined) return undefined;
  if (!isCallable(fn)) {
    throw new LuaRuntimeError(`${name} must be a function`, sf);
  }
  const ctx = sf.astCtx ?? ({} as ASTCtx);
  return (...args) => {
    try {
      const result = luaCall(fn, args, ctx, sf);
      if (result instanceof Promise) {
        result.catch((err) => console.error(`Error in ${name}:`, err));
      }
    } catch (err) {
      console.error(`Error in ${name}:`, err);
    }
  };
}

function field(table: unknown, key: string): unknown {
  return table instanceof LuaTable ? table.rawGet(key) : undefined;
}

function isNode(v: unknown): v is Node {
  return typeof v === "object" && v !== null && "isConnected" in v;
}

type TrackOptions = {
  onMove?: Callback;
  onEnd?: Callback;
  onCancel?: Callback;
  cursor?: string;
  whileConnected?: Node;
};

function readTrackOptions(handlers: unknown, sf: LuaStackFrame): TrackOptions {
  if (!(handlers instanceof LuaTable)) {
    throw new LuaRuntimeError("dom.trackPointer: handlers must be a table", sf);
  }
  const cursor = field(handlers, "cursor");
  if (cursor !== undefined && cursor !== null && typeof cursor !== "string") {
    throw new LuaRuntimeError("dom.trackPointer: cursor must be a string", sf);
  }
  const whileConnected = field(handlers, "whileConnected");
  if (
    whileConnected !== undefined &&
    whileConnected !== null &&
    !isNode(whileConnected)
  ) {
    throw new LuaRuntimeError(
      "dom.trackPointer: whileConnected must be a DOM node",
      sf,
    );
  }
  return {
    onMove: callback(field(handlers, "onMove"), "dom.trackPointer onMove", sf),
    onEnd: callback(field(handlers, "onEnd"), "dom.trackPointer onEnd", sf),
    onCancel: callback(
      field(handlers, "onCancel"),
      "dom.trackPointer onCancel",
      sf,
    ),
    cursor: cursor || undefined,
    whileConnected: whileConnected ?? undefined,
  };
}

function trackPointer(sf: LuaStackFrame, start: unknown, handlers: unknown) {
  if (
    !(start instanceof Event) ||
    typeof (start as PointerEvent).clientX !== "number"
  ) {
    throw new LuaRuntimeError(
      "dom.trackPointer: startEvent must be a pointer event",
      sf,
    );
  }
  const startEvent = start as PointerEvent;
  const opts = readTrackOptions(handlers, sf);
  const { clientX: startX, clientY: startY, pointerId } = startEvent;
  startEvent.preventDefault();

  const captureTarget = (startEvent.currentTarget ??
    startEvent.target) as Element | null;
  try {
    captureTarget?.setPointerCapture?.(pointerId);
  } catch {
    // Synthetic or inactive pointers can't be captured
  }
  const bodyStyle = document.body.style;
  const prevCursor = bodyStyle.cursor;
  if (opts.cursor) bodyStyle.cursor = opts.cursor;

  const info = (e: PointerEvent) =>
    new LuaTable({
      dx: e.clientX - startX,
      dy: e.clientY - startY,
      clientX: e.clientX,
      clientY: e.clientY,
      startX,
      startY,
      target: e.target ?? startEvent.target,
    });
  const controller = new AbortController();
  const move = frameThrottle((e: PointerEvent) => {
    if (detached()) return finish(opts.onCancel);
    opts.onMove?.(info(e));
  });
  let done = false;
  // Ends tracking once, calling `then` (onEnd or onCancel) after cleaning up
  const finish = (then?: Callback, ...args: unknown[]) => {
    if (done) return;
    done = true;
    move.cancel();
    controller.abort();
    if (opts.cursor) bodyStyle.cursor = prevCursor;
    try {
      captureTarget?.releasePointerCapture?.(pointerId);
    } catch {
      // Already released
    }
    then?.(...args);
  };
  const detached = () =>
    opts.whileConnected !== undefined && !opts.whileConnected.isConnected;

  const listen = (target: EventTarget, type: string, fn: (e: Event) => void) =>
    target.addEventListener(type, fn, { signal: controller.signal });
  listen(window, "pointermove", (e) => {
    if (detached()) finish(opts.onCancel);
    else move.call(e as PointerEvent);
  });
  listen(window, "pointerup", (e) => {
    if (detached()) finish(opts.onCancel);
    else finish(opts.onEnd, info(e as PointerEvent));
  });
  listen(window, "pointercancel", () => finish(opts.onCancel));
  listen(document, "keydown", (e) => {
    if ((e as KeyboardEvent).key === "Escape") finish(opts.onCancel);
  });
  return new LuaNativeJSFunction(() => finish(opts.onCancel));
}

// How long dom.onConnected waits for a node to be attached: a node that
// isn't by then was thrown away (a widget re-rendered before it showed)
const CONNECT_FRAMES = 60;

function onConnected(sf: LuaStackFrame, node: unknown, fn: unknown) {
  if (!isNode(node)) {
    throw new LuaRuntimeError("dom.onConnected: node must be a DOM node", sf);
  }
  const run = callback(fn, "dom.onConnected callback", sf);
  if (!run) {
    throw new LuaRuntimeError("dom.onConnected: callback is required", sf);
  }
  let canceled = false;
  let frame: number | undefined;
  let frames = 0;
  const check = () => {
    frame = undefined;
    if (canceled) return;
    if (node.isConnected) return run();
    if (++frames < CONNECT_FRAMES) frame = requestAnimationFrame(check);
  };
  if (node.isConnected) {
    // Still after the caller returns, as for a node that isn't attached yet
    void Promise.resolve().then(check);
  } else {
    frame = requestAnimationFrame(check);
  }
  return new LuaNativeJSFunction(() => {
    canceled = true;
    if (frame !== undefined) cancelAnimationFrame(frame);
  });
}

/** A fresh `dom` table for one Lua environment; Library/Std/APIs/DOM extends it */
export function domApi(): LuaTable {
  return new LuaTable({
    trackPointer: new LuaBuiltinFunction({
      callback: trackPointer,
      description:
        "Follows a pointer drag from its pointerdown event: move updates at most once per frame, a cursor kept while dragging, and cancelling on Escape, pointercancel or when a node is removed. Returns a function that cancels.",
      signatures: ["dom.trackPointer(startEvent, handlers): function"],
      parameters: [
        {
          name: "startEvent",
          type: "userdata",
          description: "The pointerdown event that starts the drag.",
        },
        {
          name: "handlers",
          type: "table",
          description:
            "onMove(info), onEnd(info) and onCancel(), all optional; cursor (a CSS cursor while dragging); whileConnected (a node: the drag cancels once it's removed). info has dx, dy, clientX, clientY, startX, startY and target.",
        },
      ],
      returns: [
        {
          type: "function",
          description: "Cancels the drag, calling onCancel.",
        },
      ],
      examples: [
        {
          code: 'local cancel = dom.trackPointer(e, { cursor = "ew-resize", onMove = function(info) print(info.dx) end })',
        },
      ],
    }),
    onConnected: new LuaBuiltinFunction({
      callback: onConnected,
      description:
        "Calls a function once a node is in the document: right after the current code when it already is, otherwise once it's attached (within about a second; a node attached later is taken as thrown away). Returns a function that cancels.",
      signatures: ["dom.onConnected(node, fn): function"],
      parameters: [
        { name: "node", type: "userdata", description: "The DOM node." },
        {
          name: "fn",
          type: "function",
          description: "Called with no arguments.",
        },
      ],
      returns: [
        {
          type: "function",
          description: "Cancels the call if it hasn't happened yet.",
        },
      ],
      examples: [
        { code: "dom.onConnected(input, function() input.focus() end)" },
      ],
    }),
  });
}
