//! A burst's digest: line counts, the sections it touched and the first
//! lines it added, read from its `-U0` diff and the page as it left it.

use serde::Serialize;

/// What a burst changed, for the feed line: line counts, the sections it
/// touched and the first lines it added.
#[derive(Serialize, Debug, Default, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Digest {
    pub added: u64,
    pub removed: u64,
    pub headings: Vec<String>,
    pub more_headings: u32,
    pub excerpt: Vec<String>,
}

const MAX_HEADINGS: usize = 4;
const EXCERPT_LINES: usize = 3;
const EXCERPT_CHARS: usize = 160;

/// A page's structure, line by line (1-based, index 0 unused): the nearest
/// heading at or above each line, and how many leading lines are YAML
/// frontmatter.
struct Outline {
    nearest: Vec<Option<usize>>,
    headings: Vec<String>,
    frontmatter: usize,
}

impl Outline {
    fn of(text: &str) -> Outline {
        let lines: Vec<&str> = text.lines().collect();
        let frontmatter = if lines.first().map(|l| l.trim_end()) == Some("---") {
            lines
                .iter()
                .skip(1)
                .position(|l| l.trim_end() == "---")
                .map_or(0, |i| i + 2)
        } else {
            0
        };
        let mut outline = Outline {
            nearest: vec![None],
            headings: Vec::new(),
            frontmatter,
        };
        let mut fence: Option<(char, usize)> = None;
        let mut current = None;
        for (i, line) in lines.iter().enumerate() {
            if i >= frontmatter {
                if let Some((ch, len)) = fence_marker(line) {
                    match fence {
                        None => fence = Some((ch, len)),
                        Some((open, open_len)) if open == ch && len >= open_len => {
                            let rest = line.trim().trim_start_matches(ch);
                            if rest.trim().is_empty() {
                                fence = None;
                            }
                        }
                        Some(_) => {}
                    }
                } else if fence.is_none() {
                    if let Some(text) = atx_heading(line) {
                        outline.headings.push(text);
                        current = Some(outline.headings.len() - 1);
                    }
                }
            }
            outline.nearest.push(current);
        }
        outline
    }

    /// The heading at or above `line`, if any.
    fn heading_at(&self, line: usize) -> Option<&str> {
        let line = line.min(self.nearest.len() - 1);
        self.nearest[line].map(|i| self.headings[i].as_str())
    }
}

/// Up to three spaces of indentation, as Markdown allows.
fn unindent(line: &str) -> Option<&str> {
    let rest = line.trim_start_matches(' ');
    (line.len() - rest.len() <= 3).then_some(rest)
}

/// A ``` or ~~~ fence line: its character and length.
fn fence_marker(line: &str) -> Option<(char, usize)> {
    let rest = unindent(line)?;
    let ch = rest.chars().next().filter(|c| *c == '`' || *c == '~')?;
    let len = rest.chars().take_while(|c| *c == ch).count();
    (len >= 3).then_some((ch, len))
}

/// The text of an ATX heading line (`#{1,6} text`), without a closing
/// `#` sequence.
fn atx_heading(line: &str) -> Option<String> {
    let rest = unindent(line)?;
    let level = rest.chars().take_while(|c| *c == '#').count();
    if !(1..=6).contains(&level) {
        return None;
    }
    let text = rest[level..].strip_prefix([' ', '\t'])?.trim();
    // A closing sequence counts only when spaced off, so "C#" keeps its `#`.
    let unclosed = text.trim_end_matches('#');
    let text = if unclosed.is_empty() || unclosed.ends_with([' ', '\t']) {
        unclosed.trim_end()
    } else {
        text
    };
    (!text.is_empty()).then(|| text.to_string())
}

/// `@@ -a,b +c,d @@` as `(b, c, d)`; a missing count is 1.
fn hunk_header(line: &str) -> Option<(u64, usize, u64)> {
    let mut parts = line.strip_prefix("@@ ")?.split(' ');
    let range = |part: Option<&str>, sign: char| -> Option<(usize, u64)> {
        let part = part?.strip_prefix(sign)?;
        match part.split_once(',') {
            Some((start, count)) => Some((start.parse().ok()?, count.parse().ok()?)),
            None => Some((part.parse().ok()?, 1)),
        }
    };
    let (_, removed) = range(parts.next(), '-')?;
    let (start, added) = range(parts.next(), '+')?;
    Some((removed, start, added))
}

fn excerpt_line(text: &str) -> String {
    let text = text.trim_end();
    if text.chars().count() > EXCERPT_CHARS {
        let cut: String = text.chars().take(EXCERPT_CHARS).collect();
        format!("{cut}…")
    } else {
        text.to_string()
    }
}

