//! Whole cache folders: [`sweep`] tidies the `lua-cache` folder at startup
//! and every [`SWEEP_INTERVAL`], and [`remove_space_cache`] removes a
//! deleted space's. Caches open in this process are registered here
//! ([`register_open`]), so a sweep expires their idle entries instead of
//! removing their folders.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, Weak};

use super::{safe_dir_name, LuaCache, IDLE_TTL_MS, SERVED_FILE};

/// How often [`spawn_sweeps`] sweeps.
pub const SWEEP_INTERVAL: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

/// The caches open in this process, by [`open_key`] of their space folder.
static OPEN: Mutex<BTreeMap<String, Weak<LuaCache>>> = Mutex::new(BTreeMap::new());

fn open_key(space_dir: &Path) -> String {
    space_dir.to_string_lossy().to_lowercase()
}

/// Locks the registry of open caches, dropping closed ones. Held while a
/// cache opens, so a sweep can't remove its folder meanwhile.
pub(super) fn lock_open() -> MutexGuard<'static, BTreeMap<String, Weak<LuaCache>>> {
    let mut open = OPEN.lock().unwrap();
    open.retain(|_, cache| cache.strong_count() > 0);
    open
}

/// Registers `cache`, open on `space_dir`, in the registry `open` locked by [`lock_open`].
pub(super) fn register_open(
    open: &mut BTreeMap<String, Weak<LuaCache>>,
    space_dir: &Path,
    cache: &Arc<LuaCache>,
) {
    open.insert(open_key(space_dir), Arc::downgrade(cache));
}

/// Tidies `root` (the `lua-cache` folder): removes the folder of every space
/// not in `live_ids` (matched ignoring case), inside the others every codegen
/// folder but `current_codegen` (when known), and a space's whole folder when
/// nothing in it was served or written for [`IDLE_TTL_MS`]. A space with a
/// cache open in this process keeps its folders; its idle entries expire
/// instead ([`LuaCache::expire_idle`]). Entries that aren't folders are left
/// alone. Blocking; failures are logged.
pub fn sweep(root: &Path, live_ids: &HashSet<String>, current_codegen: Option<&str>, now_ms: i64) {
    let Ok(items) = std::fs::read_dir(root) else {
        return;
    };
    let live: HashSet<String> = live_ids.iter().map(|id| id.to_lowercase()).collect();
    for item in items.flatten() {
        if !item.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let space_dir = item.path();
        // Held while removing, so the space can't be opened meanwhile
        let open = OPEN.lock().unwrap();
        if let Some(cache) = open.get(&open_key(&space_dir)).and_then(Weak::upgrade) {
            drop(open);
            cache.expire_idle(now_ms);
            continue;
        }
        let name = item.file_name().to_string_lossy().to_lowercase();
        if !live.contains(&name) {
            remove_dir(&space_dir, "of a space that no longer exists");
            continue;
        }
        // Before removing anything, which would look like activity
        let idle = now_ms - last_activity(&space_dir) > IDLE_TTL_MS;
        if idle {
            remove_dir(&space_dir, "unused for 30 days");
            continue;
        }
        if let Some(codegen) = current_codegen {
            for sub in std::fs::read_dir(&space_dir)
                .into_iter()
                .flatten()
                .flatten()
            {
                if sub.file_type().is_ok_and(|t| t.is_dir()) && sub.file_name() != codegen {
                    remove_dir(&sub.path(), "of an old codegen");
                }
            }
        }
    }
}

/// Runs `job` (typically a [`sweep`]) on a blocking thread now and then
/// every [`SWEEP_INTERVAL`], until it returns `false`. Needs a tokio runtime.
pub fn spawn_sweeps(job: impl Fn() -> bool + Send + Sync + 'static) -> tokio::task::JoinHandle<()> {
    let job = Arc::new(job);
    tokio::spawn(async move {
        loop {
            let job = job.clone();
            match tokio::task::spawn_blocking(move || job()).await {
                Ok(true) => {}
                Ok(false) => return,
                Err(error) => tracing::warn!("Compiled Lua cache sweep failed: {error}"),
            }
            tokio::time::sleep(SWEEP_INTERVAL).await;
        }
    })
}

/// Removes the cache folder of space `id` under `root` (the `lua-cache`
/// folder), as when the space is deleted. Failures are logged.
pub fn remove_space_cache(root: &Path, id: &str) {
    if safe_dir_name(id) {
        remove_dir(&root.join(id), "of a deleted space");
    }
}

