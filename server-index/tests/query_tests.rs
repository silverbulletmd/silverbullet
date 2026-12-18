use serde_json::{json, Value};
use silverbullet_index::{
    AggregateOp, AggregateSelect, CompareOp, HavingPredicate, IndexEngine, IndexEntry, JoinEdge,
    JoinMode, JoinQuery, JoinSource, OrderBySpec, Output, Predicate, ProjectField, QueryPlan,
    QueryResponse, RangeBound, SingleQuery,
};
use std::collections::HashSet;

fn entry(obj: Value, tags: &[&str]) -> IndexEntry {
    IndexEntry {
        object: obj,
        indexed_tags: tags.iter().map(|s| (*s).to_string()).collect(),
    }
}

fn single_query(pred: Predicate) -> QueryPlan {
    QueryPlan::Single(SingleQuery {
        pred,
        ..Default::default()
    })
}

fn locator_refs(res: QueryResponse) -> Vec<String> {
    match res {
        QueryResponse::Locators { docs, .. } => docs.into_iter().map(|d| d.r#ref).collect(),
        other => panic!("expected Locators, got {other:?}"),
    }
}

#[test]
fn test_predicates_and_falsy_semantics() {
    let mut engine = IndexEngine::new();
    engine.replace_page(
        "Projects/Alpha",
        &[
            entry(
                json!({
                    "tag": "page",
                    "ref": "Projects/Alpha",
                    "page": "Projects/Alpha",
                    "name": "Projects/Alpha",
                    "tags": ["page", "active"],
                    "status": "open",
                    "priority": 1,
                    "archived": false,
                    "ilinks": ["People/Alice", "Notes/Spec"],
                    "due": "2026-05-01",
                    "lastModified": 1000,
                }),
                &["page", "active"],
            ),
            entry(
                json!({
                    "tag": "task",
                    "ref": "Projects/Alpha@10",
                    "page": "Projects/Alpha",
                    "done": false,
                    "priority": 2,
                    "status": ["open"],
                    "ilinks": ["People/Bob"],
                    "due": "2026-03-15",
                    "lastModified": 2000,
                }),
                &["task"],
            ),
        ],
    );
    engine.replace_page(
        "Library/Core",
        &[entry(
            json!({
                "tag": "page",
                "ref": "Library/Core",
                "page": "Library/Core",
                "name": "Library/Core",
                "tags": ["page"],
                "status": "closed",
                "priority": 3,
                "archived": true,
                "ilinks": [],
                "due": "2026-01-10",
                "lastModified": 3000,
            }),
            &["page"],
        )],
    );

    // Tag vs RootTag
    let tag_page: HashSet<_> =
        locator_refs(engine.execute_query(&single_query(Predicate::Tag { tag: "page".into() })))
            .into_iter()
            .collect();
    assert_eq!(
        tag_page,
        HashSet::from(["Projects/Alpha".into(), "Library/Core".into()])
    );

    let tag_active = locator_refs(engine.execute_query(&single_query(Predicate::Tag {
        tag: "active".into(),
    })));
    assert_eq!(tag_active, vec!["Projects/Alpha"]);

    let root_active = locator_refs(engine.execute_query(&single_query(Predicate::RootTag {
        tag: "active".into(),
    })));
    assert!(root_active.is_empty());

    // Eq on scalar vs array holding same string ("status": ["open"] must NOT match Eq)
    let eq_open = locator_refs(engine.execute_query(&single_query(Predicate::Eq {
        field: "status".into(),
        value: json!("open"),
    })));
    assert_eq!(eq_open, vec!["Projects/Alpha"]);

    // Includes matches array but NOT scalar string
    let inc_open = locator_refs(engine.execute_query(&single_query(Predicate::Includes {
        field: "status".into(),
        value: json!("open"),
    })));
    assert_eq!(inc_open, vec!["Projects/Alpha@10"]);

    let inc_alice = locator_refs(engine.execute_query(&single_query(Predicate::Includes {
        field: "ilinks".into(),
        value: json!("People/Alice"),
    })));
    assert_eq!(inc_alice, vec!["Projects/Alpha"]);

    // Ne includes missing field (task has no `archived` field, Library/Core has `archived: true`, Alpha has `archived: false`)
    let ne_false: HashSet<_> = locator_refs(engine.execute_query(&single_query(Predicate::Ne {
        field: "archived".into(),
        value: json!(false),
    })))
    .into_iter()
    .collect();
    assert_eq!(
        ne_false,
        HashSet::from(["Projects/Alpha@10".into(), "Library/Core".into()])
    );

    // Truthy vs Falsy (Falsy matches BOTH `false` and missing field!)
    let truthy_archived = locator_refs(engine.execute_query(&single_query(Predicate::Truthy {
        field: "archived".into(),
    })));
    assert_eq!(truthy_archived, vec!["Library/Core"]);

    let falsy_archived: HashSet<_> =
        locator_refs(engine.execute_query(&single_query(Predicate::Falsy {
            field: "archived".into(),
        })))
        .into_iter()
        .collect();
    assert_eq!(
        falsy_archived,
        HashSet::from(["Projects/Alpha".into(), "Projects/Alpha@10".into()])
    );

    // Prefix on built-in `name` + Not
    let lib_pages = locator_refs(engine.execute_query(&single_query(Predicate::Prefix {
        field: "name".into(),
        prefix: "Library/".into(),
    })));
    assert_eq!(lib_pages, vec!["Library/Core"]);

    let non_lib_pages: HashSet<_> =
        locator_refs(engine.execute_query(&single_query(Predicate::And {
            preds: vec![
                Predicate::RootTag { tag: "page".into() },
                Predicate::Not {
                    pred: Box::new(Predicate::Prefix {
                        field: "name".into(),
                        prefix: "Library/".into(),
                    }),
                },
            ],
        })))
        .into_iter()
        .collect();
    assert_eq!(non_lib_pages, HashSet::from(["Projects/Alpha".into()]));

    // String Range
    let due_range: HashSet<_> =
        locator_refs(engine.execute_query(&single_query(Predicate::Range {
            field: "due".into(),
            min: Some(RangeBound {
                value: json!("2026-02-01"),
                inclusive: true,
            }),
            max: Some(RangeBound {
                value: json!("2026-04-01"),
                inclusive: false,
            }),
        })))
        .into_iter()
        .collect();
    assert_eq!(due_range, HashSet::from(["Projects/Alpha@10".into()]));

    // Numeric Range + monotonic forward-only `lastModified` Eq and Range
    let prio_range: HashSet<_> =
        locator_refs(engine.execute_query(&single_query(Predicate::Range {
            field: "priority".into(),
            min: Some(RangeBound {
                value: json!(1),
                inclusive: false,
            }),
            max: Some(RangeBound {
                value: json!(3),
                inclusive: true,
            }),
        })))
        .into_iter()
        .collect();
    assert_eq!(
        prio_range,
        HashSet::from(["Projects/Alpha@10".into(), "Library/Core".into()])
    );

    let lm_eq = locator_refs(engine.execute_query(&single_query(Predicate::Eq {
        field: "lastModified".into(),
        value: json!(2000),
    })));
    assert_eq!(lm_eq, vec!["Projects/Alpha@10"]);

    let lm_range = locator_refs(engine.execute_query(&single_query(Predicate::Range {
        field: "lastModified".into(),
        min: Some(RangeBound {
            value: json!(1500),
            inclusive: true,
        }),
        max: Some(RangeBound {
            value: json!(2500),
            inclusive: true,
        }),
    })));
    assert_eq!(lm_range, vec!["Projects/Alpha@10"]);

    // Or + ref equality/prefix
    let or_res: HashSet<_> = locator_refs(engine.execute_query(&single_query(Predicate::Or {
        preds: vec![
            Predicate::Eq {
                field: "ref".into(),
                value: json!("Projects/Alpha@10"),
            },
            Predicate::Prefix {
                field: "ref".into(),
                prefix: "Library/".into(),
            },
        ],
    })))
    .into_iter()
    .collect();
    assert_eq!(
        or_res,
        HashSet::from(["Projects/Alpha@10".into(), "Library/Core".into()])
    );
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
            assert_eq!(total_matched, 3);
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
    // 1. 2-way equi-join <= 256 (index nested-loop) and > 256 (interned-u32 hash join)
    let run_equi = |count: usize| -> Vec<(String, String)> {
        let mut engine = IndexEngine::new();
        for i in 0..count {
            let page = format!("P{i}");
            let dept = format!("dept-{}", i % 20);
            engine.replace_page(
                &page,
                &[
                    entry(
                        json!({ "tag": "emp", "ref": format!("{page}@1"), "page": page, "dept": dept }),
                        &["emp"],
                    ),
                    entry(
                        json!({ "tag": "dept", "ref": format!("{page}@2"), "page": page, "code": format!("dept-{i}") }),
                        &["dept"],
                    ),
                ],
            );
        }
        let q = QueryPlan::Join(JoinQuery {
            sources: vec![
                JoinSource {
                    alias: "e".into(),
                    pred: Predicate::Tag { tag: "emp".into() },
                },
                JoinSource {
                    alias: "d".into(),
                    pred: Predicate::Tag { tag: "dept".into() },
                },
            ],
            edges: vec![JoinEdge {
                left_source: 0,
                left_field: "dept".into(),
                right_source: 1,
                right_field: "code".into(),
                mode: JoinMode::Eq,
            }],
            order_by: vec![OrderBySpec {
                field: "e.ref".into(),
                desc: false,
                nulls_first: None,
            }],
            limit: None,
            offset: 0,
        });
        match engine.execute_query(&q) {
            QueryResponse::JoinPairs {
                tuples,
                overflow_candidates,
                ..
            } => {
                assert!(overflow_candidates.is_empty());
                tuples
                    .into_iter()
                    .map(|t| (t[0].r#ref.clone(), t[1].r#ref.clone()))
                    .collect()
            }
            other => panic!("expected JoinPairs, got {other:?}"),
        }
    };

    let small_equi = run_equi(40);
    assert_eq!(small_equi.len(), 40);
    let large_equi = run_equi(300);
    assert_eq!(large_equi.len(), 300);

    // 2. Array-containment join + Prefix join + 3-way greedy cardinality-ordered join
    let mut engine = IndexEngine::new();
    engine.replace_page(
        "Projects/Alpha",
        &[
            entry(
                json!({
                    "tag": "page",
                    "ref": "Projects/Alpha",
                    "page": "Projects/Alpha",
                    "name": "Projects/Alpha",
                    "status": "active",
                    "owner": "People/Alice",
                }),
                &["page"],
            ),
            entry(
                json!({
                    "tag": "task",
                    "ref": "Projects/Alpha@10",
                    "page": "Projects/Alpha",
                    "done": false,
                    "ilinks": ["Projects/Alpha", "People/Alice"],
                }),
                &["task"],
            ),
        ],
    );
    engine.replace_page(
        "Projects/Alpha/Sub",
        &[entry(
            json!({
                "tag": "task",
                "ref": "Projects/Alpha/Sub@20",
                "page": "Projects/Alpha/Sub",
                "done": false,
                "ilinks": ["People/Alice"],
            }),
            &["task"],
        )],
    );
    engine.replace_page(
        "People/Alice",
        &[entry(
            json!({
                "tag": "person",
                "ref": "People/Alice",
                "page": "People/Alice",
                "name": "People/Alice",
            }),
            &["person"],
        )],
    );
    // Add unrelated tasks so task cardinality > person/page cardinality
    for i in 0..30 {
        let p = format!("Inbox/Note{i}");
        engine.replace_page(
            &p,
            &[entry(
                json!({
                    "tag": "task",
                    "ref": format!("{p}@1"),
                    "page": p,
                    "done": false,
                    "ilinks": [],
                }),
                &["task"],
            )],
        );
    }

    // Array-containment join: includes(t.ilinks, p.name)
    let arr_join = QueryPlan::Join(JoinQuery {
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
            left_field: "ilinks".into(),
            right_source: 1,
            right_field: "name".into(),
            mode: JoinMode::LeftIncludesRight,
        }],
        order_by: Vec::new(),
        limit: None,
        offset: 0,
    });
    match engine.execute_query(&arr_join) {
        QueryResponse::JoinPairs { tuples, .. } => {
            assert_eq!(tuples.len(), 1);
            assert_eq!(tuples[0][0].r#ref, "Projects/Alpha@10");
            assert_eq!(tuples[0][1].r#ref, "Projects/Alpha");
        }
        other => panic!("expected JoinPairs, got {other:?}"),
    }

    // Prefix join: startsWith(t.page, p.name)
    let prefix_join = QueryPlan::Join(JoinQuery {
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
        order_by: vec![OrderBySpec {
            field: "t.ref".into(),
            desc: false,
            nulls_first: None,
        }],
        limit: None,
        offset: 0,
    });
    match engine.execute_query(&prefix_join) {
        QueryResponse::JoinPairs { tuples, .. } => {
            let pairs: Vec<_> = tuples
                .into_iter()
                .map(|t| (t[0].r#ref.clone(), t[1].r#ref.clone()))
                .collect();
            assert_eq!(
                pairs,
                vec![
                    ("Projects/Alpha/Sub@20".into(), "Projects/Alpha".into()),
                    ("Projects/Alpha@10".into(), "Projects/Alpha".into()),
                ]
            );
        }
        other => panic!("expected JoinPairs, got {other:?}"),
    }

    // 3-way join: task (32 docs), page (1 doc), person (1 doc)
    // Edges: startsWith(t.page, p.name) AND p.owner == u.name
    let three_way = QueryPlan::Join(JoinQuery {
        sources: vec![
            JoinSource {
                alias: "t".into(),
                pred: Predicate::Tag { tag: "task".into() },
            },
            JoinSource {
                alias: "p".into(),
                pred: Predicate::And {
                    preds: vec![
                        Predicate::Tag { tag: "page".into() },
                        Predicate::Eq {
                            field: "status".into(),
                            value: json!("active"),
                        },
                    ],
                },
            },
            JoinSource {
                alias: "u".into(),
                pred: Predicate::Tag {
                    tag: "person".into(),
                },
            },
        ],
        edges: vec![
            JoinEdge {
                left_source: 0,
                left_field: "page".into(),
                right_source: 1,
                right_field: "name".into(),
                mode: JoinMode::LeftPrefixRight,
            },
            JoinEdge {
                left_source: 1,
                left_field: "owner".into(),
                right_source: 2,
                right_field: "name".into(),
                mode: JoinMode::Eq,
            },
        ],
        order_by: vec![OrderBySpec {
            field: "t.ref".into(),
            desc: false,
            nulls_first: None,
        }],
        limit: None,
        offset: 0,
    });
    match engine.execute_query(&three_way) {
        QueryResponse::JoinPairs { tuples, .. } => {
            assert_eq!(tuples.len(), 2);
            assert_eq!(tuples[0][0].r#ref, "Projects/Alpha/Sub@20");
            assert_eq!(tuples[0][1].r#ref, "Projects/Alpha");
            assert_eq!(tuples[0][2].r#ref, "People/Alice");
            assert_eq!(tuples[1][0].r#ref, "Projects/Alpha@10");
        }
        other => panic!("expected JoinPairs, got {other:?}"),
    }

    // 3. RightIncludesLeft + numeric equi-join (including negative floats and -0.0/0.0) + join overflow
    let mut j_engine = IndexEngine::new();
    let long_tag = "t".repeat(120);
    j_engine.replace_page(
        "J",
        &[
            entry(
                json!({ "tag": "left", "ref": "J@1", "page": "J", "key": -2.5, "label": "alpha" }),
                &["left"],
            ),
            entry(
                json!({ "tag": "left", "ref": "J@2", "page": "J", "key": -0.0, "label": "beta" }),
                &["left"],
            ),
            entry(
                json!({ "tag": "left", "ref": "J@3", "page": "J", "key": 10, "label": long_tag }),
                &["left"],
            ),
            entry(
                json!({ "tag": "right", "ref": "J@10", "page": "J", "num": -2.5, "labels": ["alpha", "gamma"] }),
                &["right"],
            ),
            entry(
                json!({ "tag": "right", "ref": "J@11", "page": "J", "num": 0.0, "labels": ["delta"] }),
                &["right"],
            ),
        ],
    );

    let num_equi = QueryPlan::Join(JoinQuery {
        sources: vec![
            JoinSource {
                alias: "l".into(),
                pred: Predicate::Tag { tag: "left".into() },
            },
            JoinSource {
                alias: "r".into(),
                pred: Predicate::Tag {
                    tag: "right".into(),
                },
            },
        ],
        edges: vec![JoinEdge {
            left_source: 0,
            left_field: "key".into(),
            right_source: 1,
            right_field: "num".into(),
            mode: JoinMode::Eq,
        }],
        order_by: vec![OrderBySpec {
            field: "l.ref".into(),
            desc: false,
            nulls_first: None,
        }],
        limit: None,
        offset: 0,
    });
    match j_engine.execute_query(&num_equi) {
        QueryResponse::JoinPairs { tuples, .. } => {
            let pairs: Vec<_> = tuples
                .into_iter()
                .map(|t| (t[0].r#ref.clone(), t[1].r#ref.clone()))
                .collect();
            assert_eq!(
                pairs,
                vec![("J@1".into(), "J@10".into()), ("J@2".into(), "J@11".into()),]
            );
        }
        other => panic!("expected JoinPairs, got {other:?}"),
    }

    let right_inc = QueryPlan::Join(JoinQuery {
        sources: vec![
            JoinSource {
                alias: "l".into(),
                pred: Predicate::Tag { tag: "left".into() },
            },
            JoinSource {
                alias: "r".into(),
                pred: Predicate::Tag {
                    tag: "right".into(),
                },
            },
        ],
        edges: vec![JoinEdge {
            left_source: 0,
            left_field: "label".into(),
            right_source: 1,
            right_field: "labels".into(),
            mode: JoinMode::RightIncludesLeft,
        }],
        order_by: Vec::new(),
        limit: None,
        offset: 0,
    });
    match j_engine.execute_query(&right_inc) {
        QueryResponse::JoinPairs {
            tuples,
            overflow_candidates,
            ..
        } => {
            assert_eq!(tuples.len(), 1);
            assert_eq!(tuples[0][0].r#ref, "J@1");
            assert_eq!(tuples[0][1].r#ref, "J@10");
            // J@3 overflows on `label`, so it conservatively pairs with J@10 and J@11 in overflow_candidates
            assert_eq!(overflow_candidates.len(), 2);
            assert!(overflow_candidates.iter().all(|t| t[0].r#ref == "J@3"));
        }
        other => panic!("expected JoinPairs, got {other:?}"),
    }
}

#[test]
fn test_serde_wire_format_demoted_fields_and_count_only() {
    let mut engine = IndexEngine::new();
    for i in 0..2100u32 {
        let p = format!("Item/{i:04}");
        engine.replace_page(
            &p,
            &[entry(
                json!({
                    "tag": "item",
                    "ref": p,
                    "page": p,
                    "uid": format!("u-{i:04}"),
                    "bucket": if i % 2 == 0 { "even" } else { "odd" },
                    "score": i,
                }),
                &["item"],
            )],
        );
    }
    assert!(engine.field_index("uid").unwrap().is_demoted_forward_only());

    // Demoted field Eq, Prefix, Range, and CountOnly
    let demoted_eq = locator_refs(engine.execute_query(&single_query(Predicate::Eq {
        field: "uid".into(),
        value: json!("u-0420"),
    })));
    assert_eq!(demoted_eq, vec!["Item/0420"]);

    let demoted_range = locator_refs(engine.execute_query(&single_query(Predicate::Range {
        field: "uid".into(),
        min: Some(RangeBound {
            value: json!("u-2098"),
            inclusive: true,
        }),
        max: None,
    })));
    assert_eq!(demoted_range, vec!["Item/2098", "Item/2099"]);

    let count_q = QueryPlan::Single(SingleQuery {
        pred: Predicate::Eq {
            field: "bucket".into(),
            value: json!("even"),
        },
        output: Output::Count,
        ..Default::default()
    });
    match engine.execute_query(&count_q) {
        QueryResponse::Count {
            count,
            overflow_candidates,
        } => {
            assert_eq!(count, 1050);
            assert!(overflow_candidates.is_empty());
        }
        other => panic!("expected Count, got {other:?}"),
    }

    // Serde tagged JSON round-trip check for QueryPlan and QueryResponse
    let json_plan = serde_json::to_value(&count_q).unwrap();
    assert_eq!(json_plan["kind"], "single");
    assert_eq!(json_plan["pred"]["kind"], "eq");
    let decoded_plan: QueryPlan = serde_json::from_value(json_plan).unwrap();
    assert_eq!(decoded_plan, count_q);

    let resp = engine.execute_query(&decoded_plan);
    let json_resp = serde_json::to_value(&resp).unwrap();
    assert_eq!(json_resp["kind"], "count");
    assert_eq!(json_resp["count"], 1050);
    let decoded_resp: QueryResponse = serde_json::from_value(json_resp).unwrap();
    assert_eq!(decoded_resp, resp);
}

#[test]
fn test_short_circuit_and_or_with_overflow_under_strict_errors() {
    let mut engine = IndexEngine::new();
    let long_note = "n".repeat(150);
    engine.replace_page(
        "Flow",
        &[
            // Flow@1: `note` overflows, `due` is missing (nil)
            entry(
                json!({ "tag": "task", "ref": "Flow@1", "page": "Flow", "note": long_note }),
                &["task"],
            ),
            // Flow@2: short `note`, valid string `due`
            entry(
                json!({ "tag": "task", "ref": "Flow@2", "page": "Flow", "note": "absent", "due": "2026-01-01" }),
                &["task"],
            ),
            // Flow@3: `due` is an overflowing nested object `{}`
            entry(
                json!({ "tag": "task", "ref": "Flow@3", "page": "Flow", "note": "ok", "due": { "nested": 1 } }),
                &["task"],
            ),
        ],
    );

    // 1. `And([Eq("note", "absent"), Range("due", max: "2026-12-31")])` with `strict_errors: true`
    // Flow@1 overflows on `note` and has missing `due`: must NOT raise ErrorBailout AND must NOT be dropped.
    let and_q = QueryPlan::Single(SingleQuery {
        pred: Predicate::And {
            preds: vec![
                Predicate::Eq {
                    field: "note".into(),
                    value: json!("absent"),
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
        strict_errors: true,
        ..Default::default()
    });
    match engine.execute_query(&and_q) {
        QueryResponse::Locators {
            docs,
            overflow_candidates,
            ..
        } => {
            let doc_refs: Vec<_> = docs.into_iter().map(|d| d.r#ref).collect();
            let ov_refs: HashSet<_> = overflow_candidates.into_iter().map(|d| d.r#ref).collect();
            assert_eq!(doc_refs, vec!["Flow@2"]);
            assert!(ov_refs.contains("Flow@1"));
        }
        other => panic!("expected Locators without ErrorBailout, got {other:?}"),
    }

    // 2. `Or([Eq("note", "x"), Range("due", max: "2026-12-31")])` over only Flow@1 (overflows `note`, nil `due`):
    // Must NOT fire ErrorBailout on Flow@1, and must keep Flow@1 in overflow_candidates.
    let mut ov_only = IndexEngine::new();
    ov_only.replace_page(
        "Ov",
        &[entry(
            json!({ "tag": "task", "ref": "Ov@1", "page": "Ov", "note": long_note }),
            &["task"],
        )],
    );
    let or_ov = QueryPlan::Single(SingleQuery {
        pred: Predicate::Or {
            preds: vec![
                Predicate::Eq {
                    field: "note".into(),
                    value: json!("x"),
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
        strict_errors: true,
        ..Default::default()
    });
    match ov_only.execute_query(&or_ov) {
        QueryResponse::Locators {
            docs,
            overflow_candidates,
            ..
        } => {
            assert!(docs.is_empty());
            let ov_refs: Vec<_> = overflow_candidates.into_iter().map(|d| d.r#ref).collect();
            assert_eq!(ov_refs, vec!["Ov@1"]);
        }
        other => panic!("expected Locators with Ov@1 in overflow, got {other:?}"),
    }

    // 3. `Or([Range("due", ...), Tag("task")])` where Flow@3 has overflowing object `due`:
    // Left branch may throw in Lua, so Tag("task") must NOT strip Flow@3 from overflow into confirmed.
    let or_throw_left = QueryPlan::Single(SingleQuery {
        pred: Predicate::Or {
            preds: vec![
                Predicate::Range {
                    field: "due".into(),
                    min: None,
                    max: Some(RangeBound {
                        value: json!("2026-12-31"),
                        inclusive: false,
                    }),
                },
                Predicate::Tag { tag: "task".into() },
            ],
        },
        strict_errors: true,
        ..Default::default()
    });
    // Narrow to Flow@2 + Flow@3 (Flow@1 would rightfully trigger ErrorBailout on Range since due is nil)
    let mut two_doc = IndexEngine::new();
    two_doc.replace_page(
        "Flow",
        &[
            entry(
                json!({ "tag": "task", "ref": "Flow@2", "page": "Flow", "due": "2026-01-01" }),
                &["task"],
            ),
            entry(
                json!({ "tag": "task", "ref": "Flow@3", "page": "Flow", "due": { "nested": 1 } }),
                &["task"],
            ),
        ],
    );
    match two_doc.execute_query(&or_throw_left) {
        QueryResponse::Locators {
            docs,
            overflow_candidates,
            ..
        } => {
            let doc_refs: Vec<_> = docs.into_iter().map(|d| d.r#ref).collect();
            let ov_refs: Vec<_> = overflow_candidates.into_iter().map(|d| d.r#ref).collect();
            assert_eq!(doc_refs, vec!["Flow@2"]);
            assert_eq!(ov_refs, vec!["Flow@3"]);
        }
        other => panic!("expected Flow@3 in overflow_candidates, got {other:?}"),
    }

    // 4. `And([Range("due", ...), Tag("nonexistent")])` on Flow@3 (overflowing object `due`):
    // Left branch may throw in Lua, so Tag("nonexistent") must NOT prune Flow@3 from overflow.
    let and_throw_left = QueryPlan::Single(SingleQuery {
        pred: Predicate::And {
            preds: vec![
                Predicate::Range {
                    field: "due".into(),
                    min: None,
                    max: Some(RangeBound {
                        value: json!("2026-12-31"),
                        inclusive: false,
                    }),
                },
                Predicate::Tag {
                    tag: "nonexistent".into(),
                },
            ],
        },
        strict_errors: true,
        ..Default::default()
    });
    match two_doc.execute_query(&and_throw_left) {
        QueryResponse::Locators {
            docs,
            overflow_candidates,
            ..
        } => {
            assert!(docs.is_empty());
            let ov_refs: Vec<_> = overflow_candidates.into_iter().map(|d| d.r#ref).collect();
            assert_eq!(ov_refs, vec!["Flow@3"]);
        }
        other => panic!("expected Flow@3 in overflow_candidates, got {other:?}"),
    }

    // 5. Non-throwing left branch `Or([Eq("note", "x"), Tag("task")])` CAN promote Ov@1 to confirmed.
    let or_safe_left = QueryPlan::Single(SingleQuery {
        pred: Predicate::Or {
            preds: vec![
                Predicate::Eq {
                    field: "note".into(),
                    value: json!("x"),
                },
                Predicate::Tag { tag: "task".into() },
            ],
        },
        strict_errors: true,
        ..Default::default()
    });
    match ov_only.execute_query(&or_safe_left) {
        QueryResponse::Locators {
            docs,
            overflow_candidates,
            ..
        } => {
            assert_eq!(
                docs.into_iter().map(|d| d.r#ref).collect::<Vec<_>>(),
                vec!["Ov@1"]
            );
            assert!(overflow_candidates.is_empty());
        }
        other => panic!("expected Ov@1 promoted to confirmed, got {other:?}"),
    }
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
    let mut engine = IndexEngine::new();
    engine.replace_page(
        "P1",
        &[
            entry(
                json!({
                    "tag": "page",
                    "ref": "P1",
                    "name": "P1",
                }),
                &["page", "item"],
            ),
            entry(
                json!({
                    "tag": "task",
                    "ref": "P1@10",
                    "page": "P1",
                    "done": false,
                }),
                &["task", "item"],
            ),
        ],
    );
    engine.replace_page(
        "P2",
        &[
            entry(
                json!({
                    "tag": "page",
                    "ref": "P2",
                    "name": "P2",
                    "page": null,
                }),
                &["page", "item"],
            ),
            entry(
                json!({
                    "tag": "task",
                    "ref": "P2@20",
                    "page": "OtherPage",
                    "done": false,
                }),
                &["task", "item"],
            ),
            entry(
                json!({
                    "tag": "task",
                    "ref": "P2@30",
                    "page": 42,
                    "done": false,
                }),
                &["task", "item"],
            ),
        ],
    );

    // 1. `page == nil` confirms P1 and P2 (page objects), excludes P1@10, routes weird `.page` to overflow.
    match engine.execute_query(&single_query(Predicate::Eq {
        field: "page".into(),
        value: json!(null),
    })) {
        QueryResponse::Locators {
            docs,
            overflow_candidates,
            ..
        } => {
            let mut refs: Vec<_> = docs.into_iter().map(|d| d.r#ref).collect();
            refs.sort();
            assert_eq!(refs, vec!["P1", "P2"]);
            let mut ov_refs: Vec<_> = overflow_candidates.into_iter().map(|d| d.r#ref).collect();
            ov_refs.sort();
            assert_eq!(ov_refs, vec!["P2@20", "P2@30"]);
        }
        other => panic!("unexpected {other:?}"),
    }

    // 2. `page == "P1"` matches only P1@10 (not P1 page object), routes weird `.page` to overflow.
    match engine.execute_query(&single_query(Predicate::Eq {
        field: "page".into(),
        value: json!("P1"),
    })) {
        QueryResponse::Locators {
            docs,
            overflow_candidates,
            ..
        } => {
            assert_eq!(docs.len(), 1);
            assert_eq!(docs[0].r#ref, "P1@10");
            assert_eq!(overflow_candidates.len(), 2);
        }
        other => panic!("unexpected {other:?}"),
    }

    // 3. `page ~= "P1"` matches P1 and P2 (nil ~= "P1" is true), excludes P1@10.
    match engine.execute_query(&single_query(Predicate::Ne {
        field: "page".into(),
        value: json!("P1"),
    })) {
        QueryResponse::Locators {
            docs,
            overflow_candidates,
            ..
        } => {
            let mut refs: Vec<_> = docs.into_iter().map(|d| d.r#ref).collect();
            refs.sort();
            assert_eq!(refs, vec!["P1", "P2"]);
            assert_eq!(overflow_candidates.len(), 2);
        }
        other => panic!("unexpected {other:?}"),
    }

    // 4. `truthy("page")` / `falsy("page")`
    match engine.execute_query(&single_query(Predicate::Truthy {
        field: "page".into(),
    })) {
        QueryResponse::Locators {
            docs,
            overflow_candidates,
            ..
        } => {
            assert_eq!(
                docs.iter().map(|d| d.r#ref.as_str()).collect::<Vec<_>>(),
                vec!["P1@10"]
            );
            assert_eq!(overflow_candidates.len(), 2);
        }
        other => panic!("unexpected {other:?}"),
    }
    match engine.execute_query(&single_query(Predicate::Falsy {
        field: "page".into(),
    })) {
        QueryResponse::Locators {
            docs,
            overflow_candidates,
            ..
        } => {
            let mut refs: Vec<_> = docs.into_iter().map(|d| d.r#ref).collect();
            refs.sort();
            assert_eq!(refs, vec!["P1", "P2"]);
            assert_eq!(overflow_candidates.len(), 2);
        }
        other => panic!("unexpected {other:?}"),
    }

    // 5. Strict `startsWith(p.page, "P")` on page object returns ErrorBailout.
    assert!(matches!(
        engine.execute_query(&QueryPlan::Single(SingleQuery {
            pred: Predicate::And {
                preds: vec![
                    Predicate::RootTag { tag: "page".into() },
                    Predicate::Prefix {
                        field: "page".into(),
                        prefix: "P".into(),
                    },
                ],
            },
            strict_errors: true,
            ..Default::default()
        })),
        QueryResponse::ErrorBailout { .. }
    ));

    // 6. Projection of `page` returns null for absent `.page`.
    match engine.execute_query(&QueryPlan::Single(SingleQuery {
        pred: Predicate::RootTag { tag: "page".into() },
        order_by: vec![OrderBySpec {
            field: "name".into(),
            desc: false,
            nulls_first: None,
        }],
        output: Output::Project(vec![
            ProjectField {
                alias: "name".into(),
                field: "name".into(),
            },
            ProjectField {
                alias: "pg".into(),
                field: "page".into(),
            },
        ]),
        strict_errors: true,
        ..Default::default()
    })) {
        QueryResponse::Projected { rows, .. } => {
            assert_eq!(
                rows,
                vec![
                    json!({ "name": "P1", "pg": null }),
                    json!({ "name": "P2", "pg": null }),
                ]
            );
        }
        other => panic!("unexpected {other:?}"),
    }

    // 7. `order_by` on `page` over weird custom `.page` returns OverflowBailout.
    assert!(matches!(
        engine.execute_query(&QueryPlan::Single(SingleQuery {
            pred: Predicate::Tag { tag: "item".into() },
            order_by: vec![OrderBySpec {
                field: "page".into(),
                desc: false,
                nulls_first: None,
            }],
            strict_errors: true,
            ..Default::default()
        })),
        QueryResponse::OverflowBailout { .. }
    ));

    // 8. `group_by` + `count(page)` ignores absent `.page` and groups absent `.page` under null.
    match engine.execute_query(&QueryPlan::Single(SingleQuery {
        pred: Predicate::And {
            preds: vec![
                Predicate::Tag { tag: "item".into() },
                Predicate::Ne {
                    field: "page".into(),
                    value: json!("OtherPage"),
                },
            ],
        },
        output: Output::Group {
            by: vec!["page".into()],
            aggregates: vec![AggregateSelect {
                alias: "cnt_page".into(),
                op: AggregateOp::Count,
                field: Some("page".into()),
            }],
            having: Vec::new(),
            project: None,
        },
        strict_errors: true,
        ..Default::default()
    })) {
        QueryResponse::OverflowBailout { .. } => {
            // `P2@20` / `P2@30` were in `Ne` overflow, so grouped query bails out as expected.
        }
        other => panic!("expected OverflowBailout due to weird .page, got {other:?}"),
    }

    // Remove P2@20 and P2@30 (weird `.page`), verify `order by page` and `group by page` run cleanly in Rust.
    engine.delete_object("P2", "task", "P2@20");
    engine.delete_object("P2", "task", "P2@30");
    match engine.execute_query(&QueryPlan::Single(SingleQuery {
        pred: Predicate::Tag { tag: "item".into() },
        order_by: vec![OrderBySpec {
            field: "page".into(),
            desc: false,
            nulls_first: Some(true),
        }],
        strict_errors: true,
        ..Default::default()
    })) {
        QueryResponse::Locators { docs, .. } => {
            assert_eq!(docs.len(), 3);
            assert_eq!(docs[2].r#ref, "P1@10");
        }
        other => panic!("unexpected {other:?}"),
    }
    match engine.execute_query(&QueryPlan::Single(SingleQuery {
        pred: Predicate::Tag { tag: "item".into() },
        order_by: vec![OrderBySpec {
            field: "pg".into(),
            desc: false,
            nulls_first: Some(true),
        }],
        output: Output::Group {
            by: vec!["page".into()],
            aggregates: vec![
                AggregateSelect {
                    alias: "cnt_all".into(),
                    op: AggregateOp::Count,
                    field: None,
                },
                AggregateSelect {
                    alias: "cnt_page".into(),
                    op: AggregateOp::Count,
                    field: Some("page".into()),
                },
            ],
            having: Vec::new(),
            project: Some(vec![
                ProjectField {
                    alias: "pg".into(),
                    field: "page".into(),
                },
                ProjectField {
                    alias: "cnt_all".into(),
                    field: "cnt_all".into(),
                },
                ProjectField {
                    alias: "cnt_page".into(),
                    field: "cnt_page".into(),
                },
            ]),
        },
        strict_errors: true,
        ..Default::default()
    })) {
        QueryResponse::Groups { groups } => {
            assert_eq!(
                groups,
                vec![
                    json!({ "pg": null, "cnt_all": 2, "cnt_page": 0 }),
                    json!({ "pg": "P1", "cnt_all": 1, "cnt_page": 1 }),
                ]
            );
        }
        other => panic!("unexpected {other:?}"),
    }

    // 9. Join on `t.page == p.name` excludes `page` objects whose `.page` is absent.
    match engine.execute_query(&QueryPlan::Join(JoinQuery {
        sources: vec![
            JoinSource {
                alias: "t".into(),
                pred: Predicate::Tag { tag: "item".into() },
            },
            JoinSource {
                alias: "p".into(),
                pred: Predicate::RootTag { tag: "page".into() },
            },
        ],
        edges: vec![JoinEdge {
            left_source: 0,
            left_field: "page".into(),
            right_source: 1,
            right_field: "name".into(),
            mode: JoinMode::Eq,
        }],
        order_by: Vec::new(),
        limit: None,
        offset: 0,
    })) {
        QueryResponse::JoinPairs { tuples, .. } => {
            assert_eq!(tuples.len(), 1);
            assert_eq!(tuples[0][0].r#ref, "P1@10");
            assert_eq!(tuples[0][1].r#ref, "P1");
        }
        other => panic!("unexpected {other:?}"),
    }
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
