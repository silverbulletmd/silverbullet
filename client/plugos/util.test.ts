import { expect, test } from "vitest";
import { postSyscallResult } from "./util.ts";

test("postSyscallResult retries an uncloneable result without its functions", () => {
  const sent: any[] = [];
  const post = (m: any) => sent.push(structuredClone(m));
  const schema = { type: "array", mention: () => true };

  postSyscallResult(post, 1, schema);
  expect(sent).toEqual([
    { type: "sysr", id: 1, result: { type: "array", mention: null } },
  ]);

  // A cloneable result goes through as is, once
  postSyscallResult(post, 2, { a: 1 });
  expect(sent[1]).toEqual({ type: "sysr", id: 2, result: { a: 1 } });
  expect(sent).toHaveLength(2);
});
