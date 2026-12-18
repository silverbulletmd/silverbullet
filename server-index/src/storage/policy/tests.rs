use super::*;

fn file() -> serde_json::Value {
    serde_json::from_str(include_str!("../../../field_policy.json")).unwrap()
}
fn strs(v: &serde_json::Value) -> Vec<&str> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|x| x.as_str().unwrap())
        .collect()
}

#[test]
fn payload_only_follows_the_file() {
    let f = file();
    let p = &f["payloadOnly"];
    for k in strs(&p["always"]).into_iter().chain(strs(&p["engineOnly"])) {
        assert!(is_payload_only("anything", k), "{k}");
    }
    for rt in strs(&p["proseRootTags"]) {
        for k in strs(&p["proseFields"]) {
            assert!(is_payload_only(rt, k), "{rt}.{k}");
            assert!(!is_payload_only("page", k), "page.{k}");
        }
    }
    for k in strs(&p["relationFields"]) {
        assert!(is_payload_only("relation", k), "{k}");
        assert!(!is_payload_only("task", k), "{k}");
    }
    assert!(!is_payload_only("task", "due"));
}

#[test]
fn builtin_exempt_follows_the_file() {
    let f = file();
    let p = &f["builtinExempt"];
    for k in strs(&p["keys"]) {
        assert!(is_builtin_exempt("anything", k), "{k}");
    }
    for rt in strs(&p["nameRootTags"]) {
        assert!(is_builtin_exempt(rt, "name"), "{rt}");
    }
    assert!(!is_builtin_exempt("task", "name"));
    assert!(!is_builtin_exempt("task", "due"));
}

#[test]
fn monotonic_forward_only_follows_the_file() {
    for k in strs(&file()["monotonicForwardOnly"]) {
        assert!(is_monotonic_forward_only(k), "{k}");
    }
    assert!(!is_monotonic_forward_only("due"));
}
