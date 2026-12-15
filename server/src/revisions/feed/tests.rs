use super::walk::{collect, Cursor, EMPTY_TREE};
use super::*;
use crate::revisions::git;
use silverbullet_server_common::RevisionsMode;
use std::path::Path;

const T: i64 = 1_700_000_000;

fn repo() -> (tempfile::TempDir, RevisionStore) {
    let dir = tempfile::tempdir().unwrap();
    let store = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
    (dir, store)
}

/// Commits `paths` as they are on disk, then rewrites the commit's
/// author and committer time to `time`.
fn commit_at(
    store: &RevisionStore,
    author: &str,
    co_authors: &[(String, String)],
    paths: &[&str],
    time: i64,
) -> String {
    let paths: Vec<String> = paths.iter().map(|p| p.to_string()).collect();
    store
        .commit_batch_auto(author, "x@x", co_authors, &paths)
        .unwrap()
        .expect("a commit");
    let repo = store.repo_root().unwrap();
    let date = format!("{time} +0000");
    git::run(
        &repo,
        &[
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-q",
            "--amend",
            "--no-edit",
            "--no-verify",
            "--date",
            &date,
        ],
        &[
            ("GIT_COMMITTER_DATE", date.as_str()),
            ("GIT_COMMITTER_NAME", "SilverBullet"),
            ("GIT_COMMITTER_EMAIL", "sb@x"),
        ],
    )
    .unwrap();
    git::run(&repo, &["rev-parse", "HEAD"], &[])
        .unwrap()
        .trim()
        .to_string()
}

fn write(dir: &Path, path: &str, text: &str) {
    let full = dir.join(path);
    std::fs::create_dir_all(full.parent().unwrap()).unwrap();
    std::fs::write(full, text).unwrap();
}

fn edit_at(store: &RevisionStore, dir: &Path, path: &str, time: i64) -> String {
    write(dir, path, &format!("{path} at {time}\n"));
    commit_at(store, "Alice", &[], &[path], time)
}

fn all(store: &RevisionStore) -> Vec<FeedEntry> {
    let feed = recent_changes(store, None, 100).unwrap();
    assert!(!feed.more);
    feed.entries
}

fn summary(entries: &[FeedEntry]) -> Vec<(FeedKind, String, u32)> {
    entries
        .iter()
        .map(|e| (e.kind.clone(), e.path.clone(), e.saves))
        .collect()
}

#[test]
fn commits_less_than_an_hour_apart_form_one_burst() {
    let (dir, store) = repo();
    let first = edit_at(&store, dir.path(), "a.md", T);
    let last = edit_at(&store, dir.path(), "a.md", T + 3599);
    let entries = all(&store);
    assert_eq!(entries.len(), 1);
    let e = &entries[0];
    assert_eq!(e.kind, FeedKind::Edit);
    assert_eq!(e.path, "a.md");
    assert_eq!(e.saves, 2);
    assert_eq!(e.first_timestamp, T);
    assert_eq!(e.timestamp, T + 3599);
    assert_eq!(e.to_rev, last);
    assert_eq!(e.from_rev, EMPTY_TREE);
    assert!(e.is_new);
    assert_ne!(e.to_rev, first);
}

#[test]
fn an_hour_or_more_starts_a_new_burst() {
    let (dir, store) = repo();
    let first = edit_at(&store, dir.path(), "a.md", T);
    edit_at(&store, dir.path(), "a.md", T + 3600);
    let entries = all(&store);
    assert_eq!(
        summary(&entries),
        vec![
            (FeedKind::Edit, "a.md".to_string(), 1),
            (FeedKind::Edit, "a.md".to_string(), 1)
        ]
    );
    assert_eq!(entries[0].from_rev, first);
    assert!(!entries[0].is_new);
    assert!(entries[1].is_new);
}

