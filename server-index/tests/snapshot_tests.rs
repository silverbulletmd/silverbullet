use serde_json::{json, Value};
use silverbullet_index::{
    AggregateOp, AggregateSelect, CompareOp, HavingPredicate, IndexEngine, IndexEntry, JoinEdge,
    JoinMode, JoinQuery, JoinSource, OrderBySpec, Output, Predicate, ProjectField, QueryPlan,
    QueryResponse, RangeBound, Reader, Roaring, SingleQuery, SnapshotError,
};
use std::collections::HashSet;

fn entry(obj: Value, tags: &[&str]) -> IndexEntry {
    IndexEntry {
        object: obj,
        indexed_tags: tags.iter().map(|s| (*s).to_string()).collect(),
    }
}

/// Number of docs the page posting holds for `page`.
fn page_doc_count(engine: &IndexEngine, page: &str) -> u32 {
    engine
        .pool()
        .lookup(page)
        .and_then(|sym| engine.field_index("page")?.get_str_posting(sym))
        .map_or(0, |p| p.len())
}

fn single_query(pred: Predicate) -> QueryPlan {
    QueryPlan::Single(SingleQuery {
        pred,
        ..Default::default()
    })
}

fn save_all_sections(engine: &mut IndexEngine) -> Vec<Vec<u8>> {
    let sections = engine.save_snapshot(true);
    for (pos, (idx, bytes)) in sections.iter().enumerate() {
        assert_eq!(pos, *idx, "a full save returns every section in order");
        assert!(!bytes.is_empty(), "section {idx} should serialize");
    }
    sections.into_iter().map(|(_, bytes)| bytes).collect()
}

fn load_all_sections(sections: &[Vec<u8>]) -> IndexEngine {
    IndexEngine::from_snapshot(sections.iter().map(Vec::as_slice))
        .expect("valid snapshot should load")
}

fn populate_1000_pages(engine: &mut IndexEngine) {
    let long_summary = "s".repeat(140);
    let long_arr: Vec<String> = (0..70).map(|i| format!("item-{i}")).collect();

    for p in 0..1000u32 {
        let page = format!("Folder{}/Page{p:04}", p % 10);
        let status = match p % 3 {
            0 => "open",
            1 => "closed",
            _ => "active",
        };
        let mut entries = vec![
            entry(
                json!({
                    "tag": "page",
                    "ref": page,
                    "page": page,
                    "name": page,
                    "status": status,
                    "priority": (p % 5) as i64 + 1,
                    "score": (p as f64) * 0.25 - 50.0,
                    "neg_zero": if p % 2 == 0 { -0.0 } else { 1.5 },
                    "tags": ["page", status],
                    "ilinks": [format!("Folder{}/Page{:04}", (p + 1) % 10, (p + 1) % 1000)],
                    "uniq_token": format!("tok-{p:04}"),
                    "summary": if p % 50 == 0 { json!(long_summary) } else { json!(format!("short-{p}")) },
                    "extra_list": if p % 100 == 0 { json!(long_arr) } else { json!(["a", "b"]) },
                    "unused_col": if p >= 900 { json!(format!("u-{}", p % 4)) } else { json!(null) },
                    "meta": {
                        "author": format!("Author{}", p % 7),
                    },
                }),
                &["page", status],
            ),
            entry(
                json!({
                    "tag": "anchor",
                    "ref": format!("{page}@10"),
                    "page": page,
                    "name": format!("{page}@10"),
                }),
                &["anchor"],
            ),
            entry(
                json!({
                    "tag": "relation",
                    "ref": format!("{page}@10"),
                    "page": page,
                    "to": format!("Folder{}/Page{:04}", (p + 1) % 10, (p + 1) % 1000),
                    "kind": "link",
                }),
                &["relation"],
            ),
        ];

        for t in 0..5u32 {
            let pos = 10 + t * 20;
            entries.push(entry(
                json!({
                    "tag": "task",
                    "ref": format!("{page}@{pos}"),
                    "page": page,
                    "name": format!("Task {t} on {page}"),
                    "done": (p + t).is_multiple_of(2),
                    "priority": ((p + t) % 4) as i64 + 1,
                    "due": format!("2026-{:02}-{:02}", ((p + t) % 12) + 1, ((p + t) % 28) + 1),
                    "ilinks": [format!("Folder{}/Page{:04}", (p + t) % 10, (p + t) % 1000)],
                    "uniq_token": format!("tok-t-{p:04}-{t}"),
                    "tags": ["task"],
                }),
                &["task"],
            ));
        }

        engine.replace_page(&page, &entries);
    }
}

