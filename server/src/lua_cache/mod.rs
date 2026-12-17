//! Compiled Space Lua entries, stored per space and joined into bundles.
//!
//! Clients upload entries: the JS text of one compiled chunk per (page, code),
//! see `client/space_lua/compiler/chunk_entry.ts`. The server keeps them under
//! `<data>/lua-cache/<space id>/<codegen>/`, one JSON file each, and joins the
//! current ones into one ES module, the bundle, byte for byte as `bundleSource`
//! does ([`format`]). The JS is opaque text here: never run or parsed.
//!
//! An entry is lazy exactly when it was uploaded with `defines` (a lazy
//! block's defined names, opaque here); the client decides which blocks are
//! lazy (`isLazyScript` in plug-api/lib/library_pages.ts). A lazy entry isn't
//! in the bundle's `chunks`; the bundle's `lazy` table lists its defines and
//! chunk URL, and [`LuaCache::chunk`] serves it as a module of its own while
//! a recently built bundle holds it.
//!
//! An entry is current while its page is in the space and contains its code
//! verbatim. Entries that stop being current leave the bundle at once and are
//! deleted [`UNSERVED_TTL_MS`] after they were last served; entries whose
//! uploader may no longer write their page are deleted at once; past
//! [`CAP_BYTES`] the least recently served go first.
//!
//! Whole folders are managed by [`sweep`], at startup and every
//! [`SWEEP_INTERVAL`]: caches of spaces that no longer exist, of other
//! codegens, and of spaces idle for [`IDLE_TTL_MS`] are removed; a cache
//! open in this process instead loses its entries idle that long. A deleted
//! space's cache goes with it ([`remove_space_cache`]). There is no explicit
//! clear: deleting any of these folders is always safe, clients recompile
//! and upload again.

mod format;
mod sweep;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

use format::{bundle_source, chunk_module, chunk_url, sha256_hex};
pub use format::{entry_id, file_stem};
pub use sweep::{remove_space_cache, spawn_sweeps, sweep, SWEEP_INTERVAL};

/// The folder under the data root holding every space's cache.
pub const LUA_CACHE_DIR: &str = "lua-cache";
/// The largest entry `source` accepted.
pub const MAX_ENTRY_BYTES: usize = 1024 * 1024;
/// The largest entry `defines` accepted.
pub const MAX_DEFINES_BYTES: usize = 64 * 1024;
/// The most entry bytes (source, defines and code) kept per space.
pub const CAP_BYTES: usize = 64 * 1024 * 1024;
/// How long an entry that isn't current is kept after it was last served.
pub const UNSERVED_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// How long a space's whole cache is kept when nothing in it was served.
pub const IDLE_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// How often, at most, last-served times are written to `served.json`.
const SERVED_PERSIST_MS: i64 = 60 * 60 * 1000;
const SERVED_FILE: &str = "served.json";
/// How many recently built bundles `bundle(id)` still serves, and whose lazy
/// entries `chunk(stem)` serves.
const KEEP_BUNDLES: usize = 2;

/// What a client compiled for one entry; first write wins on all of it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Compiled {
    pub source: String,
    /// A lazy block's defined names (`encodeDefines` in TS), opaque here.
    /// Present exactly when the entry is lazy.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub defines: Option<String>,
}

impl Compiled {
    fn bytes(&self) -> usize {
        self.source.len() + self.defines.as_ref().map_or(0, String::len)
    }

    fn too_large(&self) -> bool {
        self.source.len() > MAX_ENTRY_BYTES
            || self
                .defines
                .as_ref()
                .is_some_and(|d| d.len() > MAX_DEFINES_BYTES)
    }
}

