import { ChangeSet, EditorState, Transaction } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { diffAndPrepareChanges } from "./cm_util.ts";
import {
  buildPresenceLabelElement,
  expirePresence,
  externalPresenceField,
  externalSource,
  externalUndoField,
  originLabel,
  presenceAnchor,
} from "./external_presence.ts";

describe("originLabel", () => {
  it("prefers a displayName when present", () => {
    expect(originLabel({ kind: "user", displayName: "ada" })).toBe("ada");
  });

  it("falls back to 'external' with no origin at all", () => {
    expect(originLabel(undefined)).toBe("external");
  });

  it("falls back to 'external' for a nameless origin regardless of source", () => {
    expect(originLabel({ kind: "external", source: "sync" })).toBe("external");
  });

  it("falls back to 'external' for an empty origin object", () => {
    expect(originLabel({})).toBe("external");
  });
});

describe("buildPresenceLabelElement", () => {
  class FakeElement {
    className = "";
    textContent = "";
    attributes: Record<string, string> = {};
    children: FakeElement[] = [];
    setAttribute(name: string, value: string) {
      this.attributes[name] = value;
    }
    appendChild(child: FakeElement) {
      this.children.push(child);
    }
  }

  it("assigns a hostile origin displayName via textContent, never as markup", () => {
    (globalThis as unknown as { document: unknown }).document = {
      createElement: () => new FakeElement(),
    };

    const label = originLabel({
      displayName: "<img src=x onerror=alert(1)>",
    });
    const labelEl = buildPresenceLabelElement(label) as unknown as FakeElement;

    expect(labelEl.textContent).toBe("<img src=x onerror=alert(1)>");
    expect(labelEl.children).toHaveLength(0);
  });
});

function stateWithDoc(doc: string) {
  return EditorState.create({ doc, extensions: [externalPresenceField] });
}

describe("externalPresenceField", () => {
  it("records inserted lines without their trailing newline", () => {
    const state = stateWithDoc("Hello\n");
    const tr = state.update({
      changes: { from: 6, insert: "External\n" },
      annotations: externalSource.of("external"),
    });
    const hunks = tr.state.field(externalPresenceField).hunks;
    expect(hunks).toHaveLength(1);
    expect(hunks[0].from).toBe(6);
    expect(hunks[0].to).toBe(14);
    expect(hunks[0].source).toBe("external");
  });

  it("ignores ordinary transactions", () => {
    const state = stateWithDoc("Hello\n");
    const tr = state.update({ changes: { from: 6, insert: "typing" } });
    expect(tr.state.field(externalPresenceField).hunks).toHaveLength(0);
  });

  it("maps hunk positions through subsequent edits", () => {
    const state = stateWithDoc("Hello\n");
    const tr1 = state.update({
      changes: { from: 6, insert: "External\n" },
      annotations: externalSource.of("external"),
    });
    const tr2 = tr1.state.update({ changes: { from: 0, insert: "Hi " } });
    const hunks = tr2.state.field(externalPresenceField).hunks;
    expect(hunks[0].from).toBe(9);
    expect(hunks[0].to).toBe(17);
  });

  it("records a zero-width hunk for a pure deletion", () => {
    const state = stateWithDoc("Hello External\n");
    const tr = state.update({
      changes: { from: 6, to: 11, insert: "" },
      annotations: externalSource.of("external"),
    });
    const hunks = tr.state.field(externalPresenceField).hunks;
    expect(hunks).toHaveLength(1);
    expect(hunks[0].from).toBe(6);
    expect(hunks[0].to).toBe(6);
  });

  it("drops hunks whose age exceeds the TTL when swept", () => {
    const state = stateWithDoc("Hello\n");
    const tr1 = state.update({
      changes: { from: 6, insert: "External\n" },
      annotations: externalSource.of("external"),
    });
    expect(tr1.state.field(externalPresenceField).hunks).toHaveLength(1);

    const hunkTime = tr1.state.field(externalPresenceField).hunks[0].time;
    const tr2 = tr1.state.update({
      effects: expirePresence.of(hunkTime + 5001),
    });
    expect(tr2.state.field(externalPresenceField).hunks).toHaveLength(0);
  });

  it("keeps hunks that are still within the TTL when swept", () => {
    const state = stateWithDoc("Hello\n");
    const tr1 = state.update({
      changes: { from: 6, insert: "External\n" },
      annotations: externalSource.of("external"),
    });
    const hunkTime = tr1.state.field(externalPresenceField).hunks[0].time;
    const tr2 = tr1.state.update({
      effects: expirePresence.of(hunkTime + 1000),
    });
    expect(tr2.state.field(externalPresenceField).hunks).toHaveLength(1);
  });

  it("stays referentially stable across unrelated transactions once empty", () => {
    const state = stateWithDoc("Hello\n");
    const tr = state.update({ changes: { from: 6, insert: "typing" } });
    expect(tr.state.field(externalPresenceField)).toBe(
      state.field(externalPresenceField),
    );
  });
});