#[test]
fn test_sectioned_snapshot_roundtrip_and_query_equivalence() {
    let mut engine = IndexEngine::new();
    populate_1000_pages(&mut engine);

    let sections = save_all_sections(&mut engine);
    assert!(sections.len() >= 6);

    let loaded = load_all_sections(&sections);

    let s1 = engine.stats();
    let s2 = loaded.stats();
    assert_eq!(s2.generation, s1.generation);
    assert_eq!(s2.pages, s1.pages);
    assert_eq!(s2.live_docs, s1.live_docs);
    assert_eq!(s2.total_slots, s1.total_slots);
    assert_eq!(s2.unique_strings, s1.unique_strings);
    assert_eq!(s2.fields, s1.fields);
    assert_eq!(s2.dead_scalar_slots, 0);
    assert_eq!(s2.dead_arr_slots, 0);
    assert!(s2.bitmap_bytes <= s1.bitmap_bytes);

    // Cold flat-slice posting store should be populated on loaded engine with empty delta overlay.
    assert!(loaded.field_index("status").unwrap().has_str_postings());
    assert_eq!(s2.delta_strings, 0);

    // Colliding refs at Page0005@10 remain distinct across anchor, relation, and task.
    for (tag, r) in [
        ("anchor", "Folder5/Page0005@10"),
        ("relation", "Folder5/Page0005@10"),
        ("task", "Folder5/Page0005@10"),
    ] {
        assert_eq!(
            loaded.get_by_ref("Folder5/Page0005", tag, r),
            engine.get_by_ref("Folder5/Page0005", tag, r)
        );
    }

    // 1. Single queries (Tag, Eq, Includes, Range, Prefix, Overflow, OrderBy + Limit/Offset, CountOnly)
    let queries = vec![
        single_query(Predicate::Tag { tag: "task".into() }),
        single_query(Predicate::And {
            preds: vec![
                Predicate::RootTag { tag: "page".into() },
                Predicate::Eq {
                    field: "status".into(),
                    value: json!("open"),
                },
                Predicate::Range {
                    field: "score".into(),
                    min: Some(RangeBound {
                        value: json!(-10.0),
                        inclusive: true,
                    }),
                    max: Some(RangeBound {
                        value: json!(50.0),
                        inclusive: false,
                    }),
                },
            ],
        }),
        single_query(Predicate::And {
            preds: vec![
                Predicate::RootTag { tag: "page".into() },
                Predicate::Eq {
                    field: "summary".into(),
                    value: json!("s".repeat(140)),
                },
            ],
        }),
        single_query(Predicate::And {
            preds: vec![
                Predicate::RootTag { tag: "task".into() },
                Predicate::Includes {
                    field: "ilinks".into(),
                    value: json!("Folder5/Page0005"),
                },
                Predicate::Falsy {
                    field: "done".into(),
                },
            ],
        }),
        QueryPlan::Single(SingleQuery {
            pred: Predicate::And {
                preds: vec![
                    Predicate::RootTag { tag: "page".into() },
                    Predicate::Prefix {
                        field: "name".into(),
                        prefix: "Folder3/".into(),
                    },
                ],
            },
            order_by: vec![
                OrderBySpec {
                    field: "priority".into(),
                    desc: true,
                    nulls_first: None,
                },
                OrderBySpec {
                    field: "name".into(),
                    desc: false,
                    nulls_first: None,
                },
            ],
            limit: Some(25),
            offset: 10,
            ..Default::default()
        }),
        QueryPlan::Single(SingleQuery {
            pred: Predicate::Tag {
                tag: "active".into(),
            },
            output: Output::Count,
            ..Default::default()
        }),
        // 2. Projection + distinct
        QueryPlan::Single(SingleQuery {
            pred: Predicate::RootTag { tag: "page".into() },
            order_by: vec![
                OrderBySpec {
                    field: "status".into(),
                    desc: false,
                    nulls_first: None,
                },
                OrderBySpec {
                    field: "meta.author".into(),
                    desc: false,
                    nulls_first: None,
                },
            ],
            distinct: true,
            output: Output::Project(vec![
                ProjectField {
                    alias: "status".into(),
                    field: "status".into(),
                },
                ProjectField {
                    alias: "author".into(),
                    field: "meta.author".into(),
                },
            ]),
            ..Default::default()
        }),
        // 3. Aggregates + GroupBy + Having
        QueryPlan::Single(SingleQuery {
            pred: Predicate::RootTag { tag: "page".into() },
            order_by: vec![OrderBySpec {
                field: "status".into(),
                desc: false,
                nulls_first: None,
            }],
            output: Output::Group {
                by: vec!["status".into()],
                aggregates: vec![
                    AggregateSelect {
                        alias: "cnt".into(),
                        op: AggregateOp::Count,
                        field: None,
                    },
                    AggregateSelect {
                        alias: "sum_pri".into(),
                        op: AggregateOp::Sum,
                        field: Some("priority".into()),
                    },
                    AggregateSelect {
                        alias: "avg_score".into(),
                        op: AggregateOp::Avg,
                        field: Some("score".into()),
                    },
                    AggregateSelect {
                        alias: "min_pri".into(),
                        op: AggregateOp::Min,
                        field: Some("priority".into()),
                    },
                    AggregateSelect {
                        alias: "max_pri".into(),
                        op: AggregateOp::Max,
                        field: Some("priority".into()),
                    },
                ],
                having: vec![HavingPredicate {
                    alias: "cnt".into(),
                    op: CompareOp::Gt,
                    value: json!(100),
                }],
                project: None,
            },
            ..Default::default()
        }),
        // 4. Join query (array-containment + equi-join)
        QueryPlan::Join(JoinQuery {
            sources: vec![
                JoinSource {
                    alias: "t".into(),
                    pred: Predicate::And {
                        preds: vec![
                            Predicate::RootTag { tag: "task".into() },
                            Predicate::Falsy {
                                field: "done".into(),
                            },
                            Predicate::Eq {
                                field: "priority".into(),
                                value: json!(2),
                            },
                        ],
                    },
                },
                JoinSource {
                    alias: "p".into(),
                    pred: Predicate::And {
                        preds: vec![
                            Predicate::RootTag { tag: "page".into() },
                            Predicate::Eq {
                                field: "status".into(),
                                value: json!("open"),
                            },
                        ],
                    },
                },
            ],
            edges: vec![JoinEdge {
                left_source: 0,
                left_field: "ilinks".into(),
                right_source: 1,
                right_field: "name".into(),
                mode: JoinMode::LeftIncludesRight,
            }],
            order_by: vec![OrderBySpec {
                field: "t.ref".into(),
                desc: false,
                nulls_first: None,
            }],
            limit: Some(50),
            offset: 0,
        }),
        // 5. Query against high-cardinality demoted field (> 2000 docs)
        single_query(Predicate::Eq {
            field: "uniq_token".into(),
            value: json!("tok-0010"),
        }),
    ];

    assert!(
        engine
            .field_index("uniq_token")
            .unwrap()
            .is_demoted_forward_only(),
        "uniq_token should auto-demote above 2000 docs"
    );
    assert!(loaded
        .field_index("uniq_token")
        .unwrap()
        .is_demoted_forward_only());

    for (i, plan) in queries.iter().enumerate() {
        let expected = engine.execute_query(plan);
        let actual = loaded.execute_query(plan);
        assert_eq!(
            actual, expected,
            "query #{i} differed after snapshot reload"
        );
    }
    assert!(matches!(
        loaded.execute_query(&queries[5]),
        QueryResponse::Count { .. }
    ));
    assert!(matches!(
        loaded.execute_query(&queries[6]),
        QueryResponse::Projected { rows, .. } if rows.len() == 21
    ));
    assert!(matches!(
        loaded.execute_query(&queries[7]),
        QueryResponse::Groups { groups } if groups.len() == 3
    ));
    assert!(matches!(
        loaded.execute_query(&queries[8]),
        QueryResponse::JoinPairs { tuples, .. } if !tuples.is_empty()
    ));
    assert!(matches!(
        loaded.execute_query(&queries[9]),
        QueryResponse::Locators { docs, .. } if docs.len() == 1
    ));

    // Verify high-cardinality demoted field and -0.0 float values survived reload identically.
    let loc = loaded
        .get_by_ref("Folder0/Page0010", "page", "Folder0/Page0010")
        .unwrap();
    assert_eq!(
        loaded.get_doc_field_json(loc.doc_id, "uniq_token"),
        json!("tok-0010")
    );
    assert_eq!(
        loaded.get_doc_field_json(loc.doc_id, "neg_zero"),
        json!(0.0)
    );
}

