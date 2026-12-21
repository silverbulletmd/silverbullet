//! [`SemanticBackend`]: a space's full-text index plus its semantic index.
//! Words and Phrase go to the full-text index. Natural fuses the full-text
//! ranking with vector similarity (RRF), favors a unique title match and answers
//! from Words with a notice while the semantic index isn't ready.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use super::catalog::{ModelSpec, Thresholds};
use super::chunk;
use super::index::{rank_hybrid, within_gap, Ranked, Scored, VectorIndex};
use super::service::SemanticSpace;
use super::size;
use crate::backend::{BoxFut, SearchBackend, SpaceView};
use crate::fulltext;
use crate::index::page_text;
use crate::job::{self, run_blocking, validate_text, Acc, Finished, JobCx, SLOW_NOTICE, STARTING};
use crate::{
    limits, Capabilities, FullTextBackend, IndexReport, IndexState, Match, PageFilter, QueryMode,
    QueryRequest, QueryResult, RelatedRequest, RequestCx, SearchError, StatusResponse,
};
use silverbullet_server_common::page::parse_page;

mod preview;
use preview::Terms;

const ID: &str = "semantic";
/// The modes queries support; the first is the default.
const MODES: [QueryMode; 3] = [QueryMode::Natural, QueryMode::Words, QueryMode::Phrase];
/// What public visitors may use while the semantic index isn't ready.
const BUILDING_MODES: [QueryMode; 2] = [QueryMode::Words, QueryMode::Phrase];
/// Pages each half ranks before fusion.
const CANDIDATES: usize = 50;
const UNAVAILABLE_NOTICE: &str =
    "Semantic search isn't available right now; showing pages with all words";
pub(super) const RELATED_BUILDING: &str = "The semantic index is still building";
const NOT_INDEXED: &str = "This page isn't in the semantic index yet";
/// Related pages a request without a `limit` gets.
const RELATED_LIMIT: usize = 10;

pub struct SemanticBackend {
    pub(super) fulltext: Arc<FullTextBackend>,
    pub(super) space: Arc<SemanticSpace>,
    pub(super) view: Arc<dyn SpaceView>,
    /// The model's catalog thresholds.
    thresholds: Thresholds,
    /// Above this many pages the status warns (see [`size`]).
    max_pages: u64,
}

fn visible_body(chunk: &str, frontmatter_left: usize) -> &str {
    match chunk.get(frontmatter_left..).map(str::trim_start) {
        Some(rest) if !rest.is_empty() => rest,
        _ => chunk,
    }
}

/// Where one of a vector hit's best chunks sits in its page, copied out of
/// the index so its read guard isn't held while pages are read.
pub(super) struct Spot {
    start: u32,
    len: u32,
    pos: u32,
    line: u32,
    heading: Option<String>,
    hash: [u8; 32],
}

/// The spots of `hit`'s best chunks (none when its page left the index).
pub(super) fn spots(index: &VectorIndex, hit: &Scored) -> Vec<Spot> {
    let Some(page) = index.get(&hit.path) else {
        return Vec::new();
    };
    hit.chunks
        .iter()
        .filter_map(|(i, _)| page.chunks.get(*i))
        .map(|c| Spot {
            start: c.start,
            len: c.len,
            pos: c.pos,
            line: c.line,
            heading: c.heading.clone(),
            hash: c.hash,
        })
        .collect()
}

