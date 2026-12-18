/**
 * Runs `fn` holding the Web Lock `name`, which excludes other windows of the
 * same origin; without `navigator.locks` it just runs. With `ifAvailable`,
 * `fn` doesn't run and the result is undefined when another holder has the
 * lock.
 */
export function withWebLock<T>(name: string, fn: () => Promise<T>): Promise<T>;
export function withWebLock<T>(
  name: string,
  fn: () => Promise<T>,
  opts: { ifAvailable?: boolean },
): Promise<T | undefined>;
export async function withWebLock<T>(
  name: string,
  fn: () => Promise<T>,
  opts: { ifAvailable?: boolean } = {},
): Promise<T | undefined> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks?.request) {
    return fn();
  }
  try {
    return await locks.request(
      name,
      { ifAvailable: opts.ifAvailable },
      async (lock) => {
        if (opts.ifAvailable && !lock) {
          return undefined;
        }
        return fn();
      },
    );
  } catch (err) {
    // Plain HTTP LAN contexts may reject navigator.locks with SecurityError.
    if (
      err &&
      typeof err === "object" &&
      (err as { name?: unknown }).name === "SecurityError"
    ) {
      return fn();
    }
    throw err;
  }
}