#[test]
fn test_cold_flat_slice_plus_live_mutations() {
    let mut engine = IndexEngine::new();
    populate_1000_pages(&mut engine);
    let sections = save_all_sections(&mut engine);

    let mut loaded = load_all_sections(&sections);
    let total_sections = loaded.section_count();

    // 1. replace_page using existing field values and strings
    loaded.replace_page(
        "Folder0/Page0000",
        &[entry(
            json!({
                "tag": "page",
                "ref": "Folder0/Page0000",
                "page": "Folder0/Page0000",
                "name": "Folder0/Page0000",
                "status": "closed",
                "priority": 5,
                "tags": ["page", "closed"],
            }),
            &["page", "closed"],
        )],
    );

    // 2. upsert_page_objects adding a brand-new task and a brand-new field on an existing page
    loaded.upsert_page_objects(
        "Folder1/Page0001",
        &[entry(
            json!({
                "tag": "task",
                "ref": "Folder1/Page0001@999",
                "page": "Folder1/Page0001",
                "done": false,
                "priority": 1,
                "brand_new_field": "fresh-val",
                "tags": ["task"],
            }),
            &["task"],
        )],
    );

    // 3. delete_object (secondary tag unlink + root deletion)
    loaded.delete_object("Folder2/Page0002", "active", "Folder2/Page0002");
    loaded.delete_object("Folder3/Page0003", "anchor", "Folder3/Page0003@10");

    // 4. clear_page
    loaded.clear_page("Folder4/Page0004");

    // The edits sit in the string delta overlays until the next save.
    assert!(loaded.stats().delta_strings > 0);

    // Queries reflect every mutation accurately across cold_str + delta_str.
    assert!(loaded
        .get_by_ref("Folder0/Page0000", "task", "Folder0/Page0000@10")
        .is_none());
    let p0 = loaded
        .get_by_ref("Folder0/Page0000", "page", "Folder0/Page0000")
        .unwrap();
    assert_eq!(
        loaded.get_doc_field_json(p0.doc_id, "status"),
        json!("closed")
    );

    assert!(loaded
        .get_by_ref("Folder1/Page0001", "task", "Folder1/Page0001@999")
        .is_some());
    assert_eq!(
        loaded.execute_query(&single_query(Predicate::Eq {
            field: "brand_new_field".into(),
            value: json!("fresh-val"),
        })),
        QueryResponse::Locators {
            total_matched: 1,
            docs: vec![loaded
                .get_by_ref("Folder1/Page0001", "task", "Folder1/Page0001@999")
                .unwrap()],
            overflow_candidates: Vec::new(),
        }
    );
    assert!(loaded
        .get_by_ref("Folder2/Page0002", "active", "Folder2/Page0002")
        .is_none());
    assert!(loaded
        .get_by_ref("Folder2/Page0002", "page", "Folder2/Page0002")
        .is_some());
    assert!(loaded
        .get_by_ref("Folder3/Page0003", "anchor", "Folder3/Page0003@10")
        .is_none());
    assert_eq!(page_doc_count(&loaded, "Folder4/Page0004"), 0);

    // Saving merges the delta overlays into cold_str and returns only the
    // touched sections; rewriting just those produces an identical reload.
    let dirty = loaded.save_snapshot(false);
    assert!(!dirty.is_empty());
    assert!(
        dirty.len() < total_sections,
        "expected only touched sections to be dirty, got {}/{}",
        dirty.len(),
        total_sections
    );
    assert_eq!(loaded.stats().delta_strings, 0);
    let mut updated_sections = sections;
    updated_sections.resize(loaded.section_count(), Vec::new());
    for (idx, bytes) in dirty {
        updated_sections[idx] = bytes;
    }
    let reloaded = load_all_sections(&updated_sections);
    assert_eq!(reloaded.stats().generation, loaded.stats().generation);
    assert_eq!(reloaded.stats().live_docs, loaded.stats().live_docs);
    assert_eq!(
        reloaded.execute_query(&single_query(Predicate::Eq {
            field: "status".into(),
            value: json!("closed"),
        })),
        loaded.execute_query(&single_query(Predicate::Eq {
            field: "status".into(),
            value: json!("closed"),
        }))
    );
    assert_eq!(
        reloaded.execute_query(&single_query(Predicate::Eq {
            field: "brand_new_field".into(),
            value: json!("fresh-val"),
        })),
        loaded.execute_query(&single_query(Predicate::Eq {
            field: "brand_new_field".into(),
            value: json!("fresh-val"),
        }))
    );

    assert!(
        loaded.save_snapshot(false).is_empty(),
        "a save clears the dirty flags"
    );
}

