use serde_json::json;
use silverbullet_index::{
    cmp_utf16, IndexEngine, IndexEntry, PostingRef, Reader, Roaring, SnapshotError, StringPool,
};
mod common;
use common::*;
use std::cmp::Ordering;

#[test]
fn test_roaring_array_bitmap_transitions() {
    let mut a = Roaring::new();
    for id in 0..4096u32 {
        assert!(a.insert(id));
    }
    assert!(!a.insert(42));
    assert_eq!(a.len(), 4096);
    assert!(a.chunks_all_array());

    // Crossing 4096 transitions Array -> Bitmap.
    assert!(a.insert(4096));
    assert!(!a.chunks_all_array());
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
    let mut r = Reader::new(&buf);
    let decoded_union = Roaring::read(&mut r).unwrap();
    assert!(r.is_empty());
    assert_eq!(decoded_union.to_vec(), union.to_vec());

    // Remove down to 1,000 IDs -> transitions Bitmap -> Array.
    for id in 0..4000u32 {
        assert!(a.remove(id));
    }
    assert!(!a.remove(0));
    assert_eq!(a.len(), 1000);
    assert!(a.chunks_all_array());
    assert!(a.heap_bytes() < 5000);
    assert_eq!(a.to_vec(), (4000..5000u32).collect::<Vec<_>>());

    // Round-trip serialization in Array form.
    buf.clear();
    a.write_bytes(&mut buf);
    let mut r = Reader::new(&buf);
    let decoded_a = Roaring::read(&mut r).unwrap();
    assert!(r.is_empty());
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
    let mut r = Reader::new(&bytes);
    let decoded = StringPool::read(&mut r).ok().unwrap();
    assert!(r.is_empty());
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
    // `index.pages("book")` (`book` and root tag `page`) listens on `page`
    // only, and its answer changes: both tags are announced.
    let book_pages = json!({ "kind": "single", "pred": { "kind": "and", "preds": [
        { "kind": "tag", "tag": "book" }, { "kind": "root_tag", "tag": "page" } ] } });
    assert_eq!(run(&engine, book_pages.clone())["docs"], json!(["P"]));
    let del_sec = engine.delete_object("P", "book", "P");
    assert_eq!(del_sec.changed_tags, vec!["book", "page"]);
    assert_eq!(run(&engine, book_pages)["docs"], json!([]));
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
    assert!(name_fi
        .get_str_posting(name_sym)
        .unwrap()
        .contains(page_doc));
    assert!(!name_fi.overflow_docs().contains(page_doc));
    // Task prose `name` is payload-only (neither indexed nor overflow).
    assert!(!name_fi.exists().contains(task_doc));
    assert!(!name_fi.overflow_docs().contains(task_doc));

    // All 80 110-byte `ilinks` are indexed in full without overflow.
    let ilinks_fi = engine.field_index("ilinks").unwrap();
    assert!(!ilinks_fi.overflow_docs().contains(task_doc));
    for link in &ilinks {
        let sym = engine.pool().lookup(link).unwrap();
        assert!(ilinks_fi.get_str_posting(sym).unwrap().contains(task_doc));
    }

    // Nested `meta.author` (depth 2) and `meta.deep.role` (depth 3) are indexed; depth-3 object overflows.
    let author_fi = engine.field_index("meta.author").unwrap();
    let alice_sym = engine.pool().lookup("Alice").unwrap();
    assert!(author_fi
        .get_str_posting(alice_sym)
        .unwrap()
        .contains(page_doc));
    let role_fi = engine.field_index("meta.deep.role").unwrap();
    let editor_sym = engine.pool().lookup("editor").unwrap();
    assert!(role_fi
        .get_str_posting(editor_sym)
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

    // Corrupt Roaring / StringPool payloads return typed errors rather than panicking.
    let roaring = |bytes: &[u8]| Roaring::read(&mut Reader::new(bytes)).err();
    let pool = |bytes: &[u8]| StringPool::read(&mut Reader::new(bytes)).err();
    assert_eq!(roaring(&[1, 0]), Some(SnapshotError::UnexpectedEof));
    assert!(matches!(
        roaring(&[1, 0, 0, 0, 99]),
        Some(SnapshotError::CorruptData(_))
    ));
    assert!(matches!(
        pool(&[1, 0, 0, 0, 2, 0, 0, 0, 0xFF, 0xFF]),
        Some(SnapshotError::CorruptData(_))
    ));
    // Regression: n = u32::MAX on a tiny buffer must return Err without integer overflow.
    assert!(pool(&[0xFF, 0xFF, 0xFF, 0xFF, 0, 0, 0, 0]).is_some());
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
    assert_eq!(page_doc_count(&engine, "P"), 1);
    assert!(engine
        .get_tag_bitmap("urgent")
        .is_none_or(|bm| bm.is_empty()));
    assert_eq!(engine.get_tag_bitmap("later").unwrap().len(), 1);
    let loc = engine.get_by_ref("P", "task", "P@10").unwrap();
    assert_eq!(engine.get_doc_field_json(loc.doc_id, "done"), json!(true));
    assert_eq!(res.changed_tags, vec!["later", "task", "urgent"]);

    engine.delete_object("P", "later", "P@10");
    assert_eq!(engine.stats().live_docs, 1);
    assert_eq!(page_doc_count(&engine, "P"), 1);

    engine.clear_page("P");
    assert_eq!(engine.stats().live_docs, 0);
    assert_eq!(page_doc_count(&engine, "P"), 0);
}

#[test]
fn test_relation_payload_only_and_page_last_modified_monotonic() {
    let mut engine = IndexEngine::new();
    engine.replace_page(
        "Notes/Alpha",
        &[
            IndexEntry {
                object: json!({
                    "tag": "page",
                    "ref": "Notes/Alpha",
                    "name": "Notes/Alpha",
                    "snippet": "user page snippet",
                    "range": ["a", "b"],
                }),
                indexed_tags: vec!["page".into()],
            },
            IndexEntry {
                object: json!({
                    "tag": "relation",
                    "ref": "Notes/Alpha@300",
                    "page": "Notes/Alpha",
                    "kind": "link",
                    "to": "Notes/Beta",
                    "snippet": "unique-rel-snippet-xyz",
                    "range": [300, 320],
                    "pageLastModified": "2026-06-01T12:00:00Z",
                }),
                indexed_tags: vec!["relation".into()],
            },
        ],
    );

    // Relation `snippet` was payload-only so its string was never interned.
    assert!(engine.pool().lookup("unique-rel-snippet-xyz").is_none());
    // Page `snippet` and `range` are still indexed normally.
    let snippet_fi = engine.field_index("snippet").unwrap();
    assert_eq!(snippet_fi.exists().len(), 1);
    let range_fi = engine.field_index("range").unwrap();
    assert_eq!(range_fi.exists().len(), 1);
    assert!(range_fi.overflow_docs().is_empty());

    // `pageLastModified` is monotonic forward-only (no inverted string postings),
    // yet remains readable from forward columns.
    let plm_fi = engine.field_index("pageLastModified").unwrap();
    assert!(plm_fi.is_demoted_forward_only());
    assert!(!plm_fi.has_str_postings());
    let rel = engine
        .get_by_ref("Notes/Alpha", "relation", "Notes/Alpha@300")
        .unwrap();
    assert_eq!(
        engine.get_doc_field_json(rel.doc_id, "pageLastModified"),
        json!("2026-06-01T12:00:00Z")
    );
}

#[test]
fn test_numeric_ref_pos_not_interned_and_csr_inline_vs_large() {
    let mut engine = IndexEngine::new();
    let mut entries = Vec::new();
    for i in 0..300u32 {
        let pos = 100 + i * 10;
        entries.push(IndexEntry {
            object: json!({
                "tag": "task",
                "ref": format!("Big@{pos}"),
                "page": "Big",
                "bucket": if i < 200 { "small" } else { "small_too" },
                "common": "shared",
            }),
            indexed_tags: vec!["task".into()],
        });
    }
    engine.replace_page("Big", &entries);

    // Numeric ref suffixes ("100", "110", ...) must NOT be interned into StringPool.
    assert!(engine.pool().lookup("100").is_none());
    assert!(engine.pool().lookup("3090").is_none());
    assert_eq!(engine.stats().pages, 1);
    assert_eq!(page_doc_count(&engine, "Big"), 300);

    // Saving compacts into flat CSR buffers: <= 256 inline Slice, > 256 Bitmap.
    engine.save_snapshot(false);

    let bucket_fi = engine.field_index("bucket").unwrap();
    let small_sym = engine.pool().lookup("small").unwrap();
    assert!(matches!(
        bucket_fi.get_str_posting(small_sym).unwrap(),
        PostingRef::Slice(s) if s.len() == 200
    ));

    let common_fi = engine.field_index("common").unwrap();
    let shared_sym = engine.pool().lookup("shared").unwrap();
    let shared_posting = common_fi.get_str_posting(shared_sym).unwrap();
    assert!(matches!(shared_posting, PostingRef::Bitmap(_)));
    assert_eq!(shared_posting.len(), 300);

    // PostingRef::Slice operations match Roaring semantics.
    let small_posting = bucket_fi.get_str_posting(small_sym).unwrap();
    assert!(!small_posting.is_empty());
    assert_eq!(small_posting.len(), 200);
    assert!(small_posting.contains(0));
    assert!(!small_posting.contains(250));
    let mut filter = Roaring::new();
    filter.insert(5);
    filter.insert(250);
    let masked = small_posting.and_roaring(&filter);
    assert_eq!(masked.to_vec(), vec![5]);
    let mut union = Roaring::new();
    small_posting.or_into(&mut union);
    assert_eq!(union.len(), 200);
    assert_eq!(small_posting.to_roaring().to_vec(), small_posting.to_vec());

    // Lookup and delete by clean numeric ref without pool entries.
    let loc = engine.get_by_ref("Big", "task", "Big@110").unwrap();
    assert_eq!(loc.r#ref, "Big@110");
    assert_eq!(engine.get_by_ref("Big", "task", "110"), Some(loc));
    engine.delete_object("Big", "task", "Big@110");
    assert!(engine.get_by_ref("Big", "task", "Big@110").is_none());
    assert_eq!(page_doc_count(&engine, "Big"), 299);
}

#[test]
fn test_apply_mixed_batch_equals_direct_calls() {
    use silverbullet_index::{Mutation, MutationResult};
    let task = |page: &str, pos: u32, done: bool| IndexEntry {
        object: json!({ "tag": "task", "ref": format!("{page}@{pos}"), "page": page, "done": done }),
        indexed_tags: vec!["task".into()],
    };
    let page = |name: &str| IndexEntry {
        object: json!({ "tag": "page", "ref": name, "page": name, "name": name }),
        indexed_tags: vec!["page".into()],
    };
    // The WAL record JSON the TS host persists and Pro's Node host sends.
    let batch: Vec<Mutation> = serde_json::from_value(json!([
        { "op": "replace_page", "page": "A", "entries": [
            { "object": page("A").object, "indexed_tags": ["page"] },
            { "object": task("A", 10, false).object, "indexed_tags": ["task"] },
        ] },
        { "op": "upsert_page_objects", "page": "B", "entries": [
            { "object": page("B").object, "indexed_tags": ["page"] },
            { "object": task("B", 5, true).object, "indexed_tags": ["task"] },
        ] },
        { "op": "delete_object", "page": "A", "tag": "task", "ref": "A@10" },
        { "op": "clear_page", "page": "B" },
        { "op": "upsert_page_objects", "page": "C", "entries": [
            { "object": page("C").object, "indexed_tags": ["page"] },
        ] },
    ]))
    .unwrap();

    let mut direct = IndexEngine::new();
    let results = [
        direct.replace_page("A", &[page("A"), task("A", 10, false)]),
        direct.upsert_page_objects("B", &[page("B"), task("B", 5, true)]),
        direct.delete_object("A", "task", "A@10"),
        direct.clear_page("B"),
        direct.upsert_page_objects("C", &[page("C")]),
    ];

    let mut applied = IndexEngine::new();
    let res = applied.apply(&batch);

    // Last generation wins; changed tags deduplicated in first-seen order.
    let mut changed_tags: Vec<String> = Vec::new();
    for r in &results {
        for t in &r.changed_tags {
            if !changed_tags.contains(t) {
                changed_tags.push(t.clone());
            }
        }
    }
    assert_eq!(
        res,
        MutationResult {
            generation: results.last().unwrap().generation,
            changed_tags,
        }
    );
    assert_eq!(applied.stats(), direct.stats());
    for (p, tag, r) in [
        ("A", "page", "A"),
        ("A", "task", "A@10"),
        ("B", "page", "B"),
        ("C", "page", "C"),
    ] {
        assert_eq!(applied.get_by_ref(p, tag, r), direct.get_by_ref(p, tag, r));
    }

    // A single mutation is exactly the direct call.
    let mut one = IndexEngine::new();
    let single = one.apply(&[Mutation::ClearPage { page: "X".into() }]);
    assert_eq!(single, IndexEngine::new().clear_page("X"));
}

#[test]
fn test_mutation_decoder_refuses_malformed_input() {
    use silverbullet_index::Mutation;
    for (input, expected) in [
        (
            json!({ "op": "rename_page", "page": "A" }),
            "unknown variant",
        ),
        (json!({ "op": "clear_page" }), "missing field `page`"),
        (json!({ "page": "A" }), "missing field `op`"),
        (
            json!({ "op": "delete_object", "page": "A", "ref": "A" }),
            "missing field `tag`",
        ),
        (
            json!({ "op": "delete_object", "page": "A", "tag": "task" }),
            "missing field `ref`",
        ),
        (
            json!({ "op": "replace_page", "page": "A" }),
            "missing field `entries`",
        ),
        (json!(["clear_page", "A"]), "invalid type"),
        (json!("clear_page"), "invalid type"),
    ] {
        let err = serde_json::from_value::<Mutation>(input.clone()).unwrap_err();
        assert!(
            err.to_string().contains(expected),
            "{input}: {err} does not mention {expected:?}"
        );
    }
}

#[test]
fn large_page_updates_match_sequential_upserts_for_mixed_ref_forms() {
    let page = "Board";
    let mut batch = IndexEngine::new();
    let mut sequential = IndexEngine::new();
    let make = |tag: &str, reference: String, rank: i32| {
        entry(
            json!({"tag":tag, "ref":reference, "page":page, "rank":rank}),
            &[tag],
        )
    };
    let initial: Vec<_> = (0..256)
        .map(|i| make("task", format!("Board@{i}"), i))
        .collect();
    batch.replace_page(page, &initial);
    sequential.replace_page(page, &initial);
    let mut updates: Vec<_> = (0..256)
        .map(|i| make("task", i.to_string(), i + 1))
        .collect();
    updates.extend([
        make("task", "Board@10".into(), -1),
        make("task", "Board@010".into(), -2),
        make("task", "010".into(), -3),
        make("task", "Board".into(), -4),
        make("task", "Board@Board".into(), -5),
        make("anchor", "Board@10".into(), -6),
    ]);
    for entries in [&updates, &initial, &updates] {
        batch.upsert_page_objects(page, entries);
        for item in entries {
            sequential.upsert_page_objects(page, std::slice::from_ref(item));
        }
        assert_eq!(batch.stats().live_docs, sequential.stats().live_docs);
        for e in entries {
            let tag = e.object["tag"].as_str().unwrap();
            let reference = e.object["ref"].as_str().unwrap();
            let got = batch.get_by_ref(page, tag, reference).unwrap();
            let want = sequential.get_by_ref(page, tag, reference).unwrap();
            assert_eq!(got, want);
            assert_eq!(
                batch.get_doc_field_json(got.doc_id, "rank"),
                sequential.get_doc_field_json(want.doc_id, "rank")
            );
        }
    }
}
