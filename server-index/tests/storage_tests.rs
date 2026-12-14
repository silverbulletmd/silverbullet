use serde_json::json;
use silverbullet_index::{cmp_utf16, IndexEngine, IndexEntry, Roaring, StringPool};
use std::cmp::Ordering;

#[test]
fn test_roaring_array_bitmap_transitions() {
    let mut a = Roaring::new();
    for id in 0..4096u32 {
        assert!(a.insert(id));
    }
    assert!(!a.insert(42));
    assert_eq!(a.len(), 4096);
    assert_eq!(a.is_bitmap_chunk(0), Some(false));

    // Crossing 4096 transitions Array -> Bitmap.
    assert!(a.insert(4096));
    assert_eq!(a.is_bitmap_chunk(0), Some(true));
    for id in 4097..5000u32 {
        assert!(a.insert(id));
    }
    assert_eq!(a.len(), 5000);
    assert!(a.heap_bytes() >= 8192);

    let mut b = Roaring::new();
    for id in 4500..5500u32 {
        b.insert(id);
    }
    // Also add an ID in a higher 16-bit chunk.
    let high_id = (2u32 << 16) | 77;
    b.insert(high_id);

    let inter = a.and(&b);
    assert_eq!(inter.len(), 500);
    assert_eq!(inter.to_vec(), (4500..5000u32).collect::<Vec<_>>());

    let union = a.or(&b);
    assert_eq!(union.len(), 5501);
    assert!(union.contains(high_id));

    let mut union_mut = a.clone();
    union_mut.or_in_place(&b);
    assert_eq!(union_mut.to_vec(), union.to_vec());

    let diff = a.and_not(&b);
    assert_eq!(diff.len(), 4500);
    assert!(!diff.contains(4500));
    assert!(diff.contains(4499));
    assert!(a.intersects(&b));
    assert!(!diff.intersects(&b));

    // Round-trip serialization in Bitmap form (with multi-chunk union).
    let mut buf = Vec::new();
    union.write_bytes(&mut buf);
    let mut pos = 0;
    let decoded_union = Roaring::read_bytes(&buf, &mut pos);
    assert_eq!(pos, buf.len());
    assert_eq!(decoded_union.to_vec(), union.to_vec());

    // Remove down to 1,000 IDs -> transitions Bitmap -> Array.
    for id in 0..4000u32 {
        assert!(a.remove(id));
    }
    assert!(!a.remove(0));
    assert_eq!(a.len(), 1000);
    assert_eq!(a.is_bitmap_chunk(0), Some(false));
    assert!(a.heap_bytes() < 5000);
    assert_eq!(a.to_vec(), (4000..5000u32).collect::<Vec<_>>());

    // Round-trip serialization in Array form.
    buf.clear();
    a.write_bytes(&mut buf);
    pos = 0;
    let decoded_a = Roaring::read_bytes(&buf, &mut pos);
    assert_eq!(pos, buf.len());
    assert_eq!(decoded_a.to_vec(), a.to_vec());
}

#[test]
fn test_utf16_string_ordering_emoji() {
    assert_eq!(
        cmp_utf16("Projects/\u{1F680}", "Projects/\u{FF01}"),
        Ordering::Less
    );
    assert_eq!(
        cmp_utf16("Projects/\u{FF01}", "Projects/\u{1F680}"),
        Ordering::Greater
    );
    assert_eq!(
        cmp_utf16("Projects/\u{1F680}", "Projects/\u{1F680}"),
        Ordering::Equal
    );
    assert_eq!(cmp_utf16("\u{1F680}", "\u{E000}"), Ordering::Less);
    assert_eq!(cmp_utf16("\u{D7FF}", "\u{1F680}"), Ordering::Less);
    assert_eq!(cmp_utf16("a\u{1F680}1", "a\u{1F680}2"), Ordering::Less);
    assert_eq!(cmp_utf16("abc", "abcd"), Ordering::Less);

    let mut pool = StringPool::new();
    let id1 = pool.intern("Projects/\u{1F680}");
    let id2 = pool.intern("Projects/\u{FF01}");
    let id1_dup = pool.intern("Projects/\u{1F680}");
    assert_eq!(id1, id1_dup);
    assert_ne!(id1, id2);
    assert_eq!(pool.get(id1), "Projects/\u{1F680}");
    assert_eq!(pool.lookup("Projects/\u{FF01}"), Some(id2));
    assert_eq!(pool.lookup("missing"), None);

    let mut bytes = Vec::new();
    pool.write_bytes(&mut bytes);
    let mut pos = 0;
    let decoded = StringPool::try_read_bytes(&bytes, &mut pos).unwrap();
    assert_eq!(pos, bytes.len());
    assert_eq!(decoded.get(id1), "Projects/\u{1F680}");
    assert_eq!(decoded.lookup("Projects/\u{FF01}"), Some(id2));
}