#[test]
fn test_forward_column_compaction() {
    let mut engine = IndexEngine::new();
    for p in 0..10u32 {
        let page = format!("Base/{p}");
        engine.replace_page(
            &page,
            &[entry(
                json!({
                    "tag": "page",
                    "ref": page,
                    "page": page,
                    "name": page,
                    "status": "stable",
                    "score": (p as f64) + 0.5,
                    "ilinks": ["Target/A", "Target/B"],
                    "tags": ["page", "keep"],
                }),
                &["page", "keep"],
            )],
        );
    }

    for i in 0..200u32 {
        engine.replace_page(
            "Churn/Page",
            &[entry(
                json!({
                    "tag": "page",
                    "ref": "Churn/Page",
                    "page": "Churn/Page",
                    "name": "Churn/Page",
                    "status": format!("iter-{}", i % 5),
                    "score": (i as f64) * 1.25,
                    "ilinks": ["Target/C"],
                    "tags": ["page", "churn"],
                }),
                &["page", "churn"],
            )],
        );
    }

    let before_scalar_len = engine.stats().scalar_slots;
    assert!(engine.stats().dead_scalar_slots * 4 > before_scalar_len);

    let proj_plan = QueryPlan::Single(SingleQuery {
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
                alias: "status".into(),
                field: "status".into(),
            },
            ProjectField {
                alias: "score".into(),
                field: "score".into(),
            },
            ProjectField {
                alias: "ilinks".into(),
                field: "ilinks".into(),
            },
        ]),
        ..Default::default()
    });
    let expected_proj = engine.execute_query(&proj_plan);

    engine.save_snapshot(false);
    assert_eq!(engine.stats().dead_scalar_slots, 0);
    assert_eq!(engine.stats().dead_arr_slots, 0);
    let stats = engine.stats();
    assert!(stats.scalar_slots < before_scalar_len);
    // 10 base pages (3 scalars, 4 arr items, 2 tags each) + 1 churn page (3 scalars, 3 arr items, 2 tags).
    assert_eq!(stats.scalar_slots, 33);
    assert_eq!(stats.arr_slots, 43);
    assert_eq!(stats.tag_sets, 2);
    assert_eq!(engine.execute_query(&proj_plan), expected_proj);

    let churn_loc = engine
        .get_by_ref("Churn/Page", "page", "Churn/Page")
        .unwrap();
    assert_eq!(
        engine.get_doc_field_json(churn_loc.doc_id, "score"),
        json!(199.0 * 1.25)
    );
    let tag_keep: HashSet<_> =
        match engine.execute_query(&single_query(Predicate::Tag { tag: "keep".into() })) {
            QueryResponse::Locators { docs, .. } => docs.into_iter().map(|d| d.page).collect(),
            other => panic!("unexpected {other:?}"),
        };
    assert_eq!(tag_keep.len(), 10);
}