/// The passages of a vector hit: its best chunks, read from the page as
/// storage serves it now. A chunk whose text changed since it was indexed
/// (its hash no longer matches) is left out.
fn chunk_passages(view: &dyn SpaceView, path: &str, spots: &[Spot], terms: &Terms) -> Vec<Match> {
    if spots.is_empty() {
        return Vec::new();
    }
    let Ok(text) = page_text(view, path, None) else {
        return Vec::new();
    };
    let name = path.strip_suffix(".md").unwrap_or(path);
    let body_start = text.len() - parse_page(&text).body.len();
    let mut found = Vec::with_capacity(spots.len());
    let mut best = (0, 0);
    for c in spots {
        let Some(body) = text.get(c.start as usize..(c.start + c.len) as usize) else {
            continue;
        };
        if chunk::hash(c.heading.as_deref(), body) != c.hash {
            continue;
        }
        let visible = visible_body(body, body_start.saturating_sub(c.start as usize));
        let window = terms.window(visible);
        let anchor = if window.score == 0 {
            0
        } else {
            body.len() - visible.len() + window.anchor
        };
        let prefix = &body[..anchor];
        let (mut excerpt, highlights) =
            fulltext::excerpt(&visible[window.start..], &window.highlights, false);
        excerpt.truncate(excerpt.trim_end().len());
        // A short common word alone shouldn't displace the closest chunk.
        if found.is_empty() || window.score >= best.1 + 4 {
            best = (found.len(), window.score);
        }
        found.push(Match {
            page: name.to_string(),
            pos: c.pos + prefix.encode_utf16().count() as u32,
            line: c.line + prefix.bytes().filter(|b| *b == b'\n').count() as u32,
            heading: c.heading.clone(),
            excerpt,
            highlights,
            relaxed: false,
            name_only: false,
        });
    }
    if best.0 > 0 {
        found[..=best.0].rotate_right(1);
    }
    found
}

/// What Natural's two halves found for one query, best first, each at
/// most [`CANDIDATES`]: the input of [`rank_natural`].
#[derive(Debug, Clone, Default)]
pub struct NaturalCandidates {
    /// The full-text ranking's page paths (with `.md`): the exact tier,
    /// else similar pages.
    pub lexical: Vec<String>,
    /// The similar tier answered `lexical` (no page has every word).
    pub similar: bool,
    /// The nearest pages by meaning. Hybrid ranking adjusts the page score
    /// before the floor and gap, keeping individual chunk cosines intact.
    pub vector: Vec<Scored>,
}

pub(crate) fn rank_natural(c: &NaturalCandidates, query: &str, th: &Thresholds) -> Vec<Ranked> {
    let words = query.split_whitespace().take(4).count();
    let mut hits = natural_hits(c, query, th);
    // Keep a shared winner. Rerank only the leading passages so a generic
    // page vector can't displace a specific passage from the first ten.
    let count = hits.len().min(10);
    let agreed = hits
        .first()
        .is_some_and(|h| c.lexical.first() == Some(&h.path));
    hits[usize::from(agreed)..count].sort_by(|a, b| b.context_score.total_cmp(&a.context_score));
    let mut lexical: Vec<&str> = c.lexical.iter().map(String::as_str).collect();
    if hits.is_empty() && c.similar && lexical.len() > 1 && words >= 3 {
        // A single shared word in a question can match dozens of pages.
        // Keep a recognizable title or the best text match if the two
        // searches agree closely, even below the semantic floor.
        lexical = title_index(lexical.iter().copied(), query)
            .or_else(|| {
                c.vector
                    .iter()
                    .take(3)
                    .any(|h| h.path == lexical[0])
                    .then_some(0)
            })
            .map(|i| lexical[i])
            .into_iter()
            .collect();
    }
    // Long pages often contain every word of a question far apart.
    // For longer queries, prefer passages and append the remaining text hits.
    let passages_first = words >= 4 && !hits.is_empty();
    let weight = if passages_first {
        0.0
    } else if lexical.len() == 1 {
        1.0
    } else {
        th.similar_weight
    };
    let mut ranked = rank_hybrid(&lexical, c.similar || passages_first, weight, &hits);
    // The title rule sees the same candidate pool regardless of the requested limit.
    let count = ranked.len().min(CANDIDATES);
    promote_title(&mut ranked[..count], query);
    ranked
}

fn promote_title(ranked: &mut [Ranked], query: &str) {
    if let Some(i) = title_index(ranked.iter().map(|h| h.path.as_str()), query) {
        ranked[..=i].rotate_right(1);
    }
}

fn title_index<'a>(paths: impl Iterator<Item = &'a str>, query: &str) -> Option<usize> {
    let query = query.trim().to_lowercase();
    if !(5..=80).contains(&query.chars().count()) {
        return None;
    }
    let mut exact = None;
    let mut close = None;
    let mut ambiguous = false;
    for (i, path) in paths.enumerate() {
        let path = path.strip_suffix(".md").unwrap_or(path);
        let title = path.rsplit('/').next().unwrap().to_lowercase();
        if query == title {
            if exact.replace(i).is_some() {
                return None;
            }
        } else if exact.is_none() && !ambiguous && fulltext::within_one(&query, &title) {
            ambiguous = close.replace(i).is_some();
        }
    }
    exact.or(close.filter(|_| !ambiguous))
}

