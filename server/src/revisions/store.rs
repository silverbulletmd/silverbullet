use super::git;
use silverbullet_server_common::RevisionsMode;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const COMMITTER_NAME: &str = "SilverBullet";
const COMMITTER_EMAIL: &str = "silverbullet@silverbullet.local";

pub(super) fn commit_env<'a>(author: Option<(&'a str, &'a str)>) -> [(&'static str, &'a str); 4] {
    let (name, email) = author.unwrap_or((COMMITTER_NAME, COMMITTER_EMAIL));
    [
        ("GIT_AUTHOR_NAME", name),
        ("GIT_AUTHOR_EMAIL", email),
        ("GIT_COMMITTER_NAME", COMMITTER_NAME),
        ("GIT_COMMITTER_EMAIL", COMMITTER_EMAIL),
    ]
}

pub struct StagedChange {
    pub status: char,
    pub path: String,
    pub renamed_from: Option<String>,
}

pub(crate) const CO_AUTHOR_TRAILER: &str = "Co-authored-by";

pub struct RevisionStore {
    root: PathBuf,
    repo: Mutex<Option<PathBuf>>,
    mode: RevisionsMode,
    auto_commit: bool,
    /// Recent Changes digests already worked out for this repository.
    feed_digests: super::feed::DigestCache,
}

/// The work-tree root of the repository containing `path`, if any.
/// A filesystem walk-up — never spawns git, so it works without the binary.
pub fn discover_repo_root(path: &Path) -> Option<PathBuf> {
    let mut cur = path.canonicalize().ok()?;
    loop {
        if cur.join(".git").exists() {
            return Some(cur);
        }
        if !cur.pop() {
            return None;
        }
    }
}

fn managed_marker(repo: &Path) -> bool {
    marker_state(repo).unwrap_or(false)
}

const IN_PROGRESS_MARKERS: [&str; 5] = [
    "MERGE_HEAD",
    "rebase-merge",
    "rebase-apply",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
];

/// `.git` is a file rather than a directory inside a worktree or submodule,
/// so the real git dir has to be asked for rather than assumed.
///
/// A rebase is detected by its state directory (`rebase-merge`/`rebase-apply`),
/// as git itself does; a bare `REBASE_HEAD` can be left behind after the rebase
/// is over and must not count.
pub(crate) fn merge_in_progress(repo: &Path) -> bool {
    let git_dir = match plain_git_dir(repo) {
        Some(dir) => dir,
        None => match git::run(repo, &["rev-parse", "--absolute-git-dir"], &[]) {
            Ok(dir) => PathBuf::from(dir.trim()),
            Err(_) => return false,
        },
    };
    IN_PROGRESS_MARKERS.iter().any(|m| git_dir.join(m).exists())
}

/// A `.git` directory is the git dir itself: no git process needed (each costs
/// tens of milliseconds on Windows, on the path that opens a space).
fn plain_git_dir(repo: &Path) -> Option<PathBuf> {
    if std::env::var_os("GIT_DIR").is_some() {
        return None;
    }
    let dir = repo.join(".git");
    dir.is_dir().then_some(dir)
}

/// `None` when the key has never been set; `Some` reflects its current value.
/// A user-cleared `false` must stay `false` on re-open, not be re-marked.
fn marker_state(repo: &Path) -> Option<bool> {
    git::run(
        repo,
        &["config", "--local", "--get", "silverbullet.managed"],
        &[],
    )
    .ok()
    .map(|v| v.trim() == "true")
}

impl RevisionStore {
    pub fn open(root: &Path, mode: RevisionsMode) -> Option<RevisionStore> {
        if mode == RevisionsMode::Disabled {
            return None;
        }
        let root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
        let discovered = discover_repo_root(&root);
        let (repo, auto_commit) = match (mode, discovered) {
            (RevisionsMode::Managed, Some(repo_root)) => {
                if repo_root != root {
                    tracing::warn!(
                        "Managed revisions on a space nested in a larger repo at {repo_root:?}; \
                         treating as unmanaged"
                    );
                    (Some(repo_root), false)
                } else if !git::available() {
                    tracing::warn!("Managed revisions configured but git is not installed");
                    (Some(repo_root), false)
                } else {
                    let auto_commit = match marker_state(&repo_root) {
                        Some(v) => v,
                        None => match git::run(
                            &repo_root,
                            &["config", "--local", "silverbullet.managed", "true"],
                            &[],
                        ) {
                            Ok(_) => true,
                            Err(e) => {
                                tracing::warn!("Cannot mark repo as managed: {e}");
                                false
                            }
                        },
                    };
                    (Some(repo_root), auto_commit)
                }
            }
            (RevisionsMode::Managed, None) => {
                if !git::available() {
                    tracing::warn!("Managed revisions configured but git is not installed");
                    return None;
                }
                match git::run(&root, &["init", "-q"], &[]) {
                    Ok(_) => {
                        if let Err(e) = git::run(
                            &root,
                            &["config", "--local", "silverbullet.managed", "true"],
                            &[],
                        ) {
                            tracing::warn!("Cannot mark fresh repo as managed: {e}");
                        }
                        (Some(root.clone()), managed_marker(&root))
                    }
                    Err(e) => {
                        tracing::warn!("git init failed for {root:?}: {e}");
                        return None;
                    }
                }
            }
            (RevisionsMode::Unmanaged, repo_root) => (repo_root, false),
            (RevisionsMode::Disabled, _) => unreachable!(),
        };
        Some(RevisionStore {
            root,
            repo: Mutex::new(repo),
            mode,
            auto_commit,
            feed_digests: Default::default(),
        })
    }