/// An uploaded entry, as `POST /.lua-bundle/entries` sends it.
#[derive(Deserialize)]
pub struct NewEntry {
    pub page: String,
    pub code: String,
    #[serde(flatten)]
    pub compiled: Compiled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PutOutcome {
    Stored,
    /// The same entry was there already.
    Exists,
    /// A different source or defines is stored under this id; the first write wins.
    Conflict,
    TooLarge,
    /// The page's text doesn't contain the code.
    NotOnPage,
}

pub struct Bundle {
    /// The first 16 hex characters of the body's sha256.
    pub id: String,
    pub body: String,
}

/// An entry's file name: [`file_stem`] and `.json`.
fn file_name(id: &str) -> String {
    format!("{}.json", file_stem(id))
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredEntry {
    page: String,
    code_hash: String,
    code: String,
    #[serde(flatten)]
    compiled: Compiled,
    uploader: Option<String>,
    uploaded_at: i64,
}

impl StoredEntry {
    fn bytes(&self) -> usize {
        self.compiled.bytes() + self.code.len()
    }
}

/// A recently built bundle and the ids it holds, sorted.
struct Kept {
    ids: Vec<String>,
    /// Its lazy entries' ids by chunk content hash.
    lazy: HashMap<String, String>,
    bundle: Arc<Bundle>,
}

impl Kept {
    fn holds(&self, id: &str) -> bool {
        self.ids.binary_search_by(|i| i.as_str().cmp(id)).is_ok()
    }
}

struct Inner {
    entries: HashMap<String, Arc<StoredEntry>>,
    /// Last-served times (ms) by entry id; an entry not in it counts from its upload.
    served: HashMap<String, i64>,
    served_persisted_at: Option<i64>,
    /// Recently built bundles, newest last.
    bundles: Vec<Kept>,
}

pub struct LuaCache {
    codegen: String,
    /// `<space dir>/<codegen>`.
    dir: PathBuf,
    /// [`CAP_BYTES`]; tests lower it.
    cap_bytes: std::sync::atomic::AtomicUsize,
    inner: Mutex<Inner>,
}

impl LuaCache {
    /// `dir` is the space's folder (`.../lua-cache/<space id>`); deletes sibling codegen folders inside it.
    /// Registered as open, so [`sweep`] expires its idle entries instead of removing its folder.
    pub fn open(dir: PathBuf, codegen: String) -> std::io::Result<Arc<LuaCache>> {
        if !safe_dir_name(&codegen) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("codegen {codegen:?} can't name a directory"),
            ));
        }
        let mut open = sweep::lock_open();
        std::fs::create_dir_all(&dir)?;
        for item in std::fs::read_dir(&dir)?.flatten() {
            let is_dir = item.file_type().is_ok_and(|t| t.is_dir());
            if is_dir && item.file_name() != codegen.as_str() {
                if let Err(error) = std::fs::remove_dir_all(item.path()) {
                    tracing::warn!(
                        "Couldn't remove old compiled Lua cache {}: {error}",
                        item.path().display()
                    );
                }
            }
        }
        let own = dir.join(&codegen);
        std::fs::create_dir_all(&own)?;
        let entries = load_entries(&own)?;
        let served = std::fs::read(own.join(SERVED_FILE))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<HashMap<String, i64>>(&bytes).ok())
            .unwrap_or_default();
        let cache = Arc::new(LuaCache {
            codegen,
            dir: own,
            cap_bytes: CAP_BYTES.into(),
            inner: Mutex::new(Inner {
                entries,
                served,
                served_persisted_at: None,
                bundles: Vec::new(),
            }),
        });
        sweep::register_open(&mut open, &dir, &cache);
        Ok(cache)
    }

    /// Deletes every entry last served (or, never served, uploaded) more
    /// than [`IDLE_TTL_MS`] before `now_ms`, and saves last-served times.
    pub fn expire_idle(&self, now_ms: i64) {
        let mut inner = self.inner.lock().unwrap();
        let idle: Vec<String> = inner
            .entries
            .iter()
            .filter(|(id, entry)| now_ms - last_served(&inner, id, entry) > IDLE_TTL_MS)
            .map(|(id, _)| id.clone())
            .collect();
        if idle.is_empty() {
            return;
        }
        for id in idle {
            self.remove(&mut inner, &id);
        }
        inner.served_persisted_at = None;
        self.persist_served(&mut inner, now_ms);
    }

    pub(crate) fn cached_pages(&self) -> HashSet<String> {
        self.inner
            .lock()
            .unwrap()
            .entries
            .values()
            .map(|e| e.page.clone())
            .collect()
    }

    pub fn codegen(&self) -> &str {
        &self.codegen
    }

    /// Stores an entry unless one with its id exists (first write wins, on source and defines).
    /// `page_text` is the page's current text, which must contain the code.
    pub fn put(&self, entry: NewEntry, uploader: Option<String>, page_text: &str) -> PutOutcome {
        if entry.compiled.too_large() {
            return PutOutcome::TooLarge;
        }
        if !page_text.contains(&entry.code) {
            return PutOutcome::NotOnPage;
        }
        let id = entry_id(&entry.page, &entry.code);
        let mut inner = self.inner.lock().unwrap();
        if let Some(existing) = inner.entries.get(&id) {
            return same_or_conflict(&existing.compiled, &entry.compiled);
        }
        let stored = StoredEntry {
            code_hash: sha256_hex(entry.code.as_bytes()),
            page: entry.page,
            code: entry.code,
            compiled: entry.compiled,
            uploader,
            uploaded_at: unix_ms(),
        };
        match write_new(&self.dir.join(file_name(&id)), &stored) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                // Written by someone else since open: theirs wins
                if let Some(theirs) = read_entry(&self.dir.join(file_name(&id)), &id) {
                    let outcome = same_or_conflict(&theirs.compiled, &stored.compiled);
                    inner.entries.insert(id, Arc::new(theirs));
                    return outcome;
                }
                return PutOutcome::Conflict;
            }
            Err(error) => {
                // Still served from memory until restart
                tracing::warn!("Couldn't store a compiled Lua entry: {error}");
            }
        }
        inner.entries.insert(id, Arc::new(stored));
        PutOutcome::Stored
    }

    /// Builds the space bundle from `pages` (Library page name without `.md`, text). Leaves out and deletes
    /// entries whose page lacks their code or whose uploader fails `may_write`. Records last-served; purges.
    pub fn build(
        &self,
        pages: &[(String, String)],
        may_write: &dyn Fn(Option<&str>, &str) -> bool,
        now_ms: i64,
    ) -> Option<Arc<Bundle>> {
        let texts: HashMap<&str, &str> = pages
            .iter()
            .map(|(name, text)| (name.as_str(), text.as_str()))
            .collect();
        let mut inner = self.inner.lock().unwrap();
        let mut doomed = Vec::new();
        let mut current = Vec::new();
        for (id, entry) in &inner.entries {
            if !may_write(entry.uploader.as_deref(), &entry.page) {
                doomed.push(id.clone());
            } else if texts
                .get(entry.page.as_str())
                .is_some_and(|text| text.contains(&entry.code))
            {
                current.push(id.clone());
            } else if now_ms - last_served(&inner, id, entry) > UNSERVED_TTL_MS {
                doomed.push(id.clone());
            }
        }
        for id in doomed {
            self.remove(&mut inner, &id);
        }
        // Past the cap, entries that aren't current go first, then the least
        // recently served (as of before this build)
        let cap = self.cap_bytes.load(std::sync::atomic::Ordering::Relaxed);
        let mut total: usize = inner.entries.values().map(|e| e.bytes()).sum();
        if total > cap {
            current.sort();
            let mut by_age: Vec<(bool, i64, String)> = inner
                .entries
                .iter()
                .map(|(id, e)| {
                    let is_current = current.binary_search(id).is_ok();
                    (is_current, last_served(&inner, id, e), id.clone())
                })
                .collect();
            by_age.sort();
            for (_, _, id) in by_age {
                if total <= cap {
                    break;
                }
                total -= inner.entries[&id].bytes();
                self.remove(&mut inner, &id);
            }
            current.retain(|id| inner.entries.contains_key(id));
        }
        for id in &current {
            inner.served.insert(id.clone(), now_ms);
        }
        self.persist_served(&mut inner, now_ms);
        if current.is_empty() {
            return None;
        }
        current.sort();
        if let Some(kept) = inner.bundles.iter().find(|k| k.ids == current) {
            return Some(kept.bundle.clone());
        }
        let (bundle, lazy) = assemble(
            &self.codegen,
            current.iter().map(|id| (id.as_str(), &*inner.entries[id])),
        );
        let bundle = Arc::new(bundle);
        inner.bundles.push(Kept {
            ids: current,
            lazy,
            bundle: bundle.clone(),
        });
        if inner.bundles.len() > KEEP_BUNDLES {
            inner.bundles.remove(0);
        }
        Some(bundle)
    }

    /// A recently built bundle by id.
    pub fn bundle(&self, id: &str) -> Option<Arc<Bundle>> {
        let inner = self.inner.lock().unwrap();
        inner
            .bundles
            .iter()
            .find(|k| k.bundle.id == id)
            .map(|k| k.bundle.clone())
    }

    /// A lazy entry's chunk module (`chunkModuleSource` in TS) by the
    /// hash of the generated module, while a recently built bundle holds it.
    pub fn chunk(&self, stem: &str) -> Option<String> {
        let inner = self.inner.lock().unwrap();
        let id = inner.bundles.iter().find_map(|k| k.lazy.get(stem))?;
        // A kept bundle's entries are all there: `remove` forgets the bundle
        let entry = inner.entries.get(id)?;
        Some(chunk_module(&self.codegen, id, &entry.compiled.source))
    }

    /// Deletes an entry and forgets every kept bundle holding it, so neither
    /// `bundle(id)` nor a later build with a re-uploaded entry of the same id
    /// serves its old source.
    fn remove(&self, inner: &mut Inner, id: &str) {
        inner.entries.remove(id);
        inner.served.remove(id);
        inner.bundles.retain(|k| !k.holds(id));
        let path = self.dir.join(file_name(id));
        if let Err(error) = std::fs::remove_file(&path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!("Couldn't delete {}: {error}", path.display());
            }
        }
    }

    /// Writes last-served times when an hour has passed since they last were.
    fn persist_served(&self, inner: &mut Inner, now_ms: i64) {
        if inner
            .served_persisted_at
            .is_some_and(|at| now_ms - at < SERVED_PERSIST_MS)
        {
            return;
        }
        inner.served_persisted_at = Some(now_ms);
        let served: BTreeMap<&String, &i64> = inner
            .served
            .iter()
            .filter(|(id, _)| inner.entries.contains_key(*id))
            .collect();
        let result = serde_json::to_vec(&served)
            .map_err(std::io::Error::from)
            .and_then(|bytes| replace_file(&self.dir.join(SERVED_FILE), &bytes));
        if let Err(error) = result {
            tracing::debug!("Couldn't save compiled Lua last-served times: {error}");
        }
    }
}

