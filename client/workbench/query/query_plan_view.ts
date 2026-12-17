/**
 * The Plan view's rows: which clauses of the query the index engine runs,
 * which stay in Space Lua and why.
 */
import type {
  PlanClause,
  PlanNote,
} from "../../data/index_engine/plan_notes.ts";
import type { QueryExplanation } from "../../data/index_engine/query_explain.ts";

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
  warnings: string[];
} {
  const warnings = [
    ...new Set(e.notes.filter(isWarning).map((n) => n.message)),
  ];
  const reasons = e.notes.filter((n) => !isWarning(n));
  // `distinct` goes with `select`
  const notesFor = (clause: PlanClause) =>
    reasons.filter(
      (n) =>
        n.clause === clause || (clause === "select" && n.clause === "distinct"),
    );

  const engine: PlanRow[] = [];
  const lua: PlanRow[] = [];
  for (const { key, label } of CLAUSES) {
    const inEngine = e.engine_part[key];
    if (inEngine !== undefined) {
      engine.push({ clause: label, text: String(inEngine) });
    }
    const notes = notesFor(key);
    const text = luaText(e, key, notes);
    if (text === undefined) continue;
    const why = [...new Set(notes.map((n) => n.message))].join("\n");
    lua.push({ clause: label, text, ...(why ? { why } : {}) });
  }
  return { engine, lua, allInEngine: lua.length === 0, warnings };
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
