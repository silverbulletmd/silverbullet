import { useEffect, useRef, useState } from "preact/hooks";
import type { Client } from "../../client.ts";
import type { QueryExplanation } from "../../data/index_engine/query_explain.ts";
import { LuaRuntimeError } from "../../space_lua/runtime.ts";
import { errorFrames, LuaErrorDetails } from "../shared/lua_error.tsx";
import { errorMessage } from "../shared/value_preview.ts";
import { ValueTree } from "../shared/value_tree.tsx";
import { previewDelay } from "./query_preview.ts";
import { type PlanRow, planSections } from "./query_plan_view.ts";
import { explainQueryText } from "./query_source.ts";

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
  const lastRun = useRef(0);

  useEffect(() => {
    let canceled = false;
    const timer = setTimeout(
      async () => {
        lastRun.current = Date.now();
        try {
          const value = await explainQueryText(client, text);
          if (!canceled) setExplained({ kind: "value", value });
        } catch (error) {
          if (!canceled) setExplained({ kind: "error", error });
        }
      },
      previewDelay(Date.now(), lastRun.current),
    );
    return () => {
      canceled = true;
      clearTimeout(timer);
    };
  }, [client, text]);

  if (explained.kind === "pending") return null;
  if (explained.kind === "error") {
    // As the preview shows its errors
    const { error } = explained;
    return error instanceof LuaRuntimeError ? (
      <LuaErrorDetails
        err={error}
        frames={errorFrames(error, () => undefined)}
        onOpen={() => {}}
      />
    ) : (
      <div className="sb-wb-message">{errorMessage(error)}</div>
    );
  }
  const e = explained.value;
  const { engine, lua, allInEngine, warnings } = planSections(e);
  return (
    <div className="sb-wbq-plan">
      {warnings.map((w) => (
        <div key={w} className="sb-wbq-plan-warning" role="note">
          {w}
        </div>
      ))}
      <section aria-label="Index engine">
        <h3 className="sb-wbq-plan-heading">Index engine</h3>
        {engine.length ? (
          <PlanRows rows={engine} />
        ) : (
          <div className="sb-wbq-note">None of the clauses run here.</div>
        )}
      </section>
      <section aria-label="Space Lua">
        <h3 className="sb-wbq-plan-heading">Space Lua</h3>
        {allInEngine ? (
          <div className="sb-wbq-note">
            Everything runs in the index engine.
          </div>
        ) : (
          <PlanRows rows={lua} />
        )}
      </section>
      {e.plan ? (
        <details className="sb-wbq-more">
          <summary>Show raw plan</summary>
          <ValueTree client={client} value={e.plan} />
        </details>
      ) : null}
    </div>
  );
}
