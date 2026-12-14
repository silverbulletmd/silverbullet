use crate::storage::DocLocator;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RangeBound {
    pub value: Value,
    #[serde(default)]
    pub inclusive: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Predicate {
    All,
    Tag {
        tag: String,
    },
    RootTag {
        tag: String,
    },
    Eq {
        field: String,
        value: Value,
    },
    Ne {
        field: String,
        value: Value,
    },
    Includes {
        field: String,
        value: Value,
    },
    Truthy {
        field: String,
    },
    Falsy {
        field: String,
    },
    Prefix {
        field: String,
        prefix: String,
    },
    Range {
        field: String,
        #[serde(default)]
        min: Option<RangeBound>,
        #[serde(default)]
        max: Option<RangeBound>,
    },
    And {
        preds: Vec<Predicate>,
    },
    Or {
        preds: Vec<Predicate>,
    },
    Not {
        pred: Box<Predicate>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OrderBySpec {
    pub field: String,
    #[serde(default)]
    pub desc: bool,
    #[serde(default)]
    pub nulls_first: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AggregateOp {
    Count,
    Sum,
    Min,
    Max,
    Avg,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AggregateSelect {
    pub alias: String,
    pub op: AggregateOp,
    #[serde(default)]
    pub field: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompareOp {
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HavingPredicate {
    pub alias: String,
    pub op: CompareOp,
    pub value: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectField {
    pub alias: String,
    pub field: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SingleQuery {
    pub pred: Predicate,
    #[serde(default)]
    pub order_by: Vec<OrderBySpec>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub offset: usize,
    #[serde(default)]
    pub distinct: bool,
    #[serde(default)]
    pub group_by: Option<Vec<String>>,
    #[serde(default)]
    pub aggregates: Option<Vec<AggregateSelect>>,
    #[serde(default)]
    pub having: Option<Vec<HavingPredicate>>,
    #[serde(default)]
    pub project: Option<Vec<ProjectField>>,
    #[serde(default)]
    pub count_only: bool,
    #[serde(default)]
    pub strict_errors: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JoinSource {
    pub alias: String,
    pub pred: Predicate,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JoinMode {
    Eq,
    LeftIncludesRight,
    RightIncludesLeft,
    LeftPrefixRight,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JoinEdge {
    pub left_source: usize,
    pub left_field: String,
    pub right_source: usize,
    pub right_field: String,
    pub mode: JoinMode,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JoinQuery {
    pub sources: Vec<JoinSource>,
    pub edges: Vec<JoinEdge>,
    #[serde(default)]
    pub order_by: Vec<OrderBySpec>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub offset: usize,
}

#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum QueryPlan {
    Single(SingleQuery),
    Join(JoinQuery),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum QueryResponse {
    Count {
        count: u32,
        overflow_candidates: Vec<DocLocator>,
    },
    Groups {
        groups: Vec<Value>,
    },
    Projected {
        total_matched: u32,
        rows: Vec<Value>,
        overflow_candidates: Vec<DocLocator>,
    },
    Locators {
        total_matched: u32,
        docs: Vec<DocLocator>,
        overflow_candidates: Vec<DocLocator>,
    },
    JoinPairs {
        total_matched: u32,
        tuples: Vec<Vec<DocLocator>>,
        overflow_candidates: Vec<Vec<DocLocator>>,
    },
    ErrorBailout {
        offending: DocLocator,
        reason: String,
    },
    OverflowBailout {
        docs: Vec<DocLocator>,
    },
}
