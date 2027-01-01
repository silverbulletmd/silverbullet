//! Wiki link resolution, mirroring `plug-api/lib/resolve_path.ts`. The client
//! resolves bare `[[Name]]` links space-wide by basename; the server needs the
//! same answers so its server-side-rendered HTML links to the same files.

use std::collections::{BTreeSet, HashMap, HashSet};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolveResult {
    pub path: String,
    pub exists: bool,
    pub ambiguous: bool,
    pub candidates: Option<Vec<String>>,
    /// True when an alias step (not a page path) decided the result.
    pub via_alias: bool,
}

#[derive(Debug, Default, Clone)]
pub struct BasenameIndex {
    paths: HashSet<String>,
    by_basename: HashMap<String, BTreeSet<String>>,
}

impl BasenameIndex {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn from_paths<I, S>(paths: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let mut index = Self::new();
        for path in paths {
            index.add(path.into());
        }
        index
    }

    pub fn add(&mut self, path: String) {
        let key = basename_key(&path);
        if !self.paths.insert(path.clone()) {
            return;
        }
        self.by_basename.entry(key).or_default().insert(path);
    }

    pub fn remove(&mut self, path: &str) {
        if !self.paths.remove(path) {
            return;
        }
        let key = basename_key(path);
        if let Some(bucket) = self.by_basename.get_mut(&key) {
            bucket.remove(path);
            if bucket.is_empty() {
                self.by_basename.remove(&key);
            }
        }
    }

    pub fn has(&self, path: &str) -> bool {
        self.paths.contains(path)
    }

    pub fn candidates(&self, basename: &str) -> Vec<String> {
        self.by_basename
            .get(&basename.to_lowercase())
            .map(|bucket| bucket.iter().cloned().collect())
            .unwrap_or_default()
    }
}

/// Page aliases as link targets: alias path to the pages declaring it. Exact
/// lookups are case-sensitive, like a page path; `by_basename` is keyed by the
/// alias's lower-cased basename, like [`BasenameIndex`], for the suffix step.
#[derive(Debug, Default, Clone)]
pub struct AliasIndex {
    by_alias: HashMap<String, BTreeSet<String>>,
    by_basename: HashMap<String, BTreeSet<(String, String)>>,
}

impl AliasIndex {
    /// Each entry is `(alias_path, page_path)`, both already normalized the
    /// way link targets are (see [`normalize_path`]).
    pub fn from_entries<I: IntoIterator<Item = (String, String)>>(entries: I) -> Self {
        let mut index = Self::default();
        for (alias, page) in entries {
            if alias.is_empty() {
                continue;
            }
            index
                .by_basename
                .entry(basename_key(&alias))
                .or_default()
                .insert((alias.clone(), page.clone()));
            index.by_alias.entry(alias).or_default().insert(page);
        }
        index
    }

    pub fn is_empty(&self) -> bool {
        self.by_alias.is_empty()
    }

    fn targets(&self, alias: &str) -> Vec<String> {
        self.by_alias
            .get(alias)
            .map(|pages| pages.iter().cloned().collect())
            .unwrap_or_default()
    }

    fn candidates(&self, basename: &str) -> Vec<(String, String)> {
        self.by_basename
            .get(&basename.to_lowercase())
            .map(|bucket| bucket.iter().cloned().collect())
            .unwrap_or_default()
    }
}

fn basename_key(path: &str) -> String {
    file_name(path).to_lowercase()
}

fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn folder_segments(path: &str) -> Vec<&str> {
    let mut segments: Vec<&str> = path.split('/').collect();
    segments.pop();
    segments
}

fn shared_depth(a: &[&str], b: &[&str]) -> usize {
    a.iter().zip(b.iter()).take_while(|(x, y)| x == y).count()
}