/// `diff`: unified diff with `-U0`; `after`: the page text at `to_rev`.
pub(super) fn digest(diff: &str, after: &str) -> Digest {
    let outline = Outline::of(after);
    let mut digest = Digest::default();
    let mut headings: Vec<String> = Vec::new();
    // Lines still expected in the current hunk, and the after-line number
    // of the next added one. Counting them keeps a removed "-- x" (printed
    // "--- x") from reading as a file header.
    let (mut minus, mut plus, mut line_no) = (0u64, 0u64, 0usize);
    for line in diff.lines() {
        if minus > 0 || plus > 0 {
            if minus > 0 && line.starts_with('-') {
                minus -= 1;
                digest.removed += 1;
                continue;
            }
            if let Some(text) = line.strip_prefix('+').filter(|_| plus > 0) {
                plus -= 1;
                digest.added += 1;
                if line_no > outline.frontmatter
                    && !text.trim().is_empty()
                    && digest.excerpt.len() < EXCERPT_LINES
                {
                    digest.excerpt.push(excerpt_line(text));
                }
                line_no += 1;
                continue;
            }
            if line.starts_with('\\') {
                continue;
            }
            (minus, plus) = (0, 0);
        }
        let Some((removed, start, added)) = hunk_header(line) else {
            continue;
        };
        (minus, plus, line_no) = (removed, added, start);
        if let Some(heading) = outline.heading_at(start) {
            if !headings.iter().any(|h| h == heading) {
                headings.push(heading.to_string());
            }
        }
    }
    // Hunks come in document order, so first-seen order is document order.
    digest.more_headings = headings.len().saturating_sub(MAX_HEADINGS) as u32;
    headings.truncate(MAX_HEADINGS);
    digest.headings = headings;
    digest
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hunks(header: &str, body: &str) -> String {
        format!("diff --git a/a.md b/a.md\n--- a/a.md\n+++ b/a.md\n{header}\n{body}")
    }

    #[test]
    fn counts_added_and_removed_lines() {
        let diff = hunks("@@ -2 +2,2 @@", "-old\n+new\n+more\n");
        let d = digest(&diff, "first\nnew\nmore\n");
        assert_eq!((d.added, d.removed), (2, 1));
    }

    #[test]
    fn lines_that_look_like_file_headers_still_count() {
        // Removing "-- x" and adding "++ y" print as "--- x" and "+++ y".
        let diff = hunks("@@ -1 +1 @@", "--- x\n+++ y\n");
        let d = digest(&diff, "++ y\n");
        assert_eq!((d.added, d.removed), (1, 1));
        assert_eq!(d.excerpt, vec!["++ y"]);
    }

    #[test]
    fn headings_are_the_nearest_above_each_hunk() {
        let after = "# Title\n## Decisions\nx\ny\n## Next\nz\n";
        let diff = format!(
            "{}{}",
            hunks("@@ -3,0 +4 @@", "+y\n"),
            "@@ -4,0 +6 @@\n+z\n"
        );
        assert_eq!(digest(&diff, after).headings, vec!["Decisions", "Next"]);
    }

    #[test]
    fn a_hunk_before_any_heading_has_none() {
        let diff = hunks("@@ -0,0 +1 @@", "+intro\n");
        assert!(digest(&diff, "intro\n# H\n").headings.is_empty());
    }

    #[test]
    fn a_removal_takes_the_heading_above_where_it_was() {
        let diff = hunks("@@ -3 +2,0 @@", "-gone\n");
        let d = digest(&diff, "## A\nkept\n## B\n");
        assert_eq!(d.headings, vec!["A"]);
    }

    #[test]
    fn headings_ignore_code_fences_and_frontmatter() {
        let after = "---\n# not a heading\n---\n## Real ##\n```\n# not a heading\n```\ntext\n";
        let diff = format!(
            "{}{}{}",
            hunks("@@ -1,0 +2 @@", "+# not a heading\n"),
            "@@ -4,0 +6 @@\n+# not a heading\n",
            "@@ -5,0 +8 @@\n+text\n"
        );
        assert_eq!(digest(&diff, after).headings, vec!["Real"]);
    }

    #[test]
    fn headings_cap_at_four_with_a_count_of_the_rest() {
        let mut after = String::new();
        let mut diff = hunks("@@ -0,0 +0,0 @@", "");
        for i in 1..=6 {
            after.push_str(&format!("## S{i}\nline {i}\n"));
            let n = i * 2;
            diff.push_str(&format!("@@ -{},0 +{n} @@\n+line {i}\n", n - 1));
        }
        let d = digest(&diff, &after);
        assert_eq!(d.headings, vec!["S1", "S2", "S3", "S4"]);
        assert_eq!(d.more_headings, 2);
    }

    #[test]
    fn excerpt_is_the_first_three_added_lines_cut_to_160() {
        let long = "x".repeat(300);
        let after = format!("a\n{long}\nb\nc\nd\n");
        let body: String = after.lines().map(|l| format!("+{l}\n")).collect();
        let d = digest(&hunks("@@ -0,0 +1,5 @@", &body), &after);
        assert_eq!(d.excerpt.len(), 3);
        assert_eq!(d.excerpt[0], "a");
        assert_eq!(d.excerpt[1], format!("{}…", "x".repeat(160)));
        assert_eq!(d.excerpt[2], "b");
    }

    #[test]
    fn excerpt_skips_frontmatter_and_blank_lines() {
        let after = "---\ntags: x\n---\n\nhello\n";
        let body: String = after.lines().map(|l| format!("+{l}\n")).collect();
        let d = digest(&hunks("@@ -0,0 +1,5 @@", &body), after);
        assert_eq!(d.excerpt, vec!["hello"]);
        assert_eq!(d.added, 5);
    }

    #[test]
    fn removal_only_has_no_excerpt() {
        let d = digest(&hunks("@@ -1,3 +0,0 @@", "-a\n-b\n-c\n"), "");
        assert!(d.excerpt.is_empty());
        assert_eq!(d.removed, 3);
    }
}
