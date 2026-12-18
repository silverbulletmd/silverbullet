import { useEffect, useState } from "preact/hooks";
import type { Client } from "../../client.ts";
import type { QueryExplanation } from "../../data/index_engine/query_explain.ts";
import { explainQueryText } from "../../data/index_engine/query_explain.ts";
import { ValueTree } from "../shared/value_tree.tsx";
import { QueryError } from "./query_error.tsx";
import { latestRuns, type PlanRow, planSections } from "./query_plan_view.ts";

type Explained =
  | { kind: "pending" }
  | { kind: "value"; value: QueryExplanation }
  | { kind: "error"; error: unknown };

function PlanRows({ rows }: { rows: PlanRow[] }) {
  return (
    <div className="sb-wbq-plan-rows">
      {rows.map((r) => (
        <div key={r.clause} className="sb-wbq-plan-row">
          <span className="sb-wbq-plan-clause">{r.clause}</span>
          <span className="sb-wbq-plan-text">{r.text}</span>
          {r.why ? <span className="sb-wbq-plan-why">↳ {r.why}</span> : null}
        </div>
      ))}
    </div>
  );
}

/** Which parts of the query `text` the index engine runs, and which stay in Space Lua */
export function QueryPlanView({
  client,
  text,
}: {
  client: Client;
  text: string;
}) {
  const [explained, setExplained] = useState<Explained>({ kind: "pending" });
  const [runs] = useState(latestRuns);

  useEffect(
    () => runs.schedule(() => explainQueryText(client, text), setExplained),
    [client, text, runs],
  );

  if (explained.kind === "pending") return null;
  if (explained.kind === "error") return <QueryError error={explained.error} />;
  const e = explained.value;
  const { engine, lua, known, engineNote, luaNote, warnings } = planSections(e);
  return (
    <div className="sb-wbq-plan">
      {warnings.map((w) => (
        <div key={w} className="sb-wbq-plan-warning" role="note">
          {w}
        </div>
      ))}
      {known ? (
        <>
          <section aria-label="Index engine">
            <h3 className="sb-wbq-plan-heading">Index engine</h3>
            {engine.length ? (
              <PlanRows rows={engine} />
            ) : (
              <div className="sb-wbq-note">{engineNote}</div>
            )}
          </section>
          <section aria-label="Space Lua">
            <h3 className="sb-wbq-plan-heading">Space Lua</h3>
            {lua.length ? (
              <PlanRows rows={lua} />
            ) : (
              <div className="sb-wbq-note">{luaNote}</div>
            )}
          </section>
        </>
      ) : null}
      {e.plan ? (
        <details className="sb-wbq-more">
          <summary>Show raw plan</summary>
          <ValueTree client={client} value={e.plan} />
        </details>
      ) : null}
    </div>
  );
}
