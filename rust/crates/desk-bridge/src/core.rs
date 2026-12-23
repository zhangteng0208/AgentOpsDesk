//! Source-independent event stream, wall numbering and dashboard aggregation.
//! Semantics intentionally mirror `app/lib/core.mjs`; keep comparison fixtures
//! in this module when changing either implementation during the migration.

use crate::models::*;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn pad(n: usize, width: usize) -> String {
    format!("{n:0width$}")
}

/// Collapse ASCII/Unicode whitespace and truncate by Unicode scalar count.
/// The legacy UI uses UTF-16 code units; BMP text (including all dashboard
/// labels) is identical, while scalar truncation avoids splitting a surrogate.
pub fn trunc(value: &str, max: usize) -> String {
    let joined = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if joined.chars().count() <= max {
        return joined;
    }
    let mut out: String = joined.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

pub fn cap(value: &str, max: usize) -> String {
    if value.chars().count() <= max {
        return value.to_string();
    }
    let mut out: String = value.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

pub fn verb_for(tool_name: &str) -> &'static str {
    let name = tool_name.to_ascii_lowercase();
    let read_exact = [
        "read",
        "grep",
        "glob",
        "ls",
        "list",
        "webfetch",
        "websearch",
        "notebookread",
    ];
    if read_exact.contains(&name.as_str()) || name.starts_with("lsp") {
        return "read";
    }
    let check_prefix = [
        "bash",
        "pwsh",
        "powershell",
        "shell",
        "exec",
        "run",
        "command",
        "test",
        "exec_command",
    ];
    if check_prefix.iter().any(|p| name.starts_with(p)) {
        return "check";
    }
    if [
        "agent",
        "task",
        "todo",
        "delegate",
        "enterplanmode",
        "exitplanmode",
        "update_plan",
    ]
    .contains(&name.as_str())
        || name.starts_with("spawn")
        || name.starts_with("team")
    {
        return "review";
    }
    if ["write", "edit", "multiedit", "notebookedit", "apply_patch"].contains(&name.as_str())
        || name.starts_with("create")
    {
        return "build";
    }
    "build"
}

fn clip(value: &str, max: usize) -> String {
    let joined = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if joined.chars().count() > max {
        let mut out: String = joined.chars().take(max.saturating_sub(1)).collect();
        out.push('…');
        out
    } else {
        joined
    }
}

fn json_text(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Number(n) => Some(n.to_string()),
        serde_json::Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

pub fn tool_label(name: &str, arguments: &serde_json::Value) -> String {
    let parsed: Option<serde_json::Value> = match arguments {
        serde_json::Value::String(s) => serde_json::from_str(s).ok(),
        serde_json::Value::Object(_) => Some(arguments.clone()),
        _ => None,
    };
    if let Some(serde_json::Value::Object(map)) = parsed.as_ref() {
        for key in [
            "description",
            "command",
            "cmd",
            "file_path",
            "path",
            "pattern",
            "query",
            "prompt",
            "url",
            "skill",
            "name",
        ] {
            if let Some(v) = map.get(key).and_then(json_text)
                && !v.is_empty()
            {
                return clip(&v, 34);
            }
        }
    }
    let raw = match arguments {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Null => "\"\"".to_string(),
        other => other.to_string(),
    };
    let quoted = Regex::new("(?s)(?:cmd|command)\\s*[:=]\\s*(?:'([\\s\\S]{1,120}?)'|\"([\\s\\S]{1,120}?)\"|`([\\s\\S]{1,120}?)`)").unwrap();
    if let Some(m) = quoted.captures(&raw) {
        let picked = (1..=3).find_map(|i| m.get(i));
        if let Some(value) = picked {
            return clip(value.as_str(), 34);
        }
    }
    let array = Regex::new(r#"(?s)(?:cmd|command)\s*[:=]\s*\[([\s\S]{1,160}?)\]"#).unwrap();
    if let Some(m) = array.captures(&raw) {
        let cleaned = m[1].replace(['"', '\'', '\\'], "").replace(',', " ");
        return clip(&cleaned, 34);
    }
    clip(if name.is_empty() { "tool" } else { name }, 34)
}

pub fn text_of(content: &serde_json::Value) -> String {
    match content {
        serde_json::Value::String(s) => s.trim().to_string(),
        serde_json::Value::Array(items) => items
            .iter()
            .filter_map(|item| {
                let obj = item.as_object()?;
                let ty = obj
                    .get("type")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("text");
                if !matches!(ty, "text" | "input_text" | "output_text") {
                    return None;
                }
                obj.get("text")
                    .and_then(json_text)
                    .filter(|s| !s.is_empty())
            })
            .collect::<Vec<_>>()
            .join(" ")
            .trim()
            .to_string(),
        _ => String::new(),
    }
}

pub fn lang_of(file: &str) -> &'static str {
    let ext = file.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase());
    match ext.as_deref() {
        Some("py") => "py",
        Some("js" | "mjs" | "cjs" | "ts" | "jsx" | "tsx" | "json") => "js",
        Some("html" | "htm" | "css") => "html",
        _ => "text",
    }
}

pub fn to_ms(value: &serde_json::Value) -> i64 {
    if let Some(n) = value.as_f64()
        && n.is_finite()
    {
        return if n < 1e12 {
            (n * 1000.0).round() as i64
        } else {
            n as i64
        };
    }
    if let Some(s) = value.as_str()
        && let Ok(d) = chrono::DateTime::parse_from_rfc3339(s.trim())
    {
        return d.timestamp_millis();
    }
    0
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LiveEventInput {
    pub verb: String,
    pub name: String,
    pub kind: String,
    pub ok: bool,
}

impl LiveEventInput {
    pub fn new(verb: &str, name: impl Into<String>, kind: &str) -> Self {
        Self {
            verb: verb.to_string(),
            name: name.into(),
            kind: kind.to_string(),
            ok: true,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct Live {
    feed: VecDeque<LiveEvent>,
    evt_times: VecDeque<i64>,
    verb_window: VecDeque<String>,
    seq: u64,
}

impl Live {
    pub fn push(&mut self, item: &LiveEventInput, sid: &str, name: &str, now: i64) {
        self.evt_times.push_back(now);
        self.verb_window.push_back(item.verb.clone());
        while self.verb_window.len() > 400 {
            self.verb_window.pop_front();
        }
        while self.evt_times.len() > 4000 {
            self.evt_times.pop_front();
        }
        self.seq += 1;
        self.feed.push_back(LiveEvent {
            seq: self.seq,
            verb: item.verb.clone(),
            task_name: trunc(&item.name, 40),
            kind: if item.kind.is_empty() {
                "tool".into()
            } else {
                item.kind.clone()
            },
            ok: item.ok,
            sid: sid.to_string(),
            name: name.to_string(),
        });
        while self.feed.len() > 400 {
            self.feed.pop_front();
        }
    }

    pub fn since(&self, after: u64) -> Vec<LiveEvent> {
        self.feed
            .iter()
            .filter(|e| e.seq > after)
            .take(200)
            .cloned()
            .collect()
    }

    pub fn rate(&self, now: i64) -> f64 {
        let cut = now - 60_000;
        let count = self
            .evt_times
            .iter()
            .rev()
            .take_while(|&&t| t > cut)
            .count();
        ((count as f64 / 60.0) * 100.0).round() / 100.0
    }

    pub fn verbs(&self) -> Verbs {
        let mut result = Verbs::default();
        for verb in &self.verb_window {
            match verb.as_str() {
                "read" => result.read += 1,
                "build" => result.build += 1,
                "check" => result.check += 1,
                "review" => result.review += 1,
                _ => {}
            }
        }
        result
    }
}

#[derive(Clone, Debug, Default)]
pub struct Codes {
    map: HashMap<String, String>,
    used: HashSet<String>,
}

impl Codes {
    pub fn for_key(&mut self, key: &str) -> String {
        if let Some(existing) = self.map.get(key) {
            return existing.clone();
        }
        for i in 1..=99 {
            let code = pad(i, 2);
            if !self.used.contains(&code) {
                self.map.insert(key.to_string(), code.clone());
                self.used.insert(code.clone());
                return code;
            }
        }
        "99".to_string()
    }

    pub fn release(&mut self, keep: &HashSet<String>) {
        self.map.retain(|key, code| {
            if keep.contains(key) {
                true
            } else {
                self.used.remove(code);
                false
            }
        });
    }

    pub fn get(&self, key: &str) -> String {
        self.map.get(key).cloned().unwrap_or_default()
    }
}

#[derive(Clone, Debug, Default)]
struct WorkflowStat {
    ok: u64,
    fail: u64,
    agents: usize,
    busy: usize,
    last: i64,
    last_fail: Option<Failure>,
}

fn key_of(s: &Session) -> String {
    format!("{}:{}", s.src, s.id)
}

fn sort_active(sessions: &mut [Session]) {
    sessions.sort_by(|a, b| {
        let rank = |s: &Session| usize::from(s.running());
        rank(b).cmp(&rank(a)).then_with(|| b.mtime.cmp(&a.mtime))
    });
}

fn basename_of(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

fn junk_line(line: &str) -> bool {
    line.chars().count() >= 3 && line.chars().all(|c| "`~_-=*#>".contains(c))
}

pub struct StateInput<'a> {
    pub sessions: &'a [Session],
    pub live: Option<&'a Live>,
    pub codes: &'a mut Codes,
    pub active_ms: i64,
    pub ws_ms: i64,
    pub max_agents: usize,
    pub max_tasks: usize,
    pub served_from: &'a str,
    pub source: &'a str,
    pub now: i64,
}

pub fn build_state(input: StateInput<'_>) -> DashboardState {
    let StateInput {
        sessions,
        live,
        codes,
        active_ms,
        ws_ms,
        max_agents,
        max_tasks,
        served_from,
        source,
        now,
    } = input;
    let mut list: Vec<Session> = sessions
        .iter()
        .filter(|s| (now - s.mtime < active_ms || s.running()) && s.meaningful())
        .cloned()
        .collect();
    sort_active(&mut list);
    if list.is_empty() {
        list = sessions
            .iter()
            .filter(|s| s.meaningful())
            .cloned()
            .collect();
        sort_active(&mut list);
        list.truncate(1);
    }
    let mut shown: Vec<Session> = list.iter().take(max_agents).cloned().collect();
    let shown_keys: HashSet<String> = shown.iter().map(key_of).collect();
    codes.release(&shown_keys);
    for s in &mut shown {
        s.code = codes.for_key(&key_of(s));
    }

    let wf_pool: Vec<Session> = if ws_ms == active_ms {
        list.clone()
    } else {
        let mut pool: Vec<Session> = sessions
            .iter()
            .filter(|s| (now - s.mtime < ws_ms || s.running()) && s.meaningful())
            .cloned()
            .collect();
        sort_active(&mut pool);
        pool
    };
    let mut wf_index: HashMap<String, usize> = HashMap::new();
    let mut workflows: Vec<WorkflowRow> = Vec::new();
    for s in &wf_pool {
        if workflows.len() >= 24 {
            break;
        }
        let dir = if s.cwd.is_empty() { "unknown" } else { &s.cwd };
        if !wf_index.contains_key(dir) {
            let i = workflows.len();
            wf_index.insert(dir.to_string(), i);
            let leaf = dir
                .rsplit(['/', '\\'])
                .find(|part| !part.is_empty())
                .unwrap_or(dir);
            let name = if trunc(leaf, 12).is_empty() {
                trunc(dir, 12)
            } else {
                trunc(leaf, 12)
            };
            workflows.push(WorkflowRow {
                i,
                id: format!("W{}", pad(i + 1, 2)),
                name,
                ..Default::default()
            });
        }
    }

    let mut tasks: Vec<TaskRow> = Vec::new();
    let mut agents: Vec<AgentRow> = Vec::new();
    let mut wf_stat: HashMap<usize, WorkflowStat> = HashMap::new();
    for s in &wf_pool {
        let cwd = if s.cwd.is_empty() { "unknown" } else { &s.cwd };
        let Some(&wf) = wf_index.get(cwd) else {
            continue;
        };
        let st = wf_stat.entry(wf).or_default();
        st.ok += s.done;
        st.fail += s.failed;
        let last_act = if s.last_time != 0 {
            s.last_time
        } else {
            s.last_fail
                .as_ref()
                .map(|f| f.at)
                .filter(|&v| v != 0)
                .unwrap_or(s.mtime)
        };
        if last_act > st.last {
            st.last = last_act;
        }
        if let Some(lf) = &s.last_fail
            && st.last_fail.as_ref().is_none_or(|old| lf.at > old.at)
        {
            st.last_fail = Some(lf.clone());
        }
    }

    let mut current_tasks: Vec<TaskRow> = Vec::new();
    let mut history_tasks: Vec<TaskRow> = Vec::new();
    for s in &shown {
        let code = s.code.clone();
        let cwd = if s.cwd.is_empty() { "unknown" } else { &s.cwd };
        let wf = wf_index.get(cwd).copied().unwrap_or(0);
        let name = trunc(&s.title, 4);
        let title = trunc(&s.title, 10);
        agents.push(AgentRow {
            code: code.clone(),
            name: if name.is_empty() { code.clone() } else { name },
            title: if title.is_empty() {
                code.clone()
            } else {
                title
            },
            depth: s.depth,
            wf,
            src: s.src.clone(),
            parent: if s.parent.is_empty() {
                String::new()
            } else {
                codes.get(&format!("{}:{}", s.src, s.parent))
            },
        });
        let st = wf_stat.entry(wf).or_default();
        st.agents += 1;
        if s.running() {
            st.busy += 1;
        }
        let k = key_of(s);
        let mut mine: Vec<TaskRow> = Vec::new();
        let mut cur_idx: Option<usize> = None;
        for (i, td) in s.todos.iter().enumerate() {
            let (state, prog) = match td.status.as_str() {
                "completed" | "done" => ("done", 1.0),
                "in_progress" => ("run", 0.55),
                _ => ("queued", 0.02),
            };
            mine.push(TaskRow {
                id: tid(&format!("{k}:todo:{i}")),
                name: trunc(&td.content, 30),
                wf,
                state: state.into(),
                prog,
                agent: code.clone(),
                cur: None,
                i: 0,
            });
        }
        for c in s.calls.iter().skip(s.calls.len().saturating_sub(24)) {
            let state = if c.done { "done" } else { "run" };
            mine.push(TaskRow {
                id: tid(&format!("{k}:call:{}", c.call_id)),
                name: trunc(&c.label, 30),
                wf,
                state: state.into(),
                prog: if c.done { 1.0 } else { 0.8 },
                agent: code.clone(),
                cur: None,
                i: 0,
            });
            if !c.done {
                cur_idx = Some(mine.len() - 1);
            }
        }
        if s.current.is_none()
            && let Some(step) = s.open_step
        {
            let task = TaskRow {
                id: tid(&format!("{k}:step:{step}")),
                name: format!("推理中 · step {}", step.rem_euclid(1000)),
                wf,
                state: "run".into(),
                prog: 0.62,
                agent: code.clone(),
                cur: None,
                i: 0,
            };
            mine.push(task);
            cur_idx = Some(mine.len() - 1);
        }
        if let Some(ci) = cur_idx {
            let mut current = mine[ci].clone();
            current.cur = Some(true);
            current_tasks.push(current);
        }
        for (i, task) in mine.into_iter().enumerate() {
            if Some(i) != cur_idx {
                history_tasks.push(task);
            }
        }
    }
    for mut task in current_tasks {
        task.i = tasks.len();
        tasks.push(task);
    }
    for mut task in history_tasks {
        if tasks.len() >= max_tasks {
            break;
        }
        task.i = tasks.len();
        tasks.push(task);
    }

    for (i, b) in &wf_stat {
        let Some(wf) = workflows.get_mut(*i) else {
            continue;
        };
        let quality = 1.0 - b.fail as f64 / (b.ok + b.fail + 1) as f64;
        wf.q = quality.clamp(0.5, 0.98);
        wf.agents = Some(b.agents);
        wf.busy = Some(b.busy);
        wf.fails = Some(b.fail);
        let idle = (b.last != 0).then(|| (now - b.last).max(0));
        wf.idle_ms = Some(idle);
        wf.stalled = Some(idle.is_some_and(|v| v > 300_000));
        wf.last_fail = Some(b.last_fail.as_ref().map(|f| LastFailure {
            tool: trunc(&f.name, 10),
            reason: trunc(&f.reason, 42),
            detail: trunc(
                if f.label.is_empty() {
                    &f.name
                } else {
                    &f.label
                },
                18,
            ),
            at: (f.at != 0).then_some(f.at),
        }));
    }

    let on_wall: HashSet<&str> = agents.iter().map(|a| a.code.as_str()).collect();
    let links = agents
        .iter()
        .filter(|a| {
            !a.parent.is_empty() && on_wall.contains(a.parent.as_str()) && a.parent != a.code
        })
        .map(|a| Link {
            from: a.parent.clone(),
            to: a.code.clone(),
        })
        .collect();

    struct RankedSnippet {
        at: i64,
        row: SnippetRow,
    }
    let mut ranked: Vec<RankedSnippet> = Vec::new();
    for s in &shown {
        for sn in &s.snippets {
            let lines = sn
                .code
                .split('\n')
                .take(40)
                .map(|line| cap(line, 120))
                .collect();
            let file = basename_of(&sn.file);
            ranked.push(RankedSnippet {
                at: sn.at,
                row: SnippetRow {
                    file: if file.is_empty() {
                        sn.file.clone()
                    } else {
                        file.to_string()
                    },
                    lang: lang_of(&sn.file).to_string(),
                    start: 1,
                    agent: s.code.clone(),
                    lines,
                },
            });
        }
    }
    ranked.sort_by_key(|x| std::cmp::Reverse(x.at));
    let snippets: Vec<SnippetRow> = ranked.into_iter().take(12).map(|x| x.row).collect();

    let mut groups: Vec<RingGroup> = Vec::new();
    let mut ops: Vec<RingOp> = Vec::new();
    let mut nums: Vec<i64> = Vec::new();
    let mut sizes: Vec<usize> = Vec::new();
    let mut streaks: Vec<RingOp> = Vec::new();
    for s in &shown {
        for sn in &s.snippets {
            let lines: Vec<String> = sn
                .code
                .split('\n')
                .filter(|line| {
                    let trimmed = line.trim();
                    !trimmed.is_empty() && !junk_line(trimmed)
                })
                .map(|line| cap(line, 34))
                .take(14)
                .collect();
            if lines.len() < 2 {
                continue;
            }
            let file = basename_of(&sn.file);
            groups.push(RingGroup {
                file: if file.is_empty() {
                    sn.file.clone()
                } else {
                    file.to_string()
                },
                lines,
            });
            sizes.push(sn.code.len());
        }
        for c in &s.calls {
            if c.start != 0 && c.end != 0 {
                let ms = (c.end - c.start).max(0);
                ops.push(RingOp { ms, ok: !c.error });
                nums.push(ms);
            }
            if c.arg_bytes != 0 {
                sizes.push(c.arg_bytes);
            }
        }
        for g in &s.gaps {
            streaks.push(RingOp { ms: *g, ok: true });
        }
    }
    if groups.is_empty() {
        let mut by_tool: Vec<(String, Vec<String>)> = Vec::new();
        for s in &shown {
            for c in &s.calls {
                if c.label.is_empty() || c.label == c.name {
                    continue;
                }
                if let Some((_, arr)) = by_tool.iter_mut().find(|(name, _)| name == &c.name) {
                    arr.push(cap(&c.label, 34));
                } else {
                    by_tool.push((c.name.clone(), vec![cap(&c.label, 34)]));
                }
            }
        }
        for (name, arr) in by_tool {
            if arr.len() >= 2 {
                groups.push(RingGroup {
                    file: name,
                    lines: arr[arr.len() - 14..].to_vec(),
                });
            }
        }
    }

    fn tail<T>(items: Vec<T>, count: usize) -> Vec<T> {
        let start = items.len().saturating_sub(count);
        items.into_iter().skip(start).collect()
    }

    DashboardState {
        tasks,
        agents,
        workflows,
        links,
        snippets,
        overflow: list.len().saturating_sub(shown.len()),
        active: list.len(),
        rate: live.map(|l| l.rate(now)).unwrap_or(0.0),
        verbs: live.map(Live::verbs).unwrap_or_default(),
        served_from: served_from.to_string(),
        source: source.to_string(),
        ring: Ring {
            groups: tail(groups, 24),
            ops: tail(ops, 40),
            nums: tail(nums, 160),
            sizes: tail(sizes, 160),
            streaks: tail(streaks, 1400),
        },
        source_list: Vec::new(),
        epoch: String::new(),
    }
}

struct TaskIds {
    map: HashMap<String, String>,
    order: VecDeque<String>,
    counter: u64,
}

static TASK_IDS: OnceLock<Mutex<TaskIds>> = OnceLock::new();

/// Stable monotonic ids shared by every source, matching `tid` in core.mjs.
pub fn tid(key: &str) -> String {
    let mut g = TASK_IDS
        .get_or_init(|| {
            Mutex::new(TaskIds {
                map: HashMap::new(),
                order: VecDeque::new(),
                counter: 0,
            })
        })
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if g.map.len() > 20_000 {
        for _ in 0..5000 {
            let Some(old) = g.order.pop_front() else {
                break;
            };
            g.map.remove(&old);
        }
    }
    if let Some(existing) = g.map.get(key) {
        return existing.clone();
    }
    g.counter += 1;
    let id = format!("T-{}", pad(g.counter as usize, 3));
    g.map.insert(key.to_string(), id.clone());
    g.order.push_back(key.to_string());
    id
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn vocabulary_and_labels_match_node_contract() {
        assert_eq!(verb_for("read_file"), "build"); // anchored read regex intentionally excludes suffixes
        assert_eq!(verb_for("Read"), "read");
        assert_eq!(verb_for("exec_command"), "check");
        assert_eq!(verb_for("spawn_agent"), "review");
        assert_eq!(verb_for("apply_patch"), "build");
        assert_eq!(
            tool_label(
                "exec",
                &json!({"command":"cargo test --workspace","description":"  run   Rust tests  "})
            ),
            "run Rust tests"
        );
        assert_eq!(tool_label("exec", &json!("cmd: 'echo hi'")), "echo hi");
        assert_eq!(tool_label("tool", &json!(null)), "tool");
        assert_eq!(
            text_of(
                &json!([{"type":"input_text","text":"a"},{"type":"image","text":"ignore"},{"type":"output_text","text":"b"}])
            ),
            "a b"
        );
        assert_eq!(lang_of("src/main.ts"), "js");
        assert_eq!(to_ms(&json!(1700000000)), 1_700_000_000_000);
    }

    #[test]
    fn live_is_bounded_resumable_and_oldest_first() {
        let mut live = Live::default();
        for i in 0..450 {
            live.push(
                &LiveEventInput::new("check", format!("task {i}"), "tool"),
                "sid",
                "Agent",
                10_000 + i,
            );
        }
        let page = live.since(45);
        assert_eq!(page.len(), 200);
        assert_eq!(page[0].seq, 51);
        assert_eq!(page[199].seq, 250);
        assert_eq!(live.feed.len(), 400);
        assert_eq!(live.verbs().check, 400);
        // Rate uses the 4000-sample history, while /events only pages the last 400 feed rows.
        assert_eq!(live.rate(10_449), 7.5);
        assert_eq!(live.since(480).len(), 0);
    }

    #[test]
    fn codes_are_reused_only_after_release() {
        let mut codes = Codes::default();
        assert_eq!(codes.for_key("dsh:a"), "01");
        assert_eq!(codes.for_key("dsh:b"), "02");
        assert_eq!(codes.for_key("dsh:a"), "01");
        codes.release(&HashSet::from(["dsh:b".to_string()]));
        assert_eq!(codes.get("dsh:a"), "");
        assert_eq!(codes.for_key("dsh:c"), "01");
        assert_eq!(codes.get("dsh:b"), "02");
    }

    fn session(id: &str, mtime: i64, title: &str) -> Session {
        Session {
            src: "dsh".into(),
            id: id.into(),
            cwd: "D:\\AgentOpsDesk".into(),
            title: title.into(),
            mtime,
            turns: 1,
            done: 1,
            ..Default::default()
        }
    }

    #[test]
    fn aggregation_prioritizes_running_then_recent_and_builds_tasks() {
        let now = 1_000_000;
        let mut older = session("old", now - 5000, "older task");
        older.todos = vec![Todo {
            content: "write tests".into(),
            status: "in_progress".into(),
        }];
        let mut newer = session("new", now - 1000, "new task");
        newer.calls = vec![ToolCall {
            call_id: "call-1".into(),
            label: "cargo test".into(),
            name: "exec".into(),
            done: false,
            ..Default::default()
        }];
        newer.current = Some(0);
        let mut codes = Codes::default();
        let state = build_state(StateInput {
            sessions: &[older, newer],
            live: None,
            codes: &mut codes,
            active_ms: 60_000,
            ws_ms: 120_000,
            max_agents: 12,
            max_tasks: 240,
            served_from: "app",
            source: "all",
            now,
        });
        assert_eq!(state.agents[0].title, "new task");
        assert_eq!(state.tasks[0].name, "cargo test");
        assert_eq!(state.tasks[0].cur, Some(true));
        assert!(state.tasks[0].id.starts_with("T-"));
        assert_eq!(state.workflows[0].q, 0.98);
        assert_eq!(state.workflows[0].busy, Some(1));
    }
}