#[test]
fn other_pages_in_between_do_not_break_a_burst() {
    let (dir, store) = repo();
    edit_at(&store, dir.path(), "a.md", T);
    edit_at(&store, dir.path(), "b.md", T + 60);
    edit_at(&store, dir.path(), "a.md", T + 120);
    assert_eq!(
        summary(&all(&store)),
        vec![
            (FeedKind::Edit, "a.md".to_string(), 2),
            (FeedKind::Edit, "b.md".to_string(), 1)
        ]
    );
}

#[test]
fn people_are_most_recent_first_and_deduplicated() {
    let (dir, store) = repo();
    write(dir.path(), "a.md", "one\n");
    commit_at(&store, "Alice", &[], &["a.md"], T);
    write(dir.path(), "a.md", "two\n");
    commit_at(
        &store,
        "Bob",
        &[("Alice".to_string(), "alice@x".to_string())],
        &["a.md"],
        T + 60,
    );
    let entries = all(&store);
    assert_eq!(entries[0].people, vec!["Bob", "Alice"]);
}

#[test]
fn the_silverbullet_author_is_left_out_of_people() {
    let (dir, store) = repo();
    write(dir.path(), "a.md", "one\n");
    commit_at(
        &store,
        "SilverBullet",
        &[("Bob".to_string(), "bob@x".to_string())],
        &["a.md"],
        T,
    );
    assert_eq!(all(&store)[0].people, vec!["Bob"]);
}

#[test]
fn an_edit_undone_within_its_burst_shows_nothing() {
    let (dir, store) = repo();
    write(dir.path(), "a.md", "one\n");
    commit_at(&store, "Alice", &[], &["a.md"], T);
    write(dir.path(), "a.md", "two\n");
    commit_at(&store, "Alice", &[], &["a.md"], T + 7200);
    write(dir.path(), "a.md", "one\n");
    commit_at(&store, "Alice", &[], &["a.md"], T + 7260);
    assert_eq!(
        summary(&all(&store)),
        vec![(FeedKind::Edit, "a.md".to_string(), 1)]
    );
}

#[test]
fn only_pages_outside_library_are_listed() {
    let (dir, store) = repo();
    write(dir.path(), "Library/x.md", "x\n");
    write(dir.path(), "img.png", "png");
    write(dir.path(), "a.md", "a\n");
    commit_at(
        &store,
        "Alice",
        &[],
        &["Library/x.md", "img.png", "a.md"],
        T,
    );
    assert_eq!(
        summary(&all(&store)),
        vec![(FeedKind::Edit, "a.md".to_string(), 1)]
    );
}

#[test]
fn a_delete_is_one_entry() {
    let (dir, store) = repo();
    let created = edit_at(&store, dir.path(), "x.md", T);
    std::fs::remove_file(dir.path().join("x.md")).unwrap();
    let deleted = commit_at(&store, "Alice", &[], &["x.md"], T + 7200);
    let entries = all(&store);
    assert_eq!(
        summary(&entries),
        vec![
            (FeedKind::Delete, "x.md".to_string(), 1),
            (FeedKind::Edit, "x.md".to_string(), 1)
        ]
    );
    assert_eq!(entries[0].from_rev, created);
    assert_eq!(entries[0].to_rev, deleted);
    assert!(entries[1].is_new);
}

#[test]
fn create_then_delete_within_a_burst_shows_nothing() {
    let (dir, store) = repo();
    edit_at(&store, dir.path(), "x.md", T);
    std::fs::remove_file(dir.path().join("x.md")).unwrap();
    commit_at(&store, "Alice", &[], &["x.md"], T + 60);
    assert!(all(&store).is_empty());
}

