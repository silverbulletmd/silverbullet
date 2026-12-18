//! Helpers shared by the integration tests.
#![allow(dead_code)]

use serde_json::{json, Value};
use silverbullet_index::{
    DocLocator, IndexEngine, IndexEntry, Predicate, QueryPlan, QueryResponse, SingleQuery,
};

pub fn entry(obj: Value, tags: &[&str]) -> IndexEntry {
    IndexEntry {
        object: obj,
        indexed_tags: tags.iter().map(|s| (*s).to_string()).collect(),
    }
}

pub fn single_query(pred: Predicate) -> QueryPlan {
    QueryPlan::Single(SingleQuery {
        pred,
        ..Default::default()
    })
}

/// Number of docs the page posting holds for `page`.
pub fn page_doc_count(engine: &IndexEngine, page: &str) -> u32 {
    engine
        .pool()
        .lookup(page)
        .and_then(|sym| engine.field_index("page")?.get_str_posting(sym))
        .map_or(0, |p| p.len())
}

/// Builds an engine from `[[page, [[object, [indexed tags]], ...]], ...]`,
/// replacing the pages in the order given.
pub fn engine_of(pages: Value) -> IndexEngine {
    let mut engine = IndexEngine::new();
    for page in pages.as_array().unwrap() {
        let name = page[0].as_str().unwrap();
        let entries: Vec<IndexEntry> = page[1]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| {
                let tags: Vec<&str> = e[1]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|t| t.as_str().unwrap())
                    .collect();
                entry(e[0].clone(), &tags)
            })
            .collect();
        engine.replace_page(name, &entries);
    }
    engine
}

fn refs(docs: &[DocLocator], sort: bool) -> Value {
    let mut refs: Vec<&str> = docs.iter().map(|d| d.r#ref.as_str()).collect();
    if sort {
        refs.sort();
    }
    json!(refs)
}

fn tuples(rows: &[Vec<DocLocator>], sort: bool) -> Value {
    let mut rows: Vec<Vec<&str>> = rows
        .iter()
        .map(|t| t.iter().map(|d| d.r#ref.as_str()).collect())
        .collect();
    if sort {
        rows.sort();
    }
    json!(rows)
}

/// Runs the plan (in its wire JSON) and describes the response as JSON:
/// `kind`, plus `docs`/`tuples`/`rows`/`groups`/`count` and `overflow`. Doc
/// refs come back sorted unless the plan has an `order_by`.
pub fn run(engine: &IndexEngine, plan: Value) -> Value {
    let sort = plan
        .get("order_by")
        .and_then(Value::as_array)
        .is_none_or(|o| o.is_empty());
    let plan: QueryPlan = serde_json::from_value(plan).unwrap();
    match engine.execute_query(&plan) {
        QueryResponse::Locators {
            docs,
            overflow_candidates,
            ..
        } => json!({
            "kind": "locators",
            "docs": refs(&docs, sort),
            "overflow": refs(&overflow_candidates, true),
        }),
        QueryResponse::JoinPairs {
            tuples: t,
            overflow_candidates,
            ..
        } => json!({
            "kind": "join_pairs",
            "tuples": tuples(&t, sort),
            "overflow": tuples(&overflow_candidates, true),
        }),
        QueryResponse::Projected {
            rows,
            overflow_candidates,
            ..
        } => json!({
            "kind": "projected",
            "rows": rows,
            "overflow": refs(&overflow_candidates, true),
        }),
        QueryResponse::Count {
            count,
            overflow_candidates,
        } => json!({
            "kind": "count",
            "count": count,
            "overflow": refs(&overflow_candidates, true),
        }),
        QueryResponse::Groups { groups } => json!({ "kind": "groups", "groups": groups }),
        QueryResponse::ErrorBailout { .. } => json!({ "kind": "error_bailout" }),
        QueryResponse::OverflowBailout { .. } => json!({ "kind": "overflow_bailout" }),
    }
}

/// Checks each row `(name, plan, expected)` against `engine`. A row passes
/// when every key of `expected` equals that key of the response, so a row
/// states only what it pins down.
pub fn check_rows(engine: &IndexEngine, rows: &[(&str, Value, Value)]) {
    for (name, plan, expected) in rows {
        let got = run(engine, plan.clone());
        for (key, want) in expected.as_object().unwrap() {
            assert_eq!(&got[key], want, "{name}: `{key}` of {got}");
        }
    }
}