#[test]
fn test_corrupt_or_wrong_version_snapshot_returns_err() {
    let mut engine = IndexEngine::new();
    engine.replace_page(
        "P1",
        &[entry(
            json!({
                "tag": "page",
                "ref": "P1",
                "page": "P1",
                "name": "P1",
                "status": "open",
            }),
            &["page"],
        )],
    );
    let sections = save_all_sections(&mut engine);

    let current_version = u16::from_le_bytes([sections[0][4], sections[0][5]]);

    // 1. Bad magic
    let mut bad_magic = sections[0].clone();
    bad_magic[0..4].copy_from_slice(b"BAD!");
    assert_eq!(
        load_replacing(&sections, 0, bad_magic),
        Some(SnapshotError::BadMagic)
    );

    // 2. Unsupported versions: every older layout, and an unknown one.
    for old in 1..current_version {
        let mut old_hdr = sections[0].clone();
        old_hdr[4..6].copy_from_slice(&old.to_le_bytes());
        assert_eq!(
            load_replacing(&sections, 0, old_hdr),
            Some(SnapshotError::UnsupportedVersion(old))
        );
    }
    let mut bad_ver = sections[0].clone();
    bad_ver[4..6].copy_from_slice(&99u16.to_le_bytes());
    assert_eq!(
        load_replacing(&sections, 0, bad_ver),
        Some(SnapshotError::UnsupportedVersion(99))
    );

    // 3. Sections out of order
    assert!(matches!(
        load_replacing(&sections, 0, sections[1].clone()),
        Some(SnapshotError::SectionIndexMismatch {
            expected: 0,
            actual: 1
        })
    ));

    // 4. No sections at all, or some missing
    assert_eq!(
        IndexEngine::from_snapshot(std::iter::empty()).err(),
        Some(SnapshotError::MissingHeaderSection)
    );
    assert!(
        IndexEngine::from_snapshot(sections[..sections.len() - 1].iter().map(Vec::as_slice))
            .is_err()
    );

    // 5. Truncated sections at every prefix boundary
    for (idx, sec) in sections.iter().enumerate() {
        for cut in [0, 3, 6, 12, 19, sec.len() / 2, sec.len() - 1] {
            assert!(
                load_replacing(&sections, idx, sec[..cut].to_vec()).is_some(),
                "truncated section {idx} at {cut} bytes should return Err"
            );
        }
    }

    // 6. Trailing garbage bytes rejected
    let mut sec0_trailing = sections[0].clone();
    sec0_trailing.push(0xAA);
    assert!(load_replacing(&sections, 0, sec0_trailing).is_some());

    // 7. More sections than the directory holds
    let mut extra = sections.clone();
    let mut fake_oob = sections[1].clone();
    fake_oob[8..12].copy_from_slice(&(sections.len() as u32).to_le_bytes());
    extra.push(fake_oob);
    assert!(matches!(
        IndexEngine::from_snapshot(extra.iter().map(Vec::as_slice)).err(),
        Some(SnapshotError::SectionOutOfRange { section_idx, .. }) if section_idx == sections.len()
    ));

    // 8. Corrupt doc chunk live marker and corrupt field header
    let doc_chunk_idx = sections
        .iter()
        .position(|s| s.len() > 28 && s[6] == 2)
        .expect("doc chunk section present");
    let mut bad_chunk = sections[doc_chunk_idx].clone();
    bad_chunk[28] = 99; // invalid is_live byte for first doc
    assert!(matches!(
        load_replacing(&sections, doc_chunk_idx, bad_chunk),
        Some(SnapshotError::CorruptData(_))
    ));

    let field_idx = sections
        .iter()
        .position(|s| s.len() > 23 && s[6] == 3)
        .expect("field section present");
    let mut bad_field = sections[field_idx].clone();
    bad_field[22] = 7; // invalid demoted_forward_only flag
    assert!(matches!(
        load_replacing(&sections, field_idx, bad_field),
        Some(SnapshotError::CorruptData(_))
    ));
}

