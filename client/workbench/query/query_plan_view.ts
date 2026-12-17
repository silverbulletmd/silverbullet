/**
 * The Plan view's rows: which clauses of the query the index engine runs,
 * which stay in Space Lua and why.
 */
import type {
  PlanClause,
  PlanNote,
} from "../../data/index_engine/plan_notes.ts";
import type { QueryExplanation } from "../../data/index_engine/query_explain.ts";
import { previewDelay } from "./query_preview.ts";

export type PlanRow = { clause: string; text: string; why?: string };

type Part = keyof QueryExplanation["engine_part"];

/** The clauses as a query orders them, with their labels as written */
const CLAUSES: { key: Part & PlanClause; label: string }[] = [
  { key: "join", label: "join" },
  { key: "where", label: "where" },
  { key: "group_by", label: "group by" },
  { key: "having", label: "having" },
  { key: "order_by", label: "order by" },
  { key: "select", label: "select" },
  { key: "limit", label: "limit" },
  { key: "offset", label: "offset" },
];

/** About the whole query rather than one clause of it */
function isWarning(n: PlanNote): boolean {
  return (
    n.clause === "from" || n.reason === "kv_engine" || n.reason === "kv_join"
  );
}

export function planSections(e: QueryExplanation): {
  engine: PlanRow[];
  lua: PlanRow[];
  allInEngine: boolean;
  /** False when the explainer can't tell where the query runs */
  known: boolean;
  /** Shown in place of the engine rows when there are none */
  engineNote: string;
  /** Shown in place of the Space Lua rows when there are none */
  luaNote: string;
  warnings: string[];
} {
  const reasons = e.notes.filter((n) => !isWarning(n));
  // `distinct` goes with `select`
  const notesFor = (clause: PlanClause) =>
    reasons.filter(
      (n) =>
        n.clause === clause || (clause === "select" && n.clause === "distinct"),
    );

  const engine: PlanRow[] = [];
  const lua: PlanRow[] = [];
  const shown = new Set<PlanNote>();
  for (const { key, label } of CLAUSES) {
    const inEngine = e.engine_part[key];
    if (inEngine !== undefined) {
      engine.push({ clause: label, text: String(inEngine) });
    }
    const notes = notesFor(key);
    const text = luaText(e, key, notes);
    if (text === undefined) continue;
    for (const n of notes) shown.add(n);
    const why = [...new Set(notes.map((n) => n.message))].join("\n");
    lua.push({ clause: label, text, ...(why ? { why } : {}) });
  }
  // A reason for a clause with nothing in Lua still says something about the
  // query; `distinct` without a Lua `select` runs in the engine with it
  const warnings = [
    ...new Set(
      e.notes
        .filter(
          (n) => isWarning(n) || (!shown.has(n) && n.clause !== "distinct"),
        )
        .map((n) => n.message),
    ),
  ];
  const known = e.kind !== "unknown";
  const allInEngine = known && e.kind !== "lua" && lua.length === 0;
  return {
    engine,
    lua,
    allInEngine,
    known,
    engineNote:
      e.kind === "lua"
        ? "None of the clauses run here."
        : "Only the tag scan runs here.",
    luaNote: allInEngine
      ? "Everything runs in the index engine."
      : "The whole query runs here.",
    warnings,
  };
}

type Delivered<T> =
  | { kind: "value"; value: T }
  | { kind: "error"; error: unknown };

/**
 * Runs scheduled one after another with the preview's delay; only the latest
 * scheduled run delivers, so a slow, superseded one never replaces it.
 */
export function latestRuns() {
  let lastRun = 0;
  let latest = 0;
  return {
    /** Returns a cancel function */
    schedule<T>(
      run: () => Promise<T>,
      deliver: (r: Delivered<T>) => void,
    ): () => void {
      const id = ++latest;
      let canceled = false;
      const current = () => !canceled && id === latest;
      const timer = setTimeout(
        async () => {
          lastRun = Date.now();
          try {
            const value = await run();
            if (current()) deliver({ kind: "value", value });
          } catch (error) {
            if (current()) deliver({ kind: "error", error });
          }
        },
        previewDelay(Date.now(), lastRun),
      );
      return () => {
        canceled = true;
        clearTimeout(timer);
      };
    },
  };
}

/** What a clause runs in Lua, if any of it does */
function luaText(
  e: QueryExplanation,
  key: Part & PlanClause,
  notes: PlanNote[],
): string | undefined {
  if (key === "join") {
    // Only noted when the join stays in Lua; it has no Lua part of its own
    if (!notes.length) return undefined;
    return e.sources
      .map((s) => (s.name !== undefined ? `${s.name} = ${s.source}` : s.source))
      .join(", ");
  }
  const value = e.lua_part[key];
  if (value !== undefined) return String(value);
  // A limit or offset left out of both parts
  return notes.find((n) => n.reason === "limit_not_evaluated")?.expr;
}