fn natural_hits(c: &NaturalCandidates, query: &str, th: &Thresholds) -> Vec<Scored> {
    let mut hits = near(c, th);
    // A transposed title can miss both cutoffs. Only consider paths in
    // the already filtered candidate pool, and only the best passage.
    if hits.is_empty() && c.lexical.is_empty() {
        if let Some(i) = title_index(c.vector.iter().map(|h| h.path.as_str()), query) {
            let mut hit = c.vector[i].clone();
            hit.chunks.truncate(1);
            hits.push(hit);
        }
    }
    hits
}

/// The vector hits of `c` that count under `th`: at least `search_min`
/// and within `max_gap` of the best.
pub(super) fn near(c: &NaturalCandidates, th: &Thresholds) -> Vec<Scored> {
    let near: Vec<Scored> = c
        .vector
        .iter()
        .filter(|hit| hit.score >= th.search_min)
        .cloned()
        .collect();
    within_gap(near, th.max_gap)
}

/// What a Natural query has found so far.
#[derive(Default)]
struct NaturalAcc {
    found: Acc,
    /// Hybrid ranked by vectors alone: the full-text store isn't open yet.
    starting: bool,
}

/// A Natural query's candidates with what its passages are read from.
pub(super) struct Gathered {
    pub(super) candidates: NaturalCandidates,
    /// The lexical half (`None` when not asked for, or before the full-text
    /// store opens).
    pub(super) ranking: Option<fulltext::Ranking>,
    /// The vector hits' best chunks, by path.
    pub(super) spots: HashMap<String, Vec<Spot>>,
    /// No lexical half: the full-text store isn't open yet.
    pub(super) starting: bool,
}

/// Which half a page's passages come from.
enum Half {
    FullText,
    Chunks,
}

/// One Natural query's blocking work, stopping between pages once the query is stopped.
pub(super) struct NaturalJob {
    fulltext: Arc<FullTextBackend>,
    space: Arc<SemanticSpace>,
    view: Arc<dyn SpaceView>,
    pub(super) text: String,
    vector: Vec<f32>,
    filter: PageFilter,
    limit: usize,
    pub(super) thresholds: Thresholds,
}

pub(super) enum Gather {
    Hybrid,
    #[cfg(any(test, feature = "eval"))]
    Vector,
    #[cfg(any(test, feature = "eval"))]
    Raw,
}

impl NaturalJob {
    /// Blocking. The candidates for both halves. `Unavailable`
    /// when the semantic index isn't open, or the full-text store isn't for
    /// a restricted filter.
    pub(super) fn gather(&self, mode: Gather) -> Result<Gathered, SearchError> {
        let (min, lexical) = match mode {
            Gather::Hybrid => (f32::NEG_INFINITY, true),
            #[cfg(any(test, feature = "eval"))]
            Gather::Vector => (self.thresholds.search_min, false),
            #[cfg(any(test, feature = "eval"))]
            Gather::Raw => (f32::NEG_INFINITY, true),
        };
        let admitted = self.fulltext.admitted(&self.filter)?;
        let admit = |path: &str| admitted.as_ref().is_none_or(|set| set.contains(path));
        let mut starting = false;
        let ranking = if !lexical {
            None
        } else {
            match self.fulltext.rank(&self.text, &self.filter, CANDIDATES) {
                Ok(ranking) => Some(ranking),
                Err(SearchError::Unavailable(_)) => {
                    starting = true;
                    None
                }
                Err(e) => return Err(e),
            }
        };
        let (vector, spots) = {
            let Some(index) = self.space.index() else {
                return Err(SearchError::Unavailable(RELATED_BUILDING.into()));
            };
            let mut vector = index.nearest(&self.vector, &admit, min, CANDIDATES);
            if matches!(mode, Gather::Hybrid) {
                index.damp_search(&mut vector);
                // A promoted page may owe its admission to damping. Always
                // keep its best passage, but don't add weak continuations.
                for hit in &mut vector {
                    let count = hit
                        .chunks
                        .iter()
                        .take_while(|(_, score)| *score >= self.thresholds.search_min)
                        .count();
                    hit.chunks.truncate(count.max(1));
                }
            }
            let spots: HashMap<String, Vec<Spot>> = vector
                .iter()
                .map(|hit| (hit.path.clone(), spots(&index, hit)))
                .collect();
            (vector, spots)
        };
        let candidates = NaturalCandidates {
            lexical: ranking
                .iter()
                .flat_map(|r| r.paths())
                .map(str::to_string)
                .collect(),
            similar: ranking.as_ref().is_some_and(|r| r.is_similar()),
            vector,
        };
        Ok(Gathered {
            candidates,
            ranking,
            spots,
            starting,
        })
    }

