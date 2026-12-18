//! Turns `field_policy.json` into static `&[&str]` lists so the engine carries no JSON parsing for it.
use serde_json::Value;
use std::{env, fs, path::Path};

fn list(name: &str, v: &Value) -> String {
    let items: Vec<String> = v
        .as_array()
        .unwrap_or_else(|| panic!("{name} must be a list"))
        .iter()
        .map(|x| format!("{:?}", x.as_str().expect("string")))
        .collect();
    format!("pub static {name}: &[&str] = &[{}];\n", items.join(", "))
}

fn main() {
    println!("cargo:rerun-if-changed=field_policy.json");
    let src = fs::read_to_string("field_policy.json").expect("read field_policy.json");
    let v: Value = serde_json::from_str(&src).expect("parse field_policy.json");
    let (b, p) = (&v["builtinExempt"], &v["payloadOnly"]);
    let out = [
        list("BUILTIN_EXEMPT_KEYS", &b["keys"]),
        list("BUILTIN_EXEMPT_NAME_ROOT_TAGS", &b["nameRootTags"]),
        list("PAYLOAD_ALWAYS", &p["always"]),
        list("PAYLOAD_ENGINE_ONLY", &p["engineOnly"]),
        list("PAYLOAD_PROSE_ROOT_TAGS", &p["proseRootTags"]),
        list("PAYLOAD_PROSE_FIELDS", &p["proseFields"]),
        list("PAYLOAD_RELATION_FIELDS", &p["relationFields"]),
        list("MONOTONIC_FORWARD_ONLY", &v["monotonicForwardOnly"]),
    ]
    .concat();
    let dest = Path::new(&env::var("OUT_DIR").unwrap()).join("field_policy.rs");
    fs::write(dest, out).unwrap();
}
