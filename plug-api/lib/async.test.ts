import { expect, test, vi } from "vitest";
import {
  idleTimeoutSignal,
  batchRequests,
  ConcurrencyLimiter,
  latestOnly,
  PromiseQueue,
  processWithConcurrency,
  sleep,
  throttle,
} from "./async.ts";

test("PromiseQueue test", async () => {
  const q = new PromiseQueue();
  let r1RanFirst = false;
  const r1 = q.runInQueue(async () => {
    await sleep(10);
    r1RanFirst = true;
    return 1;
  });
  const r2 = q.runInQueue(async () => {
    await sleep(4);
    return 2;
  });
  expect(await Promise.all([r1, r2])).toEqual([1, 2]);
  expect(r1RanFirst).toEqual(true);
  let wasRun = false;
  await q.runInQueue(async () => {
    await sleep(4);
    wasRun = true;
  });
  expect(wasRun).toEqual(true);
});

test("processWithConcurrency test - basic functionality", async () => {
  const items = [1, 2, 3, 4, 5];
  const results = await processWithConcurrency(
    items,
    async (item) => {
      await sleep(10);
      return item * 2;
    },
    2,
  );
  expect(results).toEqual([2, 4, 6, 8, 10]);
});

test("processWithConcurrency test - maintains order", async () => {
  const items = [1, 2, 3, 4, 5];
  const startTimes: number[] = [];
  const endTimes: number[] = [];

  const results = await processWithConcurrency(
    items,
    async (item) => {
      const start = Date.now();
      startTimes[item - 1] = start;
      // Longer sleep for higher numbers to test order preservation
      await sleep(item * 5);
      endTimes[item - 1] = Date.now();
      return `item-${item}`;
    },
    2,
  );

  expect(results).toEqual(["item-1", "item-2", "item-3", "item-4", "item-5"]);
});

test("processWithConcurrency test - concurrency limit", async () => {
  const items = [1, 2, 3, 4, 5, 6];
  const activeCount = { value: 0 };
  const maxActive = { value: 0 };

  const results = await processWithConcurrency(
    items,
    async (item) => {
      activeCount.value++;
      maxActive.value = Math.max(maxActive.value, activeCount.value);
      await sleep(20);
      activeCount.value--;
      return item;
    },
    3,
  );

  expect(results).toEqual([1, 2, 3, 4, 5, 6]);
  expect(maxActive.value).toEqual(3);
});

test("processWithConcurrency test - empty array", async () => {
  const results = await processWithConcurrency(
    [],
    (item) => Promise.resolve(item),
    2,
  );
  expect(results).toEqual([]);
});

test("processWithConcurrency test - concurrency higher than item count", async () => {
  const items = [1, 2, 3];
  const results = await processWithConcurrency(
    items,
    async (item) => {
      await sleep(10);
      return item + 10;
    },
    10, // Higher than items.length
  );
  expect(results).toEqual([11, 12, 13]);
});

test("processWithConcurrency test - error handling", async () => {
  const items = [1, 2, 3, 4, 5];

  try {
    await processWithConcurrency(
      items,
      (item) => {
        if (item === 3) {
          throw new Error(`Error processing item ${item}`);
        }
        return Promise.resolve(item * 2);
      },
      2,
    );
    expect(false).toEqual(true); // Should have thrown an error
  } catch (error) {
    expect(
      error instanceof Error &&
        error.message.includes("Error processing item 3"),
    ).toBeTruthy();
  }
});

test("processWithConcurrency stops and settles its workers before rejecting", async () => {
  const started: number[] = [];
  let running = 0;
  await expect(
    processWithConcurrency(
      [0, 1, 2, 3, 4, 5],
      async (item) => {
        started.push(item);
        running++;
        await sleep(item === 0 ? 1 : 10);
        running--;
        if (item === 0) throw new Error("first");
      },
      2,
    ),
  ).rejects.toThrow("first");
  expect(running).toBe(0);
  expect(started).toEqual([0, 1]);
});

test("Batch test", async () => {
  const elements = Array.from(Array(100).keys());
  const multiplied = await batchRequests(
    elements,
    async (batch) => {
      await sleep(2);
      // Batches should be 9 or smaller (last batch will be smaller)
      expect(batch.length <= 9).toBeTruthy();
      return batch.map((e) => e * 2);
    },
    9,
  );
  expect(multiplied).toEqual(elements.map((e) => e * 2));
  const multiplied2 = await batchRequests(
    elements,
    (batch) => {
      return Promise.resolve(batch.map((e) => e * 2));
    },
    10000,
  );
  expect(multiplied2).toEqual(elements.map((e) => e * 2));
});

test("never runs more than max at once and preserves results", async () => {
  const lim = new ConcurrencyLimiter(2);
  let running = 0;
  let peak = 0;
  const results = await Promise.all(
    [1, 2, 3, 4, 5].map((n) =>
      lim.run(async () => {
        running++;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 5));
        running--;
        return n * 10;
      }),
    ),
  );
  expect(results).toEqual([10, 20, 30, 40, 50]);
  expect(peak).toBe(2);
});

test("ConcurrencyLimiter keeps a freed slot for the waiting call", async () => {
  const lim = new ConcurrencyLimiter(1);
  let running = 0;
  let peak = 0;
  const task = (until: Promise<void>) => async () => {
    running++;
    peak = Math.max(peak, running);
    await until;
    running--;
  };
  const first = deferred<void>();
  const second = deferred<void>();
  const a = lim.run(task(first.promise));
  const b = lim.run(task(second.promise));
  // Comes in after the first call is done, before the second one got going
  const c = first.promise
    .then(() => {})
    .then(() => lim.run(task(Promise.resolve())));
  first.resolve();
  await a;
  await sleep(1);
  second.resolve();
  await Promise.all([a, b, c]);
  expect(peak).toBe(1);
});

test("throttle keeps working after the function throws", () => {
  vi.useFakeTimers();
  try {
    let calls = 0;
    const throttled = throttle(() => {
      calls++;
      if (calls === 1) throw new Error("first call fails");
    }, 10);
    throttled();
    expect(() => vi.advanceTimersByTime(10)).toThrow("first call fails");
    throttled();
    vi.advanceTimersByTime(10);
    expect(calls).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

test("an overtaken run's result is dropped", async () => {
  const seen: number[] = [];
  const first = deferred<number>();
  const second = deferred<number>();
  const loads = [first, second];
  const l = latestOnly(
    () => loads.shift()!.promise,
    (v) => seen.push(v),
  );
  const a = l.run();
  const b = l.run();
  second.resolve(2);
  first.resolve(1);
  await Promise.all([a, b]);
  expect(seen).toEqual([2]);
});

test("cancel drops a run in flight", async () => {
  const seen: number[] = [];
  const d = deferred<number>();
  const l = latestOnly(
    () => d.promise,
    (v) => seen.push(v),
  );
  const run = l.run();
  l.cancel();
  d.resolve(1);
  await run;
  expect(seen).toEqual([]);
});

test("an idle timeout resets on progress and stops with its parent", () => {
  vi.useFakeTimers();
  try {
    const parent = new AbortController();
    const idle = idleTimeoutSignal(parent.signal, 100);
    vi.advanceTimersByTime(75);
    idle.touch();
    vi.advanceTimersByTime(75);
    expect(idle.signal.aborted).toBe(false);
    vi.advanceTimersByTime(25);
    expect(idle.signal.aborted).toBe(true);
    const next = idleTimeoutSignal(parent.signal, 100);
    parent.abort();
    expect(next.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