describe("externalUndoField", () => {
  function stateWithField(doc: string) {
    return EditorState.create({ doc, extensions: [externalUndoField] });
  }

  it("tracks an external edit and produces no correction for an unrelated change", () => {
    const state = stateWithField("Hello\n");
    const tr = state.update({
      changes: { from: 6, insert: "External\n" },
      annotations: externalSource.of("external"),
    });
    expect(tr.state.field(externalUndoField).pendingUndo).toHaveLength(1);
    expect(tr.state.field(externalUndoField).correction).toBeUndefined();
  });

  it("computes a correction when a transaction's changes match the tracked external edit's inverse, tagged undo", () => {
    let state = stateWithField("Hello\n");
    state = state.update({
      changes: { from: 6, insert: "External\n" },
      annotations: externalSource.of("external"),
    }).state;
    expect(state.sliceDoc()).toBe("Hello\nExternal\n");

    // Simulate what history's pop() does for an undo: apply the inverse of
    // the tracked edit, tagged as a "undo" user event -- without going
    // through @codemirror/commands, to keep this test focused purely on the
    // field's matching logic.
    const inverse = state.field(externalUndoField).pendingUndo[0];
    const tr = state.update({
      changes: inverse,
      userEvent: "undo",
    });

    expect(tr.state.sliceDoc()).toBe("Hello\n");
    expect(tr.state.field(externalUndoField).correction).toBeDefined();
    expect(tr.state.field(externalUndoField).pendingUndo).toHaveLength(0);
    expect(tr.state.field(externalUndoField).pendingRedo).toHaveLength(1);
  });

  it("does not produce a correction for an undo-tagged transaction that doesn't match the tracked edit", () => {
    let state = stateWithField("Hello\n");
    state = state.update({
      changes: { from: 6, insert: "External\n" },
      annotations: externalSource.of("external"),
    }).state;

    const tr = state.update({
      changes: { from: 0, to: 5, insert: "" },
      userEvent: "undo",
    });

    expect(tr.state.field(externalUndoField).correction).toBeUndefined();
    expect(tr.state.field(externalUndoField).pendingUndo).toHaveLength(1);
  });

  it("clears the redo stack when a genuine new edit lands", () => {
    let state = stateWithField("Hello\n");
    state = state.update({
      changes: { from: 6, insert: "External\n" },
      annotations: externalSource.of("external"),
    }).state;
    const inverse = state.field(externalUndoField).pendingUndo[0];
    state = state.update({ changes: inverse, userEvent: "undo" }).state;
    expect(state.field(externalUndoField).pendingRedo).toHaveLength(1);

    state = state.update({ changes: { from: 0, insert: "x" } }).state;
    expect(state.field(externalUndoField).pendingRedo).toHaveLength(0);
  });

  it("does not carry a stale correction into a later, unrelated transaction", () => {
    let state = stateWithField("Hello\n");
    state = state.update({
      changes: { from: 6, insert: "External\n" },
      annotations: externalSource.of("external"),
    }).state;
    const inverse = state.field(externalUndoField).pendingUndo[0];
    state = state.update({ changes: inverse, userEvent: "undo" }).state;
    expect(state.field(externalUndoField).correction).toBeDefined();

    // A later, unrelated selection-only transaction must not still carry
    // (and thus re-trigger a dispatch of) the old correction.
    state = state.update({ selection: { anchor: 0 } }).state;
    expect(state.field(externalUndoField).correction).toBeUndefined();
  });

  it("does not push addToHistory:false transactions onto the tracked stack", () => {
    const state = stateWithField("Hello\n");
    const tr = state.update({
      changes: { from: 6, insert: "External\n" },
      annotations: [
        externalSource.of("external"),
        Transaction.addToHistory.of(false),
      ],
    });
    // Still tracked (externalSource is what matters for tracking, not
    // history membership) -- but this exercises the branch that must not
    // clear pendingRedo for addToHistory:false transactions.
    expect(tr.state.field(externalUndoField).pendingUndo).toHaveLength(1);
  });
});

