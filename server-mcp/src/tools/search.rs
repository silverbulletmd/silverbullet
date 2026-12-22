use axum::http::{header, HeaderName, Method};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use silverbullet_server_search::{
    fulltext::PASSAGES_PER_PAGE, limits::MAX_RESULTS, Match, QueryResult,
};

use super::args::{input_schema, Count, SPACE};
use super::reply::{Outcome, Reply, ToolError};
use super::{annotations, Tools};
use server_space_tools::ops::{IndexStatus, AWAIT_INDEX_HEADER};

use crate::host::SpaceRequest;
use crate::tool::{Caller, ToolDef};

const MAX_ALTERNATIVES: usize = 2;
const DEFAULT_LIMIT: usize = 20;

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct SearchArgs {
    #[schemars(description = SPACE)]
    space: String,
    text: String,
    mode: Option<Mode>,
    #[schemars(length(max = MAX_ALTERNATIVES))]
    alternatives: Option<Vec<String>>,
    scope: Option<Scope>,
    /// Only these exact page names (omit .md).
    include: Option<Vec<String>>,
    /// Skip these page names.
    exclude: Option<Vec<String>>,
    /// Pages across all queries (default 20).
    #[schemars(range(max = MAX_RESULTS))]
    limit: Option<Count>,
}

#[derive(Clone, Copy, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum Scope {
    Pages,
    Library,
    All,
}

#[derive(Clone, Copy, Deserialize, JsonSchema, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Mode {
    Words,
    Phrase,
    Semantic,
    Related,
}

impl Mode {
    fn as_str(self) -> &'static str {
        match self {
            Mode::Words => "words",
            Mode::Phrase => "phrase",
            Mode::Semantic => "semantic",
            Mode::Related => "related",
        }
    }

    /// The backend calls semantic search `natural`.
    fn backend(self) -> &'static str {
        match self {
            Mode::Semantic => "natural",
            other => other.as_str(),
        }
    }
}

pub(super) fn definitions() -> Vec<ToolDef> {
    vec![ToolDef {
        name: "search",
        title: "Search pages",
        description: "Find passages. Default semantic where enabled, else words (all, then relaxed). Use phrase for wording. Only scope library includes built-in Library/Std code. Related takes a page name as text, no alternatives or include."
            .into(),
        input_schema: input_schema::<SearchArgs>(),
        annotations: annotations(true, false, true),
    }]
}

/// The query, asking the space to let its index catch up with file changes
/// first, so a search right after a write sees it.
fn query_request(body: &Value, related: bool) -> SpaceRequest {
    SpaceRequest {
        method: Method::POST,
        path_and_query: if related {
            "/.search/related"
        } else {
            "/.search/query"
        }
        .into(),
        body: body.to_string().into_bytes(),
        headers: vec![
            (header::CONTENT_TYPE, "application/json".to_owned()),
            (HeaderName::from_static(AWAIT_INDEX_HEADER), "1".to_owned()),
        ],
    }
}

/// Backend mode name to the tool's vocabulary.
fn tool_mode(backend_mode: &str) -> &str {
    if backend_mode == "natural" {
        "semantic"
    } else {
        backend_mode
    }
}

fn collapse(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Passage<'a> {
    #[serde(flatten)]
    hit: &'a Match,
    source_ref: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    queries: Vec<usize>,
}

impl<'a> Passage<'a> {
    fn new(hit: &'a Match, queries: Vec<usize>) -> Self {
        let source_ref = if hit.name_only {
            hit.page.clone()
        } else {
            format!("{}@{}", hit.page, hit.pos)
        };
        Self {
            hit,
            source_ref,
            queries,
        }
    }
}