/// The bundle of `entries` (id, entry): lazy ones (with defines) in its
/// `lazy` table, the others in its `chunks`; with its lazy ids by stem.
fn assemble<'a>(
    codegen: &str,
    entries: impl Iterator<Item = (&'a str, &'a StoredEntry)>,
) -> (Bundle, HashMap<String, String>) {
    let mut eager = Vec::new();
    let mut lazy = Vec::new();
    let mut stems = HashMap::new();
    for (id, entry) in entries {
        match &entry.compiled.defines {
            Some(defines) => {
                let stem = sha256_hex(chunk_module(codegen, id, &entry.compiled.source).as_bytes())
                    [..16]
                    .to_string();
                lazy.push((id, defines.as_str(), chunk_url(codegen, &stem)));
                stems.insert(stem, id.to_string());
            }
            None => eager.push((id, entry.compiled.source.as_str())),
        }
    }
    let body = bundle_source(codegen, eager, lazy);
    let bundle = Bundle {
        id: sha256_hex(body.as_bytes())[..16].to_string(),
        body,
    };
    (bundle, stems)
}

fn same_or_conflict(existing: &Compiled, new: &Compiled) -> PutOutcome {
    if existing == new {
        PutOutcome::Exists
    } else {
        PutOutcome::Conflict
    }
}

