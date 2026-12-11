use crate::diff3::{classify_chunk, walk_diff3, ChunkTake};

pub(crate) const REFINE_CHUNK_LIMIT: usize = 8192;

pub(crate) fn refine_chunk(base: &str, a: &str, b: &str) -> Option<String> {
    if base.len() > REFINE_CHUNK_LIMIT
        || a.len() > REFINE_CHUNK_LIMIT
        || b.len() > REFINE_CHUNK_LIMIT
    {
        return None;
    }

    let base_tokens = tokenize(base);
    let a_tokens = tokenize(a);
    let b_tokens = tokenize(b);

    let mut result = String::new();
    let ok = walk_diff3(
        &base_tokens,
        &a_tokens,
        &b_tokens,
        |base_chunk, a_chunk, b_chunk, synced| {
            match classify_chunk(base_chunk, a_chunk, b_chunk) {
                Some(ChunkTake::A) => {
                    for token in a_chunk {
                        result.push_str(token);
                    }
                }
                Some(ChunkTake::B) => {
                    for token in b_chunk {
                        result.push_str(token);
                    }
                }
                None => return false,
            }
            if let Some(token) = synced {
                result.push_str(token);
            }
            true
        },
    );

    ok.then_some(result)
}

fn tokenize(text: &str) -> Vec<&str> {
    // Spaces lead the word they precede and each line break stands alone, so
    // an edit at the end of a line touches only its last word, never the one
    // before it, and stays clear of a neighbouring edit earlier on the line.
    let bytes = text.as_bytes();
    let is_space = |c: char| c.is_whitespace() && c != '\n' && c != '\r';
    let mut tokens = Vec::new();
    let mut start = 0;

    while start < text.len() {
        let rest = &text[start..];
        let len = if rest.starts_with("\r\n") {
            2
        } else if bytes[start] == b'\n' {
            1
        } else {
            let spaces: usize = rest
                .chars()
                .take_while(|&c| is_space(c))
                .map(char::len_utf8)
                .sum();
            let word: usize = rest[spaces..]
                .chars()
                .take_while(|c| !c.is_whitespace())
                .map(char::len_utf8)
                .sum();
            if spaces + word == 0 {
                // A lone '\r' not followed by '\n'.
                rest.chars().next().map_or(1, char::len_utf8)
            } else {
                spaces + word
            }
        };
        tokens.push(&text[start..start + len]);
        start += len;
    }

    tokens
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_lossless(text: &str) {
        let tokens = tokenize(text);
        assert_eq!(tokens.concat(), text, "tokens must reconstruct {text:?}");
    }

    #[test]
    fn tokenizer_is_lossless() {
        for text in [
            "a b  c",
            "  leading",
            "trailing  ",
            "a\r\nb",
            "héllo wörld",
            "",
            "nospaceshere",
            "a \n\n b\r",
            "x\r\r\ny",
        ] {
            assert_lossless(text);
        }
    }

    #[test]
    fn tokenizer_boundaries() {
        assert_eq!(tokenize("a b  c"), vec!["a", " b", "  c"]);
        assert_eq!(tokenize("  leading"), vec!["  leading"]);
        assert_eq!(tokenize("trailing  "), vec!["trailing", "  "]);
        assert_eq!(tokenize("a\r\nb"), vec!["a", "\r\n", "b"]);
        assert_eq!(tokenize("Line two.\n"), vec!["Line", " two.", "\n"]);
        assert_eq!(tokenize("a \n\n b"), vec!["a", " ", "\n", "\n", " b"]);
        assert_eq!(tokenize("a\rb"), vec!["a", "\r", "b"]);
        assert_eq!(tokenize(""), Vec::<&str>::new());
        assert_eq!(tokenize("nospaceshere"), vec!["nospaceshere"]);
    }
}
