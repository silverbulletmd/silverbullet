/// Field policy lists generated from `field_policy.json` (shared with the TS query planner).
mod lists {
    include!(concat!(env!("OUT_DIR"), "/field_policy.rs"));
}

fn contains(list: &[&str], s: &str) -> bool {
    list.contains(&s)
}

pub(crate) fn is_builtin_exempt(root_tag: &str, key: &str) -> bool {
    contains(lists::BUILTIN_EXEMPT_KEYS, key)
        || (key == "name" && contains(lists::BUILTIN_EXEMPT_NAME_ROOT_TAGS, root_tag))
}

pub(super) fn is_payload_only(root_tag: &str, key: &str) -> bool {
    contains(lists::PAYLOAD_ALWAYS, key)
        || contains(lists::PAYLOAD_ENGINE_ONLY, key)
        || (contains(lists::PAYLOAD_PROSE_FIELDS, key)
            && contains(lists::PAYLOAD_PROSE_ROOT_TAGS, root_tag))
        || (contains(lists::PAYLOAD_RELATION_FIELDS, key) && root_tag == "relation")
}

pub(super) fn is_monotonic_forward_only(key: &str) -> bool {
    contains(lists::MONOTONIC_FORWARD_ONLY, key)
}

#[cfg(test)]
mod tests;
