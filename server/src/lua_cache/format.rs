//! The text the cache serves, byte for byte as the client writes it: entry
//! ids (`entryId`), the bundle module (`bundleSource`) and a lazy entry's
//! chunk module (`chunkModuleSource`), all in
//! `client/space_lua/compiler/chunk_entry.ts`. The tests here assert the same
//! fixtures as its tests.

use sha2::{Digest, Sha256};

/// `<page>#<lowercase hex sha256 of the code's UTF-8>`, as `entryId` in TS.
pub fn entry_id(page: &str, code: &str) -> String {
    format!("{page}#{}", sha256_hex(code.as_bytes()))
}

pub(super) fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// The first 32 hex characters of sha256(id), used for the stored JSON entry.
pub fn file_stem(id: &str) -> String {
    sha256_hex(id.as_bytes())[..32].to_string()
}

/// A lazy chunk URL by module content hash.
/// `.lua-bundle/{codegen}/chunk/{stem}.js`.
pub(super) fn chunk_url(codegen: &str, stem: &str) -> String {
    format!(".lua-bundle/{codegen}/chunk/{stem}.js")
}

/// The bundle body, as `bundleSource` in TS: `entries` (id, source) and,
/// when there are any, the `lazy` table (id, defines, url), each sorted by id.
pub(super) fn bundle_source(
    codegen: &str,
    mut entries: Vec<(&str, &str)>,
    mut lazy: Vec<(&str, &str, String)>,
) -> String {
    // By UTF-8 bytes, which is by code point as in TS
    entries.sort_by(|a, b| a.0.cmp(b.0));
    lazy.sort_by(|a, b| a.0.cmp(b.0));
    let mut body = format!(
        "export const codegen = {};\nexport const chunks = {{\n",
        json_string(codegen)
    );
    for (id, source) in entries {
        body.push_str(&json_string(id));
        body.push_str(": ");
        body.push_str(source);
        body.push_str(",\n");
    }
    body.push_str("};\n");
    if !lazy.is_empty() {
        body.push_str("export const lazy = {\n");
        for (id, defines, url) in &lazy {
            body.push_str(&format!(
                "{}: {{defines: {}, url: {}}},\n",
                json_string(id),
                json_string(defines),
                json_string(url)
            ));
        }
        body.push_str("};\n");
    }
    body
}

/// A lazy entry's chunk file, as `chunkModuleSource` in TS.
pub(super) fn chunk_module(codegen: &str, id: &str, source: &str) -> String {
    format!(
        "export const codegen = {};\nexport const id = {};\nexport const entry = {source};\n",
        json_string(codegen),
        json_string(id)
    )
}