/// Loads `sections` with section `idx` swapped for `bytes`; returns the error.
fn load_replacing(sections: &[Vec<u8>], idx: usize, bytes: Vec<u8>) -> Option<SnapshotError> {
    let mut sections = sections.to_vec();
    sections[idx] = bytes;
    IndexEngine::from_snapshot(sections.iter().map(Vec::as_slice)).err()
}

#[test]
fn test_from_snapshot_round_trip_after_edits() {
    let mut engine = IndexEngine::new();
    for p in 0..20u32 {
        let page = format!("P{p}");
        engine.replace_page(
            &page,
            &[entry(
                json!({"tag": "page", "ref": page, "page": page, "status": "open"}),
                &["page"],
            )],
        );
    }
    let mut stored: Vec<Vec<u8>> = save_all_sections(&mut engine);

    let mut loaded = load_all_sections(&stored);
    loaded.replace_page(
        "P3",
        &[entry(
            json!({"tag": "page", "ref": "P3", "page": "P3", "status": "closed"}),
            &["page"],
        )],
    );
    loaded.clear_page("P4");
    stored.resize(loaded.section_count(), Vec::new());
    for (idx, bytes) in loaded.save_snapshot(false) {
        stored[idx] = bytes;
    }

    let reloaded = load_all_sections(&stored);
    let closed = single_query(Predicate::Eq {
        field: "status".into(),
        value: json!("closed"),
    });
    assert_eq!(
        reloaded.execute_query(&closed),
        loaded.execute_query(&closed)
    );
    assert_eq!(reloaded.stats().live_docs, 19);
    assert_eq!(reloaded.stats().generation, loaded.stats().generation);
    assert_eq!(page_doc_count(&reloaded, "P4"), 0);
}

