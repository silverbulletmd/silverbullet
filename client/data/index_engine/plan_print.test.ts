import { describe, expect, it } from "vitest";
import type { Predicate } from "./query_plan.ts";
import {
  orderByToLua,
  predicateToLua,
  withoutSourcePredicate,
} from "./plan_print.ts";

const EQ_A: Predicate = { kind: "eq", field: "a", value: 1 };
const EQ_B: Predicate = { kind: "eq", field: "b", value: 2 };
const TAG_TASK: Predicate = { kind: "tag", tag: "task" };

describe("predicateToLua", () => {
  it("prints comparisons and field paths", () => {
    expect(
      predicateToLua({ kind: "eq", field: "done", value: false }, "t"),
    ).toBe("t.done == false");
    expect(predicateToLua({ kind: "ne", field: "a.b", value: "x" }, "t")).toBe(
      't.a.b ~= "x"',
    );
    expect(predicateToLua({ kind: "eq", field: "my-key", value: 1 }, "t")).toBe(
      't["my-key"] == 1',
    );
    expect(predicateToLua({ kind: "eq", field: "end", value: 1 }, "t")).toBe(
      't["end"] == 1',
    );
    expect(predicateToLua({ kind: "eq", field: "x", value: null }, "t")).toBe(
      "t.x == nil",
    );
  });

  it("quotes strings like the pretty printer", () => {
    expect(
      predicateToLua({ kind: "eq", field: "x", value: 'a"b\n\\' }, "t"),
    ).toBe('t.x == "a\\"b\\n\\\\"');
  });

  it("prints includes, truthiness and prefix", () => {
    expect(
      predicateToLua({ kind: "includes", field: "tags", value: "a" }, "t"),
    ).toBe('table.includes(t.tags, "a")');
    expect(predicateToLua({ kind: "truthy", field: "done" }, "t")).toBe(
      "t.done",
    );
    expect(predicateToLua({ kind: "falsy", field: "done" }, "t")).toBe(
      "not t.done",
    );
    expect(
      predicateToLua({ kind: "prefix", field: "name", prefix: "a" }, "t"),
    ).toBe('string.startsWith(t.name, "a")');
  });

  it("prints ranges", () => {
    expect(
      predicateToLua(
        {
          kind: "range",
          field: "n",
          min: { value: 1, inclusive: true },
          max: { value: 5 },
        },
        "t",
      ),
    ).toBe("t.n >= 1 and t.n < 5");
    expect(
      predicateToLua({ kind: "range", field: "n", min: { value: 1 } }, "t"),
    ).toBe("t.n > 1");
  });

  it("prints boolean combinators", () => {
    expect(predicateToLua({ kind: "or", preds: [EQ_A, EQ_B] }, "t")).toBe(
      "(t.a == 1 or t.b == 2)",
    );
    expect(predicateToLua({ kind: "and", preds: [EQ_A, EQ_B] }, "t")).toBe(
      "t.a == 1 and t.b == 2",
    );
    expect(predicateToLua({ kind: "not", pred: EQ_A }, "t")).toBe(
      "not (t.a == 1)",
    );
  });

  it("prints tag, root_tag and all", () => {
    expect(predicateToLua(TAG_TASK, "t")).toBe(
      '(t.tag == "task" or table.includes(t.tags, "task"))',
    );
    expect(predicateToLua(TAG_TASK, undefined)).toBe(
      '(tag == "task" or table.includes(tags, "task"))',
    );
    expect(predicateToLua({ kind: "root_tag", tag: "page" }, "t")).toBe(
      't.tag == "page"',
    );
    expect(predicateToLua({ kind: "all" }, "t")).toBe("true");
  });

  it("uses bare field names without a row variable", () => {
    expect(
      predicateToLua({ kind: "eq", field: "done", value: false }, undefined),
    ).toBe("done == false");
    expect(
      predicateToLua({ kind: "eq", field: "a.b", value: 1 }, undefined),
    ).toBe("a.b == 1");
  });
});

describe("orderByToLua", () => {
  it("prints keys with direction", () => {
    expect(
      orderByToLua([{ field: "due" }, { field: "n", desc: true }], "t"),
    ).toBe("t.due, t.n desc");
  });
});

describe("edge cases", () => {
  it("indexes through _ENV when there is no row variable", () => {
    expect(predicateToLua({ kind: "truthy", field: "my-key" }, undefined)).toBe(
      '_ENV["my-key"]',
    );
  });

  it("prints empty and/or as constants", () => {
    expect(predicateToLua({ kind: "and", preds: [] }, "t")).toBe("true");
    expect(predicateToLua({ kind: "or", preds: [] }, "t")).toBe("false");
  });

  it("spells out nulls placement only when it deviates from the default", () => {
    expect(
      orderByToLua([{ field: "x", desc: true, nulls_first: false }], "t"),
    ).toBe("t.x desc nulls last");
    expect(orderByToLua([{ field: "x", nulls_first: true }], "t")).toBe(
      "t.x nulls first",
    );
    expect(
      orderByToLua(
        [
          { field: "x", nulls_first: false },
          { field: "y", desc: true, nulls_first: true },
          { field: "z", nulls_first: null },
        ],
        "t",
      ),
    ).toBe("t.x, t.y desc, t.z");
  });
});

describe("withoutSourcePredicate", () => {
  it("removes the source's own predicate", () => {
    expect(
      withoutSourcePredicate(
        { kind: "and", preds: [TAG_TASK, EQ_A] },
        TAG_TASK,
      ),
    ).toEqual(EQ_A);
    expect(withoutSourcePredicate(TAG_TASK, TAG_TASK)).toBeUndefined();
  });

  it("removes every conjunct of a compound base", () => {
    const base: Predicate = {
      kind: "and",
      preds: [TAG_TASK, { kind: "root_tag", tag: "page" }],
    };
    expect(
      withoutSourcePredicate(
        {
          kind: "and",
          preds: [TAG_TASK, EQ_A, { kind: "root_tag", tag: "page" }, EQ_B],
        },
        base,
      ),
    ).toEqual({ kind: "and", preds: [EQ_A, EQ_B] });
  });

  it("returns the predicate unchanged when the base is absent", () => {
    expect(withoutSourcePredicate(EQ_A, TAG_TASK)).toEqual(EQ_A);
  });
});
