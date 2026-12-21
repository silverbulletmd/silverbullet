//! The `git log -z` record format the history readers share: commit headers
//! wrapped in `%x1e`, then that commit's `--numstat`/`--raw` records and
//! paths as their own NUL-separated chunks.

/// Commit header fields, `%x1f`-separated: hash, commit time, author,
/// co-authors, subject.
pub(crate) const FORMAT: &str =
    "%H%x1f%ct%x1f%an%x1f%(trailers:key=Co-authored-by,valueonly,separator=%x1d)%x1f%s%x1e";

pub(crate) fn is_hex40(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The names in a `%(trailers:key=Co-authored-by,valueonly,separator=%x1d)`
/// field: each value is `Name <email>`, and only the name is shown.
pub(crate) fn co_author_names(field: &str) -> impl Iterator<Item = String> + '_ {
    field
        .split('\u{1d}')
        .map(|value| value.split(" <").next().unwrap_or_default().trim())
        .filter(|name| !name.is_empty())
        .map(str::to_string)
}

/// One commit's header, as [`FORMAT`] prints it.
pub(crate) struct Header {
    pub rev: String,
    /// Unix seconds.
    pub timestamp: i64,
    pub author: String,
    pub co_authors: Vec<String>,
    pub message: String,
}

pub(crate) fn parse_header(record: &str) -> Option<Header> {
    let mut fields = record.trim_matches(['\n', '\r']).split('\u{1f}');
    let rev = fields.next()?.trim().to_string();
    if !is_hex40(&rev) {
        return None;
    }
    let timestamp = fields.next()?.trim().parse::<i64>().ok()?;
    let author = fields.next()?.to_string();
    let co_authors = co_author_names(fields.next().unwrap_or_default()).collect();
    let message = fields.next().unwrap_or_default().to_string();
    Some(Header {
        rev,
        timestamp,
        author,
        co_authors,
        message,
    })
}

/// A `-z`-delimited chunk is a commit header iff it's wrapped in the format's
/// leading/trailing `%x1e`; every other chunk is numstat/path data.
pub(crate) fn header_of(chunk: &str) -> Option<&str> {
    chunk
        .strip_prefix('\u{1e}')
        .and_then(|h| h.strip_suffix('\u{1e}'))
}

/// Consumes one path chunk, guarded by a peek so a malformed stream that
/// puts the next commit's header where a path should be can't be swallowed
/// into this commit.
pub(crate) fn next_path<'a>(
    chunks: &mut std::iter::Peekable<impl Iterator<Item = &'a str>>,
) -> &'a str {
    if chunks.peek().is_some_and(|c| header_of(c).is_some()) {
        return "";
    }
    chunks.next().unwrap_or("")
}

/// A `--raw` record, `:<mode> <mode> <old blob> <new blob> <status>`; a
/// missing side's blob is all zeros.
pub(crate) struct RawRecord<'a> {
    pub old_blob: &'a str,
    pub new_blob: &'a str,
    pub status: &'a str,
}

/// A `--raw` record, which numstat lines never match because they start
/// with a digit or `-` rather than a colon.
pub(crate) fn raw_record(line: &str) -> Option<RawRecord<'_>> {
    let mut fields = line.strip_prefix(':')?.split_whitespace().skip(2);
    Some(RawRecord {
        old_blob: fields.next()?,
        new_blob: fields.next()?,
        status: fields.next()?,
    })
}