fn last_served(inner: &Inner, id: &str, entry: &StoredEntry) -> i64 {
    inner.served.get(id).copied().unwrap_or(entry.uploaded_at)
}

/// Loads every readable entry in `dir`, deleting corrupt ones and stray temp files.
fn load_entries(dir: &Path) -> std::io::Result<HashMap<String, Arc<StoredEntry>>> {
    let mut entries = HashMap::new();
    for item in std::fs::read_dir(dir)?.flatten() {
        let name = item.file_name().to_string_lossy().into_owned();
        let path = item.path();
        if name == SERVED_FILE || !item.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        let loaded = name.strip_suffix(".json").and_then(|stem| {
            let entry: StoredEntry = serde_json::from_slice(&std::fs::read(&path).ok()?).ok()?;
            let id = format!("{}#{}", entry.page, entry.code_hash);
            (file_stem(&id) == stem && sha256_hex(entry.code.as_bytes()) == entry.code_hash)
                .then_some((id, entry))
        });
        match loaded {
            Some((id, entry)) => {
                entries.insert(id, Arc::new(entry));
            }
            None => {
                tracing::debug!("Deleting unreadable compiled Lua entry {}", path.display());
                let _ = std::fs::remove_file(&path);
            }
        }
    }
    Ok(entries)
}

fn read_entry(path: &Path, id: &str) -> Option<StoredEntry> {
    let entry: StoredEntry = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    (format!("{}#{}", entry.page, entry.code_hash) == id).then_some(entry)
}

/// Writes `entry` to a temp file and moves it to `path`, failing with
/// `AlreadyExists` when `path` exists.
fn write_new(path: &Path, entry: &StoredEntry) -> std::io::Result<()> {
    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().expect("an entry has a folder"))?;
    tmp.write_all(&serde_json::to_vec(entry)?)?;
    tmp.persist_noclobber(path).map_err(|e| e.error)?;
    Ok(())
}

