import { Button } from "@silverbulletmd/silverbullet/ui";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { SegmentedControl } from "../../../plug-api/ui/segmented_control.tsx";
import type { Client } from "../../client.ts";
import { LuaRuntimeError } from "../../space_lua/runtime.ts";
import { errorFrames, LuaErrorDetails } from "../shared/lua_error.tsx";
import { RenderedValue } from "../shared/rendered_value.tsx";
import { errorMessage } from "../shared/value_preview.ts";
import { ValueTree } from "../shared/value_tree.tsx";
import type { QueryBuilder } from "./query_builder.ts";
import { isGrouped } from "./query_edits.ts";
import { sourceLabel } from "./query_from.ts";
import { QueryPlanView } from "./query_plan_view.tsx";
import {
  fullCounts,
  type PreviewCounts,
  previewDelay,
  previewPlan,
  previewSlice,
  readFirst,
  resultsHeading,
} from "./query_preview.ts";
import { evalQueryText } from "./query_source.ts";
import { generateQuery } from "./query_text.ts";

const PLAN_VIEW = 2;

type Result =
  | { kind: "pending" }
  | ({ kind: "value"; value: unknown } & PreviewCounts)
  | { kind: "error"; error: unknown };

/** The objects the builder's query finds, the way a page would render them. */
export function QueryPreview({
  client,
  builder,
}: {
  client: Client;
  builder: QueryBuilder;
}) {
  const [view, setView] = useState(0);
  const [result, setResult] = useState<Result>({ kind: "pending" });
  const m = builder.model;
  const limit = m?.limit ?? null;
  const grouped = !!m && isGrouped(m);
  const plan = m ? previewPlan(m, builder.attributes) : null;
  const first = plan?.first ?? null;
  const read = plan?.read ?? "all";
  const countText = plan?.count ?? null;
  const sliced = plan?.sliced ?? true;
  const planShown = view === PLAN_VIEW;

  const lastRun = useRef(0);
  const shownValue = result.kind === "value" ? result.value : undefined;
  // A fresh slice would render the table again on every re-render of the tab,
  // the count arriving included
  const slice = useMemo(
    () =>
      shownValue === undefined
        ? null
        : sliced
          ? previewSlice(shownValue)
          : { value: shownValue, shown: undefined },
    [shownValue, sliced],
  );

  useEffect(() => {
    // While Plan shows, the results query doesn't run
    if (!first || planShown) return;
    let canceled = false;
    const timer = setTimeout(
      async () => {
        lastRun.current = Date.now();
        try {
          const shown = readFirst(
            read,
            await evalQueryText(client, first),
            limit,
          );
          if (canceled) return;
          setResult({ kind: "value", ...shown });
          if (shown.matched !== null || !countText) return;
          const all = await evalQueryText(client, countText);
          if (!canceled) {
            setResult({
              kind: "value",
              value: shown.value,
              ...fullCounts(all, limit),
            });
          }
        } catch (error) {
          if (!canceled) setResult({ kind: "error", error });
        }
      },
      previewDelay(Date.now(), lastRun.current),
    );
    return () => {
      canceled = true;
      clearTimeout(timer);
    };
    // A new version of the space's data runs the same query again
  }, [client, first, read, countText, limit, builder.dataVersion, planShown]);

  if (!m) return <div className="sb-wbq-preview" />;
  let header = "";
  let body = null;
  if (planShown) {
    body = (
      <QueryPlanView
        client={client}
        text={generateQuery(m, builder.attributes, { wrap: false })}
      />
    );
  } else if (result.kind === "error") {
    body =
      result.error instanceof LuaRuntimeError ? (
        <LuaErrorDetails
          err={result.error}
          frames={errorFrames(result.error, () => undefined)}
          onOpen={() => {}}
        />
      ) : (
        <div className="sb-wb-message">{errorMessage(result.error)}</div>
      );
  } else if (result.kind === "value" && slice) {
    const { count } = result;
    header = resultsHeading(result, grouped, slice.shown);
    if (count === 0) {
      body = (
        <div className="sb-wbq-note">
          {client.fullIndexCompleted
            ? `No ${sourceLabel(m.source)} objects match.`
            : "The index is still being built."}
        </div>
      );
    } else {
      body =
        view === 0 ? (
          <RenderedValue client={client} value={slice.value} />
        ) : (
          <ValueTree client={client} value={slice.value} />
        );
    }
  }

  return (
    <section className="sb-wbq-preview" aria-label="Results">
      <div className="sb-wbq-preview-head">
        <span className="sb-wbq-heading">{header}</span>
        <span className="sb-wbq-spacer" />
        {builder.editing ? null : (
          <Button onClick={() => builder.setEditing(true)}>Edit query</Button>
        )}
        <SegmentedControl
          items={[{ label: "Rendered" }, { label: "Lua" }, { label: "Plan" }]}
          activeIndex={view}
          onPick={setView}
          ariaLabel="Show the results as"
        />
      </div>
      <div className="sb-wbq-preview-body">{body}</div>
    </section>
  );
}
