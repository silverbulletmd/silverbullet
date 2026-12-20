use serde_json::{json, Value};
use silverbullet_index::{
    AggregateOp, AggregateSelect, CompareOp, HavingPredicate, IndexEngine, JoinEdge, JoinMode,
    JoinQuery, JoinSource, OrderBySpec, Output, Predicate, ProjectField, QueryPlan, QueryResponse,
    RangeBound, SingleQuery,
};
use std::collections::HashSet;

mod common;
use common::*;

fn locator_refs(res: QueryResponse) -> Vec<String> {
    match res {
        QueryResponse::Locators { docs, .. } => docs.into_iter().map(|d| d.r#ref).collect(),
        other => panic!("expected Locators, got {other:?}"),
    }
}

#[test]
fn test_predicates_and_falsy_semantics() {
    let engine = engine_of(json!([
        ["Projects/Alpha", [
            [{
                "tag": "page", "ref": "Projects/Alpha", "page": "Projects/Alpha",
                "name": "Projects/Alpha", "tags": ["page", "active"], "status": "open",
                "priority": 1, "archived": false, "ilinks": ["People/Alice", "Notes/Spec"],
                "due": "2026-05-01", "lastModified": 1000,
            }, ["page", "active"]],
            [{
                "tag": "task", "ref": "Projects/Alpha@10", "page": "Projects/Alpha",
                "done": false, "priority": 2, "status": ["open"], "ilinks": ["People/Bob"],
                "due": "2026-03-15", "lastModified": 2000,
            }, ["task"]],
        ]],
        ["Library/Core", [
            [{
                "tag": "page", "ref": "Library/Core", "page": "Library/Core",
                "name": "Library/Core", "tags": ["page"], "status": "closed", "priority": 3,
                "archived": true, "ilinks": [], "due": "2026-01-10", "lastModified": 3000,
            }, ["page"]],
        ]],
    ]));
    let (core, alpha, task) = ("Library/Core", "Projects/Alpha", "Projects/Alpha@10");
    let q = |pred: Value| json!({ "kind": "single", "pred": pred });
    let range = |field: &str, min: Value, max: Value| {
        q(json!({ "kind": "range", "field": field, "min": min, "max": max }))
    };
    let rows = [
        (
            "tag page",
            q(json!({"kind": "tag", "tag": "page"})),
            json!({"docs": [core, alpha]}),
        ),
        (
            "tag active",
            q(json!({"kind": "tag", "tag": "active"})),
            json!({"docs": [alpha]}),
        ),
        (
            "root_tag active",
            q(json!({"kind": "root_tag", "tag": "active"})),
            json!({"docs": []}),
        ),
        // Eq on a scalar does not match an array holding the same string.
        (
            "eq scalar status",
            q(json!({"kind": "eq", "field": "status", "value": "open"})),
            json!({"docs": [alpha]}),
        ),
        // Includes matches the array but not the scalar string.
        (
            "includes array status",
            q(json!({"kind": "includes", "field": "status", "value": "open"})),
            json!({"docs": [task]}),
        ),
        (
            "includes ilinks",
            q(json!({"kind": "includes", "field": "ilinks", "value": "People/Alice"})),
            json!({"docs": [alpha]}),
        ),
        // Ne includes a missing field: the task has no `archived`.
        (
            "ne includes missing",
            q(json!({"kind": "ne", "field": "archived", "value": false})),
            json!({"docs": [core, task]}),
        ),
        (
            "truthy",
            q(json!({"kind": "truthy", "field": "archived"})),
            json!({"docs": [core]}),
        ),
        // Falsy matches both `false` and a missing field.
        (
            "falsy false and missing",
            q(json!({"kind": "falsy", "field": "archived"})),
            json!({"docs": [alpha, task]}),
        ),
        (
            "prefix on built-in name",
            q(json!({"kind": "prefix", "field": "name", "prefix": "Library/"})),
            json!({"docs": [core]}),
        ),
        (
            "not prefix",
            q(json!({"kind": "and", "preds": [
                {"kind": "root_tag", "tag": "page"},
                {"kind": "not", "pred": {"kind": "prefix", "field": "name", "prefix": "Library/"}},
            ]})),
            json!({"docs": [alpha]}),
        ),
        (
            "string range",
            range(
                "due",
                json!({"value": "2026-02-01", "inclusive": true}),
                json!({"value": "2026-04-01", "inclusive": false}),
            ),
            json!({"docs": [task]}),
        ),
        (
            "numeric range",
            range(
                "priority",
                json!({"value": 1, "inclusive": false}),
                json!({"value": 3, "inclusive": true}),
            ),
            json!({"docs": [core, task]}),
        ),
        // `lastModified` is monotonic forward-only.
        (
            "monotonic eq",
            q(json!({"kind": "eq", "field": "lastModified", "value": 2000})),
            json!({"docs": [task]}),
        ),
        (
            "monotonic range",
            range(
                "lastModified",
                json!({"value": 1500, "inclusive": true}),
                json!({"value": 2500, "inclusive": true}),
            ),
            json!({"docs": [task]}),
        ),
        (
            "or ref eq and prefix",
            q(json!({"kind": "or", "preds": [
                {"kind": "eq", "field": "ref", "value": task},
                {"kind": "prefix", "field": "ref", "prefix": "Library/"},
            ]})),
            json!({"docs": [core, task]}),
        ),
    ];
    check_rows(&engine, &rows);
}

#[test]
fn test_strict_error_bailout_nil_and_type_mismatch() {
    let mut engine = IndexEngine::new();
    engine.replace_page(
        "Tasks",
        &[
            entry(
                json!({ "tag": "task", "ref": "Tasks@1", "page": "Tasks", "done": false, "due": "2026-06-01" }),
                &["task"],
            ),
            entry(
                json!({ "tag": "task", "ref": "Tasks@2", "page": "Tasks", "done": false }),
                &["task"],
            ),
        ],
    );

    // Unguarded Range over tasks where Tasks@2 has missing `due` -> ErrorBailout
    let mut plan = SingleQuery {
        pred: Predicate::And {
            preds: vec![
                Predicate::Tag { tag: "task".into() },
                Predicate::Range {
                    field: "due".into(),
                    min: None,
                    max: Some(RangeBound {
                        value: json!("2026-12-31"),
                        inclusive: false,
                    }),
                },
            ],
        },
        strict_errors: true,
        ..Default::default()
    };
    match engine.execute_query(&QueryPlan::Single(plan.clone())) {
        QueryResponse::ErrorBailout { offending, .. } => {
            assert_eq!(offending.r#ref, "Tasks@2");
        }
        other => panic!("expected ErrorBailout for nil due, got {other:?}"),
    }

    // Guarded with Truthy("due") -> succeeds cleanly without bailout
    plan.pred = Predicate::And {
        preds: vec![
            Predicate::Tag { tag: "task".into() },
            Predicate::Truthy {
                field: "due".into(),
            },
            Predicate::Range {
                field: "due".into(),
                min: None,
                max: Some(RangeBound {
                    value: json!("2026-12-31"),
                    inclusive: false,
                }),
            },
        ],
    };
    assert_eq!(
        locator_refs(engine.execute_query(&QueryPlan::Single(plan.clone()))),
        vec!["Tasks@1"]
    );

    // Guarded with Or([Eq(due, null), Range(due, ...)]) -> short-circuits cleanly
    plan.pred = Predicate::And {
        preds: vec![
            Predicate::Tag { tag: "task".into() },
            Predicate::Or {
                preds: vec![
                    Predicate::Eq {
                        field: "due".into(),
                        value: Value::Null,
                    },
                    Predicate::Range {
                        field: "due".into(),
                        min: None,
                        max: Some(RangeBound {
                            value: json!("2026-12-31"),
                            inclusive: false,
                        }),
                    },
                ],
            },
        ],
    };
    let or_refs: HashSet<_> = locator_refs(engine.execute_query(&QueryPlan::Single(plan.clone())))
        .into_iter()
        .collect();
    assert_eq!(or_refs, HashSet::from(["Tasks@1".into(), "Tasks@2".into()]));

    // Numeric `due` on a doc triggers ErrorBailout even when guarded by Truthy("due")
    engine.upsert_page_objects(
        "Tasks",
        &[entry(
            json!({ "tag": "task", "ref": "Tasks@3", "page": "Tasks", "done": false, "due": 20261201 }),
            &["task"],
        )],
    );
    plan.pred = Predicate::And {
        preds: vec![
            Predicate::Tag { tag: "task".into() },
            Predicate::Truthy {
                field: "due".into(),
            },
            Predicate::Range {
                field: "due".into(),
                min: None,
                max: Some(RangeBound {
                    value: json!("2026-12-31"),
                    inclusive: false,
                }),
            },
        ],
    };
    match engine.execute_query(&QueryPlan::Single(plan.clone())) {
        QueryResponse::ErrorBailout { offending, .. } => {
            assert_eq!(offending.r#ref, "Tasks@3");
        }
        other => panic!("expected ErrorBailout for numeric due, got {other:?}"),
    }

    // Prefix on doc with numeric `due` triggers ErrorBailout
    plan.pred = Predicate::And {
        preds: vec![
            Predicate::Tag { tag: "task".into() },
            Predicate::Truthy {
                field: "due".into(),
            },
            Predicate::Prefix {
                field: "due".into(),
                prefix: "2026-".into(),
            },
        ],
    };
    match engine.execute_query(&QueryPlan::Single(plan.clone())) {
        QueryResponse::ErrorBailout { offending, .. } => {
            assert_eq!(offending.r#ref, "Tasks@3");
        }
        other => panic!("expected ErrorBailout for Prefix on numeric due, got {other:?}"),
    }

    // Prefix on doc with missing field triggers ErrorBailout
    plan.pred = Predicate::And {
        preds: vec![
            Predicate::Tag { tag: "task".into() },
            Predicate::Prefix {
                field: "missing_field".into(),
                prefix: "a".into(),
            },
        ],
    };
    assert!(matches!(
        engine.execute_query(&QueryPlan::Single(plan)),
        QueryResponse::ErrorBailout { .. }
    ));
}

#[test]
fn test_overflow_routing_and_sort_bailout() {
    let mut engine = IndexEngine::new();
    let long_note = "n".repeat(150);
    let mut entries = Vec::new();
    for i in 0..10 {
        let val = if i == 3 || i == 7 { "x" } else { "y" };
        entries.push(entry(
            json!({
                "tag": "item",
                "ref": format!("Items@{i}"),
                "page": "Items",
                "note": val,
                "kind": "short",
            }),
            &["item"],
        ));
    }
    entries.push(entry(
        json!({
            "tag": "item",
            "ref": "Items@99",
            "page": "Items",
            "note": long_note,
            "kind": "long",
        }),
        &["item"],
    ));
    engine.replace_page("Items", &entries);

    // Eq("note", "x") returns confirmed matches AND overflow_candidates containing Items@99
    match engine.execute_query(&single_query(Predicate::Eq {
        field: "note".into(),
        value: json!("x"),
    })) {
        QueryResponse::Locators {
            total_matched,
            docs,
            overflow_candidates,
        } => {
            assert_eq!(total_matched, 2);
            let confirmed_refs: HashSet<_> = docs.into_iter().map(|d| d.r#ref).collect();
            assert_eq!(
                confirmed_refs,
                HashSet::from(["Items@3".into(), "Items@7".into()])
            );
            let ov_refs: Vec<_> = overflow_candidates.into_iter().map(|d| d.r#ref).collect();
            assert_eq!(ov_refs, vec!["Items@99"]);
        }
        other => panic!("expected Locators, got {other:?}"),
    }

    // OrderBy("note") over all items (including overflow doc) returns OverflowBailout with all 11 locators
    let sort_all = QueryPlan::Single(SingleQuery {
        pred: Predicate::Tag { tag: "item".into() },
        order_by: vec![OrderBySpec {
            field: "note".into(),
            desc: false,
            nulls_first: None,
        }],
        ..Default::default()
    });
    match engine.execute_query(&sort_all) {
        QueryResponse::OverflowBailout { docs } => {
            assert_eq!(docs.len(), 11);
        }
        other => panic!("expected OverflowBailout, got {other:?}"),
    }

    // When `where` filters out the overflow doc, OrderBy("note") succeeds cleanly
    let sort_short = QueryPlan::Single(SingleQuery {
        pred: Predicate::Eq {
            field: "kind".into(),
            value: json!("short"),
        },
        order_by: vec![OrderBySpec {
            field: "note".into(),
            desc: false,
            nulls_first: None,
        }],
        limit: Some(3),
        ..Default::default()
    });
    let short_refs = locator_refs(engine.execute_query(&sort_short));
    assert_eq!(short_refs.len(), 3);
    assert!(short_refs.contains(&"Items@3".to_string()));
    assert!(short_refs.contains(&"Items@7".to_string()));

    // Mixed-type field in OrderBy triggers OverflowBailout
    engine.upsert_page_objects(
        "Items",
        &[entry(
            json!({
                "tag": "item",
                "ref": "Items@0",
                "page": "Items",
                "note": 42,
                "kind": "short",
            }),
            &["item"],
        )],
    );
    assert!(matches!(
        engine.execute_query(&sort_short),
        QueryResponse::OverflowBailout { .. }
    ));
}

#[test]
fn test_multikey_orderby_nulls_and_utf16() {
    let run_case = |extra_docs: usize| -> Vec<String> {
        let mut engine = IndexEngine::new();
        let mut entries = vec![
            entry(
                json!({ "tag": "card", "ref": "C@1", "page": "C", "priority": 2, "name": "Projects/\u{1F680}" }),
                &["card"],
            ),
            entry(
                json!({ "tag": "card", "ref": "C@2", "page": "C", "priority": 2, "name": "Projects/\u{FF01}" }),
                &["card"],
            ),
            entry(
                json!({ "tag": "card", "ref": "C@3", "page": "C", "name": "Alpha" }),
                &["card"],
            ),
            entry(
                json!({ "tag": "card", "ref": "C@4", "page": "C", "name": "Zulu" }),
                &["card"],
            ),
            entry(
                json!({ "tag": "card", "ref": "C@5", "page": "C", "priority": 1, "name": "Beta" }),
                &["card"],
            ),
        ];
        for i in 0..extra_docs {
            entries.push(entry(
                json!({
                    "tag": "card",
                    "ref": format!("C@{}", 100 + i),
                    "page": "C",
                    "priority": 10 + (i % 50),
                    "name": format!("Filler-{i:04}"),
                }),
                &["card"],
            ));
        }
        engine.replace_page("C", &entries);

        // `priority asc nulls first, name desc`
        // Expected top 5:
        // 1. priority=null, name="Zulu" (C@4)
        // 2. priority=null, name="Alpha" (C@3)
        // 3. priority=1, name="Beta" (C@5)
        // 4. priority=2, name="Projects/\u{FF01}" (C@2) — \u{FF01} > \u{1F680} in UTF-16!
        // 5. priority=2, name="Projects/\u{1F680}" (C@1)
        let q = QueryPlan::Single(SingleQuery {
            pred: Predicate::Tag { tag: "card".into() },
            order_by: vec![
                OrderBySpec {
                    field: "priority".into(),
                    desc: false,
                    nulls_first: Some(true),
                },
                OrderBySpec {
                    field: "name".into(),
                    desc: true,
                    nulls_first: None,
                },
            ],
            limit: Some(5),
            ..Default::default()
        });
        locator_refs(engine.execute_query(&q))
    };

    // <= 4,096 forward-column sort path
    let small_res = run_case(100);
    // > 4,096 index-order early-stop top-K path
    let large_res = run_case(5_000);

    assert_eq!(small_res, vec!["C@4", "C@3", "C@5", "C@2", "C@1"]);
    assert_eq!(large_res, small_res);

    // Also verify default `nulls_first`: `asc` -> nulls last, `desc` -> nulls first
    let mut engine = IndexEngine::new();
    engine.replace_page(
        "D",
        &[
            entry(
                json!({ "tag": "n", "ref": "D@1", "page": "D", "v": 10 }),
                &["n"],
            ),
            entry(json!({ "tag": "n", "ref": "D@2", "page": "D" }), &["n"]),
            entry(
                json!({ "tag": "n", "ref": "D@3", "page": "D", "v": 5 }),
                &["n"],
            ),
        ],
    );
    let asc_default = locator_refs(engine.execute_query(&QueryPlan::Single(SingleQuery {
        pred: Predicate::Tag { tag: "n".into() },
        order_by: vec![OrderBySpec {
            field: "v".into(),
            desc: false,
            nulls_first: None,
        }],
        ..Default::default()
    })));
    assert_eq!(asc_default, vec!["D@3", "D@1", "D@2"]);

    let desc_default = locator_refs(engine.execute_query(&QueryPlan::Single(SingleQuery {
        pred: Predicate::Tag { tag: "n".into() },
        order_by: vec![OrderBySpec {
            field: "v".into(),
            desc: true,
            nulls_first: None,
        }],
        ..Default::default()
    })));
    assert_eq!(desc_default, vec!["D@2", "D@1", "D@3"]);
}

#[test]
fn test_groupby_aggregates_and_having() {
    let mut engine = IndexEngine::new();
    engine.replace_page(
        "Board",
        &[
            entry(
                json!({ "tag": "task", "ref": "Board@1", "page": "Board", "state": "open", "points": 3, "due": "2026-04-01" }),
                &["task"],
            ),
            entry(
                json!({ "tag": "task", "ref": "Board@2", "page": "Board", "state": "open", "points": 7, "due": "2026-02-01" }),
                &["task"],
            ),
            entry(
                json!({ "tag": "task", "ref": "Board@3", "page": "Board", "state": "open", "due": "2026-05-01" }),
                &["task"],
            ),
            entry(
                json!({ "tag": "task", "ref": "Board@4", "page": "Board", "state": "done", "points": 10, "due": "2026-01-01" }),
                &["task"],
            ),
        ],
    );

    let grouped = QueryPlan::Single(SingleQuery {
        pred: Predicate::Tag { tag: "task".into() },
        order_by: vec![OrderBySpec {
            field: "state".into(),
            desc: false,
            nulls_first: None,
        }],
        output: Output::Group {
            by: vec!["state".into()],
            aggregates: vec![
                AggregateSelect {
                    alias: "total_rows".into(),
                    op: AggregateOp::Count,
                    field: None,
                },
                AggregateSelect {
                    alias: "with_pts".into(),
                    op: AggregateOp::Count,
                    field: Some("points".into()),
                },
                AggregateSelect {
                    alias: "sum_pts".into(),
                    op: AggregateOp::Sum,
                    field: Some("points".into()),
                },
                AggregateSelect {
                    alias: "min_due".into(),
                    op: AggregateOp::Min,
                    field: Some("due".into()),
                },
                AggregateSelect {
                    alias: "max_due".into(),
                    op: AggregateOp::Max,
                    field: Some("due".into()),
                },
                AggregateSelect {
                    alias: "avg_pts".into(),
                    op: AggregateOp::Avg,
                    field: Some("points".into()),
                },
            ],
            having: vec![HavingPredicate {
                alias: "total_rows".into(),
                op: CompareOp::Gt,
                value: json!(1),
            }],
            project: None,
        },
        ..Default::default()
    });

    match engine.execute_query(&grouped) {
        QueryResponse::Groups { groups } => {
            assert_eq!(groups.len(), 1);
            let g = &groups[0];
            assert_eq!(g["key"], json!("open"));
            assert_eq!(g["state"], json!("open"));
            assert_eq!(g["total_rows"], json!(3));
            assert_eq!(g["with_pts"], json!(2));
            assert_eq!(g["sum_pts"], json!(10));
            assert_eq!(g["min_due"], json!("2026-02-01"));
            assert_eq!(g["max_due"], json!("2026-05-01"));
            assert_eq!(g["avg_pts"].as_f64(), Some(5.0));
        }
        other => panic!("expected Groups, got {other:?}"),
    }

    // Implicit single-group aggregates: group_by = Some(vec![])
    let implicit = QueryPlan::Single(SingleQuery {
        pred: Predicate::Tag { tag: "task".into() },
        output: Output::Group {
            by: Vec::new(),
            aggregates: vec![
                AggregateSelect {
                    alias: "n".into(),
                    op: AggregateOp::Count,
                    field: None,
                },
                AggregateSelect {
                    alias: "sum_pts".into(),
                    op: AggregateOp::Sum,
                    field: Some("points".into()),
                },
            ],
            having: Vec::new(),
            project: None,
        },
        ..Default::default()
    });
    match engine.execute_query(&implicit) {
        QueryResponse::Groups { groups } => {
            assert_eq!(groups.len(), 1);
            assert_eq!(groups[0]["key"], Value::Null);
            assert_eq!(groups[0]["n"], json!(4));
            assert_eq!(groups[0]["sum_pts"], json!(20));
        }
        other => panic!("expected Groups, got {other:?}"),
    }
}

#[test]
fn test_project_and_distinct() {
    let mut engine = IndexEngine::new();
    engine.replace_page(
        "Issues",
        &[
            entry(
                json!({ "tag": "issue", "ref": "Issues@1", "page": "Issues", "status": "open" }),
                &["issue"],
            ),
            entry(
                json!({ "tag": "issue", "ref": "Issues@2", "page": "Issues", "status": "closed" }),
                &["issue"],
            ),
            entry(
                json!({ "tag": "issue", "ref": "Issues@3", "page": "Issues", "status": "open" }),
                &["issue"],
            ),
            entry(
                json!({ "tag": "issue", "ref": "Issues@4", "page": "Issues" }),
                &["issue"],
            ),
        ],
    );

    let q = QueryPlan::Single(SingleQuery {
        pred: Predicate::Tag {
            tag: "issue".into(),
        },
        order_by: vec![OrderBySpec {
            field: "status".into(),
            desc: false,
            nulls_first: None,
        }],
        limit: Some(2),
        distinct: true,
        output: Output::Project(vec![ProjectField {
            alias: "Status".into(),
            field: "status".into(),
        }]),
        ..Default::default()
    });

    match engine.execute_query(&q) {
        QueryResponse::Projected {
            total_matched,
            rows,
            overflow_candidates,
        } => {
            assert_eq!(total_matched, Some(3));
            assert!(overflow_candidates.is_empty());
            assert_eq!(
                rows,
                vec![json!({ "Status": "closed" }), json!({ "Status": "open" })]
            );
        }
        other => panic!("expected Projected, got {other:?}"),
    }
}

#[test]
fn test_joins_equi_array_prefix_and_3way() {
    // 2-way equi-join <= 256 (index nested-loop) and > 256 (interned-u32 hash join).
    for count in [40usize, 300] {
        let pages: Vec<Value> = (0..count)
            .map(|i| {
                let page = format!("P{i}");
                json!([page, [
                    [{ "tag": "emp", "ref": format!("{page}@1"), "page": page, "dept": format!("dept-{}", i % 20) }, ["emp"]],
                    [{ "tag": "dept", "ref": format!("{page}@2"), "page": page, "code": format!("dept-{i}") }, ["dept"]],
                ]])
            })
            .collect();
        let engine = engine_of(json!(pages));
        let mut want: Vec<Vec<String>> = (0..count)
            .map(|i| vec![format!("P{i}@1"), format!("P{}@2", i % 20)])
            .collect();
        want.sort();
        let got = run(
            &engine,
            equi_plan("e", "emp", "dept", "d", "dept", "code", "e.ref"),
        );
        assert_eq!(got["tuples"], json!(want), "{count} employees");
        assert_eq!(got["overflow"], json!([]), "{count} employees");
    }

    // Array-containment, prefix and 3-way greedy cardinality-ordered joins.
    // Tasks (32 docs) outnumber the page (1) and the person (1).
    let mut pages = vec![
        json!(["Projects/Alpha", [
            [{ "tag": "page", "ref": "Projects/Alpha", "page": "Projects/Alpha", "name": "Projects/Alpha",
               "status": "active", "owner": "People/Alice" }, ["page"]],
            [{ "tag": "task", "ref": "Projects/Alpha@10", "page": "Projects/Alpha", "done": false,
               "ilinks": ["Projects/Alpha", "People/Alice"] }, ["task"]],
        ]]),
        json!(["Projects/Alpha/Sub", [
            [{ "tag": "task", "ref": "Projects/Alpha/Sub@20", "page": "Projects/Alpha/Sub", "done": false,
               "ilinks": ["People/Alice"] }, ["task"]],
        ]]),
        json!(["People/Alice", [
            [{ "tag": "person", "ref": "People/Alice", "page": "People/Alice", "name": "People/Alice" }, ["person"]],
        ]]),
    ];
    for i in 0..30 {
        let p = format!("Inbox/Note{i}");
        pages.push(json!([p, [
            [{ "tag": "task", "ref": format!("{p}@1"), "page": p, "done": false, "ilinks": [] }, ["task"]],
        ]]));
    }
    let projects = engine_of(json!(pages));
    let tag = |t: &str| json!({"kind": "tag", "tag": t});
    let by_ref = json!([{"field": "t.ref"}]);
    let edge = |l: usize, lf: &str, r: usize, rf: &str, mode: &str| json!({"left_source": l, "left_field": lf, "right_source": r, "right_field": rf, "mode": mode});
    let task_page =
        json!([{"alias": "t", "pred": tag("task")}, {"alias": "p", "pred": tag("page")}]);
    let rows = [
        (
            "array containment",
            json!({"kind": "join", "sources": task_page,
            "edges": [edge(0, "ilinks", 1, "name", "left_includes_right")]}),
            json!({"tuples": [["Projects/Alpha@10", "Projects/Alpha"]]}),
        ),
        (
            "prefix",
            json!({"kind": "join", "sources": task_page,
            "edges": [edge(0, "page", 1, "name", "left_prefix_right")], "order_by": by_ref}),
            json!({"tuples": [["Projects/Alpha/Sub@20", "Projects/Alpha"], ["Projects/Alpha@10", "Projects/Alpha"]]}),
        ),
        (
            "3-way: prefix then equi",
            json!({"kind": "join",
            "sources": [
                {"alias": "t", "pred": tag("task")},
                {"alias": "p", "pred": {"kind": "and", "preds": [tag("page"), {"kind": "eq", "field": "status", "value": "active"}]}},
                {"alias": "u", "pred": tag("person")},
            ],
            "edges": [edge(0, "page", 1, "name", "left_prefix_right"), edge(1, "owner", 2, "name", "eq")],
            "order_by": by_ref}),
            json!({"tuples": [
                ["Projects/Alpha/Sub@20", "Projects/Alpha", "People/Alice"],
                ["Projects/Alpha@10", "Projects/Alpha", "People/Alice"],
            ]}),
        ),
    ];
    check_rows(&projects, &rows);

    // RightIncludesLeft, a numeric equi-join (negative floats, -0.0 and 0.0),
    // and a left value that overflows.
    let numbers = engine_of(json!([["J", [
        [{ "tag": "left", "ref": "J@1", "page": "J", "key": -2.5, "label": "alpha" }, ["left"]],
        [{ "tag": "left", "ref": "J@2", "page": "J", "key": -0.0, "label": "beta" }, ["left"]],
        [{ "tag": "left", "ref": "J@3", "page": "J", "key": 10, "label": "t".repeat(120) }, ["left"]],
        [{ "tag": "right", "ref": "J@10", "page": "J", "num": -2.5, "labels": ["alpha", "gamma"] }, ["right"]],
        [{ "tag": "right", "ref": "J@11", "page": "J", "num": 0.0, "labels": ["delta"] }, ["right"]],
    ]]]));
    let left_right =
        json!([{"alias": "l", "pred": tag("left")}, {"alias": "r", "pred": tag("right")}]);
    let rows = [
        (
            "numeric equi",
            json!({"kind": "join", "sources": left_right,
            "edges": [edge(0, "key", 1, "num", "eq")], "order_by": [{"field": "l.ref"}]}),
            json!({"tuples": [["J@1", "J@10"], ["J@2", "J@11"]]}),
        ),
        // J@3 overflows on `label`, so it conservatively pairs with J@10 and J@11.
        (
            "right includes left with overflow",
            json!({"kind": "join", "sources": left_right,
            "edges": [edge(0, "label", 1, "labels", "right_includes_left")]}),
            json!({"tuples": [["J@1", "J@10"]], "overflow": [["J@3", "J@10"], ["J@3", "J@11"]]}),
        ),
    ];
    check_rows(&numbers, &rows);
}

/// An equi-join plan over two tags, ordered by `order`.
fn equi_plan(la: &str, lt: &str, rt: &str, ra: &str, lf: &str, rf: &str, order: &str) -> Value {
    json!({
        "kind": "join",
        "sources": [
            {"alias": la, "pred": {"kind": "tag", "tag": lt}},
            {"alias": ra, "pred": {"kind": "tag", "tag": rt}},
        ],
        "edges": [{"left_source": 0, "left_field": lf, "right_source": 1, "right_field": rf, "mode": "eq"}],
        "order_by": [{"field": order}],
    })
}

#[test]
fn test_serde_wire_format_demoted_fields_and_count_only() {
    let pages: Vec<Value> = (0..2100u32)
        .map(|i| {
            let p = format!("Item/{i:04}");
            json!([p, [[{
                "tag": "item", "ref": p, "page": p, "uid": format!("u-{i:04}"),
                "bucket": if i % 2 == 0 { "even" } else { "odd" }, "score": i,
            }, ["item"]]]])
        })
        .collect();
    let engine = engine_of(json!(pages));
    assert!(engine.field_index("uid").unwrap().is_demoted_forward_only());

    // Demoted field Eq, Range, and CountOnly.
    let q = |pred: Value| json!({ "kind": "single", "pred": pred });
    check_rows(
        &engine,
        &[
            (
                "demoted eq",
                q(json!({"kind": "eq", "field": "uid", "value": "u-0420"})),
                json!({"docs": ["Item/0420"]}),
            ),
            (
                "demoted range",
                q(
                    json!({"kind": "range", "field": "uid", "min": {"value": "u-2098", "inclusive": true}}),
                ),
                json!({"docs": ["Item/2098", "Item/2099"]}),
            ),
            (
                "count only",
                json!({"kind": "single", "pred": {"kind": "eq", "field": "bucket", "value": "even"}, "count_only": true}),
                json!({"kind": "count", "count": 1050, "overflow": []}),
            ),
        ],
    );

    // The wire JSON reads as the tagged plan, and a response survives its own JSON.
    let count_wire = json!({
        "kind": "single",
        "pred": {"kind": "eq", "field": "bucket", "value": "even"},
        "count_only": true,
    });
    let count_q = QueryPlan::Single(SingleQuery {
        pred: Predicate::Eq {
            field: "bucket".into(),
            value: json!("even"),
        },
        output: Output::Count,
        ..Default::default()
    });
    assert_eq!(
        serde_json::from_value::<QueryPlan>(count_wire).unwrap(),
        count_q
    );

    let resp = engine.execute_query(&count_q);
    let json_resp = serde_json::to_value(&resp).unwrap();
    assert_eq!(json_resp["kind"], "count");
    assert_eq!(json_resp["count"], 1050);
    let decoded_resp: QueryResponse = serde_json::from_value(json_resp).unwrap();
    assert_eq!(decoded_resp, resp);
}

#[test]
fn test_short_circuit_and_or_with_overflow_under_strict_errors() {
    let long_note = "n".repeat(150);
    // Flow@1: `note` overflows, `due` is missing (nil). Flow@2: short `note`,
    // valid string `due`. Flow@3: `due` is an overflowing nested object.
    let flow = engine_of(json!([["Flow", [
        [{ "tag": "task", "ref": "Flow@1", "page": "Flow", "note": long_note }, ["task"]],
        [{ "tag": "task", "ref": "Flow@2", "page": "Flow", "note": "absent", "due": "2026-01-01" }, ["task"]],
        [{ "tag": "task", "ref": "Flow@3", "page": "Flow", "note": "ok", "due": { "nested": 1 } }, ["task"]],
    ]]]));
    let ov_only = engine_of(json!([["Ov", [
        [{ "tag": "task", "ref": "Ov@1", "page": "Ov", "note": long_note }, ["task"]],
    ]]]));
    // Flow@1 would rightfully raise ErrorBailout on a Range over its nil `due`.
    let two_doc = engine_of(json!([["Flow", [
        [{ "tag": "task", "ref": "Flow@2", "page": "Flow", "due": "2026-01-01" }, ["task"]],
        [{ "tag": "task", "ref": "Flow@3", "page": "Flow", "due": { "nested": 1 } }, ["task"]],
    ]]]));
    let strict = |pred: Value| json!({ "kind": "single", "pred": pred, "strict_errors": true });
    let before_2027 = json!({"kind": "range", "field": "due", "max": {"value": "2026-12-31", "inclusive": false}});
    let eq_note = |v: &str| json!({"kind": "eq", "field": "note", "value": v});
    let task = json!({"kind": "tag", "tag": "task"});

    // Flow@1 overflows on `note` and has a nil `due`: no ErrorBailout, and not dropped.
    check_rows(
        &flow,
        &[(
            "and keeps the overflowing doc",
            strict(json!({"kind": "and", "preds": [eq_note("absent"), before_2027]})),
            json!({"kind": "locators", "docs": ["Flow@2"], "overflow": ["Flow@1"]}),
        )],
    );
    check_rows(
        &ov_only,
        &[
            // No ErrorBailout on Ov@1, which stays an overflow candidate.
            (
                "or keeps the overflowing doc",
                strict(json!({"kind": "or", "preds": [eq_note("x"), before_2027]})),
                json!({"kind": "locators", "docs": [], "overflow": ["Ov@1"]}),
            ),
            // A non-throwing left branch can promote Ov@1 to confirmed.
            (
                "or with a safe left branch promotes",
                strict(json!({"kind": "or", "preds": [eq_note("x"), task]})),
                json!({"kind": "locators", "docs": ["Ov@1"], "overflow": []}),
            ),
        ],
    );
    check_rows(
        &two_doc,
        &[
            // The left branch may throw in Lua, so the tag must not move Flow@3 to confirmed.
            (
                "or with a throwing left branch",
                strict(json!({"kind": "or", "preds": [before_2027, task]})),
                json!({"docs": ["Flow@2"], "overflow": ["Flow@3"]}),
            ),
            // ... nor prune it from overflow.
            (
                "and with a throwing left branch",
                strict(
                    json!({"kind": "and", "preds": [before_2027, {"kind": "tag", "tag": "nonexistent"}]}),
                ),
                json!({"docs": [], "overflow": ["Flow@3"]}),
            ),
        ],
    );
}

#[test]
fn test_grouped_having_filters_before_select_aggregates() {
    let mut engine = IndexEngine::new();
    let long_note = "x".repeat(150);
    let mut entries = vec![
        // Team "small" (2 docs): mixed string/numeric `due` AND overflowing `note`.
        entry(
            json!({ "tag": "task", "ref": "T@1", "page": "T", "team": "small", "due": "2026-01-01", "note": long_note }),
            &["task"],
        ),
        entry(
            json!({ "tag": "task", "ref": "T@2", "page": "T", "team": "small", "due": 20260201 }),
            &["task"],
        ),
    ];
    for i in 0..6 {
        entries.push(entry(
            json!({
                "tag": "task",
                "ref": format!("T@{}", 10 + i),
                "page": "T",
                "team": "big",
                "due": format!("2026-0{}-01", i + 3),
                "note": "ok",
            }),
            &["task"],
        ));
    }
    engine.replace_page("T", &entries);

    let q = QueryPlan::Single(SingleQuery {
        pred: Predicate::Tag { tag: "task".into() },
        output: Output::Group {
            by: vec!["team".into()],
            aggregates: vec![
                AggregateSelect {
                    alias: "c".into(),
                    op: AggregateOp::Count,
                    field: None,
                },
                AggregateSelect {
                    alias: "earliest".into(),
                    op: AggregateOp::Min,
                    field: Some("due".into()),
                },
                AggregateSelect {
                    alias: "min_note".into(),
                    op: AggregateOp::Min,
                    field: Some("note".into()),
                },
            ],
            having: vec![HavingPredicate {
                alias: "c".into(),
                op: CompareOp::Gt,
                value: json!(5),
            }],
            project: None,
        },
        strict_errors: true,
        ..Default::default()
    });

    match engine.execute_query(&q) {
        QueryResponse::Groups { groups } => {
            assert_eq!(groups.len(), 1);
            assert_eq!(groups[0]["key"], json!("big"));
            assert_eq!(groups[0]["c"], json!(6));
            assert_eq!(groups[0]["earliest"], json!("2026-03-01"));
            assert_eq!(groups[0]["min_note"], json!("ok"));
        }
        other => panic!("expected Groups without ErrorBailout/OverflowBailout, got {other:?}"),
    }
}

#[test]
fn test_grouped_project_alias_order_by_and_unknown_field_bailout() {
    let mut engine = IndexEngine::new();
    engine.replace_page(
        "G",
        &[
            entry(
                json!({ "tag": "task", "ref": "G@1", "page": "G", "state": "open", "points": 5 }),
                &["task"],
            ),
            entry(
                json!({ "tag": "task", "ref": "G@2", "page": "G", "state": "closed", "points": 2 }),
                &["task"],
            ),
            entry(
                json!({ "tag": "task", "ref": "G@3", "page": "G", "state": "closed", "points": 8 }),
                &["task"],
            ),
            entry(
                json!({ "tag": "task", "ref": "G@4", "page": "G", "state": "blocked", "points": 1 }),
                &["task"],
            ),
        ],
    );

    // `project` alias `cnt` and `s` used in `order_by`
    let q = QueryPlan::Single(SingleQuery {
        pred: Predicate::Tag { tag: "task".into() },
        order_by: vec![
            OrderBySpec {
                field: "cnt".into(),
                desc: true,
                nulls_first: None,
            },
            OrderBySpec {
                field: "s".into(),
                desc: false,
                nulls_first: None,
            },
        ],
        output: Output::Group {
            by: vec!["state".into()],
            aggregates: vec![AggregateSelect {
                alias: "n".into(),
                op: AggregateOp::Count,
                field: None,
            }],
            having: Vec::new(),
            project: Some(vec![
                ProjectField {
                    alias: "s".into(),
                    field: "key".into(),
                },
                ProjectField {
                    alias: "cnt".into(),
                    field: "n".into(),
                },
            ]),
        },
        ..Default::default()
    });
    match engine.execute_query(&q) {
        QueryResponse::Groups { groups } => {
            assert_eq!(
                groups,
                vec![
                    json!({ "s": "closed", "cnt": 2 }),
                    json!({ "s": "blocked", "cnt": 1 }),
                    json!({ "s": "open", "cnt": 1 }),
                ]
            );
        }
        other => panic!("expected Groups, got {other:?}"),
    }

    // Unknown/ungrouped field in `order_by` -> OverflowBailout with all 4 pre-group locators
    let bad_order = QueryPlan::Single(SingleQuery {
        pred: Predicate::Tag { tag: "task".into() },
        order_by: vec![OrderBySpec {
            field: "points".into(),
            desc: false,
            nulls_first: None,
        }],
        output: Output::Group {
            by: vec!["state".into()],
            aggregates: vec![AggregateSelect {
                alias: "n".into(),
                op: AggregateOp::Count,
                field: None,
            }],
            having: Vec::new(),
            project: None,
        },
        ..Default::default()
    });
    match engine.execute_query(&bad_order) {
        QueryResponse::OverflowBailout { docs } => assert_eq!(docs.len(), 4),
        other => panic!("expected OverflowBailout for ungrouped order_by, got {other:?}"),
    }

    // Unknown/ungrouped field in `project` -> OverflowBailout
    let bad_project = QueryPlan::Single(SingleQuery {
        pred: Predicate::Tag { tag: "task".into() },
        output: Output::Group {
            by: vec!["state".into()],
            aggregates: Vec::new(),
            having: Vec::new(),
            project: Some(vec![ProjectField {
                alias: "pts".into(),
                field: "points".into(),
            }]),
        },
        ..Default::default()
    });
    match engine.execute_query(&bad_project) {
        QueryResponse::OverflowBailout { docs } => assert_eq!(docs.len(), 4),
        other => panic!("expected OverflowBailout for ungrouped project, got {other:?}"),
    }

    // Unknown/ungrouped field in `having` -> OverflowBailout
    let bad_having = QueryPlan::Single(SingleQuery {
        pred: Predicate::Tag { tag: "task".into() },
        output: Output::Group {
            by: vec!["state".into()],
            aggregates: Vec::new(),
            having: vec![HavingPredicate {
                alias: "points".into(),
                op: CompareOp::Gt,
                value: json!(3),
            }],
            project: None,
        },
        ..Default::default()
    });
    match engine.execute_query(&bad_having) {
        QueryResponse::OverflowBailout { docs } => assert_eq!(docs.len(), 4),
        other => panic!("expected OverflowBailout for ungrouped having, got {other:?}"),
    }
}

#[test]
fn test_strict_dotted_parent_error_bailout_and_guarded_success() {
    let mut engine = IndexEngine::new();
    engine.replace_page(
        "HasMeta",
        &[entry(
            json!({
                "tag": "page",
                "ref": "HasMeta",
                "name": "HasMeta",
                "meta": { "owner": "Alice", "tier": { "rank": 1 } }
            }),
            &["page"],
        )],
    );
    engine.replace_page(
        "NoMeta",
        &[entry(
            json!({
                "tag": "page",
                "ref": "NoMeta",
                "name": "NoMeta"
            }),
            &["page"],
        )],
    );
    engine.replace_page(
        "ScalarMeta",
        &[entry(
            json!({
                "tag": "page",
                "ref": "ScalarMeta",
                "name": "ScalarMeta",
                "meta": "not-a-table"
            }),
            &["page"],
        )],
    );

    // 1. Unguarded `meta.owner == "Alice"` with strict_errors -> ErrorBailout
    let unguarded_eq = QueryPlan::Single(SingleQuery {
        pred: Predicate::And {
            preds: vec![
                Predicate::Tag { tag: "page".into() },
                Predicate::Eq {
                    field: "meta.owner".into(),
                    value: json!("Alice"),
                },
            ],
        },
        strict_errors: true,
        ..Default::default()
    });
    assert!(matches!(
        engine.execute_query(&unguarded_eq),
        QueryResponse::ErrorBailout { .. }
    ));

    // 2. Guarded `meta ~= null and meta.owner == "Alice"` still fails on ScalarMeta ("not-a-table")
    let guarded_ne_null = QueryPlan::Single(SingleQuery {
        pred: Predicate::And {
            preds: vec![
                Predicate::Tag { tag: "page".into() },
                Predicate::Ne {
                    field: "meta".into(),
                    value: Value::Null,
                },
                Predicate::Eq {
                    field: "meta.owner".into(),
                    value: json!("Alice"),
                },
            ],
        },
        strict_errors: true,
        ..Default::default()
    });
    match engine.execute_query(&guarded_ne_null) {
        QueryResponse::ErrorBailout { offending, .. } => {
            assert_eq!(offending.page, "ScalarMeta");
        }
        other => panic!("expected ErrorBailout for ScalarMeta, got {other:?}"),
    }

    // 3. Remove ScalarMeta -> `meta ~= null and meta.owner == "Alice"` and project succeed cleanly!
    engine.clear_page("ScalarMeta");
    let refs = locator_refs(engine.execute_query(&guarded_ne_null));
    assert_eq!(refs, vec!["HasMeta"]);

    let guarded_project = QueryPlan::Single(SingleQuery {
        pred: Predicate::And {
            preds: vec![
                Predicate::Tag { tag: "page".into() },
                Predicate::Ne {
                    field: "meta".into(),
                    value: Value::Null,
                },
            ],
        },
        output: Output::Project(vec![ProjectField {
            alias: "owner".into(),
            field: "meta.owner".into(),
        }]),
        strict_errors: true,
        ..Default::default()
    });
    match engine.execute_query(&guarded_project) {
        QueryResponse::Projected { rows, .. } => {
            assert_eq!(rows, vec![json!({ "owner": "Alice" })]);
        }
        other => panic!("expected Projected, got {other:?}"),
    }

    // 4. Unguarded project / order_by / group_by with NoMeta -> ErrorBailout
    let unguarded_project = QueryPlan::Single(SingleQuery {
        pred: Predicate::Tag { tag: "page".into() },
        limit: Some(1),
        output: Output::Project(vec![ProjectField {
            alias: "owner".into(),
            field: "meta.owner".into(),
        }]),
        strict_errors: true,
        ..Default::default()
    });
    assert!(matches!(
        engine.execute_query(&unguarded_project),
        QueryResponse::ErrorBailout { .. }
    ));

    let unguarded_order = QueryPlan::Single(SingleQuery {
        pred: Predicate::Tag { tag: "page".into() },
        order_by: vec![OrderBySpec {
            field: "meta.owner".into(),
            desc: false,
            nulls_first: None,
        }],
        strict_errors: true,
        ..Default::default()
    });
    assert!(matches!(
        engine.execute_query(&unguarded_order),
        QueryResponse::ErrorBailout { .. }
    ));

    let unguarded_group = QueryPlan::Single(SingleQuery {
        pred: Predicate::Tag { tag: "page".into() },
        output: Output::Group {
            by: vec!["meta.owner".into()],
            aggregates: vec![AggregateSelect {
                alias: "c".into(),
                op: AggregateOp::Count,
                field: None,
            }],
            having: Vec::new(),
            project: None,
        },
        strict_errors: true,
        ..Default::default()
    });
    assert!(matches!(
        engine.execute_query(&unguarded_group),
        QueryResponse::ErrorBailout { .. }
    ));
}

#[test]
fn test_page_field_absent_and_weird_page_parity() {
    let mut engine = engine_of(json!([
        ["P1", [
            [{ "tag": "page", "ref": "P1", "name": "P1" }, ["page", "item"]],
            [{ "tag": "task", "ref": "P1@10", "page": "P1", "done": false }, ["task", "item"]],
        ]],
        ["P2", [
            [{ "tag": "page", "ref": "P2", "name": "P2", "page": null }, ["page", "item"]],
            [{ "tag": "task", "ref": "P2@20", "page": "OtherPage", "done": false }, ["task", "item"]],
            [{ "tag": "task", "ref": "P2@30", "page": 42, "done": false }, ["task", "item"]],
        ]],
    ]));
    let q = |pred: Value| json!({ "kind": "single", "pred": pred });
    let strict = |mut plan: Value| {
        plan["kind"] = json!("single");
        plan["strict_errors"] = json!(true);
        plan
    };
    let item = json!({"kind": "tag", "tag": "item"});
    let weird = json!(["P2@20", "P2@30"]);
    let join_on_page = json!({
        "kind": "join",
        "sources": [
            {"alias": "t", "pred": item},
            {"alias": "p", "pred": {"kind": "root_tag", "tag": "page"}},
        ],
        "edges": [{"left_source": 0, "left_field": "page", "right_source": 1, "right_field": "name", "mode": "eq"}],
    });

    check_rows(
        &engine,
        &[
            // `page == nil` confirms the page objects, excludes P1@10, routes weird `.page` to overflow.
            (
                "eq nil",
                q(json!({"kind": "eq", "field": "page", "value": null})),
                json!({"docs": ["P1", "P2"], "overflow": weird}),
            ),
            // `page == "P1"` matches only P1@10, not the P1 page object.
            (
                "eq P1",
                q(json!({"kind": "eq", "field": "page", "value": "P1"})),
                json!({"docs": ["P1@10"], "overflow": weird}),
            ),
            // `page ~= "P1"`: nil ~= "P1" is true, so both page objects match.
            (
                "ne P1",
                q(json!({"kind": "ne", "field": "page", "value": "P1"})),
                json!({"docs": ["P1", "P2"], "overflow": weird}),
            ),
            (
                "truthy",
                q(json!({"kind": "truthy", "field": "page"})),
                json!({"docs": ["P1@10"], "overflow": weird}),
            ),
            (
                "falsy",
                q(json!({"kind": "falsy", "field": "page"})),
                json!({"docs": ["P1", "P2"], "overflow": weird}),
            ),
            // Strict `startsWith(p.page, "P")` on a page object is an ErrorBailout.
            (
                "strict prefix on absent page",
                strict(json!({"pred": {"kind": "and", "preds": [
                    {"kind": "root_tag", "tag": "page"}, {"kind": "prefix", "field": "page", "prefix": "P"},
                ]}})),
                json!({"kind": "error_bailout"}),
            ),
            // Projecting `page` gives null for an absent `.page`.
            (
                "project absent page",
                strict(json!({
                    "pred": {"kind": "root_tag", "tag": "page"},
                    "order_by": [{"field": "name"}],
                    "project": [{"alias": "name", "field": "name"}, {"alias": "pg", "field": "page"}],
                })),
                json!({"kind": "projected", "rows": [{"name": "P1", "pg": null}, {"name": "P2", "pg": null}]}),
            ),
            // `order_by` on `page` over a weird custom `.page` is an OverflowBailout.
            (
                "order by weird page",
                strict(json!({"pred": item, "order_by": [{"field": "page"}]})),
                json!({"kind": "overflow_bailout"}),
            ),
            // So is `group_by` with `count(page)` over it.
            (
                "group by weird page",
                strict(json!({
                    "pred": {"kind": "and", "preds": [item, {"kind": "ne", "field": "page", "value": "OtherPage"}]},
                    "group_by": ["page"],
                    "aggregates": [{"alias": "cnt_page", "op": "count", "field": "page"}],
                })),
                json!({"kind": "overflow_bailout"}),
            ),
        ],
    );

    // Without the weird `.page` docs, `order by page` and `group by page` run in Rust.
    engine.delete_object("P2", "task", "P2@20");
    engine.delete_object("P2", "task", "P2@30");
    check_rows(
        &engine,
        &[
            (
                "order by page",
                strict(json!({"pred": item, "order_by": [{"field": "page", "nulls_first": true}]})),
                json!({"kind": "locators", "docs": ["P1", "P2", "P1@10"]}),
            ),
            // Absent `.page` groups under null and `count(page)` ignores it.
            (
                "group by page",
                strict(json!({
                    "pred": item,
                    "order_by": [{"field": "pg", "nulls_first": true}],
                    "group_by": ["page"],
                    "aggregates": [{"alias": "cnt_all", "op": "count"}, {"alias": "cnt_page", "op": "count", "field": "page"}],
                    "project": [{"alias": "pg", "field": "page"}, {"alias": "cnt_all", "field": "cnt_all"}, {"alias": "cnt_page", "field": "cnt_page"}],
                })),
                json!({"kind": "groups", "groups": [
                    {"pg": null, "cnt_all": 2, "cnt_page": 0},
                    {"pg": "P1", "cnt_all": 1, "cnt_page": 1},
                ]}),
            ),
            // A join on `t.page == p.name` excludes page objects whose `.page` is absent.
            (
                "join on page",
                join_on_page,
                json!({"tuples": [["P1@10", "P1"]]}),
            ),
        ],
    );
}

#[test]
fn test_prefix_join_placed_on_the_prefix_side_reads_the_placed_doc() {
    let mut engine = IndexEngine::new();
    // Doc 0 is not part of either source, so reading an unset tuple slot
    // (doc 0) instead of the placed doc gives a different answer.
    engine.replace_page(
        "Z",
        &[entry(
            json!({ "tag": "other", "ref": "Z", "page": "Z", "name": "Z" }),
            &["other"],
        )],
    );
    engine.replace_page(
        "B",
        &[entry(
            json!({ "tag": "page", "ref": "B", "page": "B", "name": "B" }),
            &["page"],
        )],
    );
    for p in ["B/x", "C/y", "Z/z"] {
        engine.replace_page(
            p,
            &[entry(
                json!({ "tag": "task", "ref": format!("{p}@1"), "page": p }),
                &["task"],
            )],
        );
    }
    // The page source is smaller, so it is placed first and the task (full
    // string) side is joined to it.
    let plan = QueryPlan::Join(JoinQuery {
        distinct_limit: None,
        omit_total: false,
        project: None,
        sources: vec![
            JoinSource {
                alias: "t".into(),
                pred: Predicate::Tag { tag: "task".into() },
            },
            JoinSource {
                alias: "p".into(),
                pred: Predicate::Tag { tag: "page".into() },
            },
        ],
        edges: vec![JoinEdge {
            left_source: 0,
            left_field: "page".into(),
            right_source: 1,
            right_field: "name".into(),
            mode: JoinMode::LeftPrefixRight,
        }],
        order_by: Vec::new(),
        limit: None,
        offset: 0,
    });
    match engine.execute_query(&plan) {
        QueryResponse::JoinPairs { tuples, .. } => {
            let pairs: Vec<_> = tuples
                .into_iter()
                .map(|t| (t[0].r#ref.clone(), t[1].r#ref.clone()))
                .collect();
            assert_eq!(pairs, vec![("B/x@1".to_string(), "B".to_string())]);
        }
        other => panic!("expected JoinPairs, got {other:?}"),
    }
}

#[test]
fn test_string_order_range_and_prefix_see_unsaved_edits_through_a_shared_ref() {
    fn put(engine: &mut IndexEngine, i: usize, name: &str) {
        let page = format!("P{i}");
        engine.replace_page(
            &page,
            &[entry(
                json!({"tag": "page", "ref": page, "page": page, "name": name}),
                &["page"],
            )],
        );
    }
    fn check(engine: &IndexEngine) {
        let top = |desc: bool, limit: usize| {
            locator_refs(engine.execute_query(&QueryPlan::Single(SingleQuery {
                pred: Predicate::RootTag { tag: "page".into() },
                order_by: vec![OrderBySpec {
                    field: "name".into(),
                    desc,
                    nulls_first: None,
                }],
                limit: Some(limit),
                ..Default::default()
            })))
        };
        assert_eq!(top(false, 4), ["P0", "P1", "P3", "P5000"]);
        assert_eq!(top(true, 2), ["P2", "P4999"]);

        let sorted = |plan: QueryPlan| {
            let mut refs = locator_refs(engine.execute_query(&plan));
            refs.sort();
            refs
        };
        let range = |lo: &str, hi: &str| {
            sorted(single_query(Predicate::Range {
                field: "name".into(),
                min: Some(RangeBound {
                    value: json!(lo),
                    inclusive: true,
                }),
                max: Some(RangeBound {
                    value: json!(hi),
                    inclusive: false,
                }),
            }))
        };
        assert_eq!(range("n00000", "n00002"), ["P1"]);
        assert_eq!(range("n00003", "n00004"), ["P3", "P5000"]);
        assert_eq!(range("y", "zz"), ["P2"]);
        let prefix = |p: &str| {
            sorted(single_query(Predicate::Prefix {
                field: "name".into(),
                prefix: p.into(),
            }))
        };
        assert_eq!(prefix("a-"), ["P0"]);
        let mut expected: Vec<String> = [1, 3, 4, 5, 6, 7, 8, 9, 5000]
            .iter()
            .map(|i| format!("P{i}"))
            .collect();
        expected.sort();
        assert_eq!(prefix("n0000"), expected);
    }

    let mut engine = IndexEngine::new();
    for i in 0..5000 {
        put(&mut engine, i, &format!("n{i:05}"));
    }
    engine.save_snapshot(false);
    // Unsaved: three cold names go and three names only the delta overlay
    // holds arrive (sorting first, in the middle and last); a new page reuses
    // the cold name n00003, so the overlay holds that sym's posting.
    put(&mut engine, 0, "a-first");
    put(&mut engine, 1, "n00000x");
    put(&mut engine, 2, "z-last");
    put(&mut engine, 5000, "n00003");
    check(&engine);

    let sections: Vec<Vec<u8>> = engine
        .save_snapshot(true)
        .into_iter()
        .map(|(_, bytes)| bytes)
        .collect();
    check(&engine);
    let loaded = IndexEngine::from_snapshot(sections.iter().map(Vec::as_slice)).unwrap();
    check(&loaded);
}

#[test]
fn projected_page_skips_duplicates_before_offset_without_reporting_a_partial_total() {
    let mut engine = IndexEngine::new();
    let entries: Vec<_> = (0..5000)
        .map(|i| {
            entry(
                json!({
                    "tag":"task", "ref":format!("Work@{i}"), "page":"Work",
                    "priority": i / 1000, "done": i % 2 == 0,
                }),
                &["task"],
            )
        })
        .collect();
    engine.replace_page("Work", &entries);
    let mut wire = json!({
        "kind":"single", "pred":{"kind":"tag","tag":"task"},
        "order_by":[{"field":"priority","desc":true},{"field":"done"}],
        "project":[{"field":"priority","alias":"p"}], "distinct":true,
        "offset":1, "limit":2, "omit_total":true
    });
    let execute = |wire: &Value| {
        let plan: QueryPlan = serde_json::from_value(wire.clone()).unwrap();
        serde_json::to_value(engine.execute_query(&plan)).unwrap()
    };
    let page = execute(&wire);
    assert_eq!(page["rows"], json!([{"p":3},{"p":2}]));
    assert!(page.get("total_matched").is_none());
    wire["omit_total"] = json!(false);
    assert_eq!(execute(&wire)["total_matched"], 5);
    wire["omit_total"] = json!(true);
    wire["order_by"] = json!([]);
    wire["offset"] = json!(4);
    assert_eq!(execute(&wire)["rows"], json!([{"p":4}]));
    wire["limit"] = json!(0);
    assert_eq!(execute(&wire)["rows"], json!([]));
}

#[test]
fn limited_ref_order_compares_complete_utf16_refs_and_keeps_ties_stable() {
    let mut engine = IndexEngine::new();
    for (page, refs) in [
        ("Path", vec!["Path@2", "Path@10", "Path", "🚀", "！"]),
        ("Path/child", vec!["Path/child@1"]),
        ("Other", vec!["Path@10"]),
    ] {
        let entries = refs
            .into_iter()
            .map(|r| entry(json!({"ref":r, "page":page, "tag":"card"}), &["card"]))
            .collect::<Vec<_>>();
        engine.replace_page(page, &entries);
    }
    let page = |desc| {
        let plan = serde_json::from_value(json!({
            "kind":"single","pred":{"kind":"tag","tag":"card"},
            "order_by":[{"field":"ref","desc":desc}], "offset":1, "limit":4,
            "project":[{"field":"ref","alias":"r"},{"field":"page","alias":"p"}]
        }))
        .unwrap();
        let QueryResponse::Projected { rows, .. } = engine.execute_query(&plan) else {
            panic!()
        };
        rows.into_iter()
            .map(|r| format!("{}:{}", r["p"].as_str().unwrap(), r["r"].as_str().unwrap()))
            .collect::<Vec<_>>()
    };
    assert_eq!(
        page(false),
        [
            "Path/child:Path/child@1",
            "Path:Path@10",
            "Other:Path@10",
            "Path:Path@2"
        ]
    );
    assert_eq!(
        page(true),
        ["Path:🚀", "Path:Path@2", "Path:Path@10", "Other:Path@10"]
    );
}

#[test]
fn join_projection_uses_the_named_source_or_returns_pairs_for_overflow() {
    let engine = engine_of(json!([["Plan", [
        [{"tag":"page","ref":"Plan","name":"Plan","status":"open"}, ["page"]],
        [{"tag":"task","ref":"Plan@2","page":"Plan","status":"blocked","detail":"x".repeat(150)}, ["task"]],
        [{"tag":"task","ref":"Plan@1","page":"Plan","status":"new"}, ["task"]]
    ]]]));
    let mut plan = equi_plan("t", "task", "page", "p", "page", "name", "t.ref");
    plan["project"] = json!([
        {"alias":"task","field":"t.status"},
        {"alias":"project","field":"p.status"}
    ]);
    let execute =
        |wire: &Value| engine.execute_query(&serde_json::from_value(wire.clone()).unwrap());
    let QueryResponse::Projected { rows, .. } = execute(&plan) else {
        panic!("expected projected rows")
    };
    assert_eq!(
        rows,
        vec![
            json!({"task":"new","project":"open"}),
            json!({"task":"blocked","project":"open"})
        ]
    );
    plan["project"][0]["field"] = json!("t.detail");
    assert!(matches!(execute(&plan), QueryResponse::JoinPairs { .. }));
}

#[test]
fn limited_join_preserves_pair_order_and_only_omits_totals_on_request() {
    for (left, right) in [(3, 5), (257, 257), (257, 261)] {
        let mut engine = IndexEngine::new();
        for (tag, count) in [("task", left), ("project", right)] {
            let entries = (0..count)
                .map(|i| {
                    entry(
                        json!({"tag":tag, "ref":format!("{tag}@{i}"), "key":i%17}),
                        &[tag],
                    )
                })
                .collect::<Vec<_>>();
            engine.replace_page(tag, &entries);
        }
        let mut plan = equi_plan("t", "task", "project", "p", "key", "key", "t.ref");
        plan["order_by"] = json!([]);
        let execute = |wire: &Value| {
            serde_json::to_value(
                engine.execute_query(&serde_json::from_value(wire.clone()).unwrap()),
            )
            .unwrap()
        };
        let all = execute(&plan);
        let tuples = all["tuples"].as_array().unwrap();
        assert!(tuples.len() >= 3);
        plan["offset"] = json!(1);
        plan["limit"] = json!(2);
        let page = execute(&plan);
        assert_eq!(page["total_matched"], tuples.len());
        assert_eq!(page["tuples"], json!(tuples[1..3]));
        plan["omit_total"] = json!(true);
        let limited = execute(&plan);
        assert!(limited.get("total_matched").is_none());
        assert_eq!(limited["tuples"], page["tuples"]);
        plan["limit"] = json!(0);
        assert_eq!(execute(&plan)["tuples"], json!([]));
    }
}

#[test]
fn limited_join_keeps_late_overflow_candidates_for_lua() {
    let engine = engine_of(json!([["Plan", [
        [{"tag":"page","ref":"Plan","key":"a"}, ["page"]],
        [{"tag":"task","ref":"Plan@1","key":"a"}, ["task"]],
        [{"tag":"task","ref":"Plan@2","key":"x".repeat(150)}, ["task"]]
    ]]]));
    let mut plan = equi_plan("t", "task", "page", "p", "key", "key", "t.ref");
    plan["order_by"] = json!([]);
    plan["limit"] = json!(1);
    plan["omit_total"] = json!(true);
    let response = engine.execute_query(&serde_json::from_value(plan).unwrap());
    let QueryResponse::JoinPairs {
        tuples,
        overflow_candidates,
        ..
    } = response
    else {
        panic!()
    };
    assert_eq!(tuples.len(), 1);
    assert_eq!(overflow_candidates.len(), 1);
}

#[test]
fn ordered_join_pages_keep_the_full_count_and_stable_ties() {
    let mut engine = IndexEngine::new();
    for (tag, count) in [("task", 19), ("project", 13)] {
        let entries = (0..count)
            .map(|i| {
                let mut obj = json!({"tag":tag, "ref":format!("{tag}@{i}"), "key":i%2});
                if i % 4 != 0 {
                    obj["priority"] = json!(i % 3);
                }
                entry(obj, &[tag])
            })
            .collect::<Vec<_>>();
        engine.replace_page(tag, &entries);
    }
    let execute =
        |wire: &Value| engine.execute_query(&serde_json::from_value(wire.clone()).unwrap());
    for order in [
        json!([{"field":"t.priority","desc":true,"nulls_first":false},{"field":"p.priority","nulls_first":true}]),
        json!([{"field":"p.ref","desc":true}]),
        json!([{"field":"t.key"}]),
    ] {
        let mut plan = equi_plan("t", "task", "project", "p", "key", "key", "t.ref");
        plan["order_by"] = order;
        let QueryResponse::JoinPairs { tuples: all, .. } = execute(&plan) else {
            panic!()
        };
        assert_eq!(all.len(), 124);
        for (limit, offset) in [(1, 0), (12, 6), (1, 123), (4, 124), (0, 7)] {
            plan["limit"] = json!(limit);
            plan["offset"] = json!(offset);
            let QueryResponse::JoinPairs {
                tuples,
                total_matched,
                ..
            } = execute(&plan)
            else {
                panic!()
            };
            assert_eq!(total_matched, Some(124));
            assert_eq!(tuples, all[offset..(offset + limit).min(124)]);
        }
    }
}

#[test]
fn ordered_join_only_needs_sortable_values_on_matching_rows() {
    let engine = engine_of(json!([["Plan", [
        [{"tag":"page","ref":"Plan","key":"a"}, ["page"]],
        [{"tag":"task","ref":"Plan@1","key":"a","rank":2}, ["task"]],
        [{"tag":"task","ref":"Plan@2","key":"a","rank":1}, ["task"]],
        [{"tag":"task","ref":"Plan@3","key":"b","rank":"x".repeat(150)}, ["task"]]
    ]]]));
    let mut plan = equi_plan("t", "task", "page", "p", "key", "key", "t.rank");
    plan["limit"] = json!(1);
    assert_eq!(
        run(&engine, plan.clone())["tuples"],
        json!([["Plan@2", "Plan"]])
    );
    plan["edges"] = json!([]);
    assert!(matches!(
        engine.execute_query(&serde_json::from_value(plan).unwrap()),
        QueryResponse::OverflowBailout { .. }
    ));
}

#[test]
fn distinct_join_prefix_keeps_the_best_representative_and_all_late_columns() {
    let engine = engine_of(json!([["Plan", [
        [{"tag":"page","ref":"Plan","name":"Plan"}, ["page"]],
        [{"tag":"task","ref":"Plan@1","page":"Plan","status":"a","rank":9}, ["task"]],
        [{"tag":"task","ref":"Plan@2","page":"Plan","status":"a","rank":8}, ["task"]],
        [{"tag":"task","ref":"Plan@3","page":"Plan","status":"b","rank":4}, ["task"]],
        [{"tag":"task","ref":"Plan@4","page":"Plan","status":"c","rank":4}, ["task"]],
        [{"tag":"task","ref":"Plan@5","page":"Plan","status":"a","rank":1,"due":2}, ["task"]]
    ]]]));
    let mut plan = equi_plan("t", "task", "page", "p", "page", "name", "t.rank");
    plan["project"] = json!([{"field":"t.status","alias":"s"}]);
    plan["omit_total"] = json!(true);
    plan["distinct_limit"] = json!(2);
    for order in [json!([{"field":"t.rank"}]), json!([])] {
        plan["order_by"] = order;
        assert_eq!(
            run(&engine, plan.clone())["rows"],
            json!([{"s":"a"},{"s":"b"}])
        );
    }
    plan["project"] = json!([{"field":"t.status","alias":"s"},{"field":"t.due","alias":"due"}]);
    let result = run(&engine, plan);
    assert_eq!(result["rows"][4]["due"], 2);
}

#[test]
fn scalar_groups_and_distinct_follow_first_matching_document_across_edits() {
    let mut engine = IndexEngine::new();
    let entries: Vec<_> = (0..6000)
        .map(|i| {
            let mut task =
                json!({"tag":"task","ref":format!("Work@{i}"),"page":"Work","done":i%2==0});
            if i % 6 != 3 {
                task["status"] = json!(if i % 6 < 3 { "z" } else { "a" });
            }
            entry(task, &["task"])
        })
        .collect();
    engine.replace_page("Work", &entries);
    let ordered: QueryPlan = serde_json::from_value(json!({
        "kind":"single","pred":{"kind":"tag","tag":"task"},
        "order_by":[{"field":"tag"},{"field":"status","desc":true,"nulls_first":true}],
        "offset":999,"limit":3
    }))
    .unwrap();
    assert_eq!(
        locator_refs(engine.execute_query(&ordered)),
        ["Work@5997", "Work@0", "Work@1"]
    );

    let check = |engine: &IndexEngine, expected: Value, n: u32| {
        let pred = json!({"kind":"and","preds":[{"kind":"tag","tag":"task"},{"kind":"eq","field":"done","value":false}]});
        let execute = |wire: Value| {
            serde_json::to_value(engine.execute_query(&serde_json::from_value(wire).unwrap()))
                .unwrap()
        };
        let distinct = execute(
            json!({"kind":"single","pred":pred,"distinct":true,"project":[{"field":"status","alias":"s"}]}),
        );
        assert_eq!(distinct["rows"], expected);
        assert_eq!(distinct["total_matched"], 3);
        let groups = execute(
            json!({"kind":"single","pred":pred,"group_by":["status"],"aggregates":[{"op":"count","alias":"n"},{"op":"count","field":"status","alias":"present"}]}),
        );
        for (i, row) in expected.as_array().unwrap().iter().enumerate() {
            let g = &groups["groups"][i];
            assert_eq!(g["key"], row["s"]);
            assert_eq!(g["n"], if row["s"] == "z" { n } else { 1000 });
            assert_eq!(
                g["present"],
                if row["s"].is_null() {
                    json!(0)
                } else {
                    g["n"].clone()
                }
            );
        }
    };
    check(&engine, json!([{"s":"z"},{"s":null},{"s":"a"}]), 1000);
    let sections = engine.save_snapshot(true);
    let mut loaded =
        IndexEngine::from_snapshot(sections.iter().map(|(_, data)| data.as_slice())).unwrap();
    loaded.delete_object("Work", "task", "Work@1");
    check(&loaded, json!([{"s":null},{"s":"a"},{"s":"z"}]), 999);
}
