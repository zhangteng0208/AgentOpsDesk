//! Read-only Codex adapter. Mirrors `app/sources/codex.mjs`:
//!   * recursively discovers `*.jsonl` under every configured root;
//!   * caches the owning session id per file and merges rollouts by session id;
//!   * folds messages, turns, tool calls and write/patch snippets;
//!   * emits incremental live-feed rows from each session's `seen_seq` cursor.
//!
//! The only clock used by the adapter is the explicit `now` passed to `scan`,
//! `stats` and `refresh_groups`; this keeps polling deterministic in tests.

use super::Emission;
use crate::core::{LiveEventInput, text_of, to_ms, tool_label, trunc, verb_for};
use crate::models::{Failure, Message, Session, Snippet, ToolCall};
use regex::Regex;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::SystemTime;

/* ---------------- JS-compatible coercions ---------------- */

/// JavaScript truthiness for JSON values (`[]` and `{}` are truthy).
fn is_truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

fn number_to_js_string(n: &serde_json::Number) -> String {
    if let Some(i) = n.as_i64() {
        return i.to_string();
    }
    if let Some(u) = n.as_u64() {
        return u.to_string();
    }
    match n.as_f64() {
        Some(f) => {
            if f == 0.0 {
                "0".to_string()
            } else {
                f.to_string()
            }
        }
        None => n.to_string(),
    }
}