#[test]
fn a_rename_is_its_own_entry() {
    let (dir, store) = repo();
    write(dir.path(), "a.md", "some contents\nthat stay put\n");
    commit_at(&store, "Alice", &[], &["a.md"], T);
    std::fs::rename(dir.path().join("a.md"), dir.path().join("b.md")).unwrap();
    let renamed = commit_at(&store, "Bob", &[], &["a.md", "b.md"], T + 7200);
    let entries = all(&store);
    let first = &entries[0];
    assert_eq!(first.kind, FeedKind::Rename);
    assert_eq!(first.path, "b.md");
    assert_eq!(first.from.as_deref(), Some("a.md"));
    assert_eq!(first.to_rev, renamed);
    assert_eq!(first.people, vec!["Bob"]);
    let last = entries.last().unwrap();
    assert_eq!(last.kind, FeedKind::Edit);
    assert_eq!(last.path, "a.md");
    assert!(last.is_new);
}

#[test]
fn merge_commits_are_skipped() {
    let (dir, store) = repo();
    edit_at(&store, dir.path(), "a.md", T);
    let repo = store.repo_root().unwrap();
    let main = git::run(&repo, &["rev-parse", "--abbrev-ref", "HEAD"], &[])
        .unwrap()
        .trim()
        .to_string();
    git::run(&repo, &["branch", "side"], &[]).unwrap();
    edit_at(&store, dir.path(), "b.md", T + 7200);
    git::run(&repo, &["checkout", "-q", "side"], &[]).unwrap();
    edit_at(&store, dir.path(), "c.md", T + 7300);
    git::run(
        &repo,
        &[
            "-c",
            "user.name=Merger",
            "-c",
            "user.email=merger@x",
            "merge",
            "-q",
            "--no-ff",
            "-m",
            "merge",
            &main,
        ],
        &[],
    )
    .unwrap();
    let merge = git::run(&repo, &["rev-parse", "HEAD"], &[])
        .unwrap()
        .trim()
        .to_string();
    let entries = all(&store);
    assert_eq!(entries.iter().map(|e| e.saves).sum::<u32>(), 3);
    assert!(entries.iter().all(|e| e.to_rev != merge));
    assert!(entries.iter().all(|e| !e.people.contains(&"Merger".into())));
}

/// a.md every 30 min for 10 h (one burst), with b..k edited in between
/// (two bursts each, 5 h apart): 41 commits, 21 entries. Written with one
/// `git fast-import` stream; committing them one by one takes seconds.
fn long_history() -> (tempfile::TempDir, RevisionStore) {
    let (dir, store) = repo();
    let repo = store.repo_root().unwrap();
    let branch = git::run(&repo, &["symbolic-ref", "HEAD"], &[]).unwrap();
    let mut stream = String::new();
    let mut commit = |path: &str, time: i64| {
        let message = format!("Update {path}");
        let text = format!("{path} at {time}\n");
        stream.push_str(&format!(
            "commit {branch}\nauthor Alice <x@x> {time} +0000\n\
             committer SilverBullet <sb@x> {time} +0000\n\
             data {}\n{message}\nM 100644 inline {path}\ndata {}\n{text}\n",
            message.len(),
            text.len(),
            branch = branch.trim(),
        ));
    };
    let others = ["b", "c", "d", "e", "f", "g", "h", "i", "j", "k"];
    for step in 0..=20 {
        let t = T + step * 1800;
        commit("a.md", t);
        if step < 20 {
            let other = others[step as usize % others.len()];
            commit(&format!("{other}.md"), t + 900);
        }
    }
    git::run_with_stdin(&repo, &["fast-import", "--quiet"], &[], stream.into_bytes()).unwrap();
    (dir, store)
}

#[test]
fn paging_can_stop_between_a_rename_and_its_edit() {
    let (dir, store) = repo();
    write(dir.path(), "a.md", "some contents\nthat stay put\n");
    commit_at(&store, "Alice", &[], &["a.md"], T);
    std::fs::remove_file(dir.path().join("a.md")).unwrap();
    write(
        dir.path(),
        "b.md",
        "some contents\nthat stay put\nand more\n",
    );
    commit_at(&store, "Bob", &[], &["a.md", "b.md"], T + 7200);
    let mut paged = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..10 {
        let feed = recent_changes(&store, cursor.as_deref(), 1).unwrap();
        paged.extend(feed.entries);
        match feed.cursor {
            Some(next) => cursor = Some(next),
            None => break,
        }
    }
    assert_eq!(
        summary(&paged),
        vec![
            (FeedKind::Rename, "b.md".to_string(), 1),
            (FeedKind::Edit, "b.md".to_string(), 1),
            (FeedKind::Edit, "a.md".to_string(), 1)
        ]
    );
}

