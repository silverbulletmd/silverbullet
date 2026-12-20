//! Query execution: runs a `QueryPlan` against the index.
//!
//! - `value`: reading one doc's field values, and comparing and hashing them.
//! - `predicate`: evaluating a `Predicate` to confirmed and overflow docs.
//! - `order`: ordering and slicing matched docs.
//! - `group`: grouping, aggregates and `having`.
//! - `join`: multi-source joins.

mod group;
mod join;
mod order;
mod predicate;
mod value;

use crate::plan::{Output, ProjectField, QueryPlan, QueryResponse, SingleQuery};
use crate::roaring::Roaring;
use crate::storage::{DocLocator, IndexEngine};
use predicate::EvalResult;
use serde_json::{Map, Value};
use value::{slice_vec, DistinctRows};

/// Why a query stops early: the host re-runs it over these docs in Lua, or
/// raises the error the Lua evaluator would raise on this doc.
enum Bail {
    Overflow(Roaring),
    Error(DocLocator, String),
}

type Exec<T> = Result<T, Bail>;

impl IndexEngine {
    pub fn execute_query(&self, plan: &QueryPlan) -> QueryResponse {
        let res = match plan {
            QueryPlan::Single(sq) => self.execute_single(sq),
            QueryPlan::Join(jq) => self.execute_join(jq),
        };
        res.unwrap_or_else(|bail| match bail {
            Bail::Overflow(docs) => QueryResponse::OverflowBailout {
                docs: self.locators_from_bitmap(&docs),
            },
            Bail::Error(offending, reason) => QueryResponse::ErrorBailout { offending, reason },
        })
    }

    fn locators_from_bitmap(&self, bm: &Roaring) -> Vec<DocLocator> {
        let mut out = Vec::with_capacity(bm.len() as usize);
        bm.for_each(|id| {
            out.push(self.doc_locator(id));
            true
        });
        out
    }

    fn locators_from_ids(&self, ids: &[u32]) -> Vec<DocLocator> {
        ids.iter().map(|&id| self.doc_locator(id)).collect()
    }

    fn execute_single(&self, query: &SingleQuery) -> Exec<QueryResponse> {
        let universe = self.live_docs.clone();
        let eval = self.eval_pred(&query.pred, &universe, query.strict_errors)?;
        let overflow = eval.all_overflow();

        match &query.output {
            Output::Locators => {}
            Output::Count => {
                return Ok(QueryResponse::Count {
                    count: eval.confirmed.len(),
                    overflow_candidates: self.locators_from_bitmap(&overflow),
                });
            }
            Output::Project(fields) | Output::ProjectPage(fields) => {
                return self.execute_projected(query, &eval, fields)
            }
            Output::Group {
                by,
                aggregates,
                having,
                project,
            } => {
                return self.execute_grouped(
                    query,
                    &eval,
                    by,
                    aggregates,
                    having,
                    project.as_deref(),
                );
            }
        }

        let total_matched = eval.confirmed.len();
        if !query.order_by.is_empty() {
            if query.strict_errors {
                for spec in &query.order_by {
                    self.check_dotted_parents(&spec.field, &eval.confirmed)?;
                }
            }
            if !overflow.is_empty() {
                return Err(Bail::Overflow(eval.confirmed.or(&overflow)));
            }
            let ids =
                self.order_and_limit(&eval.confirmed, &query.order_by, query.limit, query.offset)?;
            Ok(QueryResponse::Locators {
                total_matched,
                docs: self.locators_from_ids(&ids),
                overflow_candidates: Vec::new(),
            })
        } else {
            if !overflow.is_empty()
                && query.offset > 0
                && (total_matched as usize) < query.offset.saturating_add(query.limit.unwrap_or(1))
            {
                return Err(Bail::Overflow(eval.confirmed.or(&overflow)));
            }
            let ids = take_bitmap_slice(&eval.confirmed, query.offset, query.limit);
            Ok(QueryResponse::Locators {
                total_matched,
                docs: self.locators_from_ids(&ids),
                overflow_candidates: self.locators_from_bitmap(&overflow),
            })
        }
    }