    fn run(self, work: &JobCx<NaturalAcc>) -> Result<(), SearchError> {
        let gathered = self.gather(Gather::Hybrid)?;
        let ranked = rank_natural(&gathered.candidates, &self.text, &self.thresholds);
        {
            let mut acc = work.acc();
            acc.found.total = ranked.len();
            acc.starting = gathered.starting;
        }
        self.passages(gathered, &ranked, work, |acc, _, found| {
            if found.is_empty() {
                // Gone, hidden or changed since it was indexed.
                acc.found.total = acc.found.total.saturating_sub(1);
            } else {
                acc.found.items.extend(found);
            }
        });
        Ok(())
    }

    /// Reads the passages of `ranked`'s first pages (up to the limit), one
    /// page at a time until the query is stopped, and hands each page's to
    /// `on_page` (none when it is gone, hidden or changed since it was
    /// indexed).
    pub(super) fn passages<A>(
        &self,
        gathered: Gathered,
        ranked: &[Ranked],
        work: &JobCx<A>,
        mut on_page: impl FnMut(&mut A, &Ranked, Vec<Match>),
    ) {
        let Gathered {
            candidates,
            ranking,
            mut spots,
            ..
        } = gathered;
        // Only the hits that count may lend a page their chunks: a lexical
        // page outside the gap whose full text changed is left out.
        let counted: HashSet<String> = natural_hits(&candidates, &self.text, &self.thresholds)
            .into_iter()
            .map(|hit| hit.path)
            .collect();
        spots.retain(|path, _| counted.contains(path));
        let terms = Terms::new(&self.text);
        for r in ranked.iter().take(self.limit) {
            if work.stopped() {
                break;
            }
            // Full-text passages for pages the lexical half placed; best
            // chunks for pages found by meaning, also when they are
            // in a similar ranking that weighs nothing. When the first half
            // has none (its page changed since it was ranked or indexed),
            // the other half's.
            let order = if r.lexical_first {
                [Half::FullText, Half::Chunks]
            } else {
                [Half::Chunks, Half::FullText]
            };
            let found = order
                .into_iter()
                .map(|half| match half {
                    Half::FullText => ranking
                        .as_ref()
                        .filter(|ranking| ranking.contains(&r.path))
                        .map_or_else(Vec::new, |ranking| self.fulltext.passages(ranking, &r.path)),
                    Half::Chunks => spots.remove(&r.path).map_or_else(Vec::new, |spots| {
                        chunk_passages(self.view.as_ref(), &r.path, &spots, &terms)
                    }),
                })
                .find(|found| !found.is_empty())
                .unwrap_or_default();
            on_page(&mut work.acc(), r, found);
        }
    }
}

impl SemanticBackend {
    pub fn new(
        fulltext: Arc<FullTextBackend>,
        space: SemanticSpace,
        view: Arc<dyn SpaceView>,
    ) -> SemanticBackend {
        let thresholds = space.inference().spec().thresholds;
        SemanticBackend {
            fulltext,
            space: Arc::new(space),
            view,
            thresholds,
            max_pages: size::SEMANTIC_MAX_PAGES,
        }
    }

    /// Warns above `max` pages instead of [`size::SEMANTIC_MAX_PAGES`].
    pub fn with_max_pages(self, max: u64) -> SemanticBackend {
        SemanticBackend {
            max_pages: max,
            ..self
        }
    }

    pub fn thresholds(&self) -> Thresholds {
        self.thresholds
    }

    pub fn space(&self) -> &SemanticSpace {
        &self.space
    }

    fn spec(&self) -> &ModelSpec {
        self.space.inference().spec()
    }