#[test]
fn a_delete_after_a_recreation_is_still_a_delete() {
    let (dir, store) = repo();
    edit_at(&store, dir.path(), "x.md", T);
    std::fs::remove_file(dir.path().join("x.md")).unwrap();
    commit_at(&store, "Alice", &[], &["x.md"], T + 7200);
    edit_at(&store, dir.path(), "x.md", T + 7260);
    std::fs::remove_file(dir.path().join("x.md")).unwrap();
    commit_at(&store, "Alice", &[], &["x.md"], T + 7320);
    assert_eq!(
        summary(&all(&store)),
        vec![
            (FeedKind::Delete, "x.md".to_string(), 3),
            (FeedKind::Edit, "x.md".to_string(), 1)
        ]
    );
}

const DEFAULT_CHUNK: usize = 200;

/// Pages through the whole feed `limit` entries at a time, reading the
/// log `chunk` commits at a time.
fn paged(store: &RevisionStore, limit: usize, chunk: usize) -> Vec<FeedEntry> {
    let mut entries = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..100 {
        let feed = collect(store, cursor.as_deref(), limit, chunk).unwrap();
        assert!(feed.entries.len() <= limit);
        entries.extend(feed.entries);
        match feed.cursor {
            Some(next) => cursor = Some(next),
            None => return entries,
        }
    }
    panic!("paging did not end");
}

fn keys(entries: &[FeedEntry]) -> Vec<(FeedKind, String, String, u32)> {
    entries
        .iter()
        .map(|e| (e.kind.clone(), e.path.clone(), e.to_rev.clone(), e.saves))
        .collect()
}

#[test]
fn paging_follows_both_sides_of_a_merge() {
    let (dir, store) = repo();
    edit_at(&store, dir.path(), "base.md", T);
    let repo = store.repo_root().unwrap();
    let main = git::run(&repo, &["rev-parse", "--abbrev-ref", "HEAD"], &[])
        .unwrap()
        .trim()
        .to_string();
    git::run(&repo, &["branch", "side"], &[]).unwrap();
    for step in 1..=6 {
        let (branch, page) = if step % 2 == 0 {
            (main.as_str(), format!("m{step}.md"))
        } else {
            ("side", format!("s{step}.md"))
        };
        git::run(&repo, &["checkout", "-q", branch], &[]).unwrap();
        edit_at(&store, dir.path(), &page, T + step * 7200);
    }
    git::run(&repo, &["checkout", "-q", &main], &[]).unwrap();
    git::run(
        &repo,
        &[
            "-c",
            "user.name=Merger",
            "-c",
            "user.email=merger@x",
            "merge",
            "-q",
            "--no-ff",
            "-m",
            "merge",
            "side",
        ],
        &[],
    )
    .unwrap();
    let unpaged = all(&store);
    assert_eq!(unpaged.len(), 7);
    for limit in [1, 2] {
        assert_eq!(
            keys(&paged(&store, limit, DEFAULT_CHUNK)),
            keys(&unpaged),
            "limit {limit}"
        );
        assert_eq!(
            keys(&paged(&store, limit, 2)),
            keys(&unpaged),
            "limit {limit}"
        );
    }
}

