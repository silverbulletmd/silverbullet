/** Immutable edits of a list by position, for editors that reorder rows. */

export function replaceAt<T>(items: T[], i: number, item: T): T[] {
  return items.map((x, j) => (j === i ? item : x));
}

export function removeAt<T>(items: T[], i: number): T[] {
  return items.filter((_, j) => j !== i);
}

/** Moves item `i` by `d` places */
export function moveBy<T>(items: T[], i: number, d: number): T[] {
  const next = [...items];
  const [x] = next.splice(i, 1);
  next.splice(i + d, 0, x);
  return next;
}