    fn execute_projected(
        &self,
        query: &SingleQuery,
        eval: &EvalResult,
        project_fields: &[ProjectField],
    ) -> Exec<QueryResponse> {
        if query.strict_errors {
            for spec in &query.order_by {
                self.check_dotted_parents(&spec.field, &eval.confirmed)?;
            }
            for pf in project_fields {
                self.check_dotted_parents(&pf.field, &eval.confirmed)?;
            }
        }
        let overflow = eval.all_overflow();
        for pf in project_fields {
            let fref = self.resolve_field(&pf.field);
            let has_ov = (pf.field.starts_with("page.")
                && eval
                    .confirmed
                    .intersects(&self.fields[self.f_page as usize].overflow_docs))
                || self
                    .field_index_for_ref(fref)
                    .is_some_and(|fi| eval.confirmed.intersects(&fi.overflow_docs));
            if has_ov {
                return Err(Bail::Overflow(eval.confirmed.or(&overflow)));
            }
        }

        if !overflow.is_empty()
            && (!query.order_by.is_empty()
                || query.distinct
                || query.offset > 0
                || query
                    .limit
                    .is_some_and(|l| (eval.confirmed.len() as usize) < l))
        {
            return Err(Bail::Overflow(eval.confirmed.or(&overflow)));
        }

        let project = |doc_id| {
            let mut obj = Map::with_capacity(project_fields.len());
            for pf in project_fields {
                obj.insert(pf.alias.clone(), self.get_doc_field_json(doc_id, &pf.field));
            }
            Value::Object(obj)
        };
        let omit_total = matches!(query.output, Output::ProjectPage(_));
        let (total, rows) = if query.distinct {
            let need = if omit_total {
                query.limit.map(|limit| query.offset.saturating_add(limit))
            } else {
                None
            };
            let mut distinct = DistinctRows::default();
            let mut ids = Vec::new();
            if let ([pf], []) = (project_fields, query.order_by.as_slice()) {
                if need.is_none_or(|n| n > 1) {
                    self.visit_scalar_groups(&eval.confirmed, &pf.field, &mut |first, _| {
                        ids.push(first);
                    });
                }
            }
            if !ids.is_empty() {
                ids.sort_unstable();
                for id in ids {
                    distinct.push(project(id));
                }
            } else {
                self.visit_ordered(&eval.confirmed, &query.order_by, need, &mut |id| {
                    distinct.push(project(id));
                    need.is_none_or(|n| distinct.rows.len() < n)
                })?;
            }
            let total = distinct.rows.len() as u32;
            (total, slice_vec(distinct.rows, query.offset, query.limit))
        } else {
            let ids =
                self.order_and_limit(&eval.confirmed, &query.order_by, query.limit, query.offset)?;
            (eval.confirmed.len(), ids.into_iter().map(project).collect())
        };

        Ok(QueryResponse::Projected {
            total_matched: (!omit_total).then_some(total),
            rows,
            overflow_candidates: self.locators_from_bitmap(&overflow),
        })
    }
}

fn take_bitmap_slice(bm: &Roaring, offset: usize, limit: Option<usize>) -> Vec<u32> {
    if bm.is_empty() || offset >= bm.len() as usize {
        return Vec::new();
    }
    let cap = limit
        .map(|l| l.min((bm.len() as usize).saturating_sub(offset)))
        .unwrap_or_else(|| (bm.len() as usize).saturating_sub(offset));
    if cap == 0 {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(cap);
    let mut skipped = 0usize;
    bm.for_each(|id| {
        if skipped < offset {
            skipped += 1;
            return true;
        }
        out.push(id);
        out.len() < cap
    });
    out
}