#[test]
fn reading_in_small_chunks_changes_nothing() {
    let (_dir, store) = long_history();
    let unpaged = all(&store);
    let a = unpaged.iter().find(|e| e.path == "a.md").unwrap();
    assert_eq!(a.saves, 21);
    assert_eq!(unpaged.len(), 21);
    for (limit, chunk) in [(100, 3), (1, 3), (4, 7)] {
        assert_eq!(
            keys(&paged(&store, limit, chunk)),
            keys(&unpaged),
            "limit {limit}, chunk {chunk}"
        );
    }
}

#[test]
fn a_garbled_cursor_is_an_error() {
    let (dir, store) = repo();
    edit_at(&store, dir.path(), "a.md", T);
    let err = recent_changes(&store, Some("x"), 30).unwrap_err();
    assert!(matches!(err, FeedError::BadCursor(_)), "{err}");
    let unknown = Cursor::at("0".repeat(40)).encode();
    let err = recent_changes(&store, Some(&unknown), 30).unwrap_err();
    assert!(matches!(err, FeedError::BadCursor(_)), "{err}");
}

#[test]
fn an_edit_entry_carries_its_digest() {
    let (dir, store) = repo();
    write(dir.path(), "a.md", "## A\nx\n");
    commit_at(&store, "Alice", &[], &["a.md"], T);
    write(dir.path(), "a.md", "## A\nx\ny\n");
    commit_at(&store, "Alice", &[], &["a.md"], T + 7200);
    let entries = all(&store);
    let e = &entries[0];
    assert_eq!((e.digest.added, e.digest.removed), (1, 0));
    assert_eq!(e.digest.headings, vec!["A"]);
    assert_eq!(e.digest.excerpt, vec!["y"]);
}

#[test]
fn rename_then_edit_counts_only_the_change() {
    let (dir, store) = repo();
    write(dir.path(), "a.md", "line one\nline two\nline three\n");
    commit_at(&store, "Alice", &[], &["a.md"], T);
    std::fs::remove_file(dir.path().join("a.md")).unwrap();
    write(
        dir.path(),
        "b.md",
        "line one\nline two\nline three\nline four\n",
    );
    commit_at(&store, "Bob", &[], &["a.md", "b.md"], T + 7200);
    let entries = all(&store);
    assert_eq!(
        summary(&entries),
        vec![
            (FeedKind::Rename, "b.md".to_string(), 1),
            (FeedKind::Edit, "b.md".to_string(), 1),
            (FeedKind::Edit, "a.md".to_string(), 1)
        ]
    );
    // The rename line counts nothing: the edit under the new name has it.
    assert_eq!((entries[0].digest.added, entries[0].digest.removed), (0, 0));
    let edit = &entries[1];
    assert_eq!((edit.digest.added, edit.digest.removed), (1, 0));
    assert!(!edit.is_new);
    assert_eq!(edit.digest.excerpt, vec!["line four"]);
}

#[test]
fn a_rename_then_later_edits_in_one_burst_count_only_the_change() {
    let (dir, store) = repo();
    write(dir.path(), "a.md", "line one\nline two\nline three\n");
    commit_at(&store, "Alice", &[], &["a.md"], T);
    std::fs::rename(dir.path().join("a.md"), dir.path().join("b.md")).unwrap();
    commit_at(&store, "Bob", &[], &["a.md", "b.md"], T + 7200);
    write(
        dir.path(),
        "b.md",
        "line one\nline two\nline three\nline four\n",
    );
    commit_at(&store, "Bob", &[], &["b.md"], T + 7260);
    let entries = all(&store);
    let edit = entries
        .iter()
        .find(|e| e.kind == FeedKind::Edit && e.path == "b.md")
        .unwrap();
    assert_eq!(edit.saves, 2);
    assert_eq!((edit.digest.added, edit.digest.removed), (1, 0));
    assert!(!edit.is_new);
}

#[test]
fn a_new_page_counts_all_its_lines() {
    let (dir, store) = repo();
    write(dir.path(), "a.md", "one\ntwo\nthree\n");
    commit_at(&store, "Alice", &[], &["a.md"], T);
    let entries = all(&store);
    assert!(entries[0].is_new);
    assert_eq!((entries[0].digest.added, entries[0].digest.removed), (3, 0));
    assert_eq!(entries[0].digest.excerpt, vec!["one", "two", "three"]);
}