/// Ranks same-basename candidates relative to the linking page: deepest shared
/// folder prefix first, then shallowest, then lexicographic. Obsidian ranks the
/// space root above the linking page's own folder; inverting that is deliberate
/// — root-wins would resolve a link inside `docs/api/` to a sibling project's
/// root-level file whenever a space is opened at a wider root. Root preference
/// survives as the shallowest-path rule, since the root is always depth 0.
pub fn rank_candidates(candidates: &[String], from_page: &str) -> Vec<String> {
    let from = folder_segments(from_page);
    let mut ranked: Vec<String> = candidates.to_vec();
    ranked.sort_by(|a, b| {
        let a_folder = folder_segments(a);
        let b_folder = folder_segments(b);
        shared_depth(&b_folder, &from)
            .cmp(&shared_depth(&a_folder, &from))
            .then_with(|| a_folder.len().cmp(&b_folder.len()))
            .then_with(|| a.cmp(b))
    });
    ranked
}

/// Resolves a normalized ref path against the space. Exact paths always win, so
/// every link that resolves today keeps resolving to the same file. A bare name
/// falls back to a space-wide basename lookup; more than one survivor means the
/// "bare link iff unique basename" invariant is violated, which resolves
/// deterministically but is reported as ambiguous so callers can flag it.
///
/// When no page matches, `aliases` fill in: (3) an exact alias, then (4) the
/// same basename/suffix step on alias names. Aliases only ever fill in for a
/// missing page, so adding one never changes where a link that already
/// resolves goes. Mirrors `resolvePath` in `plug-api/lib/resolve_path.ts`.
pub fn resolve_path(
    path: &str,
    from_page: &str,
    index: &BasenameIndex,
    aliases: &AliasIndex,
) -> ResolveResult {
    if path.is_empty() || index.has(path) {
        // An exact path match is fully determined by the link text, so it is
        // never reported ambiguous, even when other files share the basename.
        return found(path.to_string());
    }
    let candidates: Vec<(String, String)> = index
        .candidates(file_name(path))
        .into_iter()
        .map(|candidate| (candidate.clone(), candidate))
        .collect();
    match_suffix(path, from_page, &candidates)
        .unwrap_or_else(|| resolve_alias(path, from_page, aliases))
}

/// The alias steps of link resolution, for a path no page matched. Aliases are
/// absolute names, so `from_page` only ranks ambiguous candidates.
fn resolve_alias(path: &str, from_page: &str, aliases: &AliasIndex) -> ResolveResult {
    let exact = aliases.targets(path);
    let result = if exact.is_empty() {
        match_suffix(path, from_page, &aliases.candidates(file_name(path)))
    } else {
        Some(pick(&exact, &exact, from_page))
    };
    match result {
        Some(result) => ResolveResult {
            via_alias: true,
            ..result
        },
        None => ResolveResult {
            exists: false,
            ..found(path.to_string())
        },
    }
}

/// The suffix step, shared by pages and aliases: each candidate is a `(name,
/// target)` pair. A candidate matches when, `/`-prefixed, its name ends with
/// `/` plus the ref, ignoring case; of several matches, those matching in case
/// win. `None` when nothing matches.
fn is_library_page(path: &str) -> bool {
    path.starts_with("Library/")
}

/// Built-in pages live under `Library/` and ship with SilverBullet, so they are
/// not part of the user's space. When a name also matches a page the user
/// wrote, the built-in pages drop out of the clash. Two Library pages of the
/// same name still clash, and so do two pages the user wrote.
fn prefer_user_pages(paths: &[String]) -> Vec<String> {
    let user_pages: Vec<String> = paths
        .iter()
        .filter(|path| !is_library_page(path))
        .cloned()
        .collect();
    if user_pages.is_empty() {
        paths.to_vec()
    } else {
        user_pages
    }
}

fn match_suffix(
    path: &str,
    from_page: &str,
    candidates: &[(String, String)],
) -> Option<ResolveResult> {
    let suffix = format!("/{}", path.to_lowercase());
    let matches: Vec<&(String, String)> = candidates
        .iter()
        .filter(|(name, _)| format!("/{}", name.to_lowercase()).ends_with(&suffix))
        .collect();
    if matches.is_empty() {
        return None;
    }
    let case_suffix = format!("/{path}");
    let exact_case = prefer_user_pages(&distinct_targets(
        matches
            .iter()
            .copied()
            .filter(|(name, _)| format!("/{name}").ends_with(&case_suffix)),
    ));
    Some(pick(
        &prefer_user_pages(&distinct_targets(matches.into_iter())),
        &exact_case,
        from_page,
    ))
}

