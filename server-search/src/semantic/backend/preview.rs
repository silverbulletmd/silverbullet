use std::collections::{HashMap, HashSet};
use std::ops::Range;

use tantivy::tokenizer::{TokenStream, Tokenizer};

use crate::fulltext::{self, SbTokenizer, EXCERPT_CHARS};

#[derive(Default)]
pub(super) struct Window {
    pub score: usize,
    pub start: usize,
    pub anchor: usize,
    pub highlights: Vec<Range<usize>>,
}

#[derive(Default)]
pub(super) struct Terms(HashMap<String, usize>);

impl Terms {
    pub(super) fn new(query: &str) -> Self {
        let mut terms = HashMap::new();
        SbTokenizer::default()
            .token_stream(query)
            .process(&mut |token| {
                let len = token.text.chars().count();
                if len >= 3 || token.text.chars().any(fulltext::is_cjk_letter) {
                    terms.insert(token.text.to_lowercase(), len.clamp(3, 8));
                }
            });
        Self(terms)
    }

    pub(super) fn window(&self, text: &str) -> Window {
        if self.0.is_empty() {
            return Window::default();
        }
        let mut hits = Vec::new();
        SbTokenizer::default()
            .token_stream(text)
            .process(&mut |token| {
                if let Some((word, &weight)) = self.0.get_key_value(&token.text.to_lowercase()) {
                    hits.push((token.offset_from..token.offset_to, word, weight));
                }
            });
        if hits.is_empty() {
            return Window::default();
        }
        let offsets: Vec<_> = text
            .char_indices()
            .map(|(i, _)| i)
            .chain([text.len()])
            .collect();
        let last = offsets.len().saturating_sub(EXCERPT_CHARS + 1);
        let mut seen = HashSet::new();
        let mut best = (0, 0, 0, 0);
        let mut first = 0;
        // The windows overlap so a phrase crossing a boundary stays visible.
        for start in (0..last).step_by(EXCERPT_CHARS / 4).chain([last]) {
            let from = offsets[start];
            let to = offsets
                .get(start + EXCERPT_CHARS)
                .copied()
                .unwrap_or(text.len());
            while first < hits.len() && hits[first].0.start < from {
                first += 1;
            }
            seen.clear();
            let mut score = 0;
            let mut end = first;
            for (r, word, weight) in &hits[first..] {
                if r.end > to {
                    break;
                }
                end += 1;
                if seen.insert(word) {
                    score += weight;
                }
            }
            if score > best.0 {
                best = (score, from, first, end);
            }
        }
        let (score, from, i, j) = best;
        if i == j {
            return Window::default();
        }
        // Leave room for the answer after the matched words. Keep the
        // whole cluster in view, even when the words are far apart.
        let first = hits[i].0.start;
        let lead = offsets
            .partition_point(|&b| b < first)
            .saturating_sub(EXCERPT_CHARS / 4);
        let start = offsets[lead.min(last)].max(from);
        let from = if start == 0 || text[..start].ends_with(char::is_whitespace) {
            start
        } else {
            text[start..first]
                .find(char::is_whitespace)
                .map_or(start, |n| first - text[start + n..first].trim_start().len())
        };
        let highlights = hits[i..j]
            .iter()
            .map(|(r, ..)| r.start - from..r.end - from)
            .collect();
        Window {
            score,
            start: from,
            anchor: first,
            highlights,
        }
    }
}