#[test]
fn a_pure_rename_has_no_edit_entry() {
    let (dir, store) = repo();
    write(dir.path(), "a.md", "some contents\nthat stay put\n");
    commit_at(&store, "Alice", &[], &["a.md"], T);
    std::fs::rename(dir.path().join("a.md"), dir.path().join("b.md")).unwrap();
    commit_at(&store, "Bob", &[], &["a.md", "b.md"], T + 7200);
    assert_eq!(
        summary(&all(&store)),
        vec![
            (FeedKind::Rename, "b.md".to_string(), 1),
            (FeedKind::Edit, "a.md".to_string(), 1)
        ]
    );
}

#[test]
fn a_digest_reads_the_page_inside_a_space_folder() {
    let parent = tempfile::tempdir().unwrap();
    let root = parent.path().join("space");
    write(&root, "a.md", "# H\none\n");
    let repo = parent.path();
    git::run(repo, &["init", "-q"], &[]).unwrap();
    git::run(repo, &["add", "space/a.md"], &[]).unwrap();
    git::run(
        repo,
        &[
            "-c",
            "user.name=Alice",
            "-c",
            "user.email=a@x",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-q",
            "-m",
            "x",
        ],
        &[],
    )
    .unwrap();
    let store = RevisionStore::open(&root, RevisionsMode::Unmanaged).unwrap();
    let entries = all(&store);
    assert_eq!(entries[0].path, "a.md");
    assert_eq!(entries[0].digest.added, 2);
    assert_eq!(entries[0].digest.headings, vec!["H"]);
}

#[test]
fn paging_past_a_dropped_entry_matches_the_whole_feed() {
    let (dir, store) = repo();
    write(dir.path(), "a.md", "some contents\nthat stay put\n");
    commit_at(&store, "Alice", &[], &["a.md"], T);
    edit_at(&store, dir.path(), "c.md", T + 3700);
    // A pure rename: its edit entry under b.md is dropped.
    std::fs::rename(dir.path().join("a.md"), dir.path().join("b.md")).unwrap();
    commit_at(&store, "Bob", &[], &["a.md", "b.md"], T + 7400);
    edit_at(&store, dir.path(), "d.md", T + 7500);
    let unpaged = all(&store);
    assert_eq!(unpaged.len(), 4);
    let mut paged = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..20 {
        let feed = recent_changes(&store, cursor.as_deref(), 1).unwrap();
        assert!(feed.entries.len() <= 1);
        paged.extend(feed.entries);
        match feed.cursor {
            Some(next) => cursor = Some(next),
            None => break,
        }
    }
    assert_eq!(keys(&paged), keys(&unpaged));
}

#[test]
fn digests_are_cached_by_revision_range() {
    let (dir, store) = repo();
    write(dir.path(), "a.md", "## A\nx\n");
    commit_at(&store, "Alice", &[], &["a.md"], T);
    let first = all(&store);
    let cached = store.feed_digests().get(&digests::key(&first[0]));
    assert_eq!(cached.map(|d| d.added), Some(2));
    let again = all(&store);
    assert_eq!(again[0].digest.headings, vec!["A"]);
}

#[test]
fn blobs_are_read_in_one_batch() {
    let (dir, store) = repo();
    write(dir.path(), "a.md", "one\n");
    write(dir.path(), "b c.md", "two\nlines\n");
    let rev = commit_at(&store, "Alice", &[], &["a.md", "b c.md"], T);
    let repo = store.repo_root().unwrap();
    let blobs = git::read_blobs(
        &repo,
        &[
            format!("{rev}:a.md"),
            format!("{rev}:missing.md"),
            format!("{rev}:b c.md"),
        ],
    )
    .unwrap();
    assert_eq!(
        blobs,
        vec![
            Some(b"one\n".to_vec()),
            None,
            Some(b"two\nlines\n".to_vec())
        ]
    );
}