#[test]
fn test_canonical_identity_collisions() {
    let mut engine = IndexEngine::new();
    let entries = vec![
        IndexEntry {
            object: json!({ "tag": "task", "ref": "P@100", "page": "P", "done": false }),
            indexed_tags: vec!["task".into()],
        },
        IndexEntry {
            object: json!({ "tag": "anchor", "ref": "P@100", "page": "P", "name": "P@100" }),
            indexed_tags: vec!["anchor".into()],
        },
        IndexEntry {
            object: json!({ "tag": "relation", "ref": "P@100", "page": "P", "to": "Target", "kind": "link" }),
            indexed_tags: vec!["relation".into()],
        },
        IndexEntry {
            object: json!({ "tag": "aspiring-page", "ref": "P@100", "page": "P", "name": "Target" }),
            indexed_tags: vec!["aspiring-page".into()],
        },
        IndexEntry {
            object: json!({ "tag": "page-alias", "ref": "P@0", "page": "P", "name": "Alias" }),
            indexed_tags: vec!["page-alias".into()],
        },
        IndexEntry {
            object: json!({ "tag": "header", "ref": "P@0", "page": "P", "name": "Intro", "level": 1 }),
            indexed_tags: vec!["header".into()],
        },
    ];

    let res = engine.replace_page("P", &entries);
    assert_eq!(res.generation, 1);
    assert_eq!(engine.stats().live_docs, 6);

    let anchor_loc = engine.get_by_ref("P", "anchor", "P@100").unwrap();
    let task_loc = engine.get_by_ref("P", "task", "P@100").unwrap();
    assert_ne!(anchor_loc.doc_id, task_loc.doc_id);
    assert_eq!(anchor_loc.tag, "anchor");
    assert_eq!(anchor_loc.r#ref, "P@100");
    assert_eq!(task_loc.tag, "task");
    assert_eq!(task_loc.r#ref, "P@100");

    // Clean-key form also resolves the same canonical object.
    assert_eq!(
        engine.get_by_ref("P", "anchor", "100"),
        Some(anchor_loc.clone())
    );

    // Upserting task does not overwrite anchor or other colliding objects.
    engine.upsert_page_objects(
        "P",
        &[IndexEntry {
            object: json!({ "tag": "task", "ref": "P@100", "page": "P", "done": true }),
            indexed_tags: vec!["task".into()],
        }],
    );
    assert_eq!(engine.stats().live_docs, 6);
    assert_eq!(engine.get_by_ref("P", "anchor", "P@100"), Some(anchor_loc));
    let updated_task = engine.get_by_ref("P", "task", "P@100").unwrap();
    assert_eq!(
        engine.get_doc_field_json(updated_task.doc_id, "done"),
        json!(true)
    );

    // Deleting aspiring-page leaves relation and all other objects intact.
    let del_res = engine.delete_object("P", "aspiring-page", "P@100");
    assert_eq!(del_res.changed_tags, vec!["aspiring-page"]);
    assert_eq!(engine.stats().live_docs, 5);
    assert!(engine.get_by_ref("P", "aspiring-page", "P@100").is_none());
    assert!(engine.get_by_ref("P", "relation", "P@100").is_some());
    assert!(engine.get_by_ref("P", "anchor", "P@100").is_some());
    assert!(engine.get_by_ref("P", "task", "P@100").is_some());
    assert!(engine.get_by_ref("P", "page-alias", "P@0").is_some());
    assert!(engine.get_by_ref("P", "header", "P@0").is_some());

    // Clearing the page removes all remaining objects.
    let clr_res = engine.clear_page("P");
    assert!(!clr_res.changed_tags.is_empty());
    assert_eq!(engine.stats().live_docs, 0);
    assert_eq!(engine.stats().pages, 0);
}

#[test]
fn test_explicit_indexed_tags_and_secondary_delete() {
    let mut engine = IndexEngine::new();
    let res = engine.upsert_page_objects(
        "P",
        &[IndexEntry {
            object: json!({
                "tag": "page",
                "ref": "P",
                "page": "P",
                "name": "P",
                "tags": ["book", "bad"],
            }),
            indexed_tags: vec!["page".into(), "book".into()],
        }],
    );
    assert_eq!(res.generation, 1);
    assert_eq!(engine.stats().live_docs, 1);

    // "bad" failed validation so it must NOT be in tag_index.
    assert!(engine.get_tag_bitmap("bad").is_none());
    assert_eq!(engine.get_tag_bitmap("page").unwrap().len(), 1);
    assert_eq!(engine.get_tag_bitmap("book").unwrap().len(), 1);
    assert!(engine.get_by_ref("P", "book", "P").is_some());

    // Deleting secondary tag "book" unlinks only "book"; "page" stays alive.
    let del_sec = engine.delete_object("P", "book", "P");
    assert_eq!(del_sec.changed_tags, vec!["book"]);
    assert_eq!(engine.stats().live_docs, 1);
    assert!(engine.get_by_ref("P", "book", "P").is_none());
    assert!(engine.get_tag_bitmap("book").is_none_or(|bm| bm.is_empty()));
    assert!(engine.get_by_ref("P", "page", "P").is_some());

    // Deleting root tag "page" deletes the document completely.
    let del_root = engine.delete_object("P", "page", "P");
    assert_eq!(del_root.changed_tags, vec!["page"]);
    assert_eq!(engine.stats().live_docs, 0);
    assert!(engine.get_by_ref("P", "page", "P").is_none());
}

#[test]
fn test_builtin_exempt_from_caps_and_user_overflow() {
    let mut engine = IndexEngine::new();
    let long_name = "Folder/".to_string() + &"a".repeat(133);
    assert_eq!(long_name.len(), 140);

    let ilinks: Vec<String> = (0..80)
        .map(|i| format!("Links/{:02}/{}", i, "x".repeat(101)))
        .collect();
    assert!(ilinks.iter().all(|s| s.len() == 110));

    let long_summary = "s".repeat(150);
    let long_task_prose = "t".repeat(200);

    engine.replace_page(
        &long_name,
        &[
            IndexEntry {
                object: json!({
                    "tag": "page",
                    "ref": long_name,
                    "page": long_name,
                    "name": long_name,
                    "summary": long_summary,
                    "meta": {
                        "author": "Alice",
                        "deep": {
                            "role": "editor",
                            "tooDeep": { "x": 1 }
                        }
                    }
                }),
                indexed_tags: vec!["page".into()],
            },
            IndexEntry {
                object: json!({
                    "tag": "task",
                    "ref": format!("{long_name}@10"),
                    "page": long_name,
                    "name": long_task_prose,
                    "done": false,
                    "ilinks": ilinks,
                }),
                indexed_tags: vec!["task".into()],
            },
        ],
    );

    let page_doc = engine
        .get_by_ref(&long_name, "page", &long_name)
        .unwrap()
        .doc_id;
    let task_doc = engine
        .get_by_ref(&long_name, "task", &format!("{long_name}@10"))
        .unwrap()
        .doc_id;

    // Built-in `name` on page is indexed in full without overflow.
    let name_fi = engine.field_index("name").unwrap();
    let name_sym = engine.pool().lookup(&long_name).unwrap();
    assert!(name_fi.get_str_bitmap(name_sym).unwrap().contains(page_doc));
    assert!(!name_fi.overflow_docs().contains(page_doc));
    // Task prose `name` is payload-only (neither indexed nor overflow).
    assert!(!name_fi.exists().contains(task_doc));
    assert!(!name_fi.overflow_docs().contains(task_doc));

    // All 80 110-byte `ilinks` are indexed in full without overflow.
    let ilinks_fi = engine.field_index("ilinks").unwrap();
    assert!(!ilinks_fi.overflow_docs().contains(task_doc));
    for link in &ilinks {
        let sym = engine.pool().lookup(link).unwrap();
        assert!(ilinks_fi.get_str_bitmap(sym).unwrap().contains(task_doc));
    }

    // Nested `meta.author` (depth 2) and `meta.deep.role` (depth 3) are indexed; depth-3 object overflows.
    let author_fi = engine.field_index("meta.author").unwrap();
    let alice_sym = engine.pool().lookup("Alice").unwrap();
    assert!(author_fi
        .get_str_bitmap(alice_sym)
        .unwrap()
        .contains(page_doc));
    let role_fi = engine.field_index("meta.deep.role").unwrap();
    let editor_sym = engine.pool().lookup("editor").unwrap();
    assert!(role_fi
        .get_str_bitmap(editor_sym)
        .unwrap()
        .contains(page_doc));
    let too_deep_fi = engine.field_index("meta.deep.tooDeep").unwrap();
    assert!(too_deep_fi.overflow_docs().contains(page_doc));
    assert!(too_deep_fi.exists().contains(page_doc));
    assert!(engine.field_index("meta.deep.tooDeep.x").is_none());

    // User field `summary` (150 bytes) records doc in `overflow_docs` and `exists`.
    let summary_fi = engine.field_index("summary").unwrap();
    assert!(summary_fi.overflow_docs().contains(page_doc));
    assert!(summary_fi.exists().contains(page_doc));
    assert!(!summary_fi.str_docs().contains(page_doc));
}

#[test]
fn test_high_cardinality_auto_demotion() {
    let mut engine = IndexEngine::new();
    for i in 0..2500u32 {
        let page = format!("P{i}");
        let uuid = format!("uuid-{i:04}");
        engine.replace_page(
            &page,
            &[IndexEntry {
                object: json!({
                    "tag": "page",
                    "ref": page,
                    "page": page,
                    "name": page,
                    "uuid_field": uuid,
                    "lastModified": 1_700_000_000_000i64 + i64::from(i),
                }),
                indexed_tags: vec!["page".into()],
            }],
        );
    }

    let uuid_fi = engine.field_index("uuid_field").unwrap();
    assert!(uuid_fi.is_demoted_forward_only());
    assert!(!uuid_fi.has_str_postings());
    assert_eq!(uuid_fi.exists().len(), 2500);
    assert_eq!(uuid_fi.str_docs().len(), 2500);

    let loc = engine.get_by_ref("P1234", "page", "P1234").unwrap();
    assert_eq!(
        engine.get_doc_field_json(loc.doc_id, "uuid_field"),
        json!("uuid-1234")
    );

    let lm_fi = engine.field_index("lastModified").unwrap();
    assert!(lm_fi.is_demoted_forward_only());
    assert!(!lm_fi.has_str_postings());
    assert_eq!(lm_fi.num_docs().len(), 2500);
}

#[test]
fn test_edge_cases_custom_refs_empty_arrays_neg_zero_and_corrupt_bytes() {
    let mut engine = IndexEngine::new();
    engine.replace_page(
        "P",
        &[
            IndexEntry {
                object: json!({
                    "tag": "anchor",
                    "ref": "my-anchor",
                    "page": "P",
                    "empty_arr": [],
                    "neg_zero": -0.0,
                    "null_field": null,
                }),
                indexed_tags: vec!["anchor".into()],
            },
            IndexEntry {
                object: json!({
                    "tag": "task",
                    "ref": "P@007",
                    "page": "P",
                    "done": false,
                }),
                indexed_tags: vec!["task".into()],
            },
        ],
    );

    let anchor = engine.get_by_ref("P", "anchor", "my-anchor").unwrap();
    assert_eq!(anchor.r#ref, "my-anchor");
    assert_eq!(
        engine.get_doc_field_json(anchor.doc_id, "empty_arr"),
        json!([])
    );
    assert!(engine
        .field_index("empty_arr")
        .unwrap()
        .exists()
        .contains(anchor.doc_id));
    assert!(!engine
        .field_index("empty_arr")
        .unwrap()
        .str_docs()
        .contains(anchor.doc_id));
    assert!(engine.field_index("null_field").is_none());

    // -0.0 hashes and looks up identically to +0.0.
    let neg_zero_fi = engine.field_index("neg_zero").unwrap();
    assert!(neg_zero_fi
        .get_num_bitmap(0.0)
        .unwrap()
        .contains(anchor.doc_id));

    // Leading-zero numeric suffix preserves exact ref string via custom_refs fallback.
    let task = engine.get_by_ref("P", "task", "P@007").unwrap();
    assert_eq!(task.r#ref, "P@007");

    // Corrupt Roaring / StringPool payloads return Err rather than panicking.
    let mut pos = 0;
    assert!(Roaring::try_read_bytes(&[1, 0], &mut pos).is_err());
    pos = 0;
    assert!(Roaring::try_read_bytes(&[1, 0, 0, 0, 99], &mut pos).is_err());
    pos = 0;
    assert!(StringPool::try_read_bytes(&[1, 0, 0, 0, 2, 0, 0, 0, 0xFF, 0xFF], &mut pos).is_err());
    // Regression: n = u32::MAX on a tiny buffer must return Err without integer overflow.
    pos = 0;
    assert!(StringPool::try_read_bytes(&[0xFF, 0xFF, 0xFF, 0xFF, 0, 0, 0, 0], &mut pos).is_err());
}

#[test]
fn test_replace_page_duplicate_canonical_keys_deduplicates_page_docs() {
    let mut engine = IndexEngine::new();
    let res = engine.replace_page(
        "P",
        &[
            IndexEntry {
                object: json!({
                    "tag": "task",
                    "ref": "P@10",
                    "page": "P",
                    "done": false,
                    "tags": ["urgent"],
                }),
                indexed_tags: vec!["task".into(), "urgent".into()],
            },
            IndexEntry {
                object: json!({
                    "tag": "task",
                    "ref": "P@10",
                    "page": "P",
                    "done": true,
                    "tags": ["later"],
                }),
                indexed_tags: vec!["task".into(), "later".into()],
            },
        ],
    );

    assert_eq!(engine.stats().live_docs, 1);
    assert_eq!(engine.page_doc_ids("P").len(), 1);
    assert!(engine
        .get_tag_bitmap("urgent")
        .is_none_or(|bm| bm.is_empty()));
    assert_eq!(engine.get_tag_bitmap("later").unwrap().len(), 1);
    let loc = engine.get_by_ref("P", "task", "P@10").unwrap();
    assert_eq!(engine.get_doc_field_json(loc.doc_id, "done"), json!(true));
    assert_eq!(res.changed_tags, vec!["later", "task", "urgent"]);

    engine.delete_object("P", "later", "P@10");
    assert_eq!(engine.stats().live_docs, 1);
    assert_eq!(engine.page_doc_ids("P").len(), 1);

    engine.clear_page("P");
    assert_eq!(engine.stats().live_docs, 0);
    assert!(engine.page_doc_ids("P").is_empty());
}