#[test]
fn test_save_snapshot_compacts_first() {
    let mut engine = IndexEngine::new();
    for i in 0..8 {
        engine.replace_page(
            "A",
            &[entry(
                json!({"tag": "task", "ref": "A@1", "page": "A", "prio": i, "status": format!("s{i}")}),
                &["task"],
            )],
        );
    }
    assert!(engine.stats().dead_scalar_slots > 0);
    assert!(engine.stats().delta_strings > 0);
    engine.save_snapshot(false);
    assert_eq!(engine.stats().dead_scalar_slots, 0);
    assert_eq!(engine.stats().delta_strings, 0);
}

#[test]
fn test_save_snapshot_writes_section_0_when_only_the_generation_moved() {
    let mut engine = IndexEngine::new();
    engine.replace_page(
        "A",
        &[entry(
            json!({"tag": "page", "ref": "A", "page": "A"}),
            &["page"],
        )],
    );
    engine.save_snapshot(true);
    assert!(engine.save_snapshot(false).is_empty());
    engine.clear_page("Nothing/Here");
    let saved: Vec<usize> = engine
        .save_snapshot(false)
        .into_iter()
        .map(|(i, _)| i)
        .collect();
    assert_eq!(saved, vec![0]);
}

#[test]
fn test_csr_multi_chunk_inline_and_large_roundtrip() {
    // Direct test of Roaring::read_into_slice_or_roaring across multiple 16-bit high chunks.
    let mut bm = Roaring::new();
    bm.insert(5);
    bm.insert(10);
    bm.insert((2u32 << 16) | 77);
    let mut bytes = Vec::new();
    bm.write_bytes(&mut bytes);

    let mut r = Reader::new(&bytes);
    let mut dst = Vec::new();
    let res = Roaring::read_into_slice_or_roaring(&mut r, 256, &mut dst).unwrap();
    assert!(res.is_none());
    assert!(r.is_empty());
    assert_eq!(dst, vec![5, 10, (2u32 << 16) | 77]);

    // Exceeding inline_limit falls back cleanly to Roaring without corrupting dst.
    let mut r = Reader::new(&bytes);
    dst.clear();
    dst.push(999);
    let res_large = Roaring::read_into_slice_or_roaring(&mut r, 2, &mut dst).unwrap();
    assert_eq!(dst, vec![999]);
    assert!(r.is_empty());
    assert_eq!(res_large.unwrap().to_vec(), vec![5, 10, (2u32 << 16) | 77]);

    // End-to-end snapshot roundtrip with > 256 cold_large posting and <= 256 inline slice posting.
    let mut engine = IndexEngine::new();
    let mut entries = Vec::new();
    for i in 0..270u32 {
        entries.push(entry(
            json!({
                "tag": "task",
                "ref": format!("Hub@{i}"),
                "page": "Hub",
                "group": if i < 20 { "few" } else { "many" },
                "all_same": "common",
            }),
            &["task"],
        ));
    }
    engine.replace_page("Hub", &entries);
    let sections = save_all_sections(&mut engine);
    let loaded = load_all_sections(&sections);

    let all_fi = loaded.field_index("all_same").unwrap();
    let common_sym = loaded.pool().lookup("common").unwrap();
    assert_eq!(all_fi.get_str_posting(common_sym).unwrap().len(), 270);

    let grp_fi = loaded.field_index("group").unwrap();
    let few_sym = loaded.pool().lookup("few").unwrap();
    assert_eq!(grp_fi.get_str_posting(few_sym).unwrap().len(), 20);
}