// Interleave pages first, then passages within each page. A long first hit
// must not crowd out the other phrasings before their first result.
fn merge(results: &[QueryResult], limit: usize) -> (Vec<Passage<'_>>, usize, bool) {
    if let [result] = results {
        let items = result
            .items
            .iter()
            .map(|hit| Passage::new(hit, Vec::new()))
            .collect();
        return (items, result.total, false);
    }
    let groups: Vec<_> = results
        .iter()
        .map(|r| {
            r.items
                .chunk_by(|a, b| a.page == b.page)
                .collect::<Vec<_>>()
        })
        .collect();
    let mut pages = Vec::new();
    let mut lower_bound = false;
    let mut total = 0;
    for (r, group) in results.iter().zip(&groups) {
        total = total.max(r.total);
        lower_bound |= group.len() < r.total;
    }
    for rank in 0..limit {
        for group in &groups {
            if let Some(hits) = group.get(rank) {
                let name = &hits[0].page;
                if !pages.contains(&name) {
                    pages.push(name);
                }
            }
        }
    }
    let mut items = Vec::new();
    total = total.max(pages.len());
    for page in pages.into_iter().take(limit) {
        let lists: Vec<_> = groups
            .iter()
            .map(|g| {
                g.iter()
                    .find(|h| &h[0].page == page)
                    .copied()
                    .unwrap_or_default()
            })
            .collect();
        let mut selected: Vec<Passage> = Vec::new();
        for rank in 0..lists.iter().map(|l| l.len()).max().unwrap_or(0) {
            for (i, list) in lists.iter().enumerate() {
                let Some(hit) = list.get(rank) else { continue };
                if let Some(found) = selected.iter_mut().find(|p| {
                    p.hit.line == hit.line
                        && p.hit.name_only == hit.name_only
                        && p.hit.excerpt == hit.excerpt
                }) {
                    if !found.queries.contains(&(i + 1)) {
                        found.queries.push(i + 1);
                    }
                    if found.hit.relaxed && !hit.relaxed {
                        *found = Passage::new(hit, std::mem::take(&mut found.queries));
                    }
                } else if selected.len() < PASSAGES_PER_PAGE {
                    selected.push(Passage::new(hit, vec![i + 1]));
                }
            }
        }
        items.extend(selected);
    }
    (items, total, lower_bound)
}

fn answer(queries: &[&str], results: &[QueryResult], limit: usize, notes: Vec<&str>) -> Reply {
    let (items, total, lower_bound) = merge(results, limit);
    let partial = results.iter().any(|r| r.partial);
    let mut notices = Vec::new();
    for notice in results.iter().filter_map(|r| r.notice.as_deref()) {
        if !notices.contains(&notice) {
            notices.push(notice);
        }
    }
    let notice = (!notices.is_empty()).then(|| notices.join(" "));
    let mut lines = Vec::new();
    let mut shown = 0;
    let mut last = None;
    if queries.len() > 1 {
        for (i, query) in queries.iter().enumerate() {
            lines.push(format!("Q{}: {}", i + 1, collapse(query)));
        }
    }
    for item in &items {
        let hit = item.hit;
        if last != Some(&hit.page) {
            shown += 1;
            last = Some(&hit.page);
        }
        let mut location = if hit.name_only {
            "name only".to_owned()
        } else {
            format!("L{}", hit.line)
        };
        if let Some(h) = &hit.heading {
            location.push_str(&format!(" · {}", collapse(h)));
        }
        if hit.relaxed {
            location.push_str(" · relaxed");
        }
        for q in &item.queries {
            location.push_str(&format!(" Q{q}"));
        }
        lines.push(format!(
            "[[{}]] — {} ({location})",
            item.source_ref,
            collapse(&hit.excerpt)
        ));
    }
    if items.is_empty() && !partial {
        lines.push("No matches.".into());
    }
    if total > shown {
        let qualifier = if lower_bound { "at least " } else { "" };
        let hint = if limit < MAX_RESULTS {
            "raise limit or narrow the search"
        } else {
            "narrow the search or exclude reviewed pages"
        };
        lines.push(format!(
            "({shown} of {qualifier}{total} matching pages shown; {hint})"
        ));
    }
    if partial {
        lines.push("Partial results.".into());
    }
    if let Some(n) = &notice {
        lines.push(n.clone());
    }
    let mut data = json!({"items":items, "total":total,"partial":partial,"notice":notice});
    if queries.len() > 1 {
        data["queries"] = json!(queries);
    }
    if lower_bound {
        data["totalIsLowerBound"] = json!(true);
    }
    let mut reply = Reply::text(lines.join("\n"));
    if !notes.is_empty() {
        data["indexNotes"] = json!(notes);
        for note in notes {
            reply.push_text(note);
        }
    }
    reply.with_structured(data)
}