    pub(crate) fn feed_digests(&self) -> &super::feed::DigestCache {
        &self.feed_digests
    }

    pub fn mode(&self) -> RevisionsMode {
        self.mode
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn auto_commit_allowed(&self) -> bool {
        self.auto_commit
    }

    /// Repo root; dormant Unmanaged stores re-discover on access.
    pub fn repo_root(&self) -> Option<PathBuf> {
        let mut guard = self.repo.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_none() && self.mode == RevisionsMode::Unmanaged {
            *guard = discover_repo_root(&self.root);
        }
        guard.clone()
    }

    /// Repo-root-relative path for a space-relative path.
    /// The space folder's path inside the repository, with its trailing
    /// slash; none when the space is the repository root.
    pub(crate) fn space_prefix(&self) -> Option<String> {
        Some(self.rel("")).filter(|p| !p.is_empty())
    }

    pub fn rel(&self, space_path: &str) -> String {
        let prefix = self
            .repo_root()
            .and_then(|repo| {
                self.root
                    .strip_prefix(&repo)
                    .ok()
                    .map(|rel| rel.to_string_lossy().replace('\\', "/"))
            })
            .filter(|p| !p.is_empty());
        match prefix {
            Some(p) => format!("{p}/{space_path}"),
            None => space_path.to_string(),
        }
    }

    /// The commit HEAD points at, if there is one.
    pub fn head_id(&self) -> Option<String> {
        let repo = self.repo_root()?;
        git::run(&repo, &["rev-parse", "--verify", "--quiet", "HEAD"], &[])
            .ok()
            .map(|id| id.trim().to_string())
    }

    pub fn head_exists(&self) -> bool {
        self.repo_root()
            .map(|repo| {
                git::check(&repo, &["rev-parse", "--verify", "--quiet", "HEAD"], 1).unwrap_or(false)
            })
            .unwrap_or(false)
    }

    fn prepare_commit(&self) -> Result<PathBuf, String> {
        let repo = self.repo_root().ok_or("no repository")?;
        if !self.auto_commit {
            return Err("auto-commit not allowed for this repo".to_string());
        }
        if self.head_exists() && !git::check(&repo, &["symbolic-ref", "--quiet", "HEAD"], 1)? {
            return Err("HEAD is detached; auto-commit paused".to_string());
        }
        if merge_in_progress(&repo) {
            return Err("merge in progress; auto-commit paused".to_string());
        }
        Ok(repo)
    }

    fn commit_staged(
        &self,
        repo: &Path,
        author_name: &str,
        author_email: &str,
        message: &str,
    ) -> Result<Option<String>, String> {
        if git::check(repo, &["diff", "--cached", "--quiet"], 1)? {
            return Ok(None);
        }
        git::run(
            repo,
            &[
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-q",
                "--no-verify",
                "-m",
                message,
            ],
            &commit_env(Some((author_name, author_email))),
        )?;
        let id = git::run(repo, &["rev-parse", "HEAD"], &[])?;
        Ok(Some(id.trim().to_string()))
    }

    fn stage_paths(&self, repo: &Path, paths: &[String]) -> Result<(), String> {
        let rels: Vec<String> = paths.iter().map(|path| self.rel(path)).collect();
        let present: Vec<bool> = rels
            .iter()
            .map(|rel| match std::fs::symlink_metadata(repo.join(rel)) {
                Ok(_) => Ok(true),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
                Err(error) => Err(format!("failed to inspect revision path {rel}: {error}")),
            })
            .collect::<Result<_, _>>()?;
        // Neither list goes on the command line: Windows caps it at 32K
        // characters, which a startup rescan of a large space exceeds.
        // `ls-files` has no `--pathspec-from-file`, so list the whole index
        // and filter here instead.
        let tracked: HashSet<Vec<u8>> = if present.iter().all(|present| *present) {
            HashSet::new()
        } else {
            git::run_bytes(repo, &["ls-files", "-z", "--cached"], &[])?
                .split(|byte| *byte == 0)
                .filter(|path| !path.is_empty())
                .map(<[u8]>::to_vec)
                .collect()
        };
        let mut pathspecs = Vec::new();
        for (rel, present) in rels.iter().zip(present) {
            if present || tracked.contains(rel.as_bytes()) {
                pathspecs.extend_from_slice(b":(literal)");
                pathspecs.extend_from_slice(rel.as_bytes());
                pathspecs.push(0);
            }
        }
        if pathspecs.is_empty() {
            return Ok(());
        }
        git::run_with_stdin(
            repo,
            &[
                "add",
                "-A",
                "-f",
                "--pathspec-from-file=-",
                "--pathspec-file-nul",
            ],
            &[],
            pathspecs,
        )?;
        Ok(())
    }

    /// Drop the paths `.gitignore` excludes. [`Self::commit_batch`] forces
    /// past `.gitignore`, which suits a page someone edits in SilverBullet but
    /// not a list of everything in the folder, so callers with such a list
    /// filter it here first. Tracked paths are kept, deletions included:
    /// `check-ignore` never reports a path that is in the index.
    pub fn without_ignored(&self, paths: Vec<String>) -> Result<Vec<String>, String> {
        let Some(repo) = self.repo_root() else {
            return Ok(paths);
        };
        if paths.is_empty() {
            return Ok(paths);
        }
        let rels: Vec<String> = paths.iter().map(|path| self.rel(path)).collect();
        let mut input = Vec::new();
        for rel in &rels {
            input.extend_from_slice(rel.as_bytes());
            input.push(0);
        }
        // Stdin, not arguments: Windows caps a command line at 32K characters.
        let out = git::run_bytes_with_stdin_tolerating(
            &repo,
            &["check-ignore", "--stdin", "-z"],
            input,
            1,
        )?;
        let ignored: HashSet<&[u8]> = out
            .split(|byte| *byte == 0)
            .filter(|path| !path.is_empty())
            .collect();
        Ok(paths
            .into_iter()
            .zip(rels)
            .filter(|(_, rel)| !ignored.contains(rel.as_bytes()))
            .map(|(path, _)| path)
            .collect())
    }

    /// Commit the current on-disk state of `paths` (space-relative). Missing
    /// files become deletions. Returns Ok(None) when nothing changed.
    pub fn commit_batch(
        &self,
        author_name: &str,
        author_email: &str,
        message: &str,
        paths: &[String],
    ) -> Result<Option<String>, String> {
        if paths.is_empty() {
            return Ok(None);
        }
        let repo = self.prepare_commit()?;
        self.stage_paths(&repo, paths)?;
        self.commit_staged(&repo, author_name, author_email, message)
    }

    /// Like [`Self::commit_batch`], but derives the message from what
    /// actually landed in the index instead of taking one from the caller.
    /// A classification failure must never cost a commit, so it falls back
    /// to the generic multi-path summary rather than erroring out.
    /// `co_authors` (`name`, `email`) are credited with `Co-authored-by:`
    /// trailers, git's convention for a commit more than one person made.
    pub fn commit_batch_auto(
        &self,
        author_name: &str,
        author_email: &str,
        co_authors: &[(String, String)],
        paths: &[String],
    ) -> Result<Option<String>, String> {
        if paths.is_empty() {
            return Ok(None);
        }
        let repo = self.prepare_commit()?;
        self.stage_paths(&repo, paths)?;
        let mut message = self
            .classify_staged(&repo, paths)
            .ok()
            .and_then(|c| derive_message(&c))
            .unwrap_or_else(|| fallback_message(paths));
        if !co_authors.is_empty() {
            message.push('\n');
            for (name, email) in co_authors {
                message.push_str(&format!("\n{CO_AUTHOR_TRAILER}: {name} <{email}>"));
            }
        }
        self.commit_staged(&repo, author_name, author_email, &message)
    }

    /// `-z` records are `<status>\0<path>`, except renames and copies, which
    /// carry a second path -- the destination, which is the one that now exists.
    ///
    /// Filters in memory rather than by pathspec: `diff` has no
    /// `--pathspec-from-file`, and a large batch overflows the Windows
    /// command-line limit.
    fn classify_staged(&self, repo: &Path, paths: &[String]) -> Result<Vec<StagedChange>, String> {
        let rels: HashSet<String> = paths.iter().map(|p| self.rel(p)).collect();
        let out = git::run(repo, &["diff", "--cached", "--name-status", "-z"], &[])?;
        let mut fields = out.split('\0').filter(|f| !f.is_empty());
        let mut changes = Vec::new();
        while let Some(status) = fields.next() {
            let code = status.chars().next().unwrap_or('M');
            let first = match fields.next() {
                Some(p) => p,
                None => break,
            };
            let (path, renamed_from) = if matches!(code, 'R' | 'C') {
                match fields.next() {
                    Some(dest) => (dest, Some(first.to_string())),
                    None => (first, None),
                }
            } else {
                (first, None)
            };
            if !rels.contains(path) {
                continue;
            }
            changes.push(StagedChange {
                status: code,
                path: path.to_string(),
                renamed_from,
            });
        }
        Ok(changes)
    }

    /// Commit everything under the space that differs from HEAD, whether or
    /// not the engine ever observed it changing. Unlike [`Self::commit_batch`],
    /// which names every path it stages, this one adds by directory, so it
    /// must not force past `.gitignore` -- a blanket `-f` would sweep in
    /// whatever else lives in the folder.
    pub fn commit_all(
        &self,
        author_name: &str,
        author_email: &str,
        message: &str,
    ) -> Result<Option<String>, String> {
        let repo = self.prepare_commit()?;

        let prefix = self.rel("");
        let pathspec = format!(":(literal){prefix}");
        let mut add_args: Vec<&str> = vec!["add", "-A", "--"];
        if !prefix.is_empty() {
            add_args.push(&pathspec);
        }
        git::run(&repo, &add_args, &[])?;

        self.commit_staged(&repo, author_name, author_email, message)
    }
}

fn noun(paths: &[&str], count: usize) -> &'static str {
    let page = paths.iter().all(|p| p.ends_with(".md"));
    match (page, count) {
        (true, 1) => "page",
        (true, _) => "pages",
        (false, 1) => "file",
        (false, _) => "files",
    }
}