/// The result for a non-empty set of matching pages: the only one, else the
/// only exact-case one, else the best ranked of the exact-case ones (or of all,
/// when none match in case), reported ambiguous.
fn pick(all: &[String], exact_case: &[String], from_page: &str) -> ResolveResult {
    if let [only] = all {
        return found(only.clone());
    }
    if let [only] = exact_case {
        return found(only.clone());
    }
    let ranked = rank_candidates(
        if exact_case.is_empty() {
            all
        } else {
            exact_case
        },
        from_page,
    );
    ResolveResult {
        path: ranked[0].clone(),
        exists: true,
        ambiguous: true,
        candidates: Some(ranked),
        via_alias: false,
    }
}

fn distinct_targets<'a>(matches: impl Iterator<Item = &'a (String, String)>) -> Vec<String> {
    let mut seen = HashSet::new();
    matches
        .filter(|(_, target)| seen.insert(target.as_str()))
        .map(|(_, target)| target.clone())
        .collect()
}

fn found(path: String) -> ResolveResult {
    ResolveResult {
        path,
        exists: true,
        ambiguous: false,
        candidates: None,
        via_alias: false,
    }
}

/// Mirrors `normalizePath` in `plug-api/lib/ref.ts`: drops a leading `/` and
/// appends `.md` unless the name already carries an alphanumeric extension.
pub fn normalize_path(path: &str) -> String {
    let path = path.strip_prefix('/').unwrap_or(path);
    if path.is_empty() || has_extension(path) {
        path.to_string()
    } else {
        format!("{path}.md")
    }
}

fn has_extension(path: &str) -> bool {
    match path.rsplit_once('.') {
        Some((stem, ext)) => {
            !stem.is_empty() && !ext.is_empty() && ext.chars().all(|c| c.is_ascii_alphanumeric())
        }
        None => false,
    }
}

/// Mirrors `encodeRef` for a bare path: markdown pages are addressed without
/// their `.md` extension.
pub fn encode_ref(path: &str) -> &str {
    path.strip_suffix(".md").unwrap_or(path)
}