impl Tools {
    pub(super) async fn search(&self, caller: &Caller, args: SearchArgs) -> Outcome {
        let SearchArgs {
            space,
            text,
            mode,
            limit,
            scope,
            include,
            exclude,
            alternatives,
        } = args;
        let limit = limit.map_or(DEFAULT_LIMIT, |Count(n)| n).min(MAX_RESULTS);
        let alternatives = alternatives.unwrap_or_default();
        if alternatives.len() > MAX_ALTERNATIVES {
            return Err("pass at most two alternatives".into());
        }
        let mut queries = vec![text.as_str()];
        for q in &alternatives {
            if !queries.contains(&q.as_str()) {
                queries.push(q);
            }
        }
        if queries.iter().any(|q| q.trim().is_empty()) {
            return Err("text and alternatives must not be empty".into());
        }
        let related = mode == Some(Mode::Related);
        if related && (include.is_some() || !alternatives.is_empty()) {
            return Err("related takes one page name without include or alternatives".into());
        }
        let mut body = json!({"limit":limit});
        if let Some(scope) = scope {
            body["scope"] = json!(scope);
        }
        if let Some(exclude) = exclude {
            body["exclude"] = json!(exclude);
        }
        if let Some(include) = include {
            body["include"] = json!(include);
        }
        if let Some(mode) = mode.filter(|_| !related) {
            body["mode"] = json!(mode.backend());
        }
        let mut results = Vec::new();
        let mut notes = Vec::new();
        for q in &queries {
            body[if related { "page" } else { "query" }] = json!(q);
            let (result, index) = self.search_one(caller, &space, mode, &body).await?;
            results.push(result);
            if let Some(note) = index.note() {
                if !notes.contains(&note) {
                    notes.push(note);
                }
            }
        }
        Ok(answer(&queries, &results, limit, notes))
    }

    async fn search_one(
        &self,
        caller: &Caller,
        space: &str,
        mode: Option<Mode>,
        body: &Value,
    ) -> Result<(QueryResult, IndexStatus), ToolError> {
        let response = self
            .host
            .request(
                caller,
                space,
                query_request(body, mode == Some(Mode::Related)),
            )
            .await
            .map_err(|e| e.to_string())?;
        if response.status.is_success() {
            let result = serde_json::from_slice(&response.body)
                .map_err(|_| "search returned an unreadable response")?;
            return Ok((result, IndexStatus::from_headers(&response.headers)));
        }

        let error: Value = serde_json::from_slice(&response.body).unwrap_or_default();
        let code = error["error"].as_str().unwrap_or_default();
        let message = error["message"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| String::from_utf8_lossy(&response.body).into_owned());
        // A backend refuses a mode it lacks with `invalid` (full-text), `unsupported` or
        // `unavailable` (semantic still building), so the status decides.
        let asked_for_mode = mode.is_some()
            && matches!(
                code,
                "invalid" | "unsupported" | "unavailable" | "mode_unavailable"
            );
        if asked_for_mode || matches!(code, "unavailable" | "mode_unavailable") {
            let modes = self.available_modes(caller, space).await;
            if let (Some(mode), Some(modes)) = (mode.map(Mode::as_str), &modes) {
                if !modes.iter().any(|m| m == mode) {
                    return Err(format!(
                        "search mode \"{mode}\" is not available in this space. Available modes: {}.",
                        modes.join(", ")
                    )
                    .into());
                }
            }
            if matches!(code, "unavailable" | "mode_unavailable") {
                return Err(
                    format!("search is not available in this space right now: {message}").into(),
                );
            }
        }
        Err(format!("search failed: {message}").into())
    }

    async fn available_modes(&self, caller: &Caller, space: &str) -> Option<Vec<String>> {
        let request = SpaceRequest {
            method: Method::GET,
            path_and_query: "/.search/status".into(),
            body: Vec::new(),
            headers: Vec::<(HeaderName, String)>::new(),
        };
        let response = self.host.request(caller, space, request).await.ok()?;
        let status: Value = serde_json::from_slice(&response.body).ok()?;
        let modes = status["capabilities"]["modes"].as_array()?;
        let mut available: Vec<_> = modes
            .iter()
            .filter_map(Value::as_str)
            .map(|m| tool_mode(m).to_owned())
            .collect();
        if status["capabilities"]["related"] == true {
            available.push("related".into());
        }
        Some(available)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incomplete_empty_search_preserves_notices_in_both_views() {
        let result = QueryResult {
            partial: true,
            notice: Some("Index building".into()),
            ..Default::default()
        };
        let r =
            super::super::reply::into_result(Ok(answer(&["fern"], &[result], 20, vec!["behind"])));
        let text = r["content"][0]["text"].as_str().unwrap();
        assert!(
            text.contains("Index building")
                && !text.contains("No matches")
                && !text.contains("time")
        );
        assert_eq!(r["structuredContent"]["indexNotes"], json!(["behind"]));
    }
}
