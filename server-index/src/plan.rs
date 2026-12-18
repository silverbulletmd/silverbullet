use crate::storage::DocLocator;
use serde::{de, Deserialize, Deserializer, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RangeBound {
    pub value: Value,
    #[serde(default)]
    pub inclusive: bool,
}

/// Deserialized by hand from a JSON value (see `query_plan` below).
#[derive(Debug, Clone, PartialEq, Serialize)]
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

/// What a single query returns. On the wire these are independent fields
/// (`count_only`, `group_by`, `aggregates`, `having`, `project`); they are
/// read into one mode, in the order the engine always gave them precedence.
#[derive(Debug, Clone, PartialEq, Default)]
pub enum Output {
    /// Matching doc locators, ordered and sliced.
    #[default]
    Locators,
    /// Only the number of matches.
    Count,
    /// One row per match, holding the given fields.
    Project(Vec<ProjectField>),
    /// One row per group of equal `by` values; `by` empty is one implicit group.
    Group {
        by: Vec<String>,
        aggregates: Vec<AggregateSelect>,
        having: Vec<HavingPredicate>,
        project: Option<Vec<ProjectField>>,
    },
}

impl Output {
    /// The mode of the wire fields: `count_only` wins over `group_by`, which
    /// wins over `project`. `aggregates` and `having` without `group_by` are
    /// ignored.
    pub(crate) fn from_wire(
        count_only: bool,
        group_by: Option<Vec<String>>,
        aggregates: Option<Vec<AggregateSelect>>,
        having: Option<Vec<HavingPredicate>>,
        project: Option<Vec<ProjectField>>,
    ) -> Self {
        if count_only {
            Output::Count
        } else if let Some(by) = group_by {
            Output::Group {
                by,
                aggregates: aggregates.unwrap_or_default(),
                having: having.unwrap_or_default(),
                project,
            }
        } else if let Some(fields) = project {
            Output::Project(fields)
        } else {
            Output::Locators
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SingleQuery {
    pub pred: Predicate,
    pub order_by: Vec<OrderBySpec>,
    pub limit: Option<usize>,
    pub offset: usize,
    pub distinct: bool,
    pub output: Output,
    pub strict_errors: bool,
}

impl Default for SingleQuery {
    fn default() -> Self {
        SingleQuery {
            pred: Predicate::All,
            order_by: Vec::new(),
            limit: None,
            offset: 0,
            distinct: false,
            output: Output::Locators,
            strict_errors: false,
        }
    }
}

/// Writes a `SingleQuery` back in its wire shape.
impl Serialize for SingleQuery {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        struct Wire<'a> {
            pred: &'a Predicate,
            order_by: &'a [OrderBySpec],
            limit: Option<usize>,
            offset: usize,
            distinct: bool,
            group_by: Option<&'a [String]>,
            aggregates: Option<&'a [AggregateSelect]>,
            having: Option<&'a [HavingPredicate]>,
            project: Option<&'a [ProjectField]>,
            count_only: bool,
            strict_errors: bool,
        }
        let mut wire = Wire {
            pred: &self.pred,
            order_by: &self.order_by,
            limit: self.limit,
            offset: self.offset,
            distinct: self.distinct,
            group_by: None,
            aggregates: None,
            having: None,
            project: None,
            count_only: false,
            strict_errors: self.strict_errors,
        };
        match &self.output {
            Output::Locators => {}
            Output::Count => wire.count_only = true,
            Output::Project(fields) => wire.project = Some(fields),
            Output::Group {
                by,
                aggregates,
                having,
                project,
            } => {
                wire.group_by = Some(by);
                wire.aggregates = Some(aggregates);
                wire.having = Some(having);
                wire.project = project.as_deref();
            }
        }
        wire.serialize(s)
    }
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

/// Deserialized by hand from a JSON value (see `query_plan` below).
#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum QueryPlan {
    Single(SingleQuery),
    Join(JoinQuery),
}

// Query plans are read from a JSON value by hand rather than by serde's
// derives: those, for the internally tagged (`"kind"`) `Predicate` and
// `QueryPlan` and every struct below them, were a tenth of the gzipped Wasm.
// Leaf values still go through serde, so the same JSON is accepted with the
// same error messages, except that errors no longer carry a position and a
// struct written as an array is no longer accepted.

type Object = serde_json::Map<String, Value>;
pub(crate) type Parsed<T> = Result<T, serde_json::Error>;

/// Describes `v` for an "invalid type" error, as serde does.
pub(crate) fn unexpected(v: &Value) -> de::Unexpected<'_> {
    match v {
        Value::Null => de::Unexpected::Unit,
        Value::Bool(b) => de::Unexpected::Bool(*b),
        Value::Number(n) => match (n.as_u64(), n.as_i64()) {
            (Some(u), _) => de::Unexpected::Unsigned(u),
            (_, Some(i)) => de::Unexpected::Signed(i),
            _ => de::Unexpected::Float(n.as_f64().unwrap_or(f64::NAN)),
        },
        Value::String(s) => de::Unexpected::Str(s),
        Value::Array(_) => de::Unexpected::Seq,
        Value::Object(_) => de::Unexpected::Map,
    }
}

fn object<'a>(v: &'a Value, expected: &'static str) -> Parsed<&'a Object> {
    v.as_object()
        .ok_or_else(|| de::Error::invalid_type(unexpected(v), &expected))
}

fn required<'a>(o: &'a Object, name: &'static str) -> Parsed<&'a Value> {
    o.get(name).ok_or_else(|| de::Error::missing_field(name))
}

/// A required field of a type serde reads.
fn leaf<'a, T: Deserialize<'a>>(o: &'a Object, name: &'static str) -> Parsed<T> {
    T::deserialize(required(o, name)?)
}

/// A `#[serde(default)]` field of a type serde reads.
fn defaulted<'a, T: Deserialize<'a> + Default>(o: &'a Object, name: &'static str) -> Parsed<T> {
    o.get(name).map_or(Ok(T::default()), T::deserialize)
}

fn list<T>(v: &Value, item: fn(&Value) -> Parsed<T>) -> Parsed<Vec<T>> {
    v.as_array()
        .ok_or_else(|| de::Error::invalid_type(unexpected(v), &"a sequence"))?
        .iter()
        .map(item)
        .collect()
}

/// A `#[serde(default)]` field holding `Option<Vec<T>>`.
fn optional_list<T>(
    o: &Object,
    name: &'static str,
    item: fn(&Value) -> Parsed<T>,
) -> Parsed<Option<Vec<T>>> {
    match o.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => list(v, item).map(Some),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum PredicateKind {
    All,
    Tag,
    RootTag,
    Eq,
    Ne,
    Includes,
    Truthy,
    Falsy,
    Prefix,
    Range,
    And,
    Or,
    Not,
}

fn range_bound(v: &Value) -> Parsed<Option<RangeBound>> {
    if v.is_null() {
        return Ok(None);
    }
    let o = object(v, "struct RangeBound")?;
    Ok(Some(RangeBound {
        value: required(o, "value")?.clone(),
        inclusive: defaulted(o, "inclusive")?,
    }))
}

fn predicate(v: &Value) -> Parsed<Predicate> {
    let o = object(v, "internally tagged enum Predicate")?;
    let field = || leaf(o, "field");
    let value = || required(o, "value").cloned();
    let preds = || list(required(o, "preds")?, predicate);
    let bound = |name| o.get(name).map_or(Ok(None), range_bound);
    Ok(match leaf(o, "kind")? {
        PredicateKind::All => Predicate::All,
        PredicateKind::Tag => Predicate::Tag {
            tag: leaf(o, "tag")?,
        },
        PredicateKind::RootTag => Predicate::RootTag {
            tag: leaf(o, "tag")?,
        },
        PredicateKind::Eq => Predicate::Eq {
            field: field()?,
            value: value()?,
        },
        PredicateKind::Ne => Predicate::Ne {
            field: field()?,
            value: value()?,
        },
        PredicateKind::Includes => Predicate::Includes {
            field: field()?,
            value: value()?,
        },
        PredicateKind::Truthy => Predicate::Truthy { field: field()? },
        PredicateKind::Falsy => Predicate::Falsy { field: field()? },
        PredicateKind::Prefix => Predicate::Prefix {
            field: field()?,
            prefix: leaf(o, "prefix")?,
        },
        PredicateKind::Range => Predicate::Range {
            field: field()?,
            min: bound("min")?,
            max: bound("max")?,
        },
        PredicateKind::And => Predicate::And { preds: preds()? },
        PredicateKind::Or => Predicate::Or { preds: preds()? },
        PredicateKind::Not => Predicate::Not {
            pred: Box::new(predicate(required(o, "pred")?)?),
        },
    })
}

fn order_by(v: &Value) -> Parsed<OrderBySpec> {
    let o = object(v, "struct OrderBySpec")?;
    Ok(OrderBySpec {
        field: leaf(o, "field")?,
        desc: defaulted(o, "desc")?,
        nulls_first: defaulted(o, "nulls_first")?,
    })
}

fn aggregate(v: &Value) -> Parsed<AggregateSelect> {
    let o = object(v, "struct AggregateSelect")?;
    Ok(AggregateSelect {
        alias: leaf(o, "alias")?,
        op: leaf(o, "op")?,
        field: defaulted(o, "field")?,
    })
}

fn having(v: &Value) -> Parsed<HavingPredicate> {
    let o = object(v, "struct HavingPredicate")?;
    Ok(HavingPredicate {
        alias: leaf(o, "alias")?,
        op: leaf(o, "op")?,
        value: required(o, "value")?.clone(),
    })
}

fn project(v: &Value) -> Parsed<ProjectField> {
    let o = object(v, "struct ProjectField")?;
    Ok(ProjectField {
        alias: leaf(o, "alias")?,
        field: leaf(o, "field")?,
    })
}

fn join_source(v: &Value) -> Parsed<JoinSource> {
    let o = object(v, "struct JoinSource")?;
    Ok(JoinSource {
        alias: leaf(o, "alias")?,
        pred: predicate(required(o, "pred")?)?,
    })
}

fn join_edge(v: &Value) -> Parsed<JoinEdge> {
    let o = object(v, "struct JoinEdge")?;
    Ok(JoinEdge {
        left_source: leaf(o, "left_source")?,
        left_field: leaf(o, "left_field")?,
        right_source: leaf(o, "right_source")?,
        right_field: leaf(o, "right_field")?,
        mode: leaf(o, "mode")?,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum PlanKind {
    Single,
    Join,
}

fn query_plan(v: &Value) -> Parsed<QueryPlan> {
    let o = object(v, "internally tagged enum QueryPlan")?;
    let order_by = || match o.get("order_by") {
        None => Ok(Vec::new()),
        Some(v) => list(v, order_by),
    };
    Ok(match leaf(o, "kind")? {
        PlanKind::Single => QueryPlan::Single(SingleQuery {
            pred: predicate(required(o, "pred")?)?,
            order_by: order_by()?,
            limit: defaulted(o, "limit")?,
            offset: defaulted(o, "offset")?,
            distinct: defaulted(o, "distinct")?,
            output: Output::from_wire(
                defaulted(o, "count_only")?,
                defaulted(o, "group_by")?,
                optional_list(o, "aggregates", aggregate)?,
                optional_list(o, "having", having)?,
                optional_list(o, "project", project)?,
            ),
            strict_errors: defaulted(o, "strict_errors")?,
        }),
        PlanKind::Join => QueryPlan::Join(JoinQuery {
            sources: list(required(o, "sources")?, join_source)?,
            edges: list(required(o, "edges")?, join_edge)?,
            order_by: order_by()?,
            limit: defaulted(o, "limit")?,
            offset: defaulted(o, "offset")?,
        }),
    })
}

impl<'de> Deserialize<'de> for Predicate {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        predicate(&Value::deserialize(d)?).map_err(de::Error::custom)
    }
}

impl<'de> Deserialize<'de> for QueryPlan {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        query_plan(&Value::deserialize(d)?).map_err(de::Error::custom)
    }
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn bound(v: Value) -> Option<RangeBound> {
        Some(RangeBound {
            value: v,
            inclusive: true,
        })
    }

    #[test]
    fn every_plan_shape_round_trips_through_json() {
        let f = || "f".to_string();
        let pred = Predicate::And {
            preds: vec![
                Predicate::All,
                Predicate::Tag { tag: "t".into() },
                Predicate::RootTag { tag: "t".into() },
                Predicate::Eq {
                    field: f(),
                    value: Value::Null,
                },
                Predicate::Ne {
                    field: f(),
                    value: json!(1),
                },
                Predicate::Includes {
                    field: f(),
                    value: json!("x"),
                },
                Predicate::Truthy { field: f() },
                Predicate::Falsy { field: f() },
                Predicate::Prefix {
                    field: f(),
                    prefix: "p".into(),
                },
                Predicate::Range {
                    field: f(),
                    min: bound(json!(1)),
                    max: None,
                },
                Predicate::Or { preds: vec![] },
                Predicate::Not {
                    pred: Box::new(Predicate::All),
                },
            ],
        };
        let single = QueryPlan::Single(SingleQuery {
            pred: pred.clone(),
            order_by: vec![OrderBySpec {
                field: f(),
                desc: true,
                nulls_first: Some(false),
            }],
            limit: Some(3),
            offset: 1,
            distinct: true,
            output: Output::Group {
                by: vec![f()],
                aggregates: vec![AggregateSelect {
                    alias: "n".into(),
                    op: AggregateOp::Count,
                    field: None,
                }],
                having: vec![HavingPredicate {
                    alias: "n".into(),
                    op: CompareOp::Gt,
                    value: json!(1),
                }],
                project: Some(vec![ProjectField {
                    alias: "a".into(),
                    field: f(),
                }]),
            },
            strict_errors: true,
        });
        let join = QueryPlan::Join(JoinQuery {
            sources: vec![JoinSource {
                alias: "a".into(),
                pred,
            }],
            edges: vec![JoinEdge {
                left_source: 0,
                left_field: f(),
                right_source: 1,
                right_field: f(),
                mode: JoinMode::LeftIncludesRight,
            }],
            order_by: vec![],
            limit: None,
            offset: 0,
        });
        for plan in [single, join] {
            let text = serde_json::to_string(&plan).unwrap();
            assert_eq!(serde_json::from_str::<QueryPlan>(&text).unwrap(), plan);
        }
    }

    #[test]
    fn plan_fields_default_and_errors_read_as_serde_reports_them() {
        let plan: QueryPlan = serde_json::from_value(json!({
            "pred": { "field": "f", "kind": "eq", "value": null },
            "kind": "single",
        }))
        .unwrap();
        let QueryPlan::Single(q) = plan else {
            panic!("expected a single query")
        };
        assert_eq!(
            q.pred,
            Predicate::Eq {
                field: "f".into(),
                value: Value::Null
            }
        );
        assert_eq!((q.limit, q.offset, q.output), (None, 0, Output::Locators));

        let err = |v: Value| {
            serde_json::from_value::<QueryPlan>(v)
                .unwrap_err()
                .to_string()
        };
        assert_eq!(
            err(json!({"kind": "single", "pred": {"kind": "eq", "field": "f"}})),
            "missing field `value`"
        );
        assert_eq!(
            err(json!({"kind": "join", "sources": []})),
            "missing field `edges`"
        );
        assert!(err(json!({"kind": "single", "pred": {"kind": "bogus"}}))
            .starts_with("unknown variant `bogus`"));
        assert_eq!(
            err(json!({"pred": {"kind": "all"}})),
            "missing field `kind`"
        );
        assert_eq!(
            err(json!({"kind": "single", "pred": {"kind": "all"}, "limit": "x"})),
            "invalid type: string \"x\", expected usize"
        );
        assert_eq!(
            err(json!({"kind": "join", "sources": [], "edges": {}})),
            "invalid type: map, expected a sequence"
        );
        assert_eq!(
            err(json!({"kind": "single", "pred": [1]})),
            "invalid type: sequence, expected internally tagged enum Predicate"
        );
    }

    // The derives the hand-written reader replaced, kept here to check it
    // against: each reads the same JSON into the mirror, then converts.
    #[derive(Deserialize)]
    #[serde(tag = "kind", rename_all = "snake_case")]
    enum SerdePredicate {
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
            preds: Vec<SerdePredicate>,
        },
        Or {
            preds: Vec<SerdePredicate>,
        },
        Not {
            pred: Box<SerdePredicate>,
        },
    }

    impl From<SerdePredicate> for Predicate {
        fn from(p: SerdePredicate) -> Self {
            let all = |ps: Vec<SerdePredicate>| ps.into_iter().map(Into::into).collect();
            match p {
                SerdePredicate::All => Predicate::All,
                SerdePredicate::Tag { tag } => Predicate::Tag { tag },
                SerdePredicate::RootTag { tag } => Predicate::RootTag { tag },
                SerdePredicate::Eq { field, value } => Predicate::Eq { field, value },
                SerdePredicate::Ne { field, value } => Predicate::Ne { field, value },
                SerdePredicate::Includes { field, value } => Predicate::Includes { field, value },
                SerdePredicate::Truthy { field } => Predicate::Truthy { field },
                SerdePredicate::Falsy { field } => Predicate::Falsy { field },
                SerdePredicate::Prefix { field, prefix } => Predicate::Prefix { field, prefix },
                SerdePredicate::Range { field, min, max } => Predicate::Range { field, min, max },
                SerdePredicate::And { preds } => Predicate::And { preds: all(preds) },
                SerdePredicate::Or { preds } => Predicate::Or { preds: all(preds) },
                SerdePredicate::Not { pred } => Predicate::Not {
                    pred: Box::new((*pred).into()),
                },
            }
        }
    }

    #[derive(Deserialize)]
    struct SerdeSingle {
        pred: SerdePredicate,
        #[serde(default)]
        order_by: Vec<OrderBySpec>,
        #[serde(default)]
        limit: Option<usize>,
        #[serde(default)]
        offset: usize,
        #[serde(default)]
        distinct: bool,
        #[serde(default)]
        group_by: Option<Vec<String>>,
        #[serde(default)]
        aggregates: Option<Vec<AggregateSelect>>,
        #[serde(default)]
        having: Option<Vec<HavingPredicate>>,
        #[serde(default)]
        project: Option<Vec<ProjectField>>,
        #[serde(default)]
        count_only: bool,
        #[serde(default)]
        strict_errors: bool,
    }

    #[derive(Deserialize)]
    struct SerdeJoinSource {
        alias: String,
        pred: SerdePredicate,
    }

    #[derive(Deserialize)]
    struct SerdeJoin {
        sources: Vec<SerdeJoinSource>,
        edges: Vec<JoinEdge>,
        #[serde(default)]
        order_by: Vec<OrderBySpec>,
        #[serde(default)]
        limit: Option<usize>,
        #[serde(default)]
        offset: usize,
    }

    #[allow(clippy::large_enum_variant)]
    #[derive(Deserialize)]
    #[serde(tag = "kind", rename_all = "snake_case")]
    enum SerdePlan {
        Single(SerdeSingle),
        Join(SerdeJoin),
    }

    impl From<SerdePlan> for QueryPlan {
        fn from(p: SerdePlan) -> Self {
            match p {
                SerdePlan::Single(q) => QueryPlan::Single(SingleQuery {
                    pred: q.pred.into(),
                    order_by: q.order_by,
                    limit: q.limit,
                    offset: q.offset,
                    distinct: q.distinct,
                    output: Output::from_wire(
                        q.count_only,
                        q.group_by,
                        q.aggregates,
                        q.having,
                        q.project,
                    ),
                    strict_errors: q.strict_errors,
                }),
                SerdePlan::Join(q) => QueryPlan::Join(JoinQuery {
                    sources: q
                        .sources
                        .into_iter()
                        .map(|s| JoinSource {
                            alias: s.alias,
                            pred: s.pred.into(),
                        })
                        .collect(),
                    edges: q.edges,
                    order_by: q.order_by,
                    limit: q.limit,
                    offset: q.offset,
                }),
            }
        }
    }

    /// Every distinct plan the TypeScript planner sent to an engine during
    /// the whole vitest suite, one per line. To refresh it, record the
    /// argument of `LocalWasmTransport.execute` and `KvIndexTransport.execute`
    /// while running `npx vitest run`, and keep the unique lines.
    const PLANNER_PLANS: &str = include_str!("../tests/fixtures/planner_plans.ndjson");

    #[test]
    fn planner_plans_read_as_the_serde_derives_read_them() {
        let mut count = 0;
        for line in PLANNER_PLANS.lines().filter(|l| !l.is_empty()) {
            let by_hand: QueryPlan = serde_json::from_str(line).unwrap();
            let by_serde: QueryPlan = serde_json::from_str::<SerdePlan>(line).unwrap().into();
            assert_eq!(by_hand, by_serde, "{line}");
            count += 1;
        }
        assert!(count > 100, "only {count} plans in the fixture");
    }
}