#[test]
fn the_feed_omits_absent_optional_fields() {
    let (dir, store) = repo();
    edit_at(&store, dir.path(), "a.md", T);
    let json = serde_json::to_value(recent_changes(&store, None, 50).unwrap()).unwrap();
    assert!(json.get("cursor").is_none(), "{json}");
    let entry = &json["entries"][0];
    assert!(entry.get("from").is_none(), "{entry}");
    assert!(entry.get("renamedFrom").is_none(), "{entry}");
}

#[test]
fn an_edit_after_a_rename_names_where_it_came_from() {
    let (dir, store) = repo();
    write(dir.path(), "a.md", "line one\nline two\n");
    commit_at(&store, "Alice", &[], &["a.md"], T);
    std::fs::remove_file(dir.path().join("a.md")).unwrap();
    write(dir.path(), "b.md", "line one\nline two\nline three\n");
    commit_at(&store, "Bob", &[], &["a.md", "b.md"], T + 7200);
    let feed = serde_json::to_value(recent_changes(&store, None, 50).unwrap()).unwrap();
    let edit = &feed["entries"][1];
    assert_eq!(edit["kind"], "edit");
    assert_eq!(edit["path"], "b.md");
    assert_eq!(edit["renamedFrom"], "a.md");
}

/// Times a 50-entry batch on the repository at `SB_FEED_BENCH_REPO`:
/// `cargo test -p silverbullet-server feed_batch_timing -- --ignored --nocapture`.
#[test]
#[ignore]
fn feed_batch_timing() {
    let Some(dir) = std::env::var_os("SB_FEED_BENCH_REPO") else {
        return;
    };
    let store = RevisionStore::open(Path::new(&dir), RevisionsMode::Unmanaged).unwrap();
    let mut cursor: Option<String> = None;
    for run in ["first batch, cold", "first batch, warm"] {
        let start = std::time::Instant::now();
        let feed = recent_changes(&store, None, 50).unwrap();
        println!(
            "{run}: {} entries in {:?}",
            feed.entries.len(),
            start.elapsed()
        );
        cursor = feed.cursor;
    }
    for run in ["second batch, cold", "second batch, warm"] {
        let start = std::time::Instant::now();
        let feed = recent_changes(&store, cursor.as_deref(), 50).unwrap();
        println!(
            "{run}: {} entries in {:?}",
            feed.entries.len(),
            start.elapsed()
        );
    }
}

#[test]
fn an_empty_repository_has_no_entries() {
    let (_dir, store) = repo();
    let feed = recent_changes(&store, None, 30).unwrap();
    assert!(feed.entries.is_empty());
    assert!(!feed.more);
    assert!(feed.cursor.is_none());
}

#[test]
fn batch_limit_defaults_and_clamps() {
    assert_eq!(super::batch_limit(None), 50);
    assert_eq!(super::batch_limit(Some(0)), 1);
    assert_eq!(super::batch_limit(Some(1000)), 100);
    assert_eq!(super::batch_limit(Some(7)), 7);
}

/// A merged feed leans on this: the cursor after a batch's first `k`
/// entries resumes exactly where a batch of `k` would have ended.
#[test]
fn the_cursor_after_k_entries_resumes_at_entry_k() {
    let (_dir, store) = long_history();
    let unpaged = all(&store);
    for k in 1..unpaged.len() {
        let cursor = cursor_after(&store, None, k)
            .unwrap()
            .expect("more after k");
        let rest = recent_changes(&store, Some(&cursor), 100).unwrap();
        assert_eq!(keys(&rest.entries), keys(&unpaged[k..]), "k = {k}");
    }
    assert_eq!(cursor_after(&store, None, unpaged.len()).unwrap(), None);
}
