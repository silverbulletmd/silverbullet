//! What the HTTP layer tells the gate about a request, and the context a
//! backend gets back: its deadline, cancellation, and the right to wait for a
//! query slot.

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::OwnedSemaphorePermit;
use tokio_util::sync::CancellationToken;

use crate::gate::pool::Pool;
use crate::gate::supersede::Registration;
use crate::SearchError;

pub struct Admission<'a> {
    /// Space identity: its folder path.
    pub space: &'a str,
    /// The signed-in user, if any.
    pub user: Option<&'a str>,
    /// Whether the caller has write access. With `user`, it keeps a signed-out
    /// writer and an anonymous visitor on the same tab id apart.
    pub writer: bool,
    /// The tab's client id; empty when the client sent none.
    pub tab: &'a str,
    /// Only an interactive query with a tab id supersedes that tab's previous one.
    pub supersede: bool,
    pub deadline: Duration,
}

/// Per-request context: when to give up, and whether a newer request from the
/// same tab has superseded this one.
pub struct RequestCx {
    pub deadline: tokio::time::Instant,
    pub cancel: CancellationToken,
    /// The server-wide query slots; `None` for an unlimited context.
    queries: Option<Arc<Pool>>,
    _registration: Option<Registration>,
    #[cfg(feature = "semantic")]
    pub(crate) embedding:
        Option<Arc<std::sync::OnceLock<crate::semantic::inference::QueryEmbedding>>>,
}

impl RequestCx {
    pub(crate) fn admitted(
        deadline: Duration,
        cancel: CancellationToken,
        queries: Arc<Pool>,
        registration: Option<Registration>,
    ) -> Self {
        Self {
            deadline: tokio::time::Instant::now() + deadline,
            cancel,
            queries: Some(queries),
            _registration: registration,
            #[cfg(feature = "semantic")]
            embedding: None,
        }
    }

    /// For tests and internal callers: no limits beyond `deadline`, never canceled by others.
    pub fn unlimited(deadline: Duration) -> Self {
        Self {
            deadline: tokio::time::Instant::now() + deadline,
            cancel: CancellationToken::new(),
            queries: None,
            _registration: None,
            #[cfg(feature = "semantic")]
            embedding: None,
        }
    }

    /// The original context keeps the registration alive across both indexes.
    pub fn subquery(&mut self) -> Self {
        Self {
            deadline: self.deadline,
            cancel: self.cancel.clone(),
            queries: self.queries.clone(),
            _registration: None,
            #[cfg(feature = "semantic")]
            embedding: Some(self.embedding.get_or_insert_with(Default::default).clone()),
        }
    }

    /// Waits up to `limits::QUERY_QUEUE_WAIT` for one of the server's index
    /// query slots.
    pub async fn query_slot(&self) -> Result<QuerySlot, SearchError> {
        let permit = match &self.queries {
            Some(pool) => Some(pool.acquire(&self.cancel).await?),
            None => None,
        };
        Ok(QuerySlot { _permit: permit })
    }
}

/// Held while an index backend runs a query; dropping it frees the slot.
pub struct QuerySlot {
    _permit: Option<OwnedSemaphorePermit>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn unlimited_requests_get_a_slot_at_once_and_are_never_canceled() {
        let cx = RequestCx::unlimited(Duration::from_secs(3));
        let mut queries: Vec<QuerySlot> = Vec::new();
        for _ in 0..=crate::limits::MAX_QUERIES {
            queries.push(cx.query_slot().await.unwrap());
        }
        assert!(!cx.cancel.is_cancelled());
        assert!(cx.deadline > tokio::time::Instant::now());
    }
}