fn remove_dir(dir: &Path, why: &str) {
    match std::fs::remove_dir_all(dir) {
        Ok(()) => tracing::debug!("Removed compiled Lua cache {} ({why})", dir.display()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => tracing::warn!(
            "Couldn't remove compiled Lua cache {} ({why}): {error}",
            dir.display()
        ),
    }
}

/// The newest of the last-served times in `served.json` files and the
/// modification times of other files under `space_dir`, in ms (a
/// `served.json` that can't be read counts by its own time). Folder times
/// don't count: removing a folder inside would reset them.
fn last_activity(space_dir: &Path) -> i64 {
    fn mtime_ms(meta: &std::fs::Metadata) -> i64 {
        meta.modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_millis() as i64)
    }
    let mut newest = 0;
    let mut dirs = vec![space_dir.to_path_buf()];
    while let Some(dir) = dirs.pop() {
        for item in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let Ok(meta) = item.metadata() else { continue };
            if meta.is_dir() {
                dirs.push(item.path());
                continue;
            }
            if item.file_name() == SERVED_FILE {
                let served = std::fs::read(item.path())
                    .ok()
                    .and_then(|b| serde_json::from_slice::<HashMap<String, i64>>(&b).ok());
                match served.and_then(|s| s.into_values().max()) {
                    Some(ms) => newest = newest.max(ms),
                    None => newest = newest.max(mtime_ms(&meta)),
                }
                continue;
            }
            newest = newest.max(mtime_ms(&meta));
        }
    }
    newest
}

#[cfg(test)]
mod tests {
    use super::super::tests::{all, entry, entry_files, DAY};
    use super::super::{entry_id, unix_ms};
    use super::*;

    fn ids(list: &[&str]) -> HashSet<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    /// A space cache under `root` with one entry file and `served.json` holding `served_ms`.
    fn seed_space(root: &Path, id: &str, codegen: &str, served_ms: Option<i64>) {
        let dir = root.join(id).join(codegen);
        std::fs::create_dir_all(&dir).unwrap();
        let entry_file = dir.join("0123456789abcdef0123456789abcdef.json");
        std::fs::write(&entry_file, "{}").unwrap();
        if let Some(ms) = served_ms {
            std::fs::write(dir.join(SERVED_FILE), format!("{{\"P#x\": {ms}}}")).unwrap();
            // Files as old as their last serve
            let at = std::time::UNIX_EPOCH + std::time::Duration::from_millis(ms.max(0) as u64);
            for file in [entry_file, dir.join(SERVED_FILE)] {
                std::fs::File::options()
                    .write(true)
                    .open(file)
                    .unwrap()
                    .set_modified(at)
                    .unwrap();
            }
        }
    }

    #[test]
    fn sweep_removes_caches_of_unknown_spaces() {
        let dir = tempfile::tempdir().unwrap();
        let now = unix_ms();
        seed_space(dir.path(), "gone", "cg1", Some(now));
        seed_space(dir.path(), "kept", "cg1", Some(now));
        std::fs::write(dir.path().join("stray.txt"), "x").unwrap();
        sweep(dir.path(), &ids(&["kept"]), Some("cg1"), now);
        assert!(!dir.path().join("gone").exists());
        assert!(dir.path().join("kept/cg1").is_dir());
        // Not a directory: left alone
        assert!(dir.path().join("stray.txt").exists());
    }

    #[test]
    fn sweep_matches_space_ids_ignoring_case() {
        let dir = tempfile::tempdir().unwrap();
        let now = unix_ms();
        seed_space(dir.path(), "Work", "cg1", Some(now));
        sweep(dir.path(), &ids(&["work"]), Some("cg1"), now);
        assert!(dir.path().join("Work/cg1").is_dir());
    }

    #[test]
    fn sweep_removes_other_codegen_folders() {
        let dir = tempfile::tempdir().unwrap();
        let now = unix_ms();
        seed_space(dir.path(), "main", "cg0", Some(now));
        seed_space(dir.path(), "main", "cg1", Some(now));
        sweep(dir.path(), &ids(&["main"]), Some("cg1"), now);
        assert!(!dir.path().join("main/cg0").exists());
        assert!(dir.path().join("main/cg1").is_dir());
        // Without a known codegen, none is removed
        seed_space(dir.path(), "main", "cg0", Some(now));
        sweep(dir.path(), &ids(&["main"]), None, now);
        assert!(dir.path().join("main/cg0").is_dir());
    }

