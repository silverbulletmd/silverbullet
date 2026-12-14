use serde_json::{json, Value};
use silverbullet_index::{
    AggregateOp, AggregateSelect, CompareOp, HavingPredicate, IndexEngine, IndexEntry, JoinEdge,
    JoinMode, JoinQuery, JoinSource, OrderBySpec, Predicate, ProjectField, QueryPlan,
    QueryResponse, RangeBound, Roaring, SingleQuery, SnapshotError,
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
    assert_eq!(engine.tag_sets_len(), 2);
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

    // 2. Unsupported version (including legacy v1)
    let mut v1_hdr = sections[0].clone();
    v1_hdr[4..6].copy_from_slice(&1u16.to_le_bytes());
    assert_eq!(
        target.load_snapshot_section(0, &v1_hdr),
        Err(SnapshotError::UnsupportedVersion(1))
    );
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

fn build_tags_section(
    generation: u64,
    live_docs: &Roaring,
    root_tags: &[(u32, &Roaring)],
    tags: &[(u32, &Roaring)],
) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(b"SBS1");
    out.extend_from_slice(&2u16.to_le_bytes());
    out.push(1);
    out.push(0);
    out.extend_from_slice(&1u32.to_le_bytes());
    out.extend_from_slice(&generation.to_le_bytes());
    live_docs.write_bytes(&mut out);
    out.extend_from_slice(&(root_tags.len() as u32).to_le_bytes());
    for (sym, bm) in root_tags {
        out.extend_from_slice(&sym.to_le_bytes());
        bm.write_bytes(&mut out);
    }
    out.extend_from_slice(&(tags.len() as u32).to_le_bytes());
    for (sym, bm) in tags {
        out.extend_from_slice(&sym.to_le_bytes());
        bm.write_bytes(&mut out);
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn build_field_section(
    section_idx: usize,
    generation: u64,
    fid: u16,
    exists: &Roaring,
    str_docs: &Roaring,
    num_docs: &Roaring,
    bool_docs: &Roaring,
    overflow_docs: &Roaring,
    bool_true: &Roaring,
    bool_false: &Roaring,
    cold_str: &[(u32, &Roaring)],
) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(b"SBS1");
    out.extend_from_slice(&2u16.to_le_bytes());
    out.push(3);
    out.push(0);
    out.extend_from_slice(&(section_idx as u32).to_le_bytes());
    out.extend_from_slice(&generation.to_le_bytes());
    out.extend_from_slice(&fid.to_le_bytes());
    out.push(0);
    exists.write_bytes(&mut out);
    str_docs.write_bytes(&mut out);
    num_docs.write_bytes(&mut out);
    bool_docs.write_bytes(&mut out);
    overflow_docs.write_bytes(&mut out);
    bool_true.write_bytes(&mut out);
    bool_false.write_bytes(&mut out);
    let inline_doc_id_count: u32 = cold_str
        .iter()
        .filter(|(_, bm)| bm.len() <= 256 && bm.chunks_all_array())
        .map(|(_, bm)| bm.len())
        .sum();
    out.extend_from_slice(&inline_doc_id_count.to_le_bytes());
    out.extend_from_slice(&(cold_str.len() as u32).to_le_bytes());
    for (sym, bm) in cold_str {
        out.extend_from_slice(&sym.to_le_bytes());
        bm.write_bytes(&mut out);
    }
    out.extend_from_slice(&0u32.to_le_bytes());
    out
}

#[test]
fn test_corrupt_bitmap_doc_id_and_load_order_validation() {
    // Roaring::max() covers empty, array, bitmap, and multi-chunk bitmaps.
    let mut bm = Roaring::new();
    assert_eq!(bm.max(), None);
    bm.insert(7);
    bm.insert(42);
    assert_eq!(bm.max(), Some(42));
    for id in 100..4250u32 {
        bm.insert(id);
    }
    assert_eq!(bm.max(), Some(4249));
    let high_id = (3u32 << 16) | 999;
    bm.insert(high_id);
    assert_eq!(bm.max(), Some(high_id));

    let mut engine = IndexEngine::new();
    for p in 0..10u32 {
        let page = format!("P{p}");
        engine.replace_page(
            &page,
            &[entry(
                json!({
                    "tag": "page",
                    "ref": page,
                    "page": page,
                    "name": page,
                    "status": "open",
                }),
                &["page"],
            )],
        );
    }
    // Create a dead slot at doc_id 2 so chunk 0 has actual_end = 10 (< 1024) and a Dead slot at 2.
    engine.delete_object("P2", "page", "P2");
    let sections = save_all_sections(&engine);
    let doc_chunk_idx = sections
        .iter()
        .position(|s| s.len() > 20 && s[6] == 2)
        .unwrap();
    let page_field_idx = 2usize; // f_page = 0 -> section 2

    let mut live_valid = Roaring::new();
    for id in 0..10u32 {
        if id != 2 {
            live_valid.insert(id);
        }
    }
    let page_sym = engine.pool().lookup("page").unwrap();
    let gen = engine.generation();

    // 1. live_docs exceeding max_doc_cap (1024) rejected immediately.
    let mut live_oob_cap = live_valid.clone();
    live_oob_cap.insert(1024);
    let bad_tags_cap = build_tags_section(gen, &live_oob_cap, &[], &[]);
    let mut probe = IndexEngine::new();
    probe.load_snapshot_section(0, &sections[0]).unwrap();
    assert!(matches!(
        probe.load_snapshot_section(1, &bad_tags_cap),
        Err(SnapshotError::CorruptData(_))
    ));

    // 2. root_tag_index containing a doc not in live_docs rejected.
    let mut root_bad = live_valid.clone();
    root_bad.insert(2);
    let bad_tags_root = build_tags_section(gen, &live_valid, &[(page_sym, &root_bad)], &[]);
    assert!(matches!(
        probe.load_snapshot_section(1, &bad_tags_root),
        Err(SnapshotError::CorruptData(_))
    ));

    // 3. live_docs containing doc_id past actual_end (50) or on a Dead slot (2) rejected in both orders.
    for bad_id in [2u32, 50u32] {
        let mut live_bad = live_valid.clone();
        live_bad.insert(bad_id);
        let bad_tags = build_tags_section(
            gen,
            &live_bad,
            &[(page_sym, &live_bad)],
            &[(page_sym, &live_bad)],
        );

        // Order A: 0 -> bad 1 -> chunk (fails when chunk loads)
        let mut a = IndexEngine::new();
        a.load_snapshot_section(0, &sections[0]).unwrap();
        a.load_snapshot_section(1, &bad_tags).unwrap();
        assert!(matches!(
            a.load_snapshot_section(doc_chunk_idx, &sections[doc_chunk_idx]),
            Err(SnapshotError::CorruptData(_))
        ));

        // Order B: 0 -> chunk -> bad 1 (fails when section 1 loads)
        let mut b = IndexEngine::new();
        b.load_snapshot_section(0, &sections[0]).unwrap();
        b.load_snapshot_section(doc_chunk_idx, &sections[doc_chunk_idx])
            .unwrap();
        assert!(matches!(
            b.load_snapshot_section(1, &bad_tags),
            Err(SnapshotError::CorruptData(_))
        ));
    }

    // 4. Field bitmap containing doc_id >= max_doc_cap or non-live doc_id rejected in both orders.
    let empty = Roaring::new();
    let mut field_oob_cap = live_valid.clone();
    field_oob_cap.insert(2048);
    let bad_field_cap = build_field_section(
        page_field_idx,
        gen,
        0,
        &field_oob_cap,
        &field_oob_cap,
        &empty,
        &empty,
        &empty,
        &empty,
        &empty,
        &[],
    );
    assert!(matches!(
        probe.load_snapshot_section(page_field_idx, &bad_field_cap),
        Err(SnapshotError::CorruptData(_))
    ));

    let mut field_dead_doc = live_valid.clone();
    field_dead_doc.insert(50);
    let bad_field_dead = build_field_section(
        page_field_idx,
        gen,
        0,
        &field_dead_doc,
        &field_dead_doc,
        &empty,
        &empty,
        &empty,
        &empty,
        &empty,
        &[],
    );

    // Order A: 0 -> 1 -> bad field
    let mut fa = IndexEngine::new();
    fa.load_snapshot_section(0, &sections[0]).unwrap();
    fa.load_snapshot_section(1, &sections[1]).unwrap();
    assert!(matches!(
        fa.load_snapshot_section(page_field_idx, &bad_field_dead),
        Err(SnapshotError::CorruptData(_))
    ));

    // Order B: 0 -> bad field -> 1
    let mut fb = IndexEngine::new();
    fb.load_snapshot_section(0, &sections[0]).unwrap();
    fb.load_snapshot_section(page_field_idx, &bad_field_dead)
        .unwrap();
    assert!(matches!(
        fb.load_snapshot_section(1, &sections[1]),
        Err(SnapshotError::CorruptData(_))
    ));
}

#[test]
fn test_reload_dirty_doc_chunk_accounts_dead_slots_and_rejects_cross_chunk_collision() {
    let mut engine1 = IndexEngine::new();
    for p in 0..1050u32 {
        let page = format!("P{p:04}");
        engine1.replace_page(
            &page,
            &[entry(
                json!({
                    "tag": "page",
                    "ref": page,
                    "page": page,
                    "name": page,
                    "status": if p == 1 { "updated" } else { "initial" },
                    "score": (p as f64) + 0.25,
                    "ilinks": if p == 1 {
                        vec!["Target/Updated", "Target/B"]
                    } else {
                        vec!["Target/A", "Target/B"]
                    },
                    "tags": ["page", "keep"],
                }),
                &["page", "keep"],
            )],
        );
    }
    // Leave dead slots in chunk 0 so reloading must skip dead placeholders cleanly.
    engine1.delete_object("P0002", "page", "P0002");
    engine1.delete_object("P0003", "page", "P0003");

    let base_sections = save_all_sections(&engine1);
    let doc_chunks: Vec<usize> = base_sections
        .iter()
        .enumerate()
        .filter_map(|(i, s)| (s.len() > 20 && s[6] == 2).then_some(i))
        .collect();
    assert_eq!(doc_chunks.len(), 2);
    let chunk0_idx = doc_chunks[0];

    let mut engine2 = load_all_sections(&base_sections);
    assert_eq!(engine2.stats().dead_scalar_slots, 0);
    assert_eq!(engine2.stats().dead_arr_slots, 0);

    // Mutate P0005 in chunk 0 keeping the exact same live doc_id (5 is popped immediately).
    engine1.clear_dirty_sections();
    engine1.replace_page(
        "P0005",
        &[entry(
            json!({
                "tag": "page",
                "ref": "P0005",
                "page": "P0005",
                "name": "P0005",
                "status": "updated",
                "score": 99.75,
                "ilinks": ["Target/Updated"],
                "tags": ["page", "keep"],
            }),
            &["page", "keep"],
        )],
    );
    let dirty = engine1.dirty_sections();
    assert!(dirty.contains(&chunk0_idx));
    assert!(!dirty.contains(&0));

    // Reload ONLY the dirty doc chunk and dirty field sections onto already-loaded engine2.
    for sec_idx in dirty {
        let mut buf = Vec::new();
        engine1.save_snapshot_section(sec_idx, &mut buf);
        engine2
            .load_snapshot_section(sec_idx, &buf)
            .expect("reloading dirty chunk should succeed");
    }

    // Chunk 0 had 1022 live docs (each with 3 scalars, 4 arr items, 2 tags) and 2 dead docs (2, 3).
    // Reloading chunk 0 must count the 1022 live docs' old slots as dead and skip the 2 dead placeholders.
    let s2 = engine2.stats();
    assert_eq!(s2.dead_scalar_slots, 1022 * 3);
    assert_eq!(s2.dead_arr_slots, 1022 * 4);
    assert_eq!(engine2.get_doc_field_json(5, "status"), json!("updated"));
    assert_eq!(engine2.get_doc_field_json(5, "score"), json!(99.75));

    // Compacting reclaims all dead forward slots from the chunk reload.
    assert!(engine2.compact_if_needed());
    assert_eq!(engine2.stats().dead_scalar_slots, 0);
    assert_eq!(engine2.stats().dead_arr_slots, 0);
    assert_eq!(engine2.scalar_field_len(), 1048 * 3);
    assert_eq!(engine2.arr_field_len(), 1047 * 4 + 3);
    assert_eq!(engine2.tag_sets_len(), 1);

    // Cross-chunk primary key collision on reload must return Err without corrupting engine2.
    let p1025_loc = engine2.get_by_ref("P1025", "page", "P1025").unwrap();
    assert!(p1025_loc.doc_id >= 1024);
    let p1025_sym = engine2.pool().lookup("P1025").unwrap();
    let mut chunk0_buf = Vec::new();
    engine2.save_snapshot_section(chunk0_idx, &mut chunk0_buf);
    // Patch doc 0's page_sym (20-byte header + 8-byte chunk bounds + 1-byte live marker = 29)
    // to P1025's sym (ref_pos = REF_IS_PAGE so key collides with P1025 in chunk 1).
    chunk0_buf[29..33].copy_from_slice(&p1025_sym.to_le_bytes());
    assert!(matches!(
        engine2.load_snapshot_section(chunk0_idx, &chunk0_buf),
        Err(SnapshotError::CorruptData(_))
    ));
    assert_eq!(
        engine2.get_by_ref("P1025", "page", "P1025"),
        Some(p1025_loc)
    );
}

#[test]
fn test_csr_multi_chunk_inline_and_large_roundtrip() {
    // Direct test of Roaring::try_read_into_slice_or_roaring across multiple 16-bit high chunks.
    let mut bm = Roaring::new();
    bm.insert(5);
    bm.insert(10);
    bm.insert((2u32 << 16) | 77);
    let mut bytes = Vec::new();
    bm.write_bytes(&mut bytes);

    let mut pos = 0;
    let mut dst = Vec::new();
    let res = Roaring::try_read_into_slice_or_roaring(&bytes, &mut pos, 256, &mut dst).unwrap();
    assert!(res.is_none());
    assert_eq!(pos, bytes.len());
    assert_eq!(dst, vec![5, 10, (2u32 << 16) | 77]);

    // Exceeding inline_limit falls back cleanly to Roaring without corrupting dst.
    pos = 0;
    dst.clear();
    dst.push(999);
    let res_large = Roaring::try_read_into_slice_or_roaring(&bytes, &mut pos, 2, &mut dst).unwrap();
    assert_eq!(dst, vec![999]);
    assert_eq!(pos, bytes.len());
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
    let sections = save_all_sections(&engine);
    let loaded = load_all_sections(&sections);

    let all_fi = loaded.field_index("all_same").unwrap();
    let common_sym = loaded.pool().lookup("common").unwrap();
    assert_eq!(all_fi.get_str_posting(common_sym).unwrap().len(), 270);

    let grp_fi = loaded.field_index("group").unwrap();
    let few_sym = loaded.pool().lookup("few").unwrap();
    assert_eq!(grp_fi.get_str_posting(few_sym).unwrap().len(), 20);
}

#[test]
fn test_snapshot_preserves_page_field_absent_and_chunk_before_field_load_order() {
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

    let sections = save_all_sections(&engine);
    let mut loaded = load_all_sections(&sections);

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

    // Loading DocChunks BEFORE Field(f_page) must still detect cross-chunk primary key collisions.
    let doc_chunks: Vec<usize> = sections
        .iter()
        .enumerate()
        .filter_map(|(i, s)| (s.len() > 20 && s[6] == 2).then_some(i))
        .collect();
    assert_eq!(doc_chunks.len(), 2);

    let mut out_of_order = IndexEngine::new();
    out_of_order.load_snapshot_section(0, &sections[0]).unwrap();
    out_of_order
        .load_snapshot_section(doc_chunks[0], &sections[doc_chunks[0]])
        .unwrap();

    let n0000_sym = out_of_order.pool().lookup("N0000").unwrap();
    let mut bad_chunk1 = sections[doc_chunks[1]].clone();
    bad_chunk1[29..33].copy_from_slice(&n0000_sym.to_le_bytes());
    assert!(matches!(
        out_of_order.load_snapshot_section(doc_chunks[1], &bad_chunk1),
        Err(SnapshotError::CorruptData(_))
    ));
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
    let sections = save_all_sections(&engine);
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