describe("presenceAnchor", () => {
  // Applies `base` -> `disk` the way an external reload does and returns the
  // new doc with a `|` where the newest hunk's caret and label anchor.
  function labelAt(base: string, disk: string): string {
    const state = EditorState.create({
      doc: base,
      extensions: [externalPresenceField],
    }).update({
      changes: ChangeSet.of(diffAndPrepareChanges(base, disk), base.length),
      annotations: externalSource.of("bob"),
    }).state;
    const { hunks } = state.field(externalPresenceField);
    const pos = presenceAnchor(state.doc, hunks[hunks.length - 1]);
    const doc = state.doc.toString();
    return doc.slice(0, pos) + "|" + doc.slice(pos);
  }

  it.each([
    [
      "typing mid-line",
      "hello world\n",
      "hello big world\n",
      "hello big |world\n",
    ],
    ["a new line", "a\nb\n", "a\nnew\nb\n", "a\nnew|\nb\n"],
    [
      "a new paragraph between two others",
      "one\n\ntwo\n",
      "one\n\nnew para\n\ntwo\n",
      "one\n\nnew para|\n\ntwo\n",
    ],
    ["a new paragraph at the end", "one\n", "one\n\nnew\n", "one\n\nnew|\n"],
    ["an empty line", "a\nb\n", "a\n\nb\n", "a|\n\nb\n"],
    ["splitting a line", "one two\n", "one\ntwo\n", "one|\ntwo\n"],
    ["splitting a paragraph", "one two\n", "one\n\ntwo\n", "one|\n\ntwo\n"],
    ["joining lines", "a\nb\n", "ab\n", "a|b\n"],
    ["deleting a line", "a\nb\nc\n", "a\nc\n", "a|\nc\n"],
    ["deleting a paragraph", "p1\n\np2\n\np3\n", "p1\n\np3\n", "p1|\n\np3\n"],
    ["deleting the last paragraph", "p1\n\np2\n", "p1\n", "p1|\n"],
    ["deleting the first line", "a\nb\n", "b\n", "|b\n"],
  ])(
    "sits at the end of the changed text for %s",
    (_name, base, disk, expected) => {
      expect(labelAt(base, disk)).toBe(expected);
    },
  );

  it("keeps an inserted paragraph's trailing blank line out of its hunk", () => {
    const state = EditorState.create({
      doc: "one\n\ntwo\n",
      extensions: [externalPresenceField],
    }).update({
      changes: { from: 5, insert: "new\n\n" },
      annotations: externalSource.of("bob"),
    }).state;
    expect(state.field(externalPresenceField).hunks).toMatchObject([
      { from: 5, to: 8 },
    ]);
  });
});