fn derive_message(changes: &[StagedChange]) -> Option<String> {
    if changes.is_empty() {
        return None;
    }
    if changes.len() == 1 {
        let c = &changes[0];
        if c.status == 'R' {
            return Some(match &c.renamed_from {
                Some(from) => format!("Rename {from} \u{2192} {}", c.path),
                None => format!("Rename {}", c.path),
            });
        }
        let verb = match c.status {
            'A' => "Create",
            'D' => "Delete",
            _ => "Update",
        };
        return Some(format!("{verb} {}", c.path));
    }
    let group = |code: char| -> Vec<&str> {
        changes
            .iter()
            .filter(|c| {
                if code == 'M' {
                    !matches!(c.status, 'A' | 'D' | 'R')
                } else {
                    c.status == code
                }
            })
            .map(|c| c.path.as_str())
            .collect()
    };
    let parts: Vec<(&str, Vec<&str>)> = vec![
        ("update", group('M')),
        ("create", group('A')),
        ("delete", group('D')),
        ("rename", group('R')),
    ];
    let present: Vec<(&str, Vec<&str>)> =
        parts.into_iter().filter(|(_, v)| !v.is_empty()).collect();
    let (lead_verb, lead) = present.first()?;
    let lead_verb: &str = lead_verb;
    let all: Vec<&str> = changes.iter().map(|c| c.path.as_str()).collect();
    let mut out = format!(
        "{}{} {} {}",
        lead_verb[..1].to_uppercase(),
        &lead_verb[1..],
        lead.len(),
        noun(&all, lead.len())
    );
    for (verb, group) in present.iter().skip(1) {
        out.push_str(&format!(", {verb} {}", group.len()));
    }
    Some(out)
}