fn replace_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().expect("a file has a folder"))?;
    tmp.write_all(bytes)?;
    tmp.persist(path).map_err(|e| e.error)?;
    Ok(())
}

/// One path component of letters, digits, `-`, `_` and `.`, not hidden.
fn safe_dir_name(name: &str) -> bool {
    (1..=128).contains(&name.len())
        && !name.starts_with('.')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

pub(crate) fn unix_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) const DAY: i64 = 24 * 60 * 60 * 1000;

    pub(super) fn entry(page: &str, code: &str, source: &str) -> NewEntry {
        NewEntry {
            page: page.into(),
            code: code.into(),
            compiled: Compiled {
                source: source.into(),
                defines: None,
            },
        }
    }

    fn open(dir: &tempfile::TempDir) -> Arc<LuaCache> {
        LuaCache::open(dir.path().join("space"), "cg1".into()).unwrap()
    }

    pub(super) fn entry_files(cache_dir: &std::path::Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(cache_dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .filter(|n| n.len() == 37 && n.ends_with(".json"))
            .collect();
        names.sort();
        names
    }

    pub(super) fn all(_: Option<&str>, _: &str) -> bool {
        true
    }

    #[test]
    fn put_refuses_code_not_on_page() {
        let dir = tempfile::tempdir().unwrap();
        let cache = open(&dir);
        let outcome = cache.put(entry("P", "x = 1", "function () {}"), None, "y = 2");
        assert!(matches!(outcome, PutOutcome::NotOnPage));
    }

    #[test]
    fn put_refuses_large_source() {
        let dir = tempfile::tempdir().unwrap();
        let cache = open(&dir);
        let big = "a".repeat(MAX_ENTRY_BYTES + 1);
        let outcome = cache.put(entry("P", "x = 1", &big), None, "x = 1");
        assert!(matches!(outcome, PutOutcome::TooLarge));
    }

    #[test]
    fn first_write_wins() {
        let dir = tempfile::tempdir().unwrap();
        let cache = open(&dir);
        let text = "x = 1";
        assert!(matches!(
            cache.put(entry("P", "x = 1", "A"), None, text),
            PutOutcome::Stored
        ));
        assert!(matches!(
            cache.put(entry("P", "x = 1", "A"), None, text),
            PutOutcome::Exists
        ));
        assert!(matches!(
            cache.put(entry("P", "x = 1", "B"), None, text),
            PutOutcome::Conflict
        ));
        let cache_dir = dir.path().join("space/cg1");
        let files = entry_files(&cache_dir);
        assert_eq!(files.len(), 1);
        let stored: serde_json::Value =
            serde_json::from_slice(&std::fs::read(cache_dir.join(&files[0])).unwrap()).unwrap();
        assert_eq!(stored["source"], "A");
        // The on-disk format: no `defines` key without defines
        let mut keys: Vec<&String> = stored.as_object().unwrap().keys().collect();
        keys.sort();
        assert_eq!(
            keys,
            [
                "code",
                "codeHash",
                "page",
                "source",
                "uploadedAt",
                "uploader"
            ]
        );
        // A reopened cache sees the same: still first write wins
        drop(cache);
        let cache = open(&dir);
        assert!(matches!(
            cache.put(entry("P", "x = 1", "B"), None, text),
            PutOutcome::Conflict
        ));
    }

    #[test]
    fn concurrent_puts_store_one_entry() {
        let dir = tempfile::tempdir().unwrap();
        let cache = Arc::new(open(&dir));
        let threads: Vec<_> = (0..2)
            .map(|_| {
                let cache = cache.clone();
                std::thread::spawn(move || cache.put(entry("P", "x = 1", "A"), None, "x = 1"))
            })
            .collect();
        let outcomes: Vec<PutOutcome> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        let stored = outcomes
            .iter()
            .filter(|o| matches!(o, PutOutcome::Stored))
            .count();
        let exists = outcomes
            .iter()
            .filter(|o| matches!(o, PutOutcome::Exists))
            .count();
        assert_eq!((stored, exists), (1, 1));
        let cache_dir = dir.path().join("space/cg1");
        let files = entry_files(&cache_dir);
        assert_eq!(files.len(), 1);
        let _: serde_json::Value =
            serde_json::from_slice(&std::fs::read(cache_dir.join(&files[0])).unwrap()).unwrap();
    }

    #[test]
    fn bundle_body_matches_format_and_is_sorted() {
        let dir = tempfile::tempdir().unwrap();
        let cache = open(&dir);
        let b_text = "b = \"q\"";
        let a_text = "a = 1";
        cache.put(
            entry("Lib/B", b_text, "function () { return \"b\"; }"),
            None,
            b_text,
        );
        cache.put(
            entry("Lib/A", a_text, "function () { return 1; }"),
            None,
            a_text,
        );
        let pages = vec![
            ("Lib/B".to_string(), b_text.to_string()),
            ("Lib/A".to_string(), a_text.to_string()),
        ];
        let bundle = cache.build(&pages, &all, 0).unwrap();
        let expected = format!(
            "export const codegen = \"cg1\";\nexport const chunks = {{\n\
             \"{}\": function () {{ return 1; }},\n\
             \"{}\": function () {{ return \"b\"; }},\n}};\n",
            entry_id("Lib/A", a_text),
            entry_id("Lib/B", b_text),
        );
        assert_eq!(bundle.body, expected);
        assert_eq!(bundle.id.len(), 16);
        assert!(bundle.id.bytes().all(|b| b.is_ascii_hexdigit()));
        assert!(Arc::ptr_eq(&cache.bundle(&bundle.id).unwrap(), &bundle));
        // Same inputs, same bundle
        let again = cache.build(&pages, &all, 1).unwrap();
        assert!(Arc::ptr_eq(&again, &bundle));
        assert!(cache.bundle("0000000000000000").is_none());
    }

    fn lazy_entry(page: &str, code: &str, source: &str, defines: Option<&str>) -> NewEntry {
        let mut new = entry(page, code, source);
        new.compiled.defines = defines.map(str::to_string);
        new
    }

    #[test]
    fn put_stores_defines_and_first_write_wins_on_them_too() {
        let dir = tempfile::tempdir().unwrap();
        let cache = open(&dir);
        let code = "-- lazy: true\nfunction w.f() end";
        let put = |cache: &LuaCache, defines: Option<&str>| {
            cache.put(lazy_entry("P", code, "S", defines), None, code)
        };
        assert_eq!(put(&cache, Some("D1")), PutOutcome::Stored);
        assert_eq!(put(&cache, Some("D1")), PutOutcome::Exists);
        assert_eq!(put(&cache, Some("D2")), PutOutcome::Conflict);
        assert_eq!(put(&cache, None), PutOutcome::Conflict);
        let cache_dir = dir.path().join("space/cg1");
        let files = entry_files(&cache_dir);
        let stored: serde_json::Value =
            serde_json::from_slice(&std::fs::read(cache_dir.join(&files[0])).unwrap()).unwrap();
        assert_eq!(stored["defines"], "D1");
        drop(cache);
        let cache = open(&dir);
        assert_eq!(put(&cache, Some("D1")), PutOutcome::Exists);
        assert_eq!(put(&cache, Some("D2")), PutOutcome::Conflict);
        // Too large
        let big = "d".repeat(MAX_DEFINES_BYTES + 1);
        assert_eq!(
            cache.put(lazy_entry("Q", code, "S", Some(&big)), None, code),
            PutOutcome::TooLarge
        );
    }

    #[test]
    fn build_lists_entries_with_defines_as_lazy_and_serves_their_chunks() {
        let dir = tempfile::tempdir().unwrap();
        let cache = open(&dir);
        let lazy = "-- lazy: true\nfunction w.f() end";
        let eager = "x = 1";
        let text = [lazy, eager].join("\n");
        cache.put(lazy_entry("Lib/W", lazy, "LAZY", Some("D")), None, &text);
        cache.put(entry("Lib/W", eager, "EAGER"), None, &text);
        let bundle = cache
            .build(&[("Lib/W".to_string(), text.clone())], &all, 0)
            .unwrap();
        let lazy_id = entry_id("Lib/W", lazy);
        let digest = sha256_hex(chunk_module("cg1", &lazy_id, "LAZY").as_bytes());
        assert!(bundle.body.contains(&digest[..16]));
        let eager_id = entry_id("Lib/W", eager);
        let expected = bundle_source(
            "cg1",
            vec![(eager_id.as_str(), "EAGER")],
            vec![(lazy_id.as_str(), "D", chunk_url("cg1", &digest[..16]))],
        );
        assert_eq!(bundle.body, expected);
        assert_eq!(
            cache.chunk(&digest[..16]).unwrap(),
            chunk_module("cg1", &lazy_id, "LAZY")
        );
        // Only lazy entries are chunks, by stem, not by id
        assert!(cache.chunk(&file_stem(&eager_id)).is_none());
        assert!(cache.chunk(&lazy_id).is_none());
        assert!(cache.chunk("0123456789abcdef0123456789abcdef").is_none());
    }

    #[test]
    fn a_chunk_is_served_while_a_kept_bundle_holds_it() {
        let dir = tempfile::tempdir().unwrap();
        let cache = open(&dir);
        let lazy = "-- lazy: true\nfunction w.f() end";
        let text = format!("{lazy}\na = 1\nb = 2\nc = 3");
        cache.put(lazy_entry("P", lazy, "LAZY", Some("D")), None, &text);
        for code in ["a = 1", "b = 2", "c = 3"] {
            cache.put(entry("P", code, code), None, &text);
        }
        let stem = sha256_hex(chunk_module("cg1", &entry_id("P", lazy), "LAZY").as_bytes())[..16]
            .to_string();
        let page = |t: &str| vec![("P".to_string(), t.to_string())];
        cache.build(&page(&text), &all, 0).unwrap();
        assert!(cache.chunk(&stem).is_some());
        // One newer bundle without it: the older is still kept
        cache.build(&page("a = 1"), &all, 1).unwrap();
        assert!(cache.chunk(&stem).is_some());
        // KEEP_BUNDLES newer ones: no longer
        cache.build(&page("b = 2"), &all, 2).unwrap();
        assert!(cache.chunk(&stem).is_none());
    }

    #[test]
    fn build_drops_entries_whose_uploader_lost_access() {
        let dir = tempfile::tempdir().unwrap();
        let cache = open(&dir);
        let text = "a = 1\nb = 2";
        cache.put(entry("P", "a = 1", "A"), Some("alice".into()), text);
        cache.put(entry("P", "b = 2", "B"), Some("bob".into()), text);
        let pages = vec![("P".to_string(), text.to_string())];
        let not_bob = |uploader: Option<&str>, page: &str| {
            assert_eq!(page, "P");
            uploader != Some("bob")
        };
        let bundle = cache.build(&pages, &not_bob, 0).unwrap();
        assert!(bundle.body.contains(&entry_id("P", "a = 1")));
        assert!(!bundle.body.contains(&entry_id("P", "b = 2")));
        assert_eq!(entry_files(&dir.path().join("space/cg1")).len(), 1);
    }

    #[test]
    fn dropped_entry_is_not_served_again_from_a_kept_bundle() {
        let dir = tempfile::tempdir().unwrap();
        let cache = open(&dir);
        let text = "a = 1\nb = 2";
        cache.put(entry("P", "a = 1", "A"), Some("alice".into()), text);
        cache.put(entry("P", "b = 2", "BOB"), Some("bob".into()), text);
        let pages = vec![("P".to_string(), text.to_string())];
        let with_bob = cache.build(&pages, &all, 0).unwrap();
        assert!(with_bob.body.contains("BOB"));
        let not_bob = |uploader: Option<&str>, _: &str| uploader != Some("bob");
        let without = cache.build(&pages, &not_bob, 1).unwrap();
        assert!(!without.body.contains("BOB"));
        assert!(cache.bundle(&with_bob.id).is_none());
        // The same id re-uploaded by alice with her own source
        assert_eq!(
            cache.put(entry("P", "b = 2", "ALICE"), Some("alice".into()), text),
            PutOutcome::Stored
        );
        let rebuilt = cache.build(&pages, &not_bob, 2).unwrap();
        assert!(rebuilt.body.contains("ALICE"));
        assert!(!rebuilt.body.contains("BOB"));
        assert_ne!(rebuilt.id, with_bob.id);
        assert!(cache.bundle(&with_bob.id).is_none());
    }

    #[test]
    fn build_skips_entries_not_on_page_and_purges_after_ttl() {
        let dir = tempfile::tempdir().unwrap();
        let cache = open(&dir);
        let now = 1_000 * DAY;
        cache.put(entry("P", "a = 1", "A"), None, "a = 1\nb = 2");
        cache.put(entry("P", "b = 2", "B"), None, "a = 1\nb = 2");
        let both = vec![("P".to_string(), "a = 1\nb = 2".to_string())];
        cache.build(&both, &all, now).unwrap();
        // b's code is edited away: absent at once, its file kept for a while
        let only_a = vec![("P".to_string(), "a = 1\nb = 3".to_string())];
        let bundle = cache.build(&only_a, &all, now + DAY).unwrap();
        assert!(!bundle.body.contains(&entry_id("P", "b = 2")));
        let cache_dir = dir.path().join("space/cg1");
        assert_eq!(entry_files(&cache_dir).len(), 2);
        cache.build(&only_a, &all, now + 7 * DAY - 1).unwrap();
        assert_eq!(entry_files(&cache_dir).len(), 2);
        cache.build(&only_a, &all, now + 7 * DAY + 1).unwrap();
        assert_eq!(entry_files(&cache_dir).len(), 1);
        // A page that's gone entirely counts the same
        assert!(cache.build(&[], &all, now + 15 * DAY).is_none());
        assert_eq!(entry_files(&cache_dir).len(), 0);
    }

    #[test]
    fn last_served_survives_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let now = 1_000 * DAY;
        let text = "a = 1";
        {
            let cache = open(&dir);
            cache.put(entry("P", text, "A"), None, text);
            cache.build(&[("P".to_string(), text.to_string())], &all, now);
        }
        let cache = open(&dir);
        // Served at `now` (persisted), so not purged 6 days later
        cache.build(&[], &all, now + 6 * DAY);
        assert_eq!(entry_files(&dir.path().join("space/cg1")).len(), 1);
    }

    #[test]
    fn cap_evicts_least_recently_served() {
        let dir = tempfile::tempdir().unwrap();
        let cache = open(&dir);
        let source = "s".repeat(100);
        let text = "a = 1\nb = 2\nc = 3";
        for code in ["a = 1", "b = 2", "c = 3"] {
            cache.put(entry("P", code, &source), None, text);
        }
        let page = |t: &str| vec![("P".to_string(), t.to_string())];
        // c served most long ago, then a; b served last
        let now = unix_ms();
        cache.build(&page("c = 3"), &all, now + 10);
        cache.build(&page("a = 1"), &all, now + 20);
        cache.build(&page("b = 2"), &all, now + 30);
        assert_eq!(entry_files(&dir.path().join("space/cg1")).len(), 3);
        // Room for two (105 bytes each): all three are current, c goes
        cache
            .cap_bytes
            .store(250, std::sync::atomic::Ordering::Relaxed);
        let bundle = cache.build(&page(text), &all, now + 40).unwrap();
        assert!(!bundle.body.contains(&entry_id("P", "c = 3")));
        assert!(bundle.body.contains(&entry_id("P", "a = 1")));
        assert!(bundle.body.contains(&entry_id("P", "b = 2")));
        assert_eq!(entry_files(&dir.path().join("space/cg1")).len(), 2);
        // An entry that isn't current goes before any current one
        cache.put(entry("P", "c = 3", &source), None, text);
        let bundle = cache.build(&page("b = 2\nc = 3"), &all, now + 50).unwrap();
        assert!(!bundle.body.contains(&entry_id("P", "a = 1")));
        assert!(bundle.body.contains(&entry_id("P", "b = 2")));
        assert!(bundle.body.contains(&entry_id("P", "c = 3")));
        assert_eq!(entry_files(&dir.path().join("space/cg1")).len(), 2);
    }

    #[test]
    fn open_deletes_other_codegen_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let space = dir.path().join("space");
        std::fs::create_dir_all(space.join("cg0")).unwrap();
        std::fs::write(space.join("cg0/x.json"), "{}").unwrap();
        let cache = open(&dir);
        assert_eq!(cache.codegen(), "cg1");
        assert!(!space.join("cg0").exists());
        assert!(space.join("cg1").is_dir());
        assert!(LuaCache::open(space.clone(), "../evil".into()).is_err());
    }

    #[test]
    fn open_skips_corrupt_entries() {
        let dir = tempfile::tempdir().unwrap();
        let cache_dir = dir.path().join("space/cg1");
        {
            let cache = open(&dir);
            cache.put(entry("P", "a = 1", "A"), None, "a = 1");
        }
        std::fs::write(
            cache_dir.join("0123456789abcdef0123456789abcdef.json"),
            "{nope",
        )
        .unwrap();
        std::fs::write(cache_dir.join("served.json"), "garbage").unwrap();
        let cache = open(&dir);
        let bundle = cache
            .build(&[("P".to_string(), "a = 1".to_string())], &all, 0)
            .unwrap();
        assert!(bundle.body.contains(&entry_id("P", "a = 1")));
        assert_eq!(entry_files(&cache_dir).len(), 1);
    }
}