    #[test]
    fn sweep_removes_idle_spaces_and_keeps_recently_served_ones() {
        let dir = tempfile::tempdir().unwrap();
        // File times are now; served.json says when each was last served
        let now = unix_ms() + 40 * DAY;
        seed_space(dir.path(), "idle", "cg1", Some(now - IDLE_TTL_MS - 1));
        seed_space(dir.path(), "recent", "cg1", Some(now - IDLE_TTL_MS + DAY));
        sweep(dir.path(), &ids(&["idle", "recent"]), Some("cg1"), now);
        assert!(!dir.path().join("idle").exists());
        assert!(dir.path().join("recent/cg1").is_dir());
    }

    #[test]
    fn sweep_falls_back_to_file_times_without_served_json() {
        let dir = tempfile::tempdir().unwrap();
        seed_space(dir.path(), "main", "cg1", None);
        let now = unix_ms();
        sweep(
            dir.path(),
            &ids(&["main"]),
            Some("cg1"),
            now + IDLE_TTL_MS - DAY,
        );
        assert!(dir.path().join("main/cg1").is_dir());
        sweep(
            dir.path(),
            &ids(&["main"]),
            Some("cg1"),
            now + IDLE_TTL_MS + DAY,
        );
        assert!(!dir.path().join("main").exists());
    }

    #[test]
    fn sweep_leaves_open_caches_alone() {
        let dir = tempfile::tempdir().unwrap();
        let cache = LuaCache::open(dir.path().join("main"), "cg1".into()).unwrap();
        std::fs::create_dir_all(dir.path().join("main/cg0")).unwrap();
        let later = unix_ms() + 365 * DAY;
        // Unknown, idle and holding another codegen, yet open: kept whole
        sweep(dir.path(), &ids(&[]), Some("cg2"), later);
        assert!(dir.path().join("main/cg1").is_dir());
        assert!(dir.path().join("main/cg0").is_dir());
        drop(cache);
        sweep(dir.path(), &ids(&[]), Some("cg2"), later);
        assert!(!dir.path().join("main").exists());
    }

    #[test]
    fn sweep_removes_an_idle_space_with_an_old_codegen_whole() {
        let dir = tempfile::tempdir().unwrap();
        let now = unix_ms();
        let old = now - IDLE_TTL_MS - DAY;
        seed_space(dir.path(), "main", "cg0", Some(old));
        seed_space(dir.path(), "main", "cg1", Some(old));
        // Folder times are now; they don't count, and removing cg0 doesn't reset the clock
        sweep(dir.path(), &ids(&["main"]), Some("cg1"), now);
        assert!(!dir.path().join("main").exists());
    }

    #[test]
    fn sweep_expires_idle_entries_of_an_open_cache() {
        let dir = tempfile::tempdir().unwrap();
        let cache = LuaCache::open(dir.path().join("main"), "cg1".into()).unwrap();
        let text = "a = 1\nb = 2";
        let pages = vec![("P".to_string(), text.to_string())];
        let now = unix_ms();
        cache.put(entry("P", "a = 1", "A"), None, text);
        // a last served long ago
        cache.build(&pages, &all, now - IDLE_TTL_MS - DAY).unwrap();
        // b uploaded now, never served
        cache.put(entry("P", "b = 2", "B"), None, text);
        sweep(dir.path(), &ids(&["main"]), Some("cg1"), now);
        assert!(dir.path().join("main/cg1").is_dir());
        assert_eq!(entry_files(&dir.path().join("main/cg1")).len(), 1);
        let bundle = cache.build(&pages, &all, now).unwrap();
        assert!(!bundle.body.contains(&entry_id("P", "a = 1")));
        assert!(bundle.body.contains(&entry_id("P", "b = 2")));
    }

    #[test]
    fn sweep_of_a_missing_root_is_a_no_op() {
        let dir = tempfile::tempdir().unwrap();
        sweep(&dir.path().join("nope"), &ids(&["main"]), Some("cg1"), 0);
        assert!(!dir.path().join("nope").exists());
    }

    #[tokio::test(start_paused = true)]
    async fn spawn_sweeps_runs_at_once_then_daily_until_told_to_stop() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let runs = Arc::new(AtomicUsize::new(0));
        let counted = runs.clone();
        let task = spawn_sweeps(move || counted.fetch_add(1, Ordering::SeqCst) < 1);
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        assert_eq!(runs.load(Ordering::SeqCst), 1);
        tokio::time::sleep(SWEEP_INTERVAL).await;
        assert_eq!(runs.load(Ordering::SeqCst), 2);
        // The second run said stop
        task.await.unwrap();
        assert_eq!(runs.load(Ordering::SeqCst), 2);
    }
}
