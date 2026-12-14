use serde_json::{json, Value};
use silverbullet_index::{
    AggregateOp, AggregateSelect, CompareOp, HavingPredicate, IndexEngine, IndexEntry, JoinEdge,
    JoinMode, JoinQuery, JoinSource, OrderBySpec, Predicate, ProjectField, QueryPlan,
    QueryResponse, RangeBound, SingleQuery, SnapshotError,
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
        order_by: Vec::new(),
        limit: None,
        offset: 0,
        distinct: false,
        group_by: None,
        aggregates: None,
        having: None,
        project: None,
        count_only: false,
        strict_errors: false,
    })
}

fn save_all_sections(engine: &IndexEngine) -> Vec<Vec<u8>> {
    let count = engine.snapshot_section_count();
    let mut sections = Vec::with_capacity(count);
    for idx in 0..count {
        let mut buf = Vec::new();
        engine.save_snapshot_section(idx, &mut buf);
        assert!(
            !buf.is_empty(),
            "section {idx} should serialize to non-empty bytes"
        );
        sections.push(buf);
    }
    sections
}

fn load_all_sections(sections: &[Vec<u8>]) -> IndexEngine {
    let mut engine = IndexEngine::new();
    for (idx, bytes) in sections.iter().enumerate() {
        let count = engine
            .load_snapshot_section(idx, bytes)
            .expect("valid snapshot section should load");
        assert_eq!(count as usize, sections.len());
    }
    engine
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

    let sections = save_all_sections(&engine);
    assert!(sections.len() >= 6);

    let mut loaded = load_all_sections(&sections);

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
    let status_fi = loaded.field_index("status").unwrap();
    assert!(status_fi.cold_str_len() > 0);
    assert_eq!(status_fi.delta_str_len(), 0);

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
            distinct: false,
            group_by: None,
            aggregates: None,
            having: None,
            project: None,
            count_only: false,
            strict_errors: false,
        }),
        QueryPlan::Single(SingleQuery {
            pred: Predicate::Tag {
                tag: "active".into(),
            },
            order_by: Vec::new(),
            limit: None,
            offset: 0,
            distinct: false,
            group_by: None,
            aggregates: None,
            having: None,
            project: None,
            count_only: true,
            strict_errors: false,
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
            limit: None,
            offset: 0,
            distinct: true,
            group_by: None,
            aggregates: None,
            having: None,
            project: Some(vec![
                ProjectField {
                    alias: "status".into(),
                    field: "status".into(),
                },
                ProjectField {
                    alias: "author".into(),
                    field: "meta.author".into(),
                },
            ]),
            count_only: false,
            strict_errors: false,
        }),
        // 3. Aggregates + GroupBy + Having
        QueryPlan::Single(SingleQuery {
            pred: Predicate::RootTag { tag: "page".into() },
            order_by: vec![OrderBySpec {
                field: "status".into(),
                desc: false,
                nulls_first: None,
            }],
            limit: None,
            offset: 0,
            distinct: false,
            group_by: Some(vec!["status".into()]),
            aggregates: Some(vec![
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
            ]),
            having: Some(vec![HavingPredicate {
                alias: "cnt".into(),
                op: CompareOp::Gt,
                value: json!(100),
            }]),
            project: None,
            count_only: false,
            strict_errors: false,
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
    ];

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
    let sections = save_all_sections(&engine);

    let mut loaded = load_all_sections(&sections);
    assert!(
        loaded.dirty_sections().is_empty(),
        "freshly loaded snapshot should have no dirty sections"
    );

    let total_sections = loaded.snapshot_section_count();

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

    let dirty = loaded.dirty_sections();
    assert!(!dirty.is_empty());
    assert!(
        dirty.len() < total_sections,
        "expected only touched sections to be dirty, got {}/{}",
        dirty.len(),
        total_sections
    );
    // Untouched field `unused_col` (only present on p >= 900) must remain clean with empty delta overlay.
    assert!(loaded.field_index("status").unwrap().delta_str_len() > 0);
    assert_eq!(loaded.field_index("unused_col").unwrap().delta_str_len(), 0);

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
    assert!(loaded.page_doc_ids("Folder4/Page0004").is_empty());

    // Verify incremental dirty-section-only rewrite produces an identical reload.
    let mut updated_sections = sections;
    updated_sections.resize(loaded.snapshot_section_count(), Vec::new());
    for idx in dirty {
        updated_sections[idx].clear();
        loaded.save_snapshot_section(idx, &mut updated_sections[idx]);
    }
    let mut reloaded = load_all_sections(&updated_sections);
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

    // Compaction merges delta overlays into cold_str.
    assert!(loaded.compact_if_needed());
    assert_eq!(loaded.field_index("status").unwrap().delta_str_len(), 0);
    assert!(!loaded.compact_if_needed());

    loaded.clear_dirty_sections();
    assert!(loaded.dirty_sections().is_empty());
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

    let before_scalar_len = engine.scalar_field_len();
    assert!(engine.stats().dead_scalar_slots * 4 > before_scalar_len);

    let proj_plan = QueryPlan::Single(SingleQuery {
        pred: Predicate::RootTag { tag: "page".into() },
        order_by: vec![OrderBySpec {
            field: "name".into(),
            desc: false,
            nulls_first: None,
        }],
        limit: None,
        offset: 0,
        distinct: false,
        group_by: None,
        aggregates: None,
        having: None,
        project: Some(vec![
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
        count_only: false,
        strict_errors: false,
    });
    let expected_proj = engine.execute_query(&proj_plan);

    assert!(engine.compact_if_needed());
    assert!(!engine.compact_if_needed());
    assert_eq!(engine.stats().dead_scalar_slots, 0);
    assert_eq!(engine.stats().dead_arr_slots, 0);
    assert!(engine.scalar_field_len() < before_scalar_len);
    // 10 base pages (3 scalars, 4 arr items, 2 tags each) + 1 churn page (3 scalars, 3 arr items, 2 tags).
    assert_eq!(engine.scalar_field_len(), 33);
    assert_eq!(engine.arr_field_len(), 43);
    assert_eq!(engine.doc_tag_syms_len(), 22);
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
    let sections = save_all_sections(&engine);

    // 1. Bad magic
    let mut bad_magic = sections[0].clone();
    bad_magic[0..4].copy_from_slice(b"BAD!");
    let mut target = IndexEngine::new();
    assert_eq!(
        target.load_snapshot_section(0, &bad_magic),
        Err(SnapshotError::BadMagic)
    );

    // 2. Unsupported version
    let mut bad_ver = sections[0].clone();
    bad_ver[4..6].copy_from_slice(&99u16.to_le_bytes());
    assert_eq!(
        target.load_snapshot_section(0, &bad_ver),
        Err(SnapshotError::UnsupportedVersion(99))
    );

    // 3. Section index mismatch
    assert!(matches!(
        target.load_snapshot_section(0, &sections[1]),
        Err(SnapshotError::SectionIndexMismatch {
            expected: 0,
            actual: 1
        })
    ));

    // 4. Missing header section when loading section > 0 on fresh engine
    assert_eq!(
        target.load_snapshot_section(1, &sections[1]),
        Err(SnapshotError::MissingHeaderSection)
    );

    // 5. Truncated sections at every prefix boundary
    for (idx, sec) in sections.iter().enumerate() {
        for cut in [0, 3, 6, 12, 19, sec.len() / 2, sec.len() - 1] {
            let mut probe = IndexEngine::new();
            if idx > 0 {
                probe.load_snapshot_section(0, &sections[0]).unwrap();
            }
            assert!(
                probe.load_snapshot_section(idx, &sec[..cut]).is_err(),
                "truncated section {idx} at {cut} bytes should return Err"
            );
        }
    }

    // 6. Trailing garbage bytes rejected
    let mut probe = IndexEngine::new();
    let mut sec0_trailing = sections[0].clone();
    sec0_trailing.push(0xAA);
    assert!(probe.load_snapshot_section(0, &sec0_trailing).is_err());

    // 7. Out-of-range section index
    probe.load_snapshot_section(0, &sections[0]).unwrap();
    let mut fake_oob = sections[1].clone();
    fake_oob[8..12].copy_from_slice(&999u32.to_le_bytes());
    assert!(matches!(
        probe.load_snapshot_section(999, &fake_oob),
        Err(SnapshotError::SectionOutOfRange {
            section_idx: 999,
            ..
        })
    ));

    // 8. Corrupt doc chunk live marker and corrupt field header leave engine intact.
    let loaded_good = load_all_sections(&sections);
    let mut check_err = load_all_sections(&sections);
    let doc_chunk_idx = sections
        .iter()
        .position(|s| s.len() > 28 && s[6] == 2)
        .expect("doc chunk section present");
    let mut bad_chunk = sections[doc_chunk_idx].clone();
    bad_chunk[28] = 99; // invalid is_live byte for first doc
    assert!(matches!(
        check_err.load_snapshot_section(doc_chunk_idx, &bad_chunk),
        Err(SnapshotError::CorruptData(_))
    ));
    assert_eq!(check_err.stats().live_docs, loaded_good.stats().live_docs);

    let field_idx = sections
        .iter()
        .position(|s| s.len() > 23 && s[6] == 3)
        .expect("field section present");
    let mut bad_field = sections[field_idx].clone();
    bad_field[22] = 7; // invalid demoted_forward_only flag
    assert!(matches!(
        check_err.load_snapshot_section(field_idx, &bad_field),
        Err(SnapshotError::CorruptData(_))
    ));
}