#[test]
fn test_snapshot_preserves_page_field_absent() {
    let mut engine = IndexEngine::new();
    for p in 0..1050u32 {
        let page = format!("N{p:04}");
        let mut entries = vec![entry(
            json!({
                "tag": "page",
                "ref": page,
                "name": page,
                "status": if p % 2 == 0 { "even" } else { "odd" },
            }),
            &["page"],
        )];
        if p == 5 {
            entries.push(entry(
                json!({
                    "tag": "task",
                    "ref": format!("{page}@10"),
                    "page": page,
                    "done": false,
                }),
                &["task"],
            ));
        } else if p == 6 {
            entries.push(entry(
                json!({
                    "tag": "task",
                    "ref": format!("{page}@10"),
                    "page": "WeirdOverride",
                    "done": false,
                }),
                &["task"],
            ));
        }
        engine.replace_page(&page, &entries);
    }

    let sections = save_all_sections(&mut engine);
    let loaded = load_all_sections(&sections);

    let nil_page_q = single_query(Predicate::And {
        preds: vec![
            Predicate::RootTag { tag: "page".into() },
            Predicate::Eq {
                field: "page".into(),
                value: json!(null),
            },
        ],
    });
    assert_eq!(
        loaded.execute_query(&nil_page_q),
        engine.execute_query(&nil_page_q)
    );

    let weird_q = single_query(Predicate::Eq {
        field: "page".into(),
        value: json!("WeirdOverride"),
    });
    assert_eq!(
        loaded.execute_query(&weird_q),
        engine.execute_query(&weird_q)
    );
}

#[test]
fn test_snapshot_multiple_custom_refs_on_same_page_roundtrip() {
    let mut engine = IndexEngine::new();
    engine.replace_page(
        "Tags/Defs",
        &[
            entry(
                json!({"ref": "tag:zebra", "tag": "tag", "name": "zebra"}),
                &["tag"],
            ),
            entry(
                json!({"ref": "tag:alpha", "tag": "tag", "name": "alpha"}),
                &["tag"],
            ),
        ],
    );
    let sections = save_all_sections(&mut engine);
    let loaded = load_all_sections(&sections);
    assert_eq!(loaded.stats().live_docs, 2);
    assert_eq!(
        loaded.get_by_ref("Tags/Defs", "tag", "tag:zebra"),
        engine.get_by_ref("Tags/Defs", "tag", "tag:zebra")
    );
    assert_eq!(
        loaded.get_by_ref("Tags/Defs", "tag", "tag:alpha"),
        engine.get_by_ref("Tags/Defs", "tag", "tag:alpha")
    );
}

#[test]
fn test_load_rejects_a_corrupted_string_order() {
    let mut engine = IndexEngine::new();
    for page in ["A", "B"] {
        engine.replace_page(
            page,
            &[entry(
                json!({"tag": "page", "ref": page, "page": page}),
                &["page"],
            )],
        );
    }
    let sections = save_all_sections(&mut engine);
    // The `page` field (fid 0) holds syms "A" and "B" and no numbers, so its
    // section ends with [order count = 2][rank][rank][num count = 0].
    let idx = sections
        .iter()
        .position(|s| s[6] == 3 && s[20..22] == [0, 0])
        .expect("page field section");
    let corrupt = |ranks: [u32; 2]| {
        let mut sections = sections.clone();
        let s = &mut sections[idx];
        let at = s.len() - 12;
        assert_eq!(s[at - 4..at], 2u32.to_le_bytes(), "order count");
        s[at..at + 4].copy_from_slice(&ranks[0].to_le_bytes());
        s[at + 4..at + 8].copy_from_slice(&ranks[1].to_le_bytes());
        IndexEngine::from_snapshot(sections.iter().map(Vec::as_slice)).err()
    };
    assert!(corrupt([0, 1]).is_none(), "the untouched order loads");
    for bad in [[1, 0], [0, 0], [0, 2]] {
        assert!(
            matches!(corrupt(bad), Some(SnapshotError::CorruptData(_))),
            "{bad:?}"
        );
    }
}