/// Message used when classification is unavailable or produced nothing.
fn fallback_message(paths: &[String]) -> String {
    match paths.len() {
        1 => format!("Update {}", paths[0]),
        2 => format!("Update {}, {}", paths[0], paths[1]),
        n => format!("Update {}, {} (+{} more)", paths[0], paths[1], n - 2),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use silverbullet_server_common::RevisionsMode;
    use std::path::Path;

    fn git_out(dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    #[test]
    fn disabled_mode_yields_no_store() {
        let dir = tempfile::tempdir().unwrap();
        assert!(RevisionStore::open(dir.path(), RevisionsMode::Disabled).is_none());
    }

    #[test]
    fn managed_mode_inits_and_marks_repo() {
        let dir = tempfile::tempdir().unwrap();
        let store = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
        assert!(dir.path().join(".git").is_dir());
        assert!(store.auto_commit_allowed());
        assert_eq!(
            git_out(dir.path(), &["config", "--local", "silverbullet.managed"]),
            "true"
        );
    }

    #[test]
    fn unmanaged_mode_never_inits_and_never_allows_commits() {
        let dir = tempfile::tempdir().unwrap();
        let store = RevisionStore::open(dir.path(), RevisionsMode::Unmanaged).unwrap();
        assert!(!dir.path().join(".git").exists(), "unmanaged must not init");
        assert!(store.repo_root().is_none(), "no repo yet: dormant");
        assert!(!store.auto_commit_allowed());
    }

    #[test]
    fn unmanaged_dormant_picks_up_a_user_created_repo_without_restart() {
        let dir = tempfile::tempdir().unwrap();
        let store = RevisionStore::open(dir.path(), RevisionsMode::Unmanaged).unwrap();
        assert!(store.repo_root().is_none());
        git_out(dir.path(), &["init", "-q"]);
        assert!(store.repo_root().is_some(), "re-discovery on access");
    }

    #[test]
    fn managed_marker_cleared_by_user_disables_auto_commit() {
        let dir = tempfile::tempdir().unwrap();
        git_out(dir.path(), &["init", "-q"]);
        let store = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
        assert!(
            store.auto_commit_allowed(),
            "managed mode marks an existing repo too"
        );
        git_out(
            dir.path(),
            &["config", "--local", "silverbullet.managed", "false"],
        );
        let store2 = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
        assert!(
            !store2.auto_commit_allowed(),
            "cleared marker wins over mode"
        );
    }

    #[test]
    fn commit_batch_commits_writes_and_deletes_with_author() {
        let dir = tempfile::tempdir().unwrap();
        let store = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
        std::fs::write(dir.path().join("index.md"), b"# Hello\n").unwrap();
        std::fs::create_dir_all(dir.path().join("sub")).unwrap();
        std::fs::write(dir.path().join("sub/note.md"), b"v1\n").unwrap();
        let id = store
            .commit_batch(
                "Alice",
                "alice@silverbullet.local",
                "Update 2 files",
                &["index.md".into(), "sub/note.md".into()],
            )
            .unwrap();
        assert!(id.is_some());

        std::fs::remove_file(dir.path().join("sub/note.md")).unwrap();
        let id2 = store
            .commit_batch(
                "Bob",
                "bob@silverbullet.local",
                "Delete sub/note.md",
                &["sub/note.md".into()],
            )
            .unwrap();
        assert!(id2.is_some());

        assert_eq!(
            git_out(dir.path(), &["log", "-1", "--format=%an <%ae>|%cn"]),
            "Bob <bob@silverbullet.local>|SilverBullet"
        );
        assert_eq!(git_out(dir.path(), &["log", "--format=%an"]), "Bob\nAlice");
        assert_eq!(
            git_out(dir.path(), &["status", "--porcelain"]),
            "",
            "clean tree after commit"
        );
        let files = git_out(dir.path(), &["ls-tree", "-r", "--name-only", "HEAD"]);
        assert!(!files.contains("sub/note.md"), "{files}");
    }

    #[test]
    fn commit_batch_with_no_effective_change_creates_no_commit() {
        let dir = tempfile::tempdir().unwrap();
        let store = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
        std::fs::write(dir.path().join("a.md"), b"x").unwrap();
        store
            .commit_batch("A", "a@x", "first", &["a.md".into()])
            .unwrap();
        let id = store
            .commit_batch("A", "a@x", "again", &["a.md".into()])
            .unwrap();
        assert!(
            id.is_none(),
            "identical content must not produce an empty commit"
        );
    }

    #[test]
    fn commit_batch_with_no_paths_is_a_noop() {
        let dir = tempfile::tempdir().unwrap();
        let store = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
        std::fs::write(dir.path().join(".gitignore"), b"ignored.md\n").unwrap();
        std::fs::write(dir.path().join("ignored.md"), b"x").unwrap();
        std::fs::write(dir.path().join("tracked.md"), b"x").unwrap();

        let id = store.commit_batch("A", "a@x", "noop", &[]).unwrap();
        assert!(id.is_none());

        let status = git_out(dir.path(), &["status", "--porcelain", "--ignored"]);
        assert!(status.contains("?? tracked.md"), "{status}");
        assert!(status.contains("!! ignored.md"), "{status}");

        let head = std::process::Command::new("git")
            .arg("-C")
            .arg(dir.path())
            .args(["rev-parse", "--verify", "--quiet", "HEAD"])
            .output()
            .unwrap();
        assert!(!head.status.success(), "no commit should exist");
    }

    #[test]
    fn commit_batch_ignores_a_vanished_untracked_path() {
        let dir = tempfile::tempdir().unwrap();
        let store = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
        std::fs::write(dir.path().join("gone.md"), b"ephemeral").unwrap();
        std::fs::remove_file(dir.path().join("gone.md")).unwrap();

        let id = store
            .commit_batch_auto("A", "a@x", &[], &["gone.md".into()])
            .unwrap();

        assert!(id.is_none());
        assert!(!store.head_exists(), "no commit should exist");
    }

    #[test]
    fn commit_batch_commits_a_live_path_beside_a_vanished_untracked_path() {
        let dir = tempfile::tempdir().unwrap();
        let store = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
        std::fs::write(dir.path().join("gone.md"), b"ephemeral").unwrap();
        std::fs::remove_file(dir.path().join("gone.md")).unwrap();
        std::fs::write(dir.path().join("live.md"), b"kept").unwrap();

        let id = store
            .commit_batch_auto("A", "a@x", &[], &["gone.md".into(), "live.md".into()])
            .unwrap();

        assert!(id.is_some());
        assert_eq!(
            git_out(dir.path(), &["ls-tree", "-r", "--name-only", "HEAD"]),
            "live.md"
        );
    }

    /// Windows caps a command line at 32K characters, so a startup rescan of
    /// a large space used to fail every commit with os error 206. Unix limits
    /// are far higher, so this batch is sized past them to fail the same way.
    #[test]
    fn commit_batch_auto_handles_more_paths_than_fit_on_a_command_line() {
        let dir = tempfile::tempdir().unwrap();
        let store = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
        // Few long paths rather than many short ones: `git add` matches
        // literal pathspecs in roughly quadratic time.
        let folder = ["f", "g", "h", "i"].map(|c| c.repeat(200)).join("/");
        std::fs::create_dir_all(dir.path().join(&folder)).unwrap();
        let paths: Vec<String> = (0..3_800)
            .map(|i| format!("{folder}/page {i:05}.md"))
            .collect();
        assert!(paths.iter().map(String::len).sum::<usize>() > 3_000_000);
        for path in &paths {
            std::fs::write(dir.path().join(path), b"x").unwrap();
        }
        store.commit_all("A", "a@x", "base").unwrap().unwrap();

        for (i, path) in paths.iter().enumerate() {
            if i % 2 == 0 {
                std::fs::remove_file(dir.path().join(path)).unwrap();
            } else {
                std::fs::write(dir.path().join(path), b"y").unwrap();
            }
        }
        let id = store.commit_batch_auto("A", "a@x", &[], &paths).unwrap();

        assert!(id.is_some());
        assert_eq!(
            git_out(dir.path(), &["ls-tree", "-r", "--name-only", "HEAD"])
                .lines()
                .count(),
            1_900
        );
        assert_eq!(git_out(dir.path(), &["status", "--porcelain"]), "");
    }

    #[test]
    fn commit_batch_handles_literal_pathspecs() {
        let dir = tempfile::tempdir().unwrap();
        let store = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
        std::fs::create_dir(dir.path().join("nested space")).unwrap();
        let paths = [
            ":weird.md",
            "*.md",
            "[bracket].md",
            "-leading.md",
            "space name.md",
            "nested space/note.md",
        ];
        for path in paths {
            std::fs::write(dir.path().join(path), b"x").unwrap();
        }
        let id = store
            .commit_batch("A", "a@x", "literal paths", &paths.map(str::to_string))
            .unwrap();
        assert!(id.is_some());
        let files = git_out(dir.path(), &["ls-tree", "-r", "--name-only", "HEAD"]);
        for path in paths {
            assert!(files.lines().any(|line| line == path), "{files}");
        }

        for path in paths {
            std::fs::remove_file(dir.path().join(path)).unwrap();
        }
        let id = store
            .commit_batch(
                "A",
                "a@x",
                "delete literal paths",
                &paths.map(str::to_string),
            )
            .unwrap();
        assert!(id.is_some());
        assert_eq!(
            git_out(dir.path(), &["ls-tree", "-r", "--name-only", "HEAD"]),
            ""
        );
    }

    #[cfg(unix)]
    #[test]
    fn commit_batch_stages_a_broken_symlink() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let store = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
        symlink("missing-target.md", dir.path().join("link.md")).unwrap();

        let id = store
            .commit_batch("A", "a@x", "symlink", &["link.md".into()])
            .unwrap();

        assert!(id.is_some());
        assert!(git_out(dir.path(), &["ls-tree", "HEAD", "link.md"]).starts_with("120000 blob "));
        assert_eq!(
            git_out(dir.path(), &["show", "HEAD:link.md"]),
            "missing-target.md"
        );
    }

    #[test]
    fn commit_batch_stages_past_a_user_gitignore() {
        let dir = tempfile::tempdir().unwrap();
        let store = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
        std::fs::write(dir.path().join(".gitignore"), b"notes/\n").unwrap();
        std::fs::create_dir_all(dir.path().join("notes")).unwrap();
        std::fs::write(dir.path().join("notes/x.md"), b"x").unwrap();
        store
            .commit_batch("A", "a@x", "add", &["notes/x.md".into()])
            .unwrap();
        let files = git_out(dir.path(), &["ls-tree", "-r", "--name-only", "HEAD"]);
        assert!(files.contains("notes/x.md"), "{files}");
    }

    #[test]
    fn without_ignored_drops_untracked_ignored_paths_only() {
        let dir = tempfile::tempdir().unwrap();
        let store = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
        std::fs::create_dir_all(dir.path().join("out")).unwrap();
        std::fs::write(dir.path().join("out/tracked.md"), b"t").unwrap();
        store
            .commit_batch("A", "a@x", "add", &["out/tracked.md".into()])
            .unwrap();
        std::fs::write(dir.path().join(".gitignore"), b"out/\n").unwrap();
        std::fs::write(dir.path().join("out/new.js"), b"n").unwrap();
        std::fs::write(dir.path().join("page.md"), b"p").unwrap();

        let kept = store
            .without_ignored(vec![
                "out/tracked.md".into(),
                "out/new.js".into(),
                "page.md".into(),
            ])
            .unwrap();

        assert_eq!(
            kept,
            vec!["out/tracked.md".to_string(), "page.md".to_string()]
        );
    }

    #[test]
    fn detached_head_pauses_commits() {
        let dir = tempfile::tempdir().unwrap();
        let store = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
        std::fs::write(dir.path().join("a.md"), b"x").unwrap();
        store
            .commit_batch("A", "a@x", "first", &["a.md".into()])
            .unwrap();
        let head = git_out(dir.path(), &["rev-parse", "HEAD"]);
        git_out(dir.path(), &["checkout", "-q", "--detach", &head]);
        std::fs::write(dir.path().join("a.md"), b"y").unwrap();
        assert!(store
            .commit_batch("A", "a@x", "second", &["a.md".into()])
            .is_err());
    }

    #[test]
    fn merge_in_progress_pauses_commits() {
        let dir = tempfile::TempDir::new().unwrap();
        let store = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
        std::fs::write(dir.path().join("note.md"), "base\n").unwrap();
        store
            .commit_batch("A", "a@x.test", "base", &["note.md".into()])
            .unwrap();

        git_out(dir.path(), &["checkout", "-b", "other"]);
        std::fs::write(dir.path().join("note.md"), "theirs\n").unwrap();
        store
            .commit_batch("B", "b@x.test", "theirs", &["note.md".into()])
            .unwrap();
        git_out(dir.path(), &["checkout", "-"]);
        std::fs::write(dir.path().join("note.md"), "ours\n").unwrap();
        store
            .commit_batch("A", "a@x.test", "ours", &["note.md".into()])
            .unwrap();

        let error = git::run(
            dir.path(),
            &[
                "-c",
                "user.name=Sample",
                "-c",
                "user.email=sample@example.test",
                "merge",
                "other",
            ],
            &[],
        )
        .unwrap_err();
        assert!(merge_in_progress(dir.path()), "merge failed: {error}");

        let err = store
            .commit_batch("A", "a@x.test", "should not land", &["note.md".into()])
            .unwrap_err();
        assert!(err.contains("merge"), "got: {err}");

        let log = git_out(dir.path(), &["log", "--oneline"]);
        assert!(!log.contains("should not land"));
    }

    #[test]
    fn stale_rebase_head_alone_is_not_in_progress() {
        let dir = tempfile::TempDir::new().unwrap();
        let store = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
        std::fs::write(dir.path().join("note.md"), "base\n").unwrap();
        store
            .commit_batch("A", "a@x.test", "base", &["note.md".into()])
            .unwrap();

        // A leftover REBASE_HEAD without rebase-merge/ or rebase-apply/ is
        // not a rebase in progress for git, so it must not be for us either.
        let head = git_out(dir.path(), &["rev-parse", "HEAD"]);
        std::fs::write(dir.path().join(".git/REBASE_HEAD"), format!("{head}\n")).unwrap();
        assert!(!merge_in_progress(dir.path()));
    }

    #[test]
    fn conflicted_rebase_is_in_progress() {
        let dir = tempfile::TempDir::new().unwrap();
        let store = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
        std::fs::write(dir.path().join("note.md"), "base\n").unwrap();
        store
            .commit_batch("A", "a@x.test", "base", &["note.md".into()])
            .unwrap();

        git_out(dir.path(), &["checkout", "-b", "other"]);
        std::fs::write(dir.path().join("note.md"), "theirs\n").unwrap();
        store
            .commit_batch("B", "b@x.test", "theirs", &["note.md".into()])
            .unwrap();
        git_out(dir.path(), &["checkout", "-"]);
        std::fs::write(dir.path().join("note.md"), "ours\n").unwrap();
        store
            .commit_batch("A", "a@x.test", "ours", &["note.md".into()])
            .unwrap();

        let error = git::run(
            dir.path(),
            &[
                "-c",
                "user.name=Sample",
                "-c",
                "user.email=sample@example.test",
                "rebase",
                "other",
            ],
            &[],
        )
        .unwrap_err();
        assert!(merge_in_progress(dir.path()), "rebase failed: {error}");
        assert!(dir.path().join(".git/REBASE_HEAD").exists());
    }

    #[test]
    fn space_as_subfolder_of_a_larger_repo_maps_paths_via_prefix() {
        let dir = tempfile::tempdir().unwrap();
        git_out(dir.path(), &["init", "-q"]);
        let sub = dir.path().join("docs");
        std::fs::create_dir_all(&sub).unwrap();
        let store = RevisionStore::open(&sub, RevisionsMode::Unmanaged).unwrap();
        assert_eq!(store.rel("index.md"), "docs/index.md");
    }

    #[test]
    fn discover_repo_root_walks_up_without_git() {
        let dir = tempfile::tempdir().unwrap();
        assert!(discover_repo_root(dir.path()).is_none());
        std::fs::create_dir_all(dir.path().join(".git")).unwrap();
        let sub = dir.path().join("a/b");
        std::fs::create_dir_all(&sub).unwrap();
        assert_eq!(
            discover_repo_root(&sub).unwrap(),
            dir.path().canonicalize().unwrap()
        );
    }

    fn message_of(dir: &tempfile::TempDir) -> String {
        git_out(dir.path(), &["log", "-1", "--format=%s"])
    }

    #[test]
    fn derived_message_names_a_single_created_page() {
        let dir = tempfile::tempdir().unwrap();
        let store = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
        std::fs::write(dir.path().join("Alpha.md"), b"hi").unwrap();
        store
            .commit_batch_auto("alice", "alice@x", &[], &["Alpha.md".into()])
            .unwrap();
        assert_eq!(message_of(&dir), "Create Alpha.md");
    }

    #[test]
    fn derived_message_names_an_update_a_deletion_and_a_rename() {
        let dir = tempfile::tempdir().unwrap();
        let store = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
        std::fs::write(dir.path().join("Alpha.md"), b"hi").unwrap();
        std::fs::write(dir.path().join("Beta.md"), b"yo").unwrap();
        std::fs::write(dir.path().join("Gamma.md"), b"same content\n").unwrap();
        store
            .commit_batch_auto(
                "alice",
                "alice@x",
                &[],
                &["Alpha.md".into(), "Beta.md".into(), "Gamma.md".into()],
            )
            .unwrap();

        std::fs::write(dir.path().join("Alpha.md"), b"changed").unwrap();
        store
            .commit_batch_auto("alice", "alice@x", &[], &["Alpha.md".into()])
            .unwrap();
        assert_eq!(message_of(&dir), "Update Alpha.md");

        std::fs::remove_file(dir.path().join("Beta.md")).unwrap();
        store
            .commit_batch_auto("alice", "alice@x", &[], &["Beta.md".into()])
            .unwrap();
        assert_eq!(message_of(&dir), "Delete Beta.md");

        // Identical content, matching read.rs's rename tests, so git's
        // rename detector fires at 100% similarity and this can't go flaky.
        std::fs::rename(dir.path().join("Gamma.md"), dir.path().join("Delta.md")).unwrap();
        store
            .commit_batch_auto(
                "alice",
                "alice@x",
                &[],
                &["Gamma.md".into(), "Delta.md".into()],
            )
            .unwrap();
        assert_eq!(message_of(&dir), "Rename Gamma.md \u{2192} Delta.md");
    }

    #[test]
    fn derived_message_counts_a_mixed_batch() {
        let dir = tempfile::tempdir().unwrap();
        let store = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
        for name in ["a.md", "b.md", "c.md"] {
            std::fs::write(dir.path().join(name), b"x").unwrap();
        }
        store
            .commit_batch_auto(
                "alice",
                "alice@x",
                &[],
                &["a.md".into(), "b.md".into(), "c.md".into()],
            )
            .unwrap();
        assert_eq!(message_of(&dir), "Create 3 pages");

        std::fs::write(dir.path().join("a.md"), b"y").unwrap();
        std::fs::write(dir.path().join("d.md"), b"new").unwrap();
        std::fs::remove_file(dir.path().join("c.md")).unwrap();
        store
            .commit_batch_auto(
                "alice",
                "alice@x",
                &[],
                &["a.md".into(), "c.md".into(), "d.md".into()],
            )
            .unwrap();
        assert_eq!(message_of(&dir), "Update 1 page, create 1, delete 1");
    }

    #[test]
    fn derived_message_says_file_for_a_non_markdown_path() {
        let dir = tempfile::tempdir().unwrap();
        let store = RevisionStore::open(dir.path(), RevisionsMode::Managed).unwrap();
        std::fs::write(dir.path().join("logo.png"), b"\x89PNG").unwrap();
        std::fs::write(dir.path().join("icon.png"), b"\x89PNG").unwrap();
        store
            .commit_batch_auto(
                "alice",
                "alice@x",
                &[],
                &["logo.png".into(), "icon.png".into()],
            )
            .unwrap();
        assert_eq!(message_of(&dir), "Create 2 files");
    }

    #[test]
    fn fallback_message_names_a_single_path() {
        assert_eq!(fallback_message(&["a.md".into()]), "Update a.md");
    }

    #[test]
    fn fallback_message_lists_two_paths() {
        assert_eq!(
            fallback_message(&["a.md".into(), "b.md".into()]),
            "Update a.md, b.md"
        );
    }

    #[test]
    fn fallback_message_summarizes_more_than_two_paths() {
        assert_eq!(
            fallback_message(&["a.md".into(), "b.md".into(), "c.md".into(), "d.md".into()]),
            "Update a.md, b.md (+2 more)"
        );
    }
}