/// `String(value)` for a JSON value.
fn js_string(v: &Value) -> String {
    match v {
        Value::Null => "null".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => number_to_js_string(n),
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| {
                if item.is_null() {
                    String::new()
                } else {
                    js_string(item)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

/// `String(value || fallback)`.
fn js_string_or(v: Option<&Value>, fallback: &str) -> String {
    match v {
        Some(x) if is_truthy(Some(x)) => js_string(x),
        _ => fallback.to_string(),
    }
}

fn js_trim(s: &str) -> &str {
    // String.prototype.trim also strips a leading BOM; char::is_whitespace does not.
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

fn json_arguments(p: &Map<String, Value>) -> &Value {
    static NULL: Value = Value::Null;
    match p.get("arguments") {
        Some(v) if !v.is_null() => v,
        _ => p.get("input").unwrap_or(&NULL),
    }
}

fn empty_payload() -> &'static Map<String, Value> {
    static EMPTY: OnceLock<Map<String, Value>> = OnceLock::new();
    EMPTY.get_or_init(Map::new)
}

/// `e.payload || {}` followed by property access; non-object payloads expose no
/// named JSON fields, so they behave like an empty payload here.
fn payload_of(event: &Value) -> &Map<String, Value> {
    event
        .get("payload")
        .and_then(Value::as_object)
        .unwrap_or_else(|| empty_payload())
}

fn output_text(p: &Map<String, Value>) -> String {
    match p.get("output") {
        Some(Value::String(s)) => s.clone(),
        other => text_of(other.unwrap_or(&Value::Null)),
    }
}

/// `Buffer.byteLength(typeof raw === 'string' ? raw : JSON.stringify(raw || ''), 'utf8')`.
fn arg_bytes(raw: &Value) -> usize {
    match raw {
        Value::String(s) => s.len(),
        _ if is_truthy(Some(raw)) => raw.to_string().len(),
        // JSON.stringify('') === '""'
        _ => 2,
    }
}

/* ---------------- regex helpers ---------------- */

fn compiled(slot: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    slot.get_or_init(|| Regex::new(pattern).expect("valid codex regex"))
}

/// `String.prototype.replace(/\s+/g, ' ').trim()`.
fn collapse_ws(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Shorter version of `short_reason` in the legacy adapter: the displayed
/// reason is limited to 46 UTF-16 units (including the ellipsis).
pub fn short_reason(text: &str) -> String {
    static CODE: OnceLock<Regex> = OnceLock::new();
    static PREFIX: OnceLock<Regex> = OnceLock::new();
    let code_re = compiled(
        &CODE,
        r"(?i)(?:process\s+)?exit(?:ed)?\s*(?:with\s*)?code[:\s]*(\d+)",
    );
    let prefix_re = compiled(
        &PREFIX,
        r"(?i)^(?:process\s+)?exit(?:ed)?\s*(?:with\s*)?code[:\s]*\d+\s*[:：-]?\s*",
    );
    let mut s = collapse_ws(text);
    let code = code_re
        .captures(&s)
        .map(|m| m[1].to_string())
        .unwrap_or_default();
    s = prefix_re.replace(&s, "").into_owned();
    if !s.is_empty() && !code.is_empty() {
        s = format!("exit {code} · {s}");
    } else if s.is_empty() && !code.is_empty() {
        s = format!("exit {code}");
    }
    if s.is_empty() {
        return s;
    }
    if s.encode_utf16().count() > 46 {
        let mut out: String = s.chars().take(45).collect();
        out.push('…');
        out
    } else {
        s
    }
}

/// Does a tool output look like a failure?
pub fn out_is_error(text: &str) -> bool {
    static JSON_EXIT: OnceLock<Regex> = OnceLock::new();
    static EXIT_CODE: OnceLock<Regex> = OnceLock::new();
    static FAILED_START: OnceLock<Regex> = OnceLock::new();
    static FAILED_ANY: OnceLock<Regex> = OnceLock::new();

    let json_exit = compiled(&JSON_EXIT, r#""exit_code":\s*(-?\d+)"#);
    if let Some(m) = json_exit.captures(text) {
        return m[1].parse::<f64>().map(|n| n != 0.0).unwrap_or(false);
    }
    let exit_code = compiled(
        &EXIT_CODE,
        r"(?i)(?:process\s+)?exit(?:ed)?\s*(?:with\s*)?code[:\s]\s*(-?\d+)",
    );
    if let Some(m) = exit_code.captures(text) {
        return m[1].parse::<f64>().map(|n| n != 0.0).unwrap_or(false);
    }
    let failed_start = compiled(&FAILED_START, r"(?i)^\s*(?:failed|error)\b");
    if failed_start.is_match(text) {
        return true;
    }
    let failed_any = compiled(
        &FAILED_ANY,
        r"(?i)\b(?:failed to|error:|exception|traceback)\b",
    );
    // JS uses s.slice(0, 300); scalar count is identical for ASCII payloads.
    let head: String = text.chars().take(300).collect();
    failed_any.is_match(&head)
}

/// Extract `{file, code}` from write/edit/create/apply_patch arguments.
pub fn snippet_of(name: &str, raw: &Value) -> Option<(String, String)> {
    static PATCH_FILE: OnceLock<Regex> = OnceLock::new();
    let lower = name.to_ascii_lowercase();
    if !["patch", "write", "edit", "create"]
        .iter()
        .any(|needle| lower.contains(needle))
    {
        return None;
    }

    let body = match raw {
        Value::String(s) => s.clone(),
        _ if is_truthy(Some(raw)) => raw.to_string(),
        _ => "\"\"".to_string(), // JSON.stringify('')
    };
    if body.is_empty() || body.encode_utf16().count() < 20 {
        return None;
    }

    let patch_re = compiled(&PATCH_FILE, r"\*\*\* (?:Add|Update) File:\s*(.+)");
    if let Some(m) = patch_re.captures(&body) {
        let file = js_trim(&m[1]).to_string();
        let code: String = body.chars().take(8000).collect();
        return Some((file, code));
    }

    let parsed: Option<Value> = match raw {
        Value::String(s) => serde_json::from_str::<Value>(s).ok(),
        other => Some(other.clone()),
    };
    let a = parsed.as_ref()?;
    if !is_truthy(Some(a)) {
        return None;
    }
    let map = a.as_object()?;
    let code_value = map
        .get("content")
        .filter(|v| !v.is_null())
        .or_else(|| map.get("new_string").filter(|v| !v.is_null()));
    let code = code_value.map(js_string).unwrap_or_default();
    if code.is_empty() || js_trim(&code).is_empty() {
        return None;
    }
    let file_value = map
        .get("file_path")
        .filter(|v| is_truthy(Some(v)))
        .or_else(|| map.get("path").filter(|v| is_truthy(Some(v))));
    let file = match file_value {
        Some(v) => js_string(v),
        None => name.to_string(),
    };
    Some((file, code))
}

/// Strip Codex-injected wrapper blocks before treating a user message as human.
pub fn is_real_user_text(t: &str) -> bool {
    static ENV: OnceLock<Regex> = OnceLock::new();
    static INSTRUCTIONS: OnceLock<Regex> = OnceLock::new();
    static WRAPPED: OnceLock<Regex> = OnceLock::new();
    let s = js_trim(t);
    if s.is_empty() {
        return false;
    }
    let env = compiled(
        &ENV,
        r"(?is)^<environment_context>.*</environment_context>$",
    );
    if env.is_match(s) {
        return false;
    }
    let instructions = compiled(&INSTRUCTIONS, r"(?i)^<user_instructions>");
    if instructions.is_match(s) {
        return false;
    }
    let wrapped = compiled(&WRAPPED, r"(?is)^<[a-z_]+>.*</[a-z_]+>$");
    !(s.encode_utf16().count() < 2000 && wrapped.is_match(s))
}

/* ---------------- JSONL parsing ---------------- */

fn parse_lines(buf: &[u8]) -> Vec<Value> {
    let text = String::from_utf8_lossy(buf);
    let mut out = Vec::new();
    for line in text.split('\n') {
        let line = js_trim(line);
        if line.is_empty() {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<Value>(line) {
            // `JSON.parse` may return null / number / string / array; only
            // plain objects are structurally valid event rows.
            if v.is_object() {
                out.push(v);
            }
        }
    }
    out
}

fn ordinal_number(event: &Value) -> f64 {
    let value = match event.get("ordinal") {
        Some(v) if is_truthy(Some(v)) => js_to_number(v),
        _ => 0.0,
    };
    if value.is_nan() { 0.0 } else { value }
}

fn js_to_number(v: &Value) -> f64 {
    match v {
        Value::Null => 0.0,
        Value::Bool(b) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Value::Number(n) => n.as_f64().unwrap_or(0.0),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                0.0
            } else if let Some(hex) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
                u64::from_str_radix(hex, 16)
                    .map(|n| n as f64)
                    .unwrap_or(f64::NAN)
            } else {
                t.parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        Value::Array(items) => match items.as_slice() {
            [] => 0.0,
            [one] => js_to_number(one),
            _ => f64::NAN,
        },
        Value::Object(_) => f64::NAN,
    }
}

/// `basename` as implemented by `node:path` on Windows, which treats both slash
/// styles as separators. A bare drive/root yields an empty string.
fn basename_win(path: &str) -> String {
    let trimmed = path.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return String::new();
    }
    let leaf = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed);
    let bytes = leaf.as_bytes();
    if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return String::new();
    }
    leaf.to_string()
}

fn trim_tail<T>(items: &mut Vec<T>, max: usize) -> usize {
    if items.len() > max {
        let drop = items.len() - max;
        items.drain(..drop);
        drop
    } else {
        0
    }
}

/* ---------------- folding ---------------- */

/// Fold sorted Codex JSONL events into the dashboard session shape.
pub fn fold_session(id: &str, events: &[Value], mtime: i64) -> Session {
    let mut s = Session {
        src: "codex".to_string(),
        id: id.to_string(),
        mtime,
        ..Default::default()
    };
    // Ordered like a JS Map<string, number>: updating an existing call id keeps
    // its original insertion position (which determines `current`).
    let mut open: Vec<(String, usize)> = Vec::new();
    let mut prev_t = 0i64;
    let mut title_from_user = String::new();

    for event in events {
        let p = payload_of(event);
        let t = to_ms(event.get("timestamp").unwrap_or(&Value::Null));
        if t > s.last_time {
            s.last_time = t;
        }
        if prev_t != 0 && t > prev_t {
            s.gaps.push((t - prev_t).min(600_000));
        }
        if t != 0 {
            prev_t = t;
        }

        let event_type = event.get("type").and_then(Value::as_str).unwrap_or("");
        match event_type {
            "session_meta" => {
                if let Some(v) = p.get("cwd").filter(|v| is_truthy(Some(v))) {
                    s.cwd = js_string(v);
                }
                if let Some(v) = p.get("parent_thread_id").filter(|v| is_truthy(Some(v))) {
                    s.parent = js_string(v);
                    s.depth = 1;
                }
                continue;
            }
            "event_msg" => {
                match p.get("type").and_then(Value::as_str) {
                    Some("task_started") => {
                        s.turns += 1;
                        s.open_step = Some(s.turns as i64);
                    }
                    Some("task_complete") | Some("turn_aborted") => {
                        s.open_step = None;
                    }
                    _ => {}
                }
                continue;
            }
            "response_item" => {}
            _ => continue,
        }

        match p.get("type").and_then(Value::as_str).unwrap_or("") {
            "message" => {
                let text = text_of(p.get("content").unwrap_or(&Value::Null));
                if text.is_empty() {
                    continue;
                }
                match p.get("role").and_then(Value::as_str) {
                    Some("user") => {
                        if is_real_user_text(&text) {
                            s.msgs.push(Message {
                                role: "user".to_string(),
                                text: text.clone(),
                            });
                            if title_from_user.is_empty() {
                                title_from_user = text;
                            }
                        }
                    }
                    Some("assistant") => {
                        s.msgs.push(Message {
                            role: "assistant".to_string(),
                            text,
                        });
                    }
                    _ => {}
                }
            }
            "agent_message" => {
                let mut text = text_of(p.get("message").unwrap_or(&Value::Null));
                if text.is_empty() {
                    text = text_of(p.get("content").unwrap_or(&Value::Null));
                }
                if text.is_empty() {
                    text = js_string_or(p.get("text"), "");
                }
                if !text.is_empty() {
                    s.msgs.push(Message {
                        role: "assistant".to_string(),
                        text,
                    });
                }
            }
            "function_call" | "custom_tool_call" => {
                let raw = json_arguments(p);
                let call_id = js_string_or(p.get("call_id"), "");
                let name = js_string_or(p.get("name"), "tool");
                let label = tool_label(&name, raw);
                let bytes = arg_bytes(raw);
                let idx = s.calls.len();
                s.calls.push(ToolCall {
                    call_id: call_id.clone(),
                    name: name.clone(),
                    label,
                    start: t,
                    end: 0,
                    done: false,
                    error: false,
                    arg_bytes: bytes,
                    reason: String::new(),
                });
                if !call_id.is_empty() {
                    if let Some(slot) = open.iter_mut().find(|(key, _)| key == &call_id) {
                        slot.1 = idx;
                    } else {
                        open.push((call_id, idx));
                    }
                }
                if let Some((file, code)) = snippet_of(&name, raw) {
                    s.snippets.push(Snippet { file, code, at: t });
                }
            }
            "function_call_output" | "custom_tool_call_output" => {
                let txt = output_text(p);
                let key = js_string_or(p.get("call_id"), "");
                if let Some(pos) = open.iter().position(|(k, _)| k == &key) {
                    let (_, idx) = open.remove(pos);
                    let is_error = out_is_error(&txt);
                    let (name, label, call_end) = {
                        let c = &mut s.calls[idx];
                        c.done = true;
                        c.end = t;
                        c.error = is_error;
                        (c.name.clone(), c.label.clone(), c.end)
                    };
                    if is_error {
                        let reason = short_reason(&txt);
                        s.calls[idx].reason = reason.clone();
                        s.failed += 1;
                        s.last_fail = Some(Failure {
                            name,
                            label,
                            reason,
                            at: if call_end != 0 { call_end } else { t },
                        });
                    } else {
                        s.done += 1;
                    }
                }
            }
            _ => {}
        }
    }

    s.current = open.last().map(|(_, idx)| *idx);

    if s.title.is_empty() {
        s.title = if !title_from_user.is_empty() {
            trunc(&title_from_user, 40)
        } else if !s.cwd.is_empty() {
            basename_win(&s.cwd)
        } else {
            s.id.chars().take(8).collect()
        };
    }

    if s.calls.len() > 400 {
        let drop = s.calls.len() - 400;
        s.calls.drain(..drop);
        if let Some(c) = s.current
            && c >= drop
        {
            s.current = Some(c - drop);
        }
        // If the pending call itself fell out of the retained window the JS
        // source keeps its dangling object reference, so `current` stays
        // truthy for `running()`. Keep that truthiness even though the old
        // index is no longer addressable in the truncated `calls` array.
    }
    trim_tail(&mut s.gaps, 800);
    trim_tail(&mut s.msgs, 40);
    trim_tail(&mut s.snippets, 8);
    s
}

/* ---------------- live feed ---------------- */

/// Convert one Codex event into a live-feed item, updating the per-source call
/// name lookup (bounded at 800 entries, cleared after the insert that overflows).
pub fn events_to_feed(
    event: &Value,
    call_names: &mut HashMap<String, String>,
) -> Option<LiveEventInput> {
    let p = payload_of(event);
    if event.get("type").and_then(Value::as_str) == Some("response_item") {
        match p.get("type").and_then(Value::as_str).unwrap_or("") {
            "message" => {
                let text = text_of(p.get("content").unwrap_or(&Value::Null));
                if text.is_empty() {
                    return None;
                }
                return match p.get("role").and_then(Value::as_str) {
                    Some("user") => {
                        if is_real_user_text(&text) {
                            Some(LiveEventInput::new("read", text, "msg"))
                        } else {
                            None
                        }
                    }
                    Some("assistant") => Some(LiveEventInput::new("review", text, "msg")),
                    _ => None,
                };
            }
            "agent_message" => {
                let mut text = text_of(p.get("message").unwrap_or(&Value::Null));
                if text.is_empty() {
                    text = text_of(p.get("content").unwrap_or(&Value::Null));
                }
                if text.is_empty() {
                    text = js_string_or(p.get("text"), "");
                }
                return if text.is_empty() {
                    None
                } else {
                    Some(LiveEventInput::new("review", text, "msg"))
                };
            }
            "function_call" | "custom_tool_call" => {
                let key = js_string_or(p.get("call_id"), "");
                let stored = js_string_or(p.get("name"), "命令");
                call_names.insert(key, stored);
                if call_names.len() > 800 {
                    call_names.clear();
                }
                let raw = json_arguments(p);
                let label_name = js_string_or(p.get("name"), "tool");
                let verb_name = js_string_or(p.get("name"), "");
                return Some(LiveEventInput::new(
                    verb_for(&verb_name),
                    tool_label(&label_name, raw),
                    "tool",
                ));
            }
            "function_call_output" | "custom_tool_call_output" => {
                let txt = output_text(p);
                if !out_is_error(&txt) {
                    return None;
                }
                let key = js_string_or(p.get("call_id"), "");
                let tool = call_names
                    .get(&key)
                    .cloned()
                    .unwrap_or_else(|| "命令".to_string());
                let reason = short_reason(&txt);
                let name = if reason.is_empty() {
                    format!("{tool} 失败")
                } else {
                    format!("{tool} · {reason}")
                };
                let mut item = LiveEventInput::new("check", name, "tool");
                item.ok = false;
                return Some(item);
            }
            _ => return None,
        }
    }
    if event.get("type").and_then(Value::as_str) == Some("event_msg")
        && p.get("type").and_then(Value::as_str) == Some("task_started")
    {
        return Some(LiveEventInput::new("read", "开始新一轮", "tool"));
    }
    None
}

/* ---------------- disk scanning ---------------- */

fn walk_jsonl(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let name = entry.file_name();
        let path = entry.path();
        if file_type.is_dir() {
            walk_jsonl(&path, out);
        } else if name.to_string_lossy().ends_with(".jsonl") {
            out.push(path);
        }
    }
}

fn mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn files_join(files: &[PathBuf]) -> String {
    files
        .iter()
        .map(|f| f.to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("|")
}

struct Group {
    files: Vec<PathBuf>,
    /// Stats of the last successfully decoded snapshot (`_mtime` / `_size`).
    decoded_mtime: Option<i64>,
    decoded_size: u64,
    session: Option<Session>,
}

impl Group {
    fn new(files: Vec<PathBuf>) -> Self {
        Self {
            files,
            decoded_mtime: None,
            decoded_size: 0,
            session: None,
        }
    }
}

pub struct CodexSource {
    roots: Vec<PathBuf>,
    active_ms: i64,
    groups: Vec<(String, Group)>,
    /// file -> sessionId; populated only after a successful read.
    file_owner: HashMap<PathBuf, String>,
    listed: bool,
    list_at: i64,
    reachable: bool,
    /// Cross-event call-id -> tool-name lookup used by failure feed rows.
    call_names: HashMap<String, String>,
}

impl CodexSource {
    pub fn new<I, P>(roots: I, active_ms: i64) -> Self
    where
        I: IntoIterator<Item = P>,
        P: AsRef<Path>,
    {
        Self {
            roots: roots
                .into_iter()
                .map(|root| root.as_ref().to_path_buf())
                .collect(),
            active_ms,
            groups: Vec::new(),
            file_owner: HashMap::new(),
            listed: false,
            list_at: 0,
            reachable: false,
            call_names: HashMap::new(),
        }
    }

    pub const fn id(&self) -> &'static str {
        "codex"
    }

    pub const fn name(&self) -> &'static str {
        "Codex"
    }

    pub const fn note(&self) -> &'static str {
        "OpenAI Codex 会话"
    }

    pub fn roots(&self) -> &[PathBuf] {
        &self.roots
    }

    pub fn path(&self) -> String {
        self.roots
            .iter()
            .map(|root| root.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join("  +  ")
    }

    pub fn available(&self) -> bool {
        self.reachable
    }

    pub fn file_count(&self) -> usize {
        self.groups.iter().map(|(_, group)| group.files.len()).sum()
    }

    /// Read the first non-empty line of a file once and cache the owning session
    /// id. A failed read is not cached and is retried on the next listing.
    fn read_owner(&mut self, file: &Path) -> Option<String> {
        if let Some(sid) = self.file_owner.get(file) {
            return Some(sid.clone());
        }
        let buf = fs::read(file).ok()?;
        let text = String::from_utf8_lossy(&buf);
        let first = text.split('\n').find(|line| !line.is_empty());
        let base = file
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let mut sid = base
            .strip_suffix(".jsonl")
            .unwrap_or(base.as_str())
            .to_string();
        if let Some(first) = first
            && let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(first)
            && let Some(payload) = obj.get("payload").and_then(Value::as_object)
        {
            let picked = payload
                .get("session_id")
                .filter(|v| is_truthy(Some(v)))
                .or_else(|| payload.get("id").filter(|v| is_truthy(Some(v))));
            if let Some(value) = picked {
                sid = js_string(value);
            }
        }
        self.file_owner.insert(file.to_path_buf(), sid.clone());
        Some(sid)
    }

    /// Re-list all roots immediately when `listed` is false or at most once per
    /// 5000 ms. Groups whose file list is unchanged keep their decoded session.
    fn refresh_groups(&mut self, now: i64) {
        if self.listed && now.saturating_sub(self.list_at) < 5000 {
            return;
        }
        self.list_at = now;
        let mut found = Vec::new();
        for root in &self.roots {
            walk_jsonl(root, &mut found);
        }
        self.reachable = !found.is_empty();

        let mut by_session: Vec<(String, Vec<PathBuf>)> = Vec::new();
        for file in found {
            let Some(sid) = self.read_owner(&file) else {
                continue;
            };
            if sid.is_empty() {
                continue;
            }
            if let Some((_, files)) = by_session.iter_mut().find(|(key, _)| key == &sid) {
                files.push(file);
            } else {
                by_session.push((sid, vec![file]));
            }
        }

        let mut old_groups: HashMap<String, Group> = self.groups.drain(..).collect();
        let mut rebuilt = Vec::with_capacity(by_session.len());
        for (sid, files) in by_session {
            let unchanged = old_groups
                .get(&sid)
                .is_some_and(|old| files_join(&old.files) == files_join(&files));
            if unchanged {
                let mut old = old_groups.remove(&sid).expect("checked above");
                old.files = files;
                rebuilt.push((sid, old));
            } else {
                old_groups.remove(&sid);
                rebuilt.push((sid, Group::new(files)));
            }
        }
        self.groups = rebuilt;
        self.listed = true;
    }

    /// Decode one session group when its aggregate stat differs from the last
    /// decoded snapshot, returning only newly emitted live-feed rows.
    fn decode_group(&mut self, sid: &str, idx: usize, mtime: i64, size: u64) -> Vec<Emission> {
        let group = &self.groups[idx].1;
        if group.session.is_some()
            && group.decoded_mtime == Some(mtime)
            && group.decoded_size == size
        {
            return Vec::new();
        }
        let prev_seen = group.session.as_ref().map(|s| s.seen_seq);
        let files = group.files.clone();

        let mut events = Vec::new();
        for file in &files {
            if let Ok(buf) = fs::read(file) {
                events.extend(parse_lines(&buf));
            }
        }
        if events.is_empty() {
            return Vec::new();
        }
        events.sort_by(|a, b| {
            let ta = to_ms(a.get("timestamp").unwrap_or(&Value::Null));
            let tb = to_ms(b.get("timestamp").unwrap_or(&Value::Null));
            ta.cmp(&tb).then_with(|| {
                ordinal_number(a)
                    .partial_cmp(&ordinal_number(b))
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
        });

        let mut session = fold_session(sid, &events, mtime);
        let short_name = trunc(&session.title, 8);
        let mut emissions = Vec::new();

        match prev_seen {
            Some(prev_seen) => {
                if prev_seen < events.len() as u64 {
                    for event in &events[prev_seen as usize..] {
                        if let Some(item) = events_to_feed(event, &mut self.call_names) {
                            emissions.push(Emission {
                                item,
                                sid: sid.to_string(),
                                name: short_name.clone(),
                            });
                        }
                    }
                }
            }
            None => {
                let tail_start = events.len().saturating_sub(80);
                let mut items = Vec::new();
                for event in &events[tail_start..] {
                    if let Some(item) = events_to_feed(event, &mut self.call_names) {
                        items.push(item);
                    }
                }
                let emit_start = items.len().saturating_sub(10);
                for item in items.into_iter().skip(emit_start) {
                    emissions.push(Emission {
                        item,
                        sid: sid.to_string(),
                        name: short_name.clone(),
                    });
                }
            }
        }

        session.seen_seq = events.len() as u64;
        let group = &mut self.groups[idx].1;
        group.session = Some(session);
        group.decoded_mtime = Some(mtime);
        group.decoded_size = size;
        emissions
    }

    /// Re-list (subject to the 5 s interval), decode active/busy groups, and on
    /// `warmup` also decode the three most recently modified stale groups.
    pub fn scan(&mut self, warmup: bool, now: i64) -> Vec<Emission> {
        self.refresh_groups(now);
        let mut stale: Vec<(usize, i64, u64)> = Vec::new();
        let mut emissions = Vec::new();

        for idx in 0..self.groups.len() {
            let mut mtime = 0i64;
            let mut size = 0u64;
            let mut ok = true;
            for file in &self.groups[idx].1.files {
                match fs::metadata(file) {
                    Ok(meta) => {
                        let m = mtime_ms(&meta);
                        if m > mtime {
                            mtime = m;
                        }
                        size = size.saturating_add(meta.len());
                    }
                    Err(_) => ok = false,
                }
            }
            if !ok || mtime == 0 {
                continue;
            }
            let was_busy = self.groups[idx]
                .1
                .session
                .as_ref()
                .is_some_and(Session::running);
            if now.saturating_sub(mtime) > self.active_ms && !was_busy {
                stale.push((idx, mtime, size));
                continue;
            }
            let sid = self.groups[idx].0.clone();
            emissions.extend(self.decode_group(&sid, idx, mtime, size));
        }

        if warmup && !stale.is_empty() {
            // Stable descending mtime sort, like Array.prototype.sort.
            stale.sort_by_key(|x| std::cmp::Reverse(x.1));
            for (idx, mtime, size) in stale.into_iter().take(3) {
                let sid = self.groups[idx].0.clone();
                emissions.extend(self.decode_group(&sid, idx, mtime, size));
            }
        }
        emissions
    }

    /// Folded sessions in session-group insertion order (file discovery order).
    pub fn sessions(&self) -> Vec<Session> {
        self.groups
            .iter()
            .filter_map(|(_, group)| group.session.clone())
            .collect()
    }

    /// `(sessions, active by mtime, running, files)`, using the supplied clock.
    pub fn stats(&self, now: i64) -> (usize, usize, usize, usize) {
        let mut sessions = 0;
        let mut active = 0;
        let mut running = 0;
        let mut files = 0;
        for (_, group) in &self.groups {
            files += group.files.len();
            if let Some(session) = &group.session {
                sessions += 1;
                if now.saturating_sub(session.mtime) < self.active_ms {
                    active += 1;
                }
                if session.running() {
                    running += 1;
                }
            }
        }
        (sessions, active, running, files)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs::File;
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Duration, UNIX_EPOCH};

    fn now_real() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let dir = std::env::temp_dir().join(format!(
                "codex-rs-test-{}-{}-{}-{}",
                std::process::id(),
                now_real(),
                n,
                tag
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn put(path: &Path, content: &str, mtime: i64) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        let mut file = File::create(path).unwrap();
        file.write_all(content.as_bytes()).unwrap();
        file.set_modified(UNIX_EPOCH + Duration::from_millis(mtime as u64))
            .unwrap();
    }

    fn append(path: &Path, content: &str, mtime: i64) {
        let mut file = fs::OpenOptions::new().append(true).open(path).unwrap();
        file.write_all(content.as_bytes()).unwrap();
        file.set_modified(UNIX_EPOCH + Duration::from_millis(mtime as u64))
            .unwrap();
    }

    fn reset_mtime(path: &Path, mtime: i64) {
        let file = File::options().write(true).open(path).unwrap();
        file.set_modified(UNIX_EPOCH + Duration::from_millis(mtime as u64))
            .unwrap();
    }

    fn jsonl(rows: &[Value]) -> String {
        let mut out = rows
            .iter()
            .map(|v| v.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        out.push('\n');
        out
    }

    fn event(ts: i64, ty: &str, payload: Value) -> Value {
        json!({"timestamp": ts, "type": ty, "payload": payload})
    }

    fn user_message(ts: i64, text: &str) -> Value {
        event(
            ts,
            "response_item",
            json!({"type": "message", "role": "user", "content": text}),
        )
    }

    #[test]
    fn parse_lines_skips_non_objects_and_bad_json() {
        let raw = "\u{feff}{\"a\":1}\r\n\n  null \n42\n\"text\"\n[1,2]\ntrue\n{broken\n{\"b\":{\"c\":2}}\n";
        let events = parse_lines(raw.as_bytes());
        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["a"], 1);
        assert_eq!(events[1]["b"]["c"], 2);
    }

    #[test]
    fn short_reason_keeps_exit_code_and_truncates() {
        assert_eq!(short_reason(""), "");
        assert_eq!(short_reason("  \n\t "), "");
        assert_eq!(
            short_reason("Process exited with code 7: tests failed\nmore"),
            "exit 7 · tests failed more"
        );
        assert_eq!(short_reason("exit code 3"), "exit 3");
        assert_eq!(short_reason("exited with code 9: boom"), "exit 9 · boom");
        let long = "x".repeat(60);
        let got = short_reason(&format!("Process exited with code 2: {long}"));
        assert_eq!(got, format!("exit 2 · {}", "x".repeat(36)) + "…");
        assert_eq!(got.chars().count(), 46);
        // Header alone is stripped and replaced by the compact exit code.
        assert_eq!(short_reason("EXITED WITH CODE: 12:  "), "exit 12");
    }

    #[test]
    fn error_detection_prefers_exit_codes_then_text_markers() {
        assert!(!out_is_error("ok"));
        assert!(!out_is_error("Process exited with code 0"));
        assert!(out_is_error("Process exited with code 7"));
        assert!(out_is_error("exit code -1"));
        assert!(!out_is_error("{\"exit_code\": 0}"));
        assert!(out_is_error("{\"exit_code\": 2}"));
        assert!(out_is_error("{\"exit_code\":-3}"));
        assert!(out_is_error("failed to compile"));
        assert!(out_is_error("  Error: boom"));
        assert!(out_is_error("prefix exception happened"));
        assert!(out_is_error("Traceback (most recent call last)"));
        assert!(out_is_error("x error:boom"));
        assert!(!out_is_error("x error: boom"));
        // Only the first 300 characters are scanned for the soft markers.
        let late = format!("{}failed to compile", "a".repeat(400));
        assert!(!out_is_error(&late));
    }

    #[test]
    fn snippet_extraction_covers_patch_json_and_bounds() {
        assert_eq!(snippet_of("read", &json!("x".repeat(50))), None);
        assert_eq!(snippet_of("write", &json!("short")), None);
        let patch = "*** Begin Patch\n*** Add File: src/foo.rs\n+fn main() {}\n*** End Patch\n";
        let (file, code) = snippet_of("apply_patch", &json!(patch)).unwrap();
        assert_eq!(file, "src/foo.rs");
        assert_eq!(code, patch);
        let update =
            "*** Begin Patch\n*** Update File:   src/lib.rs  \n@@\n-old\n+new\n*** End Patch\n";
        assert_eq!(
            snippet_of("apply_patch", &json!(update)).unwrap().0,
            "src/lib.rs"
        );
        let big = format!("*** Add File: big.txt\n{}", "x".repeat(9000));
        let (_, capped) = snippet_of("apply_patch", &json!(big)).unwrap();
        assert_eq!(capped.chars().count(), 8000);

        let args =
            json!({"file_path":"src/main.rs","content":"fn main() {\n    println!(\"hi\");\n}\n"});
        let (file, code) = snippet_of("write", &json!(args.to_string())).unwrap();
        assert_eq!(file, "src/main.rs");
        assert_eq!(code, args["content"].as_str().unwrap());
        let (file, code) = snippet_of(
            "edit",
            &json!({"path":"src/lib.rs","new_string":"pub fn x() {}"}),
        )
        .unwrap();
        assert_eq!(file, "src/lib.rs");
        assert_eq!(code, "pub fn x() {}");
        let (file, code) = snippet_of(
            "edit",
            &json!({"file_path":"a.rs","content":null,"new_string":"let x = 1;"}),
        )
        .unwrap();
        assert_eq!(file, "a.rs");
        assert_eq!(code, "let x = 1;");
        let (file, code) = snippet_of(
            "write",
            &json!({"file_path":"a.txt","padding":"xxxxxxxx","content":0}),
        )
        .unwrap();
        assert_eq!((file.as_str(), code.as_str()), ("a.txt", "0"));
        assert_eq!(
            snippet_of("write", &json!({"file_path":"a.rs","content":"   \n\t"})),
            None
        );
        assert_eq!(
            snippet_of("write", &json!("not json but this is long enough")),
            None
        );
        assert_eq!(
            snippet_of("create", &json!("this string is just under")),
            None
        );
    }

    #[test]
    fn real_user_text_filters_injected_wrappers() {
        assert!(!is_real_user_text("   "));
        assert!(is_real_user_text("fix the bug"));
        assert!(!is_real_user_text(
            "<environment_context>repo</environment_context>"
        ));
        assert!(!is_real_user_text(
            "<ENVIRONMENT_CONTEXT>\nanything\n</environment_context>"
        ));
        assert!(!is_real_user_text("<user_instructions>be nice"));
        assert!(!is_real_user_text(
            "<system_reminder>short</system_reminder>"
        ));
        assert!(is_real_user_text(
            "please check <system_reminder>x</system_reminder> later"
        ));
        // Mismatched closing names still match the legacy lenient regex.
        assert!(!is_real_user_text("<foo>bar</baz>"));
        let huge = format!("<wrapper>{}</wrapper>", "x".repeat(2100));
        assert!(is_real_user_text(&huge));
        let short = format!("<wrapper>{}</wrapper>", "x".repeat(100));
        assert!(!is_real_user_text(&short));
    }

    fn sample_events() -> Vec<Value> {
        let base = 1_700_000_000_000i64;
        vec![
            event(
                base,
                "session_meta",
                json!({"cwd":"D:\\work\\demo","parent_thread_id":"parent-1"}),
            ),
            event(base + 1000, "event_msg", json!({"type":"task_started"})),
            event(
                base + 2000,
                "response_item",
                json!({"type":"message","role":"user","content":[{"type":"input_text","text":"Fix   the\n bridge"}]}),
            ),
            event(
                base + 3000,
                "response_item",
                json!({"type":"message","role":"user","content":"<environment_context>ignore</environment_context>"}),
            ),
            event(
                base + 4000,
                "response_item",
                json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":"working"}]}),
            ),
            event(
                base + 5000,
                "response_item",
                json!({"type":"agent_message","text":"done soon"}),
            ),
            event(
                base + 6000,
                "response_item",
                json!({"type":"function_call","name":"exec","call_id":"c1","arguments":"{\"cmd\":\"echo hi\"}"}),
            ),
            event(
                base + 7000,
                "response_item",
                json!({"type":"custom_tool_call","name":"apply_patch","call_id":"c2","input":"*** Begin Patch\n*** Add File: src/foo.rs\n+fn main() {}\n*** End Patch\n"}),
            ),
            event(
                base + 8000,
                "response_item",
                json!({"type":"function_call_output","call_id":"c1","output":{"exit_code":0,"stdout":"hi"}}),
            ),
            event(
                base + 9000,
                "response_item",
                json!({"type":"custom_tool_call_output","call_id":"c2","output":"Process exited with code 7: tests failed"}),
            ),
            event(base + 10_000, "event_msg", json!({"type":"task_complete"})),
        ]
    }

    #[test]
    fn fold_builds_full_session_shape_from_events() {
        let base = 1_700_000_000_000i64;
        let events = sample_events();
        let s = fold_session("sess-1", &events, base + 20_000);
        assert_eq!(s.src, "codex");
        assert_eq!(s.id, "sess-1");
        assert_eq!(s.cwd, "D:\\work\\demo");
        assert_eq!(s.parent, "parent-1");
        assert_eq!(s.depth, 1);
        assert_eq!(s.title, "Fix the bridge");
        assert_eq!(s.mtime, base + 20_000);
        assert_eq!(s.last_time, base + 10_000);
        assert_eq!(s.turns, 1);
        assert_eq!(s.open_step, None);
        assert_eq!(s.current, None);
        assert_eq!(s.gaps, vec![1000; 10]);
        assert_eq!(s.msgs.len(), 3);
        assert_eq!(s.msgs[0].role, "user");
        assert_eq!(s.msgs[0].text, "Fix   the\n bridge");
        assert_eq!(s.msgs[1].text, "working");
        assert_eq!(s.msgs[2].text, "done soon");

        assert_eq!(s.calls.len(), 2);
        let c1 = &s.calls[0];
        assert_eq!(c1.call_id, "c1");
        assert_eq!(c1.name, "exec");
        assert_eq!(c1.label, "echo hi");
        assert_eq!((c1.start, c1.end), (base + 6000, base + 8000));
        assert!(c1.done && !c1.error);
        assert_eq!(c1.arg_bytes, "{\"cmd\":\"echo hi\"}".len());
        assert_eq!(c1.reason, "");
        let c2 = &s.calls[1];
        assert_eq!(c2.name, "apply_patch");
        assert_eq!(c2.label, "apply_patch");
        assert_eq!((c2.start, c2.end), (base + 7000, base + 9000));
        assert!(c2.done && c2.error);
        assert_eq!(c2.reason, "exit 7 · tests failed");
        assert_eq!(s.done, 1);
        assert_eq!(s.failed, 1);
        let fail = s.last_fail.as_ref().unwrap();
        assert_eq!(fail.name, "apply_patch");
        assert_eq!(fail.label, "apply_patch");
        assert_eq!(fail.reason, "exit 7 · tests failed");
        assert_eq!(fail.at, base + 9000);

        assert_eq!(s.snippets.len(), 1);
        assert_eq!(s.snippets[0].file, "src/foo.rs");
        assert_eq!(s.snippets[0].at, base + 7000);
        assert!(s.snippets[0].code.starts_with("*** Begin Patch"));
        assert_eq!(s.todos.len(), 0);
        assert_eq!(s.seen_seq, 0);
    }

    #[test]
    fn fold_title_fallbacks_match_legacy_selection() {
        let s = fold_session(
            "1234567890abcdef",
            &[event(1, "session_meta", json!({"cwd":"D:\\work\\demo\\"}))],
            5,
        );
        assert_eq!(s.title, "demo");
        let s = fold_session(
            "1234567890abcdef",
            &[event(1, "session_meta", json!({"cwd":"/" }))],
            5,
        );
        assert_eq!(s.title, "");
        let s = fold_session("1234567890abcdef", &[], 5);
        assert_eq!(s.title, "12345678");
    }

    #[test]
    fn fold_turn_markers_and_backward_timestamps() {
        let t = 1_700_000_000_000i64;
        let events = vec![
            event(t + 1000, "event_msg", json!({"type":"task_started"})),
            event(t + 1500, "event_msg", json!({"type":"task_started"})),
            event(t + 1500, "event_msg", json!({"type":"task_complete"})),
            event(t + 900, "event_msg", json!({"type":"noop"})),
            event(t + 1200, "event_msg", json!({"type":"task_started"})),
            event(0, "event_msg", json!({"type":"turn_aborted"})),
            event(100, "event_msg", json!({"type":"noop"})),
        ];
        let s = fold_session("s", &events, 10);
        assert_eq!(s.turns, 3);
        assert_eq!(s.open_step, None);
        assert_eq!(s.last_time, t + 1500);
        assert_eq!(s.gaps, vec![500, 300]);

        let only_started = fold_session(
            "s",
            &[event(t + 10, "event_msg", json!({"type":"task_started"}))],
            10,
        );
        assert_eq!(only_started.open_step, Some(1));
        assert!(only_started.running());
    }

    #[test]
    fn fold_open_map_upserts_in_place_and_closes_latest_call() {
        let mut events = vec![
            event(
                10,
                "response_item",
                json!({"type":"function_call","name":"exec_command","call_id":"dup","arguments":"{\"cmd\":\"first\"}"}),
            ),
            event(
                20,
                "response_item",
                json!({"type":"function_call","name":"exec_command","call_id":"b","arguments":"{\"cmd\":\"second\"}"}),
            ),
            event(
                30,
                "response_item",
                json!({"type":"function_call","name":"exec_command","call_id":"dup","arguments":"{\"cmd\":\"third\"}"}),
            ),
        ];
        let s = fold_session("s", &events, 100);
        assert_eq!(s.calls.len(), 3);
        assert_eq!(s.calls[2].label, "third");
        // JS Map.set on an existing key preserves its insertion slot, so `b`
        // (slot 2) is the last open value even though `dup` was updated later.
        assert_eq!(s.current, Some(1));

        events.push(event(
            40,
            "response_item",
            json!({"type":"function_call_output","call_id":"dup","output":"ok"}),
        ));
        let s = fold_session("s", &events, 100);
        assert!(s.calls[2].done && !s.calls[2].error);
        assert!(!s.calls[0].done);
        assert!(!s.calls[1].done);
        assert_eq!(s.done, 1);
        assert_eq!(s.current, Some(1));

        events.push(event(50, "response_item", json!({"type":"function_call_output","call_id":"b","output":"Process exited with code 3"})));
        let s = fold_session("s", &events, 100);
        assert!(s.calls[1].error);
        assert_eq!(s.calls[1].reason, "exit 3");
        assert_eq!(s.done, 1);
        assert_eq!(s.failed, 1);
        assert_eq!(s.current, None);
    }

    #[test]
    fn fold_ignores_unmatched_or_duplicate_outputs_and_non_objects_payload() {
        let t = 1_700_000_000_000i64;
        let events = vec![
            event(
                t + 10,
                "response_item",
                json!({"type":"function_call_output","call_id":"missing","output":"failed to run"}),
            ),
            event(t + 20, "response_item", json!(null)),
            event(t + 30, "response_item", json!("not an object payload")),
            event(
                t + 40,
                "response_item",
                json!({"type":"function_call","call_id":"x","name":"exec","arguments":"echo hi"}),
            ),
            event(
                t + 50,
                "response_item",
                json!({"type":"function_call_output","call_id":"x","output":"ok"}),
            ),
            event(
                t + 60,
                "response_item",
                json!({"type":"function_call_output","call_id":"x","output":"failed to run"}),
            ),
        ];
        let s = fold_session("s", &events, 100);
        assert_eq!(s.done, 1);
        assert_eq!(s.failed, 0);
        assert!(s.last_fail.is_none());
        assert_eq!(s.calls.len(), 1);
        assert_eq!(s.calls[0].arg_bytes, "echo hi".len());
        assert_eq!(s.calls[0].start, t + 40);
        assert_eq!(s.calls[0].end, t + 50);
    }

    #[test]
    fn fold_keeps_only_bounded_tail_sections() {
        let mut events = Vec::new();
        for i in 0..45 {
            events.push(user_message(i * 100, &format!("m{i}")));
        }
        for i in 0..806 {
            events.push(event(100_000 + i * 10, "unknown", json!({"i": i})));
        }
        for i in 0..10 {
            let args =
                json!({"file_path": format!("f{i}.rs"), "content": format!("fn f{i}() {{}}\n")})
                    .to_string();
            events.push(event(
                200_000 + i * 10,
                "response_item",
                json!({"type":"function_call","name":"write","call_id":format!("w{i}"),"arguments":args}),
            ));
        }
        for i in 0..405 {
            events.push(event(
                300_000 + i * 10,
                "response_item",
                json!({"type":"function_call","name":"exec","call_id":format!("c{i}"),"arguments":"{}"}),
            ));
        }
        let s = fold_session("s", &events, 999);
        assert_eq!(s.title, "m0");
        assert_eq!(s.msgs.len(), 40);
        assert_eq!(s.msgs.first().unwrap().text, "m5");
        assert_eq!(s.msgs.last().unwrap().text, "m44");
        assert_eq!(s.gaps.len(), 800);
        assert_eq!(s.snippets.len(), 8);
        assert_eq!(s.snippets.first().unwrap().file, "f2.rs");
        assert_eq!(s.snippets.last().unwrap().file, "f9.rs");
        assert_eq!(s.snippets[0].code, "fn f2() {}\n");
        assert_eq!(s.calls.len(), 400);
        assert_eq!(s.calls.first().unwrap().call_id, "c5");
        assert_eq!(s.calls.last().unwrap().call_id, "c404");
        assert_eq!(s.current, Some(399));
    }

    #[test]
    fn fold_arg_bytes_matches_node_coercions() {
        let mk = |args: Value| {
            let mut payload = json!({"type":"function_call","name":"exec","call_id":"c"});
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("arguments".into(), args);
            }
            fold_session("s", &[event(1, "response_item", payload)], 5)
                .calls
                .remove(0)
                .arg_bytes
        };
        assert_eq!(mk(json!("你好")), 6);
        assert_eq!(mk(json!("{\"cmd\":\"hi\"}")), 12);
        assert_eq!(mk(json!(0)), 2);
        assert_eq!(mk(json!(5)), 1);
        assert_eq!(mk(json!(false)), 2);
        assert_eq!(mk(json!(true)), 4);
        assert_eq!(mk(json!([])), 2);
        assert_eq!(mk(json!({"a":1})), 7);
        // Missing `arguments` and `input` behaves like JSON.stringify('') => 2.
        let no_args = json!({"type":"function_call","name":"exec","call_id":"c"});
        let s = fold_session("s", &[event(1, "response_item", no_args)], 5);
        assert_eq!(s.calls[0].arg_bytes, 2);
    }

    #[test]
    fn feed_maps_messages_calls_failures_and_turns() {
        let mut names = HashMap::new();
        let real = events_to_feed(&user_message(1, "  hello  "), &mut names).unwrap();
        assert_eq!(
            (
                real.verb.as_str(),
                real.name.as_str(),
                real.kind.as_str(),
                real.ok
            ),
            ("read", "hello", "msg", true)
        );
        assert!(
            events_to_feed(
                &user_message(1, "<environment_context>x</environment_context>"),
                &mut names
            )
            .is_none()
        );
        let assistant = events_to_feed(
            &event(1, "response_item", json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":"done"}]})),
            &mut names,
        )
        .unwrap();
        assert_eq!(
            (
                assistant.verb.as_str(),
                assistant.name.as_str(),
                assistant.kind.as_str()
            ),
            ("review", "done", "msg")
        );
        assert!(
            events_to_feed(
                &event(
                    1,
                    "response_item",
                    json!({"type":"message","role":"system","content":"x"})
                ),
                &mut names
            )
            .is_none()
        );
        assert!(events_to_feed(&user_message(1, "   "), &mut names).is_none());

        let agent = events_to_feed(
            &event(
                2,
                "response_item",
                json!({"type":"agent_message","content":"from content"}),
            ),
            &mut names,
        )
        .unwrap();
        assert_eq!(
            (agent.verb.as_str(), agent.name.as_str()),
            ("review", "from content")
        );
        let agent = events_to_feed(
            &event(
                2,
                "response_item",
                json!({"type":"agent_message","message":"from message","content":"ignored"}),
            ),
            &mut names,
        )
        .unwrap();
        assert_eq!(agent.name, "from message");

        let call = events_to_feed(
            &event(3, "response_item", json!({"type":"function_call","name":"exec_command","call_id":"c1","arguments":"{\"cmd\":\"cargo test\"}"})),
            &mut names,
        )
        .unwrap();
        assert_eq!(
            (
                call.verb.as_str(),
                call.name.as_str(),
                call.kind.as_str(),
                call.ok
            ),
            ("check", "cargo test", "tool", true)
        );
        assert_eq!(names.get("c1").map(String::as_str), Some("exec_command"));

        // Successful outputs are intentionally omitted from the feed.
        assert!(
            events_to_feed(
                &event(
                    4,
                    "response_item",
                    json!({"type":"function_call_output","call_id":"c1","output":"ok"})
                ),
                &mut names,
            )
            .is_none()
        );
        let fail = events_to_feed(
            &event(5, "response_item", json!({"type":"custom_tool_call_output","call_id":"c1","output":"Process exited with code 7: tests failed\nmore"})),
            &mut names,
        )
        .unwrap();
        assert_eq!(fail.verb, "check");
        assert_eq!(fail.kind, "tool");
        assert!(!fail.ok);
        assert_eq!(fail.name, "exec_command · exit 7 · tests failed more");

        // Unknown ids fall back to the generic Chinese tool label.
        let unknown = events_to_feed(
            &event(
                6,
                "response_item",
                json!({"type":"function_call_output","call_id":"nope","output":"failed"}),
            ),
            &mut names,
        )
        .unwrap();
        assert_eq!(unknown.name, "命令 · failed");
        assert!(!unknown.ok);

        // Missing/falsy name: label uses `tool`, failure lookup uses `命令`, verb defaults to build.
        let unnamed = events_to_feed(
            &event(
                7,
                "response_item",
                json!({"type":"custom_tool_call","call_id":"anon","input":"echo"}),
            ),
            &mut names,
        )
        .unwrap();
        assert_eq!(
            (
                unnamed.verb.as_str(),
                unnamed.name.as_str(),
                unnamed.kind.as_str()
            ),
            ("build", "tool", "tool")
        );
        assert_eq!(names.get("anon").map(String::as_str), Some("命令"));

        let started = events_to_feed(
            &event(8, "event_msg", json!({"type":"task_started"})),
            &mut names,
        )
        .unwrap();
        assert_eq!(
            (
                started.verb.as_str(),
                started.name.as_str(),
                started.kind.as_str(),
                started.ok
            ),
            ("read", "开始新一轮", "tool", true)
        );
        assert!(
            events_to_feed(
                &event(9, "event_msg", json!({"type":"task_complete"})),
                &mut names
            )
            .is_none()
        );
        assert!(events_to_feed(&event(9, "session_meta", json!({})), &mut names).is_none());
        assert!(
            events_to_feed(
                &event(9, "response_item", json!({"type":"reasoning","text":"x"})),
                &mut names
            )
            .is_none()
        );
    }

    #[test]
    fn feed_call_name_cache_clears_after_801st_insert() {
        let mut names = HashMap::new();
        for i in 0..800 {
            let ev = event(
                i,
                "response_item",
                json!({"type":"function_call","name":format!("tool{i}"),"call_id":format!("id{i}")}),
            );
            assert!(events_to_feed(&ev, &mut names).is_some());
        }
        assert_eq!(names.len(), 800);
        assert_eq!(names.get("id0").map(String::as_str), Some("tool0"));
        let overflow = event(
            800,
            "response_item",
            json!({"type":"function_call","name":"tool800","call_id":"id800"}),
        );
        assert!(events_to_feed(&overflow, &mut names).is_some());
        assert_eq!(names.len(), 0);
        assert_eq!(names.get("id799"), None);
        let fail = events_to_feed(
            &event(
                801,
                "response_item",
                json!({"type":"function_call_output","call_id":"id800","output":"exit code 9"}),
            ),
            &mut names,
        )
        .unwrap();
        assert_eq!(fail.name, "命令 · exit 9");
    }

    #[test]
    fn scan_discovers_recurses_groups_and_emits_backfill() {
        let tmp = TempDir::new("group");
        let root1 = tmp.path().join("root1");
        let root2 = tmp.path().join("root2");
        let now = 1_700_000_000_000i64;
        let a = root1.join("sessions/2026/01/02/rollout-a.jsonl");
        let b = root1.join("archived_sessions/rollout-b.jsonl");
        let c = root2.join("nested/rollout-c.jsonl");
        let rows_a = vec![
            event(
                now - 5000,
                "session_meta",
                json!({"session_id":"sess-1","cwd":"D:\\work\\demo"}),
            ),
            event(now - 4900, "event_msg", json!({"type":"task_started"})),
            user_message(now - 4800, "hello first task"),
            event(
                now - 4700,
                "response_item",
                json!({"type":"function_call","name":"exec_command","call_id":"c1","arguments":"{\"cmd\":\"echo hi\"}"}),
            ),
        ];
        let rows_b = vec![
            event(
                now - 4650,
                "session_meta",
                json!({"session_id":"sess-1","cwd":"D:\\work\\demo"}),
            ),
            event(
                now - 4600,
                "response_item",
                json!({"type":"function_call_output","call_id":"c1","output":"ok"}),
            ),
            user_message(now - 4500, "follow up"),
            event(
                now - 4400,
                "response_item",
                json!({"type":"function_call","name":"exec_command","call_id":"c2","arguments":"{\"cmd\":\"cargo test\"}"}),
            ),
            event(
                now - 4300,
                "response_item",
                json!({"type":"function_call_output","call_id":"c2","output":"Process exited with code 7: tests failed"}),
            ),
        ];
        let rows_c = vec![user_message(now - 4200, "fallback owner")];
        put(&a, &jsonl(&rows_a), now - 1000);
        put(&b, &jsonl(&rows_b), now - 800);
        put(&c, &jsonl(&rows_c), now - 1200);
        put(&root1.join("nested/ignore.txt"), "not jsonl", now - 1000);
        put(&root1.join("nested/also.jsonl.bak"), "ignored", now - 1000);

        let roots = vec![
            root1.clone(),
            root2.clone(),
            tmp.path().join("missing-root"),
        ];
        let mut src = CodexSource::new(&roots, 60_000);
        assert_eq!(src.id(), "codex");
        assert_eq!(src.name(), "Codex");
        assert_eq!(src.note(), "OpenAI Codex 会话");
        assert_eq!(src.roots(), &roots[..]);
        assert_eq!(
            src.path(),
            format!(
                "{}  +  {}  +  {}",
                root1.display(),
                root2.display(),
                tmp.path().join("missing-root").display()
            )
        );
        assert!(!src.available());
        assert_eq!(src.stats(now), (0, 0, 0, 0));

        let emissions = src.scan(false, now);
        assert!(src.available());
        assert_eq!(src.file_count(), 3);
        assert_eq!(src.stats(now), (2, 2, 1, 3));

        let sessions = src.sessions();
        assert_eq!(sessions.len(), 2);
        let s1 = sessions
            .iter()
            .find(|s| s.id == "sess-1")
            .expect("grouped owner");
        assert_eq!(s1.cwd, "D:\\work\\demo");
        assert_eq!(s1.title, "hello first task");
        assert_eq!(s1.turns, 1);
        assert_eq!(s1.open_step, Some(1));
        assert!(s1.running());
        assert_eq!(s1.calls.len(), 2);
        assert_eq!((s1.done, s1.failed), (1, 1));
        assert_eq!(
            s1.last_fail.as_ref().unwrap().reason,
            "exit 7 · tests failed"
        );
        assert_eq!(s1.seen_seq, 9);
        assert_eq!(s1.mtime, now - 800); // max mtime across both rollout files
        let s2 = sessions
            .iter()
            .find(|s| s.id == "rollout-c")
            .expect("basename fallback owner");
        assert_eq!(s2.title, "fallback owner");
        assert_eq!(s2.seen_seq, 1);

        // Initial backfill: every feed row from the tail (fewer than 10 here).
        let s1_rows: Vec<&Emission> = emissions.iter().filter(|e| e.sid == "sess-1").collect();
        let s2_rows: Vec<&Emission> = emissions.iter().filter(|e| e.sid == "rollout-c").collect();
        assert_eq!(s2_rows.len(), 1);
        assert_eq!(s2_rows[0].name, "fallbac…");
        assert_eq!(s2_rows[0].item.verb, "read");
        assert_eq!(s2_rows[0].item.name, "fallback owner");
        let labels: Vec<&str> = s1_rows.iter().map(|e| e.item.name.as_str()).collect();
        assert_eq!(
            labels,
            vec![
                "开始新一轮",
                "hello first task",
                "echo hi",
                "follow up",
                "cargo test",
                "exec_command · exit 7 · tests failed",
            ]
        );
        // shortName is trunc(title, 8).
        assert!(s1_rows.iter().all(|e| e.name == "hello f…"));
        assert!(!s1_rows[5].item.ok);
        assert!(s1_rows[4].item.ok);
    }

    #[test]
    fn scan_incremental_uses_seen_seq_and_stat_cache() {
        let tmp = TempDir::new("incremental");
        let now = 1_700_000_000_000i64;
        let file = tmp.path().join("rollout-inc.jsonl");
        let initial = vec![
            json!({"timestamp":now-5000,"type":"session_meta","payload":{"session_id":"inc","cwd":"D:\\p"}}),
            user_message(now - 4900, "alpha"),
            event(
                now - 4800,
                "response_item",
                json!({"type":"function_call","name":"exec_command","call_id":"c1","arguments":"{\"cmd\":\"echo one\"}"}),
            ),
        ];
        let text = jsonl(&initial);
        put(&file, &text, now - 1000);
        let mut src = CodexSource::new([tmp.path().to_path_buf()], 60_000);
        let first = src.scan(false, now);
        assert_eq!(first.len(), 2);
        assert_eq!(src.stats(now), (1, 1, 1, 1));

        // Same stat as decoded snapshot => early return, no re-read/emission.
        assert!(src.scan(false, now).is_empty());

        // New bytes + new mtime: only events after prev seen_seq are emitted.
        let mut appended = Vec::new();
        appended.push(event(
            now - 4700,
            "response_item",
            json!({"type":"function_call_output","call_id":"c1","output":"ok"}),
        ));
        appended.push(user_message(now - 4600, "bravo"));
        appended.push(event(now - 4500, "response_item", json!({"type":"function_call","name":"exec_command","call_id":"c2","arguments":"{\"cmd\":\"echo two\"}"})));
        append(&file, &jsonl(&appended), now - 900);
        let second = src.scan(false, now);
        let names: Vec<&str> = second.iter().map(|e| e.item.name.as_str()).collect();
        assert_eq!(names, vec!["bravo", "echo two"]);
        assert_eq!(second[0].sid, "inc");
        assert_eq!(second[0].name, "alpha");
        let s = src.sessions().remove(0);
        assert_eq!(s.seen_seq, 6);
        assert_eq!(s.calls.len(), 2);
        assert!(s.calls[0].done);
        assert_eq!(s.current, Some(1));
        assert_eq!(s.msgs.len(), 2);
        assert_eq!(s.mtime, now - 900);
        assert!(src.scan(false, now).is_empty());

        // Touching only mtime rebuilds the fold but emits nothing (cursor == len).
        reset_mtime(&file, now - 800);
        assert!(src.scan(false, now).is_empty());
        assert_eq!(src.sessions()[0].mtime, now - 800);
    }

    #[test]
    fn scan_unchanged_stat_skips_rewritten_bytes_until_touch() {
        let tmp = TempDir::new("cache");
        let now = 1_700_000_000_000i64;
        let file = tmp.path().join("s.jsonl");
        let mtime = now - 1000;
        put(&file, &jsonl(&[user_message(now - 2000, "alpha")]), mtime);
        let mut src = CodexSource::new([tmp.path().to_path_buf()], 60_000);
        assert_eq!(src.scan(false, now).len(), 1);
        assert_eq!(src.sessions()[0].title, "alpha");

        // Same byte length + restored mtime => aggregate stat is unchanged.
        put(&file, &jsonl(&[user_message(now - 2000, "bravo")]), mtime);
        assert!(src.scan(false, now).is_empty());
        assert_eq!(src.sessions()[0].title, "alpha");

        // A stat change re-reads; seen_seq already equals event count => no emit.
        reset_mtime(&file, mtime + 1);
        assert!(src.scan(false, now).is_empty());
        assert_eq!(src.sessions()[0].title, "bravo");
        assert_eq!(src.sessions()[0].seen_seq, 1);
    }

    #[test]
    fn initial_backfill_keeps_last_ten_feed_rows_of_tail_80() {
        let tmp = TempDir::new("backfill");
        let now = 1_700_000_000_000i64;
        let file = tmp.path().join("many.jsonl");
        let mut rows = vec![
            json!({"timestamp":now-9000,"type":"session_meta","payload":{"session_id":"many","cwd":"D:\\m"}}),
        ];
        for i in 0..12 {
            rows.push(user_message(now - 8000 + i, &format!("m{i}")));
        }
        put(&file, &jsonl(&rows), now - 1000);
        let mut src = CodexSource::new([tmp.path().to_path_buf()], 60_000);
        let emissions = src.scan(false, now);
        let names: Vec<&str> = emissions.iter().map(|e| e.item.name.as_str()).collect();
        assert_eq!(
            names,
            vec!["m2", "m3", "m4", "m5", "m6", "m7", "m8", "m9", "m10", "m11"]
        );
        assert!(
            emissions
                .iter()
                .all(|e| e.item.verb == "read" && e.name == "m0")
        );
        assert_eq!(src.sessions()[0].seen_seq, 13);
        assert_eq!(src.sessions()[0].title, "m0");
    }

    #[test]
    fn stale_groups_wait_for_warmup_top_three_by_mtime() {
        let tmp = TempDir::new("warmup");
        let now = 1_700_000_000_000i64;
        let make = |id: &str, ts: i64| -> (PathBuf, String) {
            let path = tmp.path().join(format!("{id}.jsonl"));
            let text = jsonl(&[
                json!({"timestamp":ts,"type":"session_meta","payload":{"session_id":id}}),
                user_message(ts + 1, id),
            ]);
            (path, text)
        };
        for (i, id) in ["live", "old1", "old2", "old3", "old4"].iter().enumerate() {
            let age = if *id == "live" {
                100
            } else {
                10_000 + (i as i64) * 1000
            };
            let (path, text) = make(id, now - age - 10);
            put(&path, &text, now - age);
        }
        let mut src = CodexSource::new([tmp.path().to_path_buf()], 5000);
        let active_only = src.scan(false, now);
        assert_eq!(active_only.len(), 1);
        assert_eq!(active_only[0].sid, "live");
        assert_eq!(src.stats(now), (1, 1, 0, 5));
        assert_eq!(src.sessions().len(), 1);

        let warmed = src.scan(true, now);
        let ids: Vec<&str> = warmed.iter().map(|e| e.sid.as_str()).collect();
        // old1/old2/old3 have the newest mtimes; old4 is the oldest and remains unread.
        assert_eq!(ids, vec!["old1", "old2", "old3"]);
        assert_eq!(src.stats(now), (4, 1, 0, 5));
        let session_ids: Vec<String> = src.sessions().into_iter().map(|s| s.id).collect();
        assert!(session_ids.contains(&"old1".to_string()));
        assert!(session_ids.contains(&"old2".to_string()));
        assert!(session_ids.contains(&"old3".to_string()));
        assert!(!session_ids.contains(&"old4".to_string()));

        // Warmup is not sticky: an already-decoded stale group hits its cache.
        assert!(src.scan(true, now).is_empty());
        assert_eq!(src.stats(now), (4, 1, 0, 5));
    }

    #[test]
    fn busy_old_session_is_decoded_but_inactive_stale_session_survives_without_warmup() {
        let tmp = TempDir::new("busy");
        let now = 1_700_000_000_000i64;
        let busy_file = tmp.path().join("busy.jsonl");
        let idle_file = tmp.path().join("idle.jsonl");
        let busy_rows = vec![
            json!({"timestamp":now-5000,"type":"session_meta","payload":{"session_id":"busy"}}),
            event(now - 4900, "event_msg", json!({"type":"task_started"})),
            user_message(now - 4800, "busy agent"),
        ];
        let idle_rows = vec![
            json!({"timestamp":now-5000,"type":"session_meta","payload":{"session_id":"idle"}}),
            user_message(now - 4900, "idle agent"),
        ];
        put(&busy_file, &jsonl(&busy_rows), now - 100);
        put(&idle_file, &jsonl(&idle_rows), now - 100);
        let mut src = CodexSource::new([tmp.path().to_path_buf()], 1000);
        assert_eq!(src.scan(false, now).len(), 3);
        assert_eq!(src.stats(now), (2, 2, 1, 2));

        // Both files become old. The running session must still be decoded, the
        // idle one is stale and retains its previously folded snapshot.
        reset_mtime(&busy_file, now - 50_000);
        reset_mtime(&idle_file, now - 60_000);
        assert!(src.scan(false, now).is_empty());
        let sessions = src.sessions();
        let busy = sessions.iter().find(|s| s.id == "busy").unwrap();
        let idle = sessions.iter().find(|s| s.id == "idle").unwrap();
        assert_eq!(busy.mtime, now - 50_000);
        assert!(busy.running());
        assert_eq!(idle.mtime, now - 100); // stale snapshot untouched
        // The stale-but-decoded snapshot still counts as recently active by mtime.
        assert_eq!(src.stats(now), (2, 1, 1, 2));

        // Once the turn completes the session is no longer busy.
        append(
            &busy_file,
            &jsonl(&[event(
                now - 4_000,
                "event_msg",
                json!({"type":"task_complete"}),
            )]),
            now - 40_000,
        );
        let _ = src.scan(false, now);
        let busy = src.sessions().into_iter().find(|s| s.id == "busy").unwrap();
        assert_eq!(busy.open_step, None);
        assert_eq!(busy.turns, 1);
        assert_eq!(busy.mtime, now - 40_000);
    }

    #[test]
    fn refresh_interval_file_list_changes_and_removal() {
        let tmp = TempDir::new("refresh");
        let now = 1_700_000_000_000i64;
        let file_a = tmp.path().join("a.jsonl");
        let file_b = tmp.path().join("b.jsonl");
        let a_rows = vec![
            json!({"timestamp":now-5000,"type":"session_meta","payload":{"session_id":"sid"}}),
            user_message(now - 4900, "from a"),
        ];
        put(&file_a, &jsonl(&a_rows), now - 1000);
        let mut src = CodexSource::new([tmp.path().to_path_buf()], 60_000);
        let first = src.scan(false, now);
        assert_eq!(first.len(), 1);
        assert_eq!(src.sessions()[0].title, "from a");

        // A new rollout for the same session is invisible until 5000 ms elapse.
        let b_rows = vec![
            json!({"timestamp":now-4800,"type":"session_meta","payload":{"session_id":"sid"}}),
            user_message(now - 4700, "from b"),
        ];
        put(&file_b, &jsonl(&b_rows), now - 900);
        assert!(src.scan(false, now + 4999).is_empty());
        assert_eq!(src.stats(now + 4999), (1, 1, 0, 1));

        // File list changed for sid => group cache resets and backfills both files.
        let refreshed = src.scan(false, now + 5000);
        assert_eq!(refreshed.len(), 2);
        assert_eq!(refreshed[0].item.name, "from a");
        assert_eq!(refreshed[1].item.name, "from b");
        assert_eq!(src.stats(now + 5000), (1, 1, 0, 2));
        let s = src.sessions().remove(0);
        assert_eq!(s.msgs.len(), 2);
        assert_eq!(s.seen_seq, 4);
        assert_eq!(s.mtime, now - 900);

        // Unchanged file list across another refresh keeps the old parsed session.
        assert!(src.scan(false, now + 10_000).is_empty());
        assert_eq!(src.sessions()[0].mtime, now - 900);

        // Removing b at the next refresh resets again to the remaining file only.
        fs::remove_file(&file_b).unwrap();
        let after_remove = src.scan(false, now + 15_000);
        assert_eq!(after_remove.len(), 1);
        assert_eq!(after_remove[0].item.name, "from a");
        assert_eq!(src.stats(now + 15_000), (1, 1, 0, 1));
        assert_eq!(src.sessions()[0].seen_seq, 2);

        // Removing the final file drops the group but leaves reachable=false next refresh.
        fs::remove_file(&file_a).unwrap();
        assert!(src.scan(false, now + 20_000).is_empty());
        assert!(!src.available());
        assert_eq!(src.stats(now + 20_000), (0, 0, 0, 0));
        assert!(src.sessions().is_empty());
    }

    #[test]
    fn owner_is_read_from_first_nonempty_line_and_cached() {
        let tmp = TempDir::new("owner");
        let now = 1_700_000_000_000i64;
        let file = tmp.path().join("rollout-named.jsonl");
        let first = [
            String::new(),
            json!({"type":"session_meta","payload":{"session_id":"real-owner","id":"ignored"}})
                .to_string(),
        ]
        .join("\n");
        put(&file, &first, now - 1000);
        let mut src = CodexSource::new([tmp.path().to_path_buf()], 60_000);
        src.scan(false, now);
        assert_eq!(src.sessions()[0].id, "real-owner");

        // The first line is cached: later edits to it do not re-home the file.
        let replaced = jsonl(&[
            json!({"timestamp":now-1000,"type":"session_meta","payload":{"session_id":"new-owner"}}),
            user_message(now - 900, "hello"),
        ]);
        put(&file, &replaced, now - 500);
        src.scan(false, now + 5000);
        let ids: Vec<String> = src.sessions().into_iter().map(|s| s.id).collect();
        assert_eq!(ids, vec!["real-owner".to_string()]);
        assert_eq!(src.stats(now + 5000).3, 1);
    }

    #[test]
    fn owner_falls_back_to_basename_and_id_and_handles_tiny_now() {
        let tmp = TempDir::new("owner-fallback");
        let now = 1000i64; // Verifies the first refresh is not skipped by the 5 s guard.
        let bad_json = tmp.path().join("rollout-bad.jsonl");
        let zero_id = tmp.path().join("rollout-zero.jsonl");
        put(
            &bad_json,
            "not json at all\n{\"payload\":{\"session_id\":\"too-late\"}}\n",
            now - 10,
        );
        put(
            &zero_id,
            &jsonl(&[json!({"payload":{"session_id":0,"id":"fallback-id"}})]),
            now - 20,
        );
        let mut src = CodexSource::new([tmp.path().to_path_buf()], 100);
        src.scan(false, now);
        let mut ids: Vec<String> = src.sessions().into_iter().map(|s| s.id).collect();
        ids.sort();
        assert_eq!(
            ids,
            vec!["fallback-id".to_string(), "rollout-bad".to_string()]
        );
        assert_eq!(src.stats(now), (2, 2, 0, 2));
    }

    #[test]
    fn files_without_valid_events_stay_owned_but_unfolded() {
        let tmp = TempDir::new("empty");
        let now = 1_700_000_000_000i64;
        let empty_obj = tmp.path().join("rollout-obj.jsonl");
        put(&empty_obj, "42\nnull\n[]\n", now - 1000);
        let mut src = CodexSource::new([tmp.path().to_path_buf()], 60_000);
        let emissions = src.scan(false, now);
        assert!(emissions.is_empty());
        assert!(src.available());
        assert_eq!(src.file_count(), 1);
        assert_eq!(src.stats(now), (0, 0, 0, 1));
        assert!(src.sessions().is_empty());

        // Once valid rows appear the same group decodes normally.
        append(
            &empty_obj,
            &jsonl(&[user_message(now - 900, "now valid")]),
            now - 900,
        );
        let emissions = src.scan(false, now);
        assert_eq!(emissions.len(), 1);
        assert_eq!(emissions[0].item.name, "now valid");
        assert_eq!(src.stats(now), (1, 1, 0, 1));
    }
}