fn json_string(s: &str) -> String {
    serde_json::to_string(s).expect("a string serializes")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entry_id_matches_ts_fixture() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../testdata/lua_entry_ids.json"
        );
        let cases: Vec<serde_json::Value> =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            assert_eq!(
                entry_id(
                    case["page"].as_str().unwrap(),
                    case["code"].as_str().unwrap()
                ),
                case["id"].as_str().unwrap()
            );
        }
    }

    // The same fixtures as `client/space_lua/compiler/chunk_entry.test.ts`
    // ("bundleSource appends the lazy table, sorted by id"): byte for byte.
    #[test]
    fn bundle_source_matches_ts_lazy_fixture() {
        let body = bundle_source(
            "abc123",
            vec![("Library/A#00", "function (rt, ref) { return 1; }")],
            vec![
                (
                    "Library/C x#22",
                    r#"{"names":[],"namespaces":[]}"#,
                    ".client/lua-chunk-c.js".to_string(),
                ),
                (
                    "Library/B#11",
                    r#"{"names":[{"kind":"function","path":["w","f"]}],"namespaces":[["w"]]}"#,
                    ".lua-bundle/abc123/chunk/Library%2FB%2311.js".to_string(),
                ),
            ],
        );
        assert_eq!(
            body,
            r#"export const codegen = "abc123";
export const chunks = {
"Library/A#00": function (rt, ref) { return 1; },
};
export const lazy = {
"Library/B#11": {defines: "{\"names\":[{\"kind\":\"function\",\"path\":[\"w\",\"f\"]}],\"namespaces\":[[\"w\"]]}", url: ".lua-bundle/abc123/chunk/Library%2FB%2311.js"},
"Library/C x#22": {defines: "{\"names\":[],\"namespaces\":[]}", url: ".client/lua-chunk-c.js"},
};
"#
        );
        // Without lazy entries there is no lazy export
        let eager = bundle_source("abc123", vec![("Library/A#00", "S")], vec![]);
        assert_eq!(
            eager,
            "export const codegen = \"abc123\";\nexport const chunks = {\n\"Library/A#00\": S,\n};\n"
        );
    }

    // "chunkModuleSource wraps one entry as a module" in chunk_entry.test.ts
    #[test]
    fn chunk_module_matches_ts_fixture() {
        assert_eq!(
            chunk_module("abc123", "Library/B#11", "function (rt, ref) { return 2; }"),
            r#"export const codegen = "abc123";
export const id = "Library/B#11";
export const entry = function (rt, ref) { return 2; };
"#
        );
    }

    // "non-ASCII ids sort by code point and escape as JSON.stringify does" in
    // chunk_entry.test.ts: U+FB00 sorts before U+1F600 by code point (and
    // UTF-8 bytes), after it in UTF-16 units. The URLs are opaque here.
    #[test]
    fn bundle_source_and_chunk_match_ts_non_ascii_fixture() {
        let defines = r#"{"names":[{"kind":"function","path":["wïdgets","日本😀"]}],"namespaces":[["wïdgets"]]}"#;
        let body = bundle_source(
            "abc123",
            vec![("Library/Ö#01", "function (rt, ref) { return \"ü\"; }")],
            vec![
                (
                    "Library/É😀#33",
                    defines,
                    ".lua-bundle/abc123/chunk/Library%2F%C3%89%F0%9F%98%80%2333.js".to_string(),
                ),
                (
                    "Library/Éﬀ#44",
                    r#"{"names":[],"namespaces":[]}"#,
                    ".lua-bundle/abc123/chunk/Library%2F%C3%89%EF%AC%80%2344.js".to_string(),
                ),
            ],
        );
        assert_eq!(
            body,
            r#"export const codegen = "abc123";
export const chunks = {
"Library/Ö#01": function (rt, ref) { return "ü"; },
};
export const lazy = {
"Library/Éﬀ#44": {defines: "{\"names\":[],\"namespaces\":[]}", url: ".lua-bundle/abc123/chunk/Library%2F%C3%89%EF%AC%80%2344.js"},
"Library/É😀#33": {defines: "{\"names\":[{\"kind\":\"function\",\"path\":[\"wïdgets\",\"日本😀\"]}],\"namespaces\":[[\"wïdgets\"]]}", url: ".lua-bundle/abc123/chunk/Library%2F%C3%89%F0%9F%98%80%2333.js"},
};
"#
        );
        assert_eq!(
            chunk_module(
                "abc123",
                "Library/É😀#33",
                "function (rt, ref) { return \"😀\"; }"
            ),
            r#"export const codegen = "abc123";
export const id = "Library/É😀#33";
export const entry = function (rt, ref) { return "😀"; };
"#
        );
    }

    #[test]
    fn chunk_url_names_the_file_by_its_stem() {
        let id = "Library/My Page#ab";
        let stem = file_stem(id);
        let url = chunk_url("cg1", &stem);
        assert_eq!(url, format!(".lua-bundle/cg1/chunk/{stem}.js"));
        assert_eq!(stem.len(), 32);
        assert!(stem.bytes().all(|b| b.is_ascii_hexdigit()));
    }
}