    pub(super) async fn words_instead(
        &self,
        req: QueryRequest,
        cx: RequestCx,
        notice: String,
    ) -> Result<QueryResult, SearchError> {
        let words = QueryRequest {
            mode: Some(QueryMode::Words),
            ..req
        };
        let mut result = self.fulltext.query(words, cx).await?;
        result.partial = true;
        result.notice = Some(notice);
        Ok(result)
    }

    /// Natural mode: the query embedded (bounded semantic queue), then both
    /// halves ranked, fused and given passages in one query slot, within the
    /// deadline. Before the semantic index is ready, or when the model fails,
    /// Words answers with a notice.
    async fn natural(&self, req: QueryRequest, cx: RequestCx) -> Result<QueryResult, SearchError> {
        let text = validate_text(&req.query)?;
        let state = self.space.state();
        if !state.is_ready() {
            // The semantic index isn't ready yet, or failed.
            let notice = job::notice(&state).unwrap_or_else(|| UNAVAILABLE_NOTICE.to_string());
            return self.words_instead(req, cx, notice).await;
        }
        let vector = match self.space.inference().embed_query(&text, &cx).await {
            Ok(vector) => vector,
            Err(SearchError::Unavailable(_)) => {
                return self.words_instead(req, cx, UNAVAILABLE_NOTICE.into()).await
            }
            Err(e) => return Err(e),
        };
        let slot = cx.query_slot().await?;
        let job = self.job(text, vector, req.filter(), req.limit());
        let finished = run_blocking(&cx, slot, "semantic search", move |work| job.run(work)).await;
        let Finished { acc, timed_out } = match finished {
            Ok(finished) => finished,
            // An index isn't open yet: Words answers instead.
            Err(SearchError::Unavailable(_)) => {
                return self.words_instead(req, cx, STARTING.into()).await
            }
            Err(e) => return Err(e),
        };
        let notice = if timed_out {
            Some(SLOW_NOTICE)
        } else {
            acc.starting.then_some(STARTING)
        };
        Ok(QueryResult {
            items: acc.found.items,
            total: acc.found.total,
            partial: notice.is_some(),
            notice: notice.map(str::to_string),
        })
    }

    pub(super) fn job(
        &self,
        text: String,
        vector: Vec<f32>,
        filter: PageFilter,
        limit: usize,
    ) -> NaturalJob {
        NaturalJob {
            fulltext: self.fulltext.clone(),
            space: self.space.clone(),
            view: self.view.clone(),
            text,
            vector,
            filter,
            limit,
            thresholds: self.thresholds,
        }
    }

    async fn run_related(
        &self,
        req: RelatedRequest,
        cx: RequestCx,
    ) -> Result<QueryResult, SearchError> {
        let finished = self
            .related_pages(
                req,
                cx,
                |acc: &mut Acc, hits| acc.total = hits,
                |acc, _, _, found| acc.items.extend(found),
            )
            .await?;
        // At the deadline, nothing of what was found so far.
        if finished.timed_out {
            return Ok(QueryResult {
                partial: true,
                notice: Some(SLOW_NOTICE.to_string()),
                ..QueryResult::default()
            });
        }
        Ok(QueryResult {
            items: finished.acc.items,
            total: finished.acc.total,
            partial: false,
            notice: None,
        })
    }

