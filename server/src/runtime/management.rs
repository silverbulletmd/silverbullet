use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeSnapshot {
    pub status: String,
    pub cpu_percent: Option<f32>,
    pub memory_bytes: Option<u64>,
    pub disk_bytes: Option<u64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeInstance {
    pub id: String,
    pub space_id: String,
    /// Which kind of runtime this is, as the admin list labels it: `Browser`
    /// for headless Chrome, `Server` for one that runs on the server itself.
    pub kind: String,
    /// Serves everyone in the space rather than one person (`username` is
    /// then `None`).
    pub shared: bool,
    pub username: Option<String>,
    #[serde(flatten)]
    pub snapshot: RuntimeSnapshot,
}
