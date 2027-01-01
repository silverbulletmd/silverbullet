export function throttle(
  func: () => void,
  limit: number,
): (() => void) & { flush(): void } {
  let timer: any = null;
  const throttled = () => {
    if (!timer) {
      timer = setTimeout(() => {
        try {
          func();
        } finally {
          timer = null;
        }
      }, limit);
    }
  };
  throttled.flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
      func();
    }
  };
  return throttled;
}

export function throttleImmediately(
  func: () => void,
  limit: number,
): () => void {
  let timer: any = null;
  return () => {
    if (!timer) {
      func();
      timer = setTimeout(() => {
        timer = null;
      }, limit);
    }
  };
}

// race for promises returns first promise that resolves
export function race<T>(promises: Promise<T>[]): Promise<T> {
  return new Promise((resolve, reject) => {
    for (const p of promises) {
      p.then(resolve, reject);
    }
  });
}

export function timeout(ms: number): Promise<never> {
  return new Promise((_resolve, reject) =>
    setTimeout(() => {
      reject(new Error("timeout"));
    }, ms),
  );
}

/** Resolves after ms; rejects with the signal's reason when it aborts first. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

export function idleTimeoutSignal(parent: AbortSignal, ms: number) {
  parent.throwIfAborted();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  function cancel() {
    clearTimeout(timer);
    parent.removeEventListener("abort", cancel);
    controller.abort();
  }
  function touch() {
    controller.signal.throwIfAborted();
    clearTimeout(timer);
    timer = setTimeout(cancel, ms);
  }
  parent.addEventListener("abort", cancel);
  touch();
  return { signal: controller.signal, touch, cancel };
}

export class PromiseQueue {
  private queue: {
    fn: () => Promise<any>;
    resolve: (value: any) => void;
    reject: (error: any) => void;
  }[] = [];
  private processing = false;

  runInQueue(fn: () => Promise<any>): Promise<any> {
    return new Promise((resolve, reject) => {
      this.queue.push({ fn, resolve, reject });
      if (!this.processing) {
        void this.process();
      }
    });
  }

  private async process(): Promise<void> {
    if (this.queue.length === 0) {
      this.processing = false;
      return;
    }

    this.processing = true;
    const { fn, resolve, reject } = this.queue.shift()!;

    try {
      const result = await fn();
      resolve(result);
    } catch (error) {
      reject(error);
    }

    void this.process();
  }
}

/** Runs async functions with at most `max` in flight; extra calls wait FIFO. */
export class ConcurrencyLimiter {
  private active = 0;
  private queue: (() => void)[] = [];
  constructor(private readonly max: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      // The finishing call hands over its slot, so `active` stays as it is
      await new Promise<void>((resolve) => this.queue.push(resolve));
    } else {
      this.active++;
    }
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) {
        next();
      } else {
        this.active--;
      }
    }
  }
}

/**
 * Batches up values, and processes in batches of batchSize in parallel
 * then merges the results in the appropriate order.
 * @param values - The values to batch.
 * @param fn - The function to run on each batch.
 * @param batchSize - The size of each batch.
 */
export async function batchRequests<I, O>(
  values: I[],
  fn: (batch: I[]) => Promise<O[]>,
  batchSize: number,
): Promise<O[]> {
  const results: O[] = [];
  const batches: I[][] = [];
  for (let i = 0; i < values.length; i += batchSize) {
    batches.push(values.slice(i, i + batchSize));
  }
  const batchResults = await Promise.all(batches.map(fn));
  for (const batchResult of batchResults) {
    if (Array.isArray(batchResult)) {
      results.push(...batchResult);
    }
  }
  return results;
}

/**
 * Processes items in parallel with a specified concurrency limit. After a
 * handler fails no further items are started, and the returned promise only
 * rejects (with the first error) once the handlers already running are done.
 * @param items - The items to process.
 * @param handler - The function to run on each item.
 * @param concurrency - The maximum number of concurrent operations.
 */
export async function processWithConcurrency<I, O>(
  items: I[],
  handler: (item: I) => Promise<O>,
  concurrency: number,
): Promise<O[]> {
  const results: O[] = [];
  let idx = 0;
  let failure: { error: unknown } | undefined;

  async function worker() {
    while (idx < items.length && !failure) {
      const currentIdx = idx++;
      const item = items[currentIdx];
      try {
        results[currentIdx] = await handler(item);
      } catch (error) {
        failure ??= { error };
      }
    }
  }

  const workers = [];
  for (let i = 0; i < Math.min(concurrency, items.length); i++) {
    workers.push(worker());
  }

  await Promise.all(workers);
  if (failure) {
    throw failure.error;
  }
  return results;
}

/**
 * Runs a function safely by catching any errors and logging them to the console.
 * @param fn - The function to run.
 */
export function safeRun(fn: () => Promise<void>): void {
  fn().catch((e) => {
    console.error(e);
  });
}

/**
 * Generates a random delay between 0 and 1000 milliseconds.
 */
export function jitter(maxLength = 1000): number {
  return Math.floor(Math.random() * maxLength);
}

/**
 * Runs `load` and hands its result to `set`, unless a newer run or `cancel`
 * has overtaken it. Errors reach the caller of `run`.
 */
export function latestOnly<T>(
  load: () => Promise<T>,
  set: (value: T) => void,
): { run: () => Promise<void>; cancel: () => void } {
  let sequence = 0;
  return {
    run: async () => {
      const call = ++sequence;
      const value = await load();
      if (call === sequence) set(value);
    },
    cancel: () => {
      sequence++;
    },
  };
}
