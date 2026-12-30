import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Plug } from "./plug.ts";
import { WorkerSandbox } from "./sandboxes/worker_sandbox.ts";

class FakeWorker {
  static created: FakeWorker[] = [];
  onmessage?: (ev: { data: any }) => void;
  received: any[] = [];

  constructor() {
    FakeWorker.created.push(this);
  }

  postMessage(message: any) {
    this.received.push(message);
    queueMicrotask(() =>
      this.onmessage?.({
        data: { type: "invr", id: message.id, result: message.name },
      }),
    );
  }

  boot() {
    this.onmessage?.({
      data: { type: "manifest", manifest: { name: "test", functions: {} } },
    });
  }

  terminate() {}
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("Worker", FakeWorker);
  FakeWorker.created = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function makeSandbox() {
  return new WorkerSandbox(
    {} as Plug<unknown>,
    new URL("http://localhost/test.plug.js"),
  );
}

test("every call made while a plug fails to start is rejected, and a later one retries", async () => {
  const sandbox = makeSandbox();
  const calls = Promise.allSettled([
    sandbox.invoke("first", []),
    sandbox.invoke("second", []),
  ]);
  let settled: PromiseSettledResult<any>[] | undefined;
  void calls.then((results) => (settled = results));

  await vi.advanceTimersByTimeAsync(5000);
  expect(settled?.map((r) => r.status)).toEqual(["rejected", "rejected"]);

  const retried = sandbox.invoke("third", []);
  expect(FakeWorker.created).toHaveLength(2);
  FakeWorker.created[1].boot();
  expect(await retried).toBe("third");
});

test("calls made while a plug starts share one worker and keep their order", async () => {
  const sandbox = makeSandbox();
  const calls = [sandbox.invoke("first", []), sandbox.invoke("second", [])];
  expect(FakeWorker.created).toHaveLength(1);
  FakeWorker.created[0].boot();

  expect(await Promise.all(calls)).toEqual(["first", "second"]);
  expect(FakeWorker.created[0].received.map((m) => m.name)).toEqual([
    "first",
    "second",
  ]);
});

test("a plug stopped while starting rejects its calls without disturbing the next start", async () => {
  const sandbox = makeSandbox();
  const abandoned = expect(sandbox.invoke("first", [])).rejects.toThrow();
  sandbox.stop();
  await vi.advanceTimersByTimeAsync(1000);
  const next = sandbox.invoke("second", []);
  FakeWorker.created[1].boot();
  expect(await next).toBe("second");

  await vi.advanceTimersByTimeAsync(5000);
  await abandoned;
  expect(await sandbox.invoke("third", [])).toBe("third");
  expect(FakeWorker.created).toHaveLength(2);
});
