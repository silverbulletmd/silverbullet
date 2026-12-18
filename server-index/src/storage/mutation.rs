use crate::plan::{unexpected, Parsed};
use serde::{de, Deserialize, Deserializer, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IndexEntry {
    pub object: Value,
    pub indexed_tags: Vec<String>,
}

/// One write to the index. Hosts persist and replay it as-is: the JSON form
/// (`{"op": "replace_page", ...}`) is the WAL record and the wire command.
/// Deserialized by hand (see `mutation` below): serde's derive for an
/// internally tagged enum costs about 8 KiB of gzipped Wasm.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Mutation {
    ReplacePage {
        page: String,
        entries: Vec<IndexEntry>,
    },
    UpsertPageObjects {
        page: String,
        entries: Vec<IndexEntry>,
    },
    ClearPage {
        page: String,
    },
    DeleteObject {
        page: String,
        tag: String,
        r#ref: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum MutationOp {
    ReplacePage,
    UpsertPageObjects,
    ClearPage,
    DeleteObject,
}

/// Moves each field out of `v`, so entries are never copied.
fn mutation(v: Value) -> Parsed<Mutation> {
    let mut o = match v {
        Value::Object(o) => o,
        other => {
            return Err(de::Error::invalid_type(
                unexpected(&other),
                &"internally tagged enum Mutation",
            ))
        }
    };
    let mut take = |name: &'static str| -> Parsed<Value> {
        o.remove(name).ok_or_else(|| de::Error::missing_field(name))
    };
    let op: MutationOp = serde_json::from_value(take("op")?)?;
    let page: String = serde_json::from_value(take("page")?)?;
    Ok(match op {
        MutationOp::ReplacePage => Mutation::ReplacePage {
            page,
            entries: serde_json::from_value(take("entries")?)?,
        },
        MutationOp::UpsertPageObjects => Mutation::UpsertPageObjects {
            page,
            entries: serde_json::from_value(take("entries")?)?,
        },
        MutationOp::ClearPage => Mutation::ClearPage { page },
        MutationOp::DeleteObject => Mutation::DeleteObject {
            page,
            tag: serde_json::from_value(take("tag")?)?,
            r#ref: serde_json::from_value(take("ref")?)?,
        },
    })
}

impl<'de> Deserialize<'de> for Mutation {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        mutation(Value::deserialize(d)?).map_err(de::Error::custom)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MutationResult {
    pub generation: u64,
    pub changed_tags: Vec<String>,
}
