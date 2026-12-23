use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Todo {
    pub content: String,
    pub status: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCall {
    pub call_id: String,
    pub name: String,
    pub label: String,
    pub start: i64,
    pub end: i64,
    pub done: bool,
    pub error: bool,
    pub arg_bytes: usize,
    #[serde(default)]
    pub reason: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Message {
    pub role: String,
    pub text: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Snippet {
    pub file: String,
    pub code: String,
    pub at: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Failure {
    pub name: String,
    pub label: String,
    pub reason: String,
    pub at: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub src: String,
    pub id: String,
    pub cwd: String,
    pub title: String,
    pub depth: i64,
    pub parent: String,
    pub origin: String,
    pub mtime: i64,
    pub last_time: i64,
    pub turns: u64,
    pub open_step: Option<i64>,
    pub todos: Vec<Todo>,
    pub calls: Vec<ToolCall>,
    pub msgs: Vec<Message>,
    pub snippets: Vec<Snippet>,
    pub gaps: Vec<i64>,
    /// Index of the last unfinished call, mirroring the former object reference.
    pub current: Option<usize>,
    pub last_fail: Option<Failure>,
    pub done: u64,
    pub failed: u64,
    pub seen_seq: u64,
    #[serde(skip)]
    pub file: Option<String>,
    #[serde(skip)]
    pub code: String,
}

impl Session {
    pub fn running(&self) -> bool {
        self.current.is_some() || self.open_step.is_some()
    }
    pub fn meaningful(&self) -> bool {
        !self.calls.is_empty() || !self.todos.is_empty() || self.turns > 0
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct TaskRow {
    pub id: String,
    pub name: String,
    pub wf: usize,
    pub state: String,
    pub prog: f64,
    pub agent: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cur: Option<bool>,
    #[serde(skip_deserializing)]
    pub i: usize,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct AgentRow {
    pub code: String,
    pub name: String,
    pub title: String,
    pub depth: i64,
    pub wf: usize,
    pub src: String,
    pub parent: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LastFailure {
    pub tool: String,
    pub reason: String,
    pub detail: String,
    pub at: Option<i64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRow {
    pub i: usize,
    pub id: String,
    pub name: String,
    pub q: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agents: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub busy: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fails: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub idle_ms: Option<Option<i64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stalled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_fail: Option<Option<LastFailure>>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Link {
    pub from: String,
    pub to: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct SnippetRow {
    pub file: String,
    pub lang: String,
    pub start: usize,
    pub agent: String,
    pub lines: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Verbs {
    pub read: usize,
    pub build: usize,
    pub check: usize,
    pub review: usize,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct RingGroup {
    pub file: String,
    pub lines: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct RingOp {
    pub ms: i64,
    pub ok: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Ring {
    pub groups: Vec<RingGroup>,
    pub ops: Vec<RingOp>,
    pub nums: Vec<i64>,
    pub sizes: Vec<usize>,
    pub streaks: Vec<RingOp>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DashboardState {
    pub tasks: Vec<TaskRow>,
    pub agents: Vec<AgentRow>,
    pub workflows: Vec<WorkflowRow>,
    pub links: Vec<Link>,
    pub snippets: Vec<SnippetRow>,
    pub overflow: usize,
    pub active: usize,
    pub rate: f64,
    pub verbs: Verbs,
    pub served_from: String,
    pub source: String,
    pub ring: Ring,
    pub source_list: Vec<SourceInfo>,
    pub epoch: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceInfo {
    pub id: String,
    pub name: String,
    pub note: String,
    pub available: bool,
    pub sessions: usize,
    pub active: usize,
    pub running: usize,
    pub files: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct LiveEvent {
    pub seq: u64,
    pub verb: String,
    pub task_name: String,
    pub kind: String,
    #[serde(skip)]
    pub sid: String,
    pub name: String,
    pub ok: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct FeedEvent {
    pub seq: u64,
    pub verb: String,
    pub task_name: String,
    pub kind: String,
    pub name: String,
    pub agent: String,
    pub ok: bool,
}