    /// Related's work in one query slot, within the deadline: the pages
    /// related to `req.page` (their count handed to `on_hits`), then each
    /// one's best chunks as passages, handed to `on_page` with its path and
    /// page cosine, until the query is stopped.
    pub(super) async fn related_pages<A: Default + Send + 'static>(
        &self,
        req: RelatedRequest,
        cx: RequestCx,
        on_hits: fn(&mut A, usize),
        on_page: fn(&mut A, &str, f32, Vec<Match>),
    ) -> Result<Finished<A>, SearchError> {
        if !self.space.state().is_ready() {
            return Err(SearchError::Unavailable(RELATED_BUILDING.into()));
        }
        let slot = cx.query_slot().await?;
        let (space, view) = (self.space.clone(), self.view.clone());
        let (min, damping) = (self.thresholds.related_min, self.thresholds.related_damping);
        let limit = req.limit.unwrap_or(RELATED_LIMIT).min(limits::MAX_RESULTS);
        let path = format!("{}.md", req.page);
        let excluded: HashSet<String> =
            req.exclude.into_iter().map(|p| format!("{p}.md")).collect();
        let filter = PageFilter {
            scope: req.scope.unwrap_or_default(),
            ..PageFilter::default()
        };
        let fulltext = self.fulltext.clone();
        run_blocking(&cx, slot, "related pages", move |work: &JobCx<A>| {
            // Unavailable while the full-text index can't answer.
            let admitted = fulltext.admitted(&filter)?;
            // A page outside the scope (a Meta page for "pages") relates to
            // nothing in it.
            if admitted.as_ref().is_some_and(|set| !set.contains(&path)) {
                return Ok(());
            }
            let hits: Vec<(String, Vec<Spot>, f32)> = {
                let index = space
                    .index()
                    .ok_or_else(|| SearchError::Unavailable(RELATED_BUILDING.into()))?;
                index
                    .related(
                        &path,
                        &|other| {
                            !excluded.contains(other)
                                && admitted.as_ref().is_none_or(|set| set.contains(other))
                        },
                        min,
                        damping,
                        limit,
                    )
                    .ok_or_else(|| SearchError::Unavailable(NOT_INDEXED.into()))?
                    .iter()
                    .map(|hit| (hit.path.clone(), spots(&index, hit), hit.score))
                    .collect()
            };
            on_hits(&mut work.acc(), hits.len());
            for (path, spots, score) in &hits {
                if work.stopped() {
                    break;
                }
                let found = chunk_passages(view.as_ref(), path, spots, &Terms::default());
                on_page(&mut work.acc(), path, *score, found);
            }
            Ok(())
        })
        .await
    }
}

impl SearchBackend for SemanticBackend {
    /// Words and Phrase always (the full-text index serves them); Natural
    /// once the semantic index is ready. Related is never public.
    fn public_modes(&self) -> &[QueryMode] {
        if self.space.state().is_ready() {
            &MODES
        } else {
            &BUILDING_MODES
        }
    }

    fn default_mode(&self) -> QueryMode {
        MODES[0]
    }

    fn pages(&self) -> Option<u64> {
        self.fulltext.pages()
    }

    fn indexes(&self) -> Vec<IndexReport> {
        vec![self.fulltext.report(), self.space.report()]
    }

    /// The full-text index's only: embedding a change takes longer than a
    /// caller should wait before a query.
    fn caught_up<'a>(&'a self, deadline: std::time::Instant) -> BoxFut<'a, bool> {
        self.fulltext.caught_up(deadline)
    }

    /// The full-text index keeps answering from its old documents; the
    /// semantic index starts from no vectors, so Natural answers from Words
    /// and Related is unavailable until it is built again.
    fn rebuild(&self) -> Result<(), SearchError> {
        self.fulltext.rebuild()?;
        self.space.rebuild()
    }

    fn status(&self) -> StatusResponse {
        let full = self.fulltext.status();
        let semantic = self.space.state();
        let semantic_ready = semantic.is_ready();
        // The semantic build's, or its catch-up's while it answers from the
        // vectors; else the full-text index's.
        let progress = semantic.progress().or(full.progress);
        // Logged the first time a status sees the space above the limit,
        // whatever reason it shows.
        let oversize =
            size::oversize_warning_logged(self.space.id(), self.fulltext.pages(), self.max_pages);
        let reason = match semantic {
            IndexState::Failed { reason } => Some(reason),
            _ => full.reason,
        }
        .or(oversize);
        StatusResponse {
            backend: Some(ID.to_string()),
            model: Some(self.spec().id.to_string()),
            capabilities: Capabilities {
                modes: MODES.to_vec(),
                related: semantic_ready,
            },
            ready: semantic_ready && full.ready,
            progress,
            reason,
        }
    }

    fn query<'a>(
        &'a self,
        req: QueryRequest,
        cx: RequestCx,
    ) -> BoxFut<'a, Result<QueryResult, SearchError>> {
        Box::pin(async move {
            match req.mode.unwrap_or(MODES[0]) {
                QueryMode::Natural => self.natural(req, cx).await,
                QueryMode::Words | QueryMode::Phrase => self.fulltext.query(req, cx).await,
            }
        })
    }

    fn related<'a>(
        &'a self,
        req: RelatedRequest,
        cx: RequestCx,
    ) -> BoxFut<'a, Result<QueryResult, SearchError>> {
        Box::pin(self.run_related(req, cx))
    }
}

#[cfg(test)]
mod tests;