/// Splits a raw `[[...]]` target into its path part and the `#header` / `@pos`
/// / `$anchor` suffix, following the `refRegex` character class in
/// `plug-api/lib/ref.ts`. Returns `None` for targets that regex rejects
/// outright, which callers leave literal.
pub fn split_ref(target: &str) -> Option<(&str, &str)> {
    if target.contains('<') || target.contains('>') || target.contains('|') {
        return None;
    }
    match target.find(['@', '#', '$']) {
        Some(at) => Some((&target[..at], &target[at..])),
        None => Some((target, "")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Page-only resolution, as most of these tests exercise it.
    fn resolve_path(path: &str, from_page: &str, index: &BasenameIndex) -> ResolveResult {
        super::resolve_path(path, from_page, index, &AliasIndex::default())
    }

    fn index(paths: &[&str]) -> BasenameIndex {
        BasenameIndex::from_paths(paths.iter().copied())
    }

    fn resolved(path: &str) -> ResolveResult {
        ResolveResult {
            path: path.to_string(),
            exists: true,
            ambiguous: false,
            candidates: None,
            via_alias: false,
        }
    }

    #[test]
    fn bare_name_resolves_space_wide_by_basename() {
        let idx = index(&["sub/folder/Notes.md", "Other.md"]);
        assert_eq!(
            resolve_path("Notes.md", "Other.md", &idx),
            resolved("sub/folder/Notes.md")
        );
    }

    #[test]
    fn basename_lookup_is_case_insensitive() {
        let idx = index(&["sub/Notes.md"]);
        assert_eq!(
            resolve_path("notes.md", "Other.md", &idx).path,
            "sub/Notes.md"
        );
        assert_eq!(
            resolve_path("NOTES.md", "Other.md", &idx).path,
            "sub/Notes.md"
        );
    }

    #[test]
    fn exact_case_candidate_beats_case_insensitive_one() {
        let idx = index(&["a/Notes.md", "b/notes.md"]);
        assert_eq!(
            resolve_path("notes.md", "z/Page.md", &idx),
            resolved("b/notes.md")
        );
    }

    #[test]
    fn qualified_link_is_root_relative_and_exact() {
        let idx = index(&["sub/Notes.md", "other/Notes.md"]);
        assert_eq!(
            resolve_path("sub/Notes.md", "z/Page.md", &idx),
            resolved("sub/Notes.md")
        );
    }

    #[test]
    fn qualified_path_that_does_not_exist_stays_literal() {
        let idx = index(&["sub/Notes.md"]);
        assert_eq!(
            resolve_path("other/Notes.md", "z/Page.md", &idx),
            ResolveResult {
                path: "other/Notes.md".to_string(),
                exists: false,
                ambiguous: false,
                candidates: None,
                via_alias: false,
            }
        );
    }

    #[test]
    fn exact_full_path_match_wins_over_basename_search() {
        let idx = index(&["Notes.md", "sub/Notes.md"]);
        assert_eq!(
            resolve_path("Notes.md", "sub/Page.md", &idx).path,
            "Notes.md"
        );
    }

    #[test]
    fn unresolvable_bare_name_stays_literal_at_the_root() {
        let idx = index(&["sub/Other.md"]);
        assert_eq!(
            resolve_path("Notes.md", "sub/Page.md", &idx),
            ResolveResult {
                path: "Notes.md".to_string(),
                exists: false,
                ambiguous: false,
                candidates: None,
                via_alias: false,
            }
        );
    }

    #[test]
    fn documents_resolve_by_basename_too() {
        let idx = index(&["assets/diagram.png", "Page.md"]);
        assert_eq!(
            resolve_path("diagram.png", "Page.md", &idx).path,
            "assets/diagram.png"
        );
    }

    #[test]
    fn same_folder_beats_another_subfolder() {
        let idx = index(&["docs/api/Config.md", "sibling/Config.md"]);
        let result = resolve_path("Config.md", "docs/api/Auth.md", &idx);
        assert_eq!(result.path, "docs/api/Config.md");
        assert!(result.ambiguous);
    }

    #[test]
    fn nearest_common_ancestor_beats_a_distant_folder() {
        let idx = index(&["docs/shared/Config.md", "sibling/Config.md"]);
        assert_eq!(
            resolve_path("Config.md", "docs/api/Auth.md", &idx).path,
            "docs/shared/Config.md"
        );
    }

    #[test]
    fn wide_root_case_resolves_within_its_own_subtree() {
        let idx = index(&["docs/api/Config.md", "sibling/Config.md", "other/Config.md"]);
        assert_eq!(
            resolve_path("Config.md", "docs/api/Auth.md", &idx).path,
            "docs/api/Config.md"
        );
    }

    #[test]
    fn root_level_file_wins_outright_and_is_not_flagged() {
        // Matches the client: an exact path match is never ambiguous, since
        // its link text is already the full path of the file it finds.
        let idx = index(&["Config.md", "docs/api/Config.md"]);
        assert_eq!(
            resolve_path("Config.md", "docs/api/Auth.md", &idx),
            resolved("Config.md")
        );
    }

    #[test]
    fn qualified_link_is_never_ambiguous() {
        let idx = index(&["docs/api/Config.md", "sibling/Config.md"]);
        assert_eq!(
            resolve_path("docs/api/Config.md", "z/Page.md", &idx),
            resolved("docs/api/Config.md")
        );
    }

    #[test]
    fn root_wins_once_proximity_ties_being_shallowest() {
        let idx = index(&["Config.md", "guides/Config.md"]);
        assert_eq!(
            resolve_path("Config.md", "docs/api/Auth.md", &idx).path,
            "Config.md"
        );
    }

    #[test]
    fn shallower_path_wins_at_equal_proximity() {
        let idx = index(&["a/Config.md", "b/c/Config.md"]);
        assert_eq!(
            resolve_path("Config.md", "z/Page.md", &idx).path,
            "a/Config.md"
        );
    }

    #[test]
    fn lexicographic_order_is_the_final_tie_break() {
        let idx = index(&["b/Config.md", "a/Config.md"]);
        assert_eq!(
            resolve_path("Config.md", "z/Page.md", &idx).path,
            "a/Config.md"
        );
    }

    #[test]
    fn same_folder_beats_a_descendant_of_the_same_folder() {
        let idx = index(&["docs/api/Config.md", "docs/api/deep/Config.md"]);
        assert_eq!(
            resolve_path("Config.md", "docs/api/Auth.md", &idx).path,
            "docs/api/Config.md"
        );
    }

    #[test]
    fn a_user_page_beats_a_builtin_library_page_of_the_same_name() {
        let idx = index(&["Custom/Identity.md", "Library/Std/APIs/Identity.md"]);
        for from in ["index.md", "Notes/Deep/Page.md"] {
            assert_eq!(
                resolve_path("Identity.md", from, &idx),
                resolved("Custom/Identity.md")
            );
        }
    }

    #[test]
    fn two_library_pages_of_the_same_name_stay_ambiguous() {
        let idx = index(&[
            "Library/Std/APIs/Identity.md",
            "Library/Custom/Identity.md",
        ]);
        let result = resolve_path("Identity.md", "index.md", &idx);
        assert!(result.ambiguous);
        assert_eq!(
            result.candidates,
            Some(vec![
                "Library/Custom/Identity.md".to_string(),
                "Library/Std/APIs/Identity.md".to_string()
            ])
        );
    }

    #[test]
    fn ranking_is_deterministic_and_fully_ordered() {
        let candidates: Vec<String> = [
            "sibling/Config.md",
            "Config.md",
            "docs/api/Config.md",
            "docs/shared/Config.md",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let expected = vec![
            "docs/api/Config.md".to_string(),
            "docs/shared/Config.md".to_string(),
            "Config.md".to_string(),
            "sibling/Config.md".to_string(),
        ];
        assert_eq!(rank_candidates(&candidates, "docs/api/Auth.md"), expected);

        let mut reversed = candidates.clone();
        reversed.reverse();
        assert_eq!(rank_candidates(&reversed, "docs/api/Auth.md"), expected);
    }

    #[test]
    fn unique_basename_resolves_the_same_from_anywhere() {
        let idx = index(&["bla/Notes.md"]);
        for from in ["Page.md", "deep/nested/Page.md", "bla/Page.md"] {
            assert_eq!(
                resolve_path("Notes.md", from, &idx),
                resolved("bla/Notes.md")
            );
        }
    }

    #[test]
    fn ambiguity_reports_every_candidate_ranked() {
        let idx = index(&["bla/Notes.md", "bla2/Notes.md"]);
        let result = resolve_path("Notes.md", "bla/Page.md", &idx);
        assert!(result.ambiguous);
        assert_eq!(result.path, "bla/Notes.md");
        assert_eq!(
            result.candidates,
            Some(vec![
                "bla/Notes.md".to_string(),
                "bla2/Notes.md".to_string()
            ])
        );
    }

    #[test]
    fn case_exact_filtering_collapses_ambiguity() {
        let idx = index(&["a/Notes.md", "b/notes.md", "c/NOTES.md"]);
        let result = resolve_path("Notes.md", "z/Page.md", &idx);
        assert!(!result.ambiguous);
        assert_eq!(result.path, "a/Notes.md");
    }

    #[test]
    fn the_empty_path_resolves_to_the_current_page() {
        let idx = index(&["Page.md"]);
        assert_eq!(resolve_path("", "Page.md", &idx), resolved(""));
    }

    #[test]
    fn the_index_tracks_files_incrementally() {
        let mut idx = index(&["bla/Notes.md"]);
        assert!(!resolve_path("Notes.md", "Page.md", &idx).ambiguous);

        idx.add("bla2/Notes.md".to_string());
        assert!(resolve_path("Notes.md", "Page.md", &idx).ambiguous);

        idx.remove("bla2/Notes.md");
        assert_eq!(
            resolve_path("Notes.md", "Page.md", &idx),
            resolved("bla/Notes.md")
        );
    }

    #[test]
    fn basenames_sharing_a_prefix_are_not_confused() {
        let idx = index(&["a/Notes.md", "b/Notes Extra.md"]);
        assert_eq!(
            resolve_path("Notes.md", "z/Page.md", &idx).path,
            "a/Notes.md"
        );
    }

    #[test]
    fn normalize_path_appends_md_only_without_an_extension() {
        assert_eq!(normalize_path("Home"), "Home.md");
        assert_eq!(normalize_path("/Home"), "Home.md");
        assert_eq!(normalize_path("sub/Home"), "sub/Home.md");
        assert_eq!(normalize_path("assets/diagram.png"), "assets/diagram.png");
        assert_eq!(normalize_path("Notes.md"), "Notes.md");
        assert_eq!(normalize_path("v1.2 plan"), "v1.2 plan.md");
        assert_eq!(normalize_path(""), "");
    }

    #[test]
    fn split_ref_separates_the_detail_suffix() {
        assert_eq!(split_ref("Home"), Some(("Home", "")));
        assert_eq!(split_ref("Home#Section"), Some(("Home", "#Section")));
        assert_eq!(split_ref("Home@42"), Some(("Home", "@42")));
        assert_eq!(split_ref("Home$anchor"), Some(("Home", "$anchor")));
        assert_eq!(split_ref("#Section"), Some(("", "#Section")));
        assert_eq!(split_ref("a|b"), None);
    }

    #[test]
    fn numeric_alias_resolves() {
        let result = super::resolve_path(
            "429.md",
            "Page.md",
            &BasenameIndex::from_paths(["Notes/HTTP Errors.md"]),
            &AliasIndex::from_entries([("429.md".into(), "Notes/HTTP Errors.md".into())]),
        );
        assert_eq!(result.path, "Notes/HTTP Errors.md");
        assert!(result.exists);
        assert!(!result.ambiguous);
        assert!(result.via_alias);
    }

    #[test]
    fn a_page_match_is_not_via_alias() {
        let aliases = AliasIndex::from_entries([("Old Plan.md".into(), "Projects/Plan.md".into())]);
        let result = super::resolve_path(
            "Old Plan.md",
            "Page.md",
            &index(&["Old Plan.md", "Projects/Plan.md"]),
            &aliases,
        );
        assert_eq!(result.path, "Old Plan.md");
        assert!(!result.via_alias);
        assert!(!aliases.is_empty());
        assert!(AliasIndex::default().is_empty());
    }

    #[test]
    fn without_aliases_a_missing_name_stays_missing() {
        let result = super::resolve_path(
            "Old Plan.md",
            "Page.md",
            &index(&["Projects/Plan.md"]),
            &AliasIndex::default(),
        );
        assert!(!result.exists);
        assert!(!result.via_alias);
    }

    /// Runs the shared fixture that `plug-api/lib/resolve_path.test.ts` also
    /// runs, so this resolver and the TypeScript one cannot drift.
    #[test]
    fn shared_fixture_matches_the_typescript_resolver() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../plug-api/lib/resolve_path_fixture.json"))
                .expect("fixture parses");
        let cases = fixture["cases"].as_array().expect("cases array");
        assert!(!cases.is_empty());
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let files: Vec<String> = case["files"]
                .as_array()
                .unwrap()
                .iter()
                .map(|f| f.as_str().unwrap().to_string())
                .collect();
            let idx = BasenameIndex::from_paths(files);
            let aliases = AliasIndex::from_entries(
                case["aliases"]
                    .as_array()
                    .map(|entries| entries.as_slice())
                    .unwrap_or_default()
                    .iter()
                    .map(|entry| {
                        (
                            entry["alias"].as_str().unwrap().to_string(),
                            entry["page"].as_str().unwrap().to_string(),
                        )
                    }),
            );
            let result = super::resolve_path(
                case["link"].as_str().unwrap(),
                case["from"].as_str().unwrap(),
                &idx,
                &aliases,
            );
            let expect = &case["expect"];
            assert_eq!(result.path, expect["path"].as_str().unwrap(), "{name}");
            assert_eq!(result.exists, expect["exists"].as_bool().unwrap(), "{name}");
            assert_eq!(
                result.ambiguous,
                expect["ambiguous"].as_bool().unwrap(),
                "{name}"
            );
            if expect["ambiguous"].as_bool().unwrap() {
                let expected: Vec<String> = expect["candidates"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|c| c.as_str().unwrap().to_string())
                    .collect();
                assert_eq!(result.candidates.as_deref(), Some(&expected[..]), "{name}");
            }
        }
    }
}
