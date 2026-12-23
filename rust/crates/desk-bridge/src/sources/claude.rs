//! Read-only Claude Code session adapter.
//!
//! Ports `app/sources/claude.mjs`: plain JSONL sessions under
//! `<root>/<project>/<session>.jsonl`, event folding, live-feed extraction and
//! the incremental mtime/size cache with a five-second directory-list throttle.

use super::Emission;
use crate::core::*;
use crate::models::*;
use regex::Regex;
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::SystemTime;

fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// JavaScript truthiness for JSON values (`[]` and `{}` are truthy).
fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|x| x != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn js_number_string(number: &serde_json::Number) -> String {
    if let Some(i) = number.as_i64() {
        return i.to_string();
    }
    if let Some(u) = number.as_u64() {
        return u.to_string();
    }
    let Some(f) = number.as_f64() else {
        return number.to_string();
    };
    if f == 0.0 {
        return "0".to_string();
    }
    let abs = f.abs();
    if !(1e-6..1e21).contains(&abs) {
        let raw = format!("{f:e}");
        return match raw.split_once('e') {
            Some((mantissa, exponent)) if !exponent.starts_with('-') => {
                format!("{mantissa}e+{exponent}")
            }
            _ => raw,
        };
    }
    if f.fract() == 0.0 {
        format!("{f:.0}")
    } else {
        f.to_string()
    }
}

/// Best-effort `String(value)` for JSON values; used where the Node source
/// coerces non-string record fields instead of rejecting them.
fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => js_number_string(n),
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
fn js_string_or(value: Option<&Value>, fallback: &str) -> String {
    match value {
        Some(v) if js_truthy(v) => js_string(v),
        _ => fallback.to_string(),
    }
}

fn js_json_stringify(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => js_number_string(n),
        Value::String(s) => serde_json::to_string(s).unwrap_or_default(),
        Value::Array(items) => format!(
            "[{}]",
            items
                .iter()
                .map(js_json_stringify)
                .collect::<Vec<_>>()
                .join(",")
        ),
        Value::Object(map) => format!(
            "{{{}}}",
            map.iter()
                .map(|(key, v)| format!(
                    "{}:{}",
                    js_json_stringify(&Value::String(key.clone())),
                    js_json_stringify(v)
                ))
                .collect::<Vec<_>>()
                .join(",")
        ),
    }
}

fn arg_bytes(input: Option<&Value>) -> usize {
    let empty = Value::Object(serde_json::Map::new());
    let value = input.filter(|v| js_truthy(v)).unwrap_or(&empty);
    js_json_stringify(value).len()
}

/// Parse non-empty JSONL lines. Malformed/partial lines are silently skipped,
/// mirroring the Node reader's handling of a session that is mid-write.
pub fn parse_lines(buf: &[u8]) -> Vec<Value> {
    String::from_utf8_lossy(buf)
        .split('\n')
        .filter_map(|line| {
            let line = js_trim(line);
            if line.is_empty() {
                None
            } else {
                serde_json::from_str::<Value>(line).ok()
            }
        })
        .collect()
}

/// For a raw message, returns `None` when JS would skip the falsy message.
/// The inner value is the message's `content` (a raw string is its own
/// content, matching `typeof raw === 'string' ? {content: raw} : raw`).
fn message_content(event: &Value) -> Option<Option<&Value>> {
    let raw = event.get("message")?;
    match raw {
        Value::String(_) => Some(Some(raw)),
        _ if js_truthy(raw) => Some(raw.get("content")),
        _ => None,
    }
}

fn stop_reason(event: &Value) -> String {
    let from_message = event
        .get("message")
        .filter(|m| !m.is_string())
        .and_then(|m| m.get("stop_reason"))
        .filter(|v| js_truthy(v));
    from_message
        .or_else(|| event.get("stop_reason").filter(|v| js_truthy(v)))
        .map(js_string)
        .unwrap_or_default()
        .to_lowercase()
}

fn snippet_of(name: &str, input: Option<&Value>, at: i64) -> Option<Snippet> {
    let lower = name.to_ascii_lowercase();
    if !matches!(
        lower.as_str(),
        "write" | "edit" | "multiedit" | "notebookedit"
    ) {
        return None;
    }
    let Value::Object(map) = input? else {
        return None;
    };
    let code_value = match map.get("content") {
        Some(v) if !v.is_null() => Some(v),
        _ => map.get("new_string").filter(|v| !v.is_null()),
    };
    let code = code_value.map(js_string).unwrap_or_default();
    if js_trim(&code).is_empty() {
        return None;
    }
    let file = map
        .get("file_path")
        .filter(|v| js_truthy(v))
        .or_else(|| map.get("path").filter(|v| js_truthy(v)))
        .map(js_string)
        .unwrap_or_default();
    Some(Snippet {
        file: if file.is_empty() {
            name.to_string()
        } else {
            file
        },
        code,
        at,
    })
}

/// Collapse an error/tool result into a one-line reason, preserving an exit
/// code found in text such as `Process exited with code 7: ...`.
pub fn short_reason(text: &str) -> String {
    let mut s = text.split_whitespace().collect::<Vec<_>>().join(" ");
    static CODE_RE: OnceLock<Regex> = OnceLock::new();
    static PREFIX_RE: OnceLock<Regex> = OnceLock::new();
    let code_re = CODE_RE.get_or_init(|| {
        Regex::new(r"(?i)(?:process\s+)?exit(?:ed)?\s*(?:with\s*)?code[:\s]*(\d+)").unwrap()
    });
    let prefix_re = PREFIX_RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:process\s+)?exit(?:ed)?\s*(?:with\s*)?code[:\s]*\d+\s*[:：-]?\s*")
            .unwrap()
    });
    let code = code_re
        .captures(&s)
        .map(|captures| captures[1].to_string())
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
    if s.chars().count() > 46 {
        let mut out: String = s.chars().take(45).collect();
        out.push('…');
        out
    } else {
        s
    }
}

fn basename(path: &str) -> &str {
    let trimmed = path.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return "";
    }
    let leaf = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed);
    if leaf.len() == 2 && leaf.as_bytes()[0].is_ascii_alphabetic() && leaf.as_bytes()[1] == b':' {
        return "";
    }
    leaf
}

/// Fold a Claude session's parsed events into the dashboard session model.
pub fn fold_session(id: &str, events: &[Value], mtime: i64) -> Session {
    let mut s = Session {
        src: "claude".to_string(),
        id: id.to_string(),
        mtime,
        ..Default::default()
    };
    // Ordered like a JS Map: duplicate ids update the value in place, while
    // result records remove the entry.
    let mut open: Vec<(String, usize)> = Vec::new();
    let mut prev_t = 0i64;
    let mut title_from_user = String::new();
    let mut custom_title = String::new();
    let mut turn_open = false;

    for event in events {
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

        if let Some(cwd) = event.get("cwd").filter(|v| js_truthy(v))
            && s.cwd.is_empty()
        {
            s.cwd = js_string(cwd);
        }
        if event.get("isSidechain").is_some_and(js_truthy) && s.depth == 0 {
            s.depth = 1;
        }

        let event_type = event.get("type").and_then(Value::as_str);
        match event_type {
            Some("attachment") => {
                let cwd = event
                    .get("attachment")
                    .and_then(|a| a.get("snapshot"))
                    .and_then(|snap| snap.get("workingDirectory"))
                    .filter(|v| js_truthy(v));
                if let Some(cwd) = cwd
                    && s.cwd.is_empty()
                {
                    s.cwd = js_string(cwd);
                }
                continue;
            }
            Some("custom-title") => {
                if let Some(value) = event.get("customTitle").filter(|v| js_truthy(v)) {
                    custom_title = js_string(value);
                }
                continue;
            }
            Some("result") | Some("last-prompt") => {
                turn_open = false;
                continue;
            }
            Some("system") => {
                let subtype = js_string_or(event.get("subtype"), "").to_lowercase();
                if matches!(
                    subtype.as_str(),
                    "stop_hook_summary" | "turn_complete" | "end_turn"
                ) {
                    turn_open = false;
                }
                continue;
            }
            Some("mode") => continue,
            _ => {}
        }

        let Some(content) = message_content(event) else {
            continue;
        };

        match event_type {
            Some("user") => match content {
                Some(Value::String(raw)) => {
                    let text = js_trim(raw);
                    if !text.is_empty() {
                        s.msgs.push(Message {
                            role: "user".to_string(),
                            text: text.to_string(),
                        });
                        if title_from_user.is_empty() {
                            title_from_user = text.to_string();
                        }
                    }
                }
                Some(Value::Array(blocks)) => {
                    for block in blocks {
                        if !js_truthy(block)
                            || block.get("type").and_then(Value::as_str) != Some("tool_result")
                        {
                            continue;
                        }
                        let key = js_string_or(block.get("tool_use_id"), "");
                        let Some(pos) = open.iter().position(|(k, _)| k == &key) else {
                            continue;
                        };
                        let (_, idx) = open.remove(pos);
                        let error = block.get("is_error").is_some_and(js_truthy);
                        let (name, label, at, reason) = {
                            let call = &mut s.calls[idx];
                            call.done = true;
                            call.end = t;
                            call.error = error;
                            let reason = if error {
                                let reason = short_reason(&text_of(
                                    block.get("content").unwrap_or(&Value::Null),
                                ));
                                call.reason = reason.clone();
                                reason
                            } else {
                                String::new()
                            };
                            (call.name.clone(), call.label.clone(), call.end, reason)
                        };
                        if error {
                            s.failed += 1;
                            s.last_fail = Some(Failure {
                                name,
                                label,
                                reason,
                                at,
                            });
                        } else {
                            s.done += 1;
                        }
                    }
                    let text = text_of(content.unwrap_or(&Value::Null));
                    if !text.is_empty() {
                        s.msgs.push(Message {
                            role: "user".to_string(),
                            text,
                        });
                    }
                }
                _ => {}
            },
            Some("assistant") => {
                turn_open = true;
                let stop = stop_reason(event);
                let ended = matches!(stop.as_str(), "end_turn" | "stop_sequence" | "max_tokens");
                match content {
                    Some(Value::String(raw)) => {
                        let text = js_trim(raw);
                        if !text.is_empty() {
                            s.msgs.push(Message {
                                role: "assistant".to_string(),
                                text: text.to_string(),
                            });
                            s.turns += 1;
                        }
                        if ended {
                            turn_open = false;
                        }
                    }
                    Some(Value::Array(blocks)) => {
                        for block in blocks {
                            if !js_truthy(block) {
                                continue;
                            }
                            if block.get("type").and_then(Value::as_str) != Some("tool_use") {
                                continue;
                            }
                            let call_id = js_string_or(block.get("id"), "");
                            let name = js_string_or(block.get("name"), "tool");
                            let raw_name = js_string_or(block.get("name"), "");
                            let input = block.get("input").unwrap_or(&Value::Null);
                            let idx = s.calls.len();
                            s.calls.push(ToolCall {
                                call_id: call_id.clone(),
                                name: name.clone(),
                                label: tool_label(&raw_name, input),
                                start: t,
                                end: 0,
                                done: false,
                                error: false,
                                arg_bytes: arg_bytes(block.get("input")),
                                reason: String::new(),
                            });
                            if !call_id.is_empty() {
                                if let Some(entry) = open.iter_mut().find(|(k, _)| k == &call_id) {
                                    entry.1 = idx;
                                } else {
                                    open.push((call_id, idx));
                                }
                            }
                            if let Some(snippet) = snippet_of(&raw_name, block.get("input"), t) {
                                s.snippets.push(snippet);
                            }
                            if name.eq_ignore_ascii_case("todowrite") {
                                let todos = block
                                    .get("input")
                                    .filter(|v| js_truthy(v))
                                    .and_then(|v| v.get("todos"))
                                    .and_then(Value::as_array);
                                if let Some(items) = todos {
                                    s.todos = items
                                        .iter()
                                        .map(|item| Todo {
                                            content: js_string_or(item.get("content"), ""),
                                            status: js_string_or(item.get("status"), "pending"),
                                        })
                                        .collect();
                                }
                            }
                        }
                        let has_text = blocks
                            .iter()
                            .any(|b| b.get("type").and_then(Value::as_str) == Some("text"));
                        if has_text {
                            let text = text_of(content.unwrap_or(&Value::Null));
                            if !text.is_empty() {
                                s.msgs.push(Message {
                                    role: "assistant".to_string(),
                                    text,
                                });
                                s.turns += 1;
                            }
                        }
                        if ended {
                            turn_open = false;
                        }
                    }
                    _ => {
                        if ended {
                            turn_open = false;
                        }
                    }
                }
            }
            _ => {}
        }
    }

    s.current = open.last().map(|(_, idx)| *idx);
    s.open_step = if turn_open && s.current.is_none() {
        Some(1)
    } else {
        None
    };
    if s.title.is_empty() {
        s.title = if !custom_title.is_empty() {
            custom_title
        } else if !title_from_user.is_empty() {
            trunc(&title_from_user, 40)
        } else if !s.cwd.is_empty() {
            basename(&s.cwd).to_string()
        } else {
            s.id.chars().take(8).collect()
        };
    }
    if s.calls.len() > 400 {
        let drop = s.calls.len() - 400;
        s.calls.drain(..drop);
        if let Some(current) = s.current {
            s.current = current.checked_sub(drop);
        }
    }
    if s.gaps.len() > 800 {
        let drop = s.gaps.len() - 800;
        s.gaps.drain(..drop);
    }
    if s.msgs.len() > 40 {
        let drop = s.msgs.len() - 40;
        s.msgs.drain(..drop);
    }
    if s.snippets.len() > 8 {
        let drop = s.snippets.len() - 8;
        s.snippets.drain(..drop);
    }
    s
}

/// Turn one raw event into a live-feed item. `call_names` remembers tool ids
/// until a failing `tool_result` arrives, and is cleared above 800 entries.
pub fn events_to_feed(
    event: &Value,
    call_names: &mut HashMap<String, String>,
) -> Option<LiveEventInput> {
    if event.get("type").and_then(Value::as_str) == Some("custom-title") {
        return None;
    }
    let content = message_content(event)?;
    match event.get("type").and_then(Value::as_str) {
        Some("assistant") => match content {
            Some(Value::String(raw)) => {
                let text = js_trim(raw);
                (!text.is_empty()).then(|| LiveEventInput::new("review", text, "msg"))
            }
            Some(Value::Array(blocks)) => {
                let tools: Vec<&Value> = blocks
                    .iter()
                    .filter(|b| {
                        js_truthy(b) && b.get("type").and_then(Value::as_str) == Some("tool_use")
                    })
                    .collect();
                if let Some(first) = tools.first().copied() {
                    for block in &tools {
                        let key = js_string_or(block.get("id"), "");
                        let name = js_string_or(block.get("name"), "工具");
                        call_names.insert(key, name);
                        if call_names.len() > 800 {
                            call_names.clear();
                        }
                    }
                    let name = js_string_or(first.get("name"), "");
                    let input = first.get("input").unwrap_or(&Value::Null);
                    return Some(LiveEventInput::new(
                        verb_for(&name),
                        tool_label(&name, input),
                        "tool",
                    ));
                }
                let text = text_of(content.unwrap_or(&Value::Null));
                (!text.is_empty()).then(|| LiveEventInput::new("review", text, "msg"))
            }
            _ => None,
        },
        Some("user") => match content {
            Some(Value::String(raw)) => Some(LiveEventInput::new("read", raw, "msg")),
            Some(Value::Array(blocks)) => {
                let bad = blocks.iter().find(|b| {
                    js_truthy(b)
                        && b.get("type").and_then(Value::as_str) == Some("tool_result")
                        && b.get("is_error").is_some_and(js_truthy)
                })?;
                let key = js_string_or(bad.get("tool_use_id"), "");
                let tool = call_names
                    .get(&key)
                    .filter(|name| !name.is_empty())
                    .cloned()
                    .unwrap_or_else(|| "工具".to_string());
                let reason = short_reason(&text_of(bad.get("content").unwrap_or(&Value::Null)));
                let name = if reason.is_empty() {
                    format!("{tool} 失败")
                } else {
                    format!("{tool} · {reason}")
                };
                let mut item = LiveEventInput::new("check", name, "tool");
                item.ok = false;
                Some(item)
            }
            _ => None,
        },
        _ => None,
    }
}

fn modified_ms(metadata: &fs::Metadata) -> i64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

struct Cached {
    mtime_ms: i64,
    size: u64,
    session: Session,
}

pub struct ClaudeSource {
    pub root: PathBuf,
    active_ms: i64,
    cache: Vec<(String, Cached)>,
    files: Vec<String>,
    files_at: i64,
    reachable: bool,
    call_names: HashMap<String, String>,
}

impl ClaudeSource {
    pub fn new(root: impl Into<PathBuf>, active_ms: i64) -> Self {
        Self {
            root: root.into(),
            active_ms,
            cache: Vec::new(),
            files: Vec::new(),
            files_at: 0,
            reachable: false,
            call_names: HashMap::new(),
        }
    }

    pub const fn id(&self) -> &'static str {
        "claude"
    }

    pub const fn name(&self) -> &'static str {
        "Claude Code"
    }

    pub const fn note(&self) -> &'static str {
        "Anthropic Claude Code 会话"
    }

    pub fn path(&self) -> String {
        self.root.to_string_lossy().into_owned()
    }

    pub fn available(&self) -> bool {
        self.reachable
    }

    pub fn file_count(&self) -> usize {
        self.files.len()
    }

    fn refresh_files(&mut self, now: i64) {
        // A fresh instance must not wait five seconds for its first scan when
        // the caller supplies a small synthetic clock.
        if self.files_at != 0 && now - self.files_at < 5_000 {
            return;
        }
        self.files_at = now;
        let mut out = Vec::new();
        let Ok(projects) = fs::read_dir(&self.root) else {
            self.reachable = false;
            return;
        };
        self.reachable = true;
        for project in projects.flatten() {
            if !project
                .file_type()
                .map(|kind| kind.is_dir())
                .unwrap_or(false)
            {
                continue;
            }
            let dir = project.path();
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let Ok(kind) = entry.file_type() else {
                    continue;
                };
                let name = entry.file_name();
                if kind.is_file() && name.to_string_lossy().ends_with(".jsonl") {
                    out.push(dir.join(name).to_string_lossy().into_owned());
                }
            }
        }
        self.files = out;
    }

    pub fn scan(&mut self, warmup: bool, now: i64) -> Vec<Emission> {
        self.refresh_files(now);
        let mut stale: Vec<(String, i64, u64)> = Vec::new();
        let mut emissions = Vec::new();
        for file in self.files.clone() {
            let Ok(metadata) = fs::metadata(&file) else {
                continue;
            };
            let mtime = modified_ms(&metadata);
            let size = metadata.len();
            let was_busy = self
                .cache
                .iter()
                .find(|(cached_file, _)| cached_file == &file)
                .is_some_and(|(_, hit)| hit.session.running());
            if now - mtime > self.active_ms && !was_busy {
                stale.push((file, mtime, size));
                continue;
            }
            self.decode_one(&file, mtime, size, &mut emissions);
        }
        if warmup && !stale.is_empty() {
            stale.sort_by_key(|x| std::cmp::Reverse(x.1));
            for (file, mtime, size) in stale.into_iter().take(3) {
                self.decode_one(&file, mtime, size, &mut emissions);
            }
        }
        emissions
    }

    fn decode_one(&mut self, file: &str, mtime: i64, size: u64, emissions: &mut Vec<Emission>) {
        let hit_idx = self
            .cache
            .iter()
            .position(|(cached_file, _)| cached_file == file);
        if let Some(index) = hit_idx {
            let hit = &self.cache[index].1;
            if hit.mtime_ms == mtime && hit.size == size {
                return;
            }
        }
        let Ok(buf) = fs::read(file) else {
            return;
        };
        if buf.is_empty() {
            return;
        }
        let events = parse_lines(&buf);
        if events.is_empty() {
            return;
        }

        let file_name = Path::new(file)
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| file.to_string());
        let sid = file_name
            .strip_suffix(".jsonl")
            .unwrap_or(&file_name)
            .to_string();
        let mut session = fold_session(&sid, &events, mtime);
        session.file = Some(file.to_string());

        let (prev_seen, had_prev) = hit_idx
            .map(|index| (self.cache[index].1.session.seen_seq, true))
            .unwrap_or((0, false));
        let short_name = trunc(&session.title, 8);
        if had_prev {
            let from = usize::try_from(prev_seen).unwrap_or(usize::MAX);
            for event in events.iter().skip(from) {
                if let Some(item) = events_to_feed(event, &mut self.call_names) {
                    emissions.push(Emission {
                        item,
                        sid: sid.clone(),
                        name: short_name.clone(),
                    });
                }
            }
        } else {
            let start = events.len().saturating_sub(60);
            let mapped: Vec<LiveEventInput> = events[start..]
                .iter()
                .filter_map(|event| events_to_feed(event, &mut self.call_names))
                .collect();
            let keep = mapped.len().saturating_sub(10);
            for item in mapped.into_iter().skip(keep) {
                emissions.push(Emission {
                    item,
                    sid: sid.clone(),
                    name: short_name.clone(),
                });
            }
        }
        session.seen_seq = events.len() as u64;

        let cached = Cached {
            mtime_ms: mtime,
            size,
            session,
        };
        if let Some(index) = hit_idx {
            self.cache[index].1 = cached;
        } else {
            self.cache.push((file.to_string(), cached));
        }
    }

    pub fn sessions(&self) -> Vec<Session> {
        self.cache
            .iter()
            .map(|(_, cached)| cached.session.clone())
            .collect()
    }

    /// Returns `(sessions, active, running, files)`, like the Node source's
    /// stats object.
    pub fn stats(&self, now: i64) -> (usize, usize, usize, usize) {
        let sessions: Vec<&Session> = self
            .cache
            .iter()
            .map(|(_, cached)| &cached.session)
            .collect();
        (
            self.cache.len(),
            sessions
                .iter()
                .filter(|session| now - session.mtime < self.active_ms)
                .count(),
            sessions.iter().filter(|session| session.running()).count(),
            self.files.len(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Duration;

    const T0: i64 = 1_700_000_000_000;
    static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);

    struct TempRoot {
        path: PathBuf,
    }

    impl TempRoot {
        fn new() -> Self {
            let id = NEXT_TEMP.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir()
                .join(format!("agentops-claude-port-{}-{id}", std::process::id()));
            fs::create_dir_all(&path).unwrap();
            Self { path }
        }

        fn write(&self, project: &str, file: &str, content: &str) -> PathBuf {
            let dir = self.path.join(project);
            fs::create_dir_all(&dir).unwrap();
            let path = dir.join(file);
            fs::write(&path, content).unwrap();
            path
        }
    }

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn latest_mtime(path: &Path) -> i64 {
        let mut latest = 0;
        let Ok(entries) = fs::read_dir(path) else {
            return latest;
        };
        for entry in entries.flatten() {
            let child = entry.path();
            if child.is_dir() {
                latest = latest.max(latest_mtime(&child));
            } else if let Ok(metadata) = fs::metadata(&child) {
                latest = latest.max(modified_ms(&metadata));
            }
        }
        latest
    }

    fn lines(events: &[Value]) -> String {
        let mut out = String::new();
        for event in events {
            out.push_str(&event.to_string());
            out.push('\n');
        }
        out
    }

    fn tuple(emission: &Emission) -> (String, String, String, String, String, bool) {
        (
            emission.sid.clone(),
            emission.name.clone(),
            emission.item.verb.clone(),
            emission.item.name.clone(),
            emission.item.kind.clone(),
            emission.item.ok,
        )
    }

    #[test]
    fn parse_lines_accepts_bom_crlf_and_skips_partial_or_invalid_lines() {
        let raw = concat!(
            "\u{feff}{\"type\":\"user\",\"message\":\"hi\"}\r\n",
            "\n",
            "  {\"n\":1}  \n",
            "{broken\n",
            "{\"half\":\n",
            " \t\r\n",
            "null\n",
            "42\n",
            "[]\n"
        );
        let events = parse_lines(raw.as_bytes());
        assert_eq!(events.len(), 5);
        assert_eq!(events[0]["type"], "user");
        assert_eq!(events[1]["n"], 1);
        assert!(events[2].is_null());
        assert_eq!(events[3], 42);
        assert_eq!(events[4], json!([]));

        let invalid_utf8 = [b'{', 0xff, b'}', b'\n'];
        assert!(parse_lines(&invalid_utf8).is_empty());
        assert!(parse_lines(b"").is_empty());
    }

    #[test]
    fn user_text_sets_message_and_title_without_collapsing_inner_space() {
        let events = vec![json!({
            "type": "user",
            "timestamp": T0,
            "cwd": "D:\\work\\claude-demo",
            "message": "  fix   cache\nplease  "
        })];
        let session = fold_session("sid-one", &events, 42);
        assert_eq!(session.src, "claude");
        assert_eq!(session.id, "sid-one");
        assert_eq!(session.mtime, 42);
        assert_eq!(session.cwd, "D:\\work\\claude-demo");
        assert_eq!(session.title, "fix cache please");
        assert_eq!(session.msgs.len(), 1);
        assert_eq!(session.msgs[0].role, "user");
        assert_eq!(session.msgs[0].text, "fix   cache\nplease");
        assert_eq!(session.turns, 0);
        assert_eq!(session.last_time, T0);
        assert!(!session.running());
        assert_eq!(session.origin, "");
        assert!(session.parent.is_empty());
        assert_eq!(session.depth, 0);
    }

    #[test]
    fn assistant_text_turns_open_step_and_explicit_end_signals() {
        let user = json!({"type":"user","timestamp":T0,"message":"hello"});
        let open = json!({
            "type": "assistant",
            "timestamp": T0 + 100,
            "message": {"content": "  on it  ", "stop_reason": "tool_use"}
        });
        let s = fold_session("sid", &[user.clone(), open.clone()], 1);
        assert_eq!(s.title, "hello");
        assert_eq!(s.turns, 1);
        assert_eq!(s.msgs.last().unwrap().text, "on it");
        assert_eq!(s.msgs.last().unwrap().role, "assistant");
        assert_eq!(s.open_step, Some(1));
        assert_eq!(s.current, None);

        let ended = json!({
            "type": "assistant",
            "timestamp": T0 + 200,
            "message": {"content": " done ", "stop_reason": "END_TURN"}
        });
        let s = fold_session("sid", &[user.clone(), open.clone(), ended], 1);
        assert_eq!(s.turns, 2);
        assert_eq!(s.open_step, None);
        assert_eq!(s.msgs.last().unwrap().text, "done");

        // A stop reason on the envelope works when the message itself has none.
        let envelope_stop = json!({
            "type": "assistant",
            "timestamp": T0,
            "stop_reason": "max_tokens",
            "message": {"content": [{"type": "input_text", "text": "partial"}]}
        });
        let s = fold_session("sid", &[envelope_stop], 1);
        assert_eq!(s.turns, 0);
        assert_eq!(s.msgs.len(), 0);
        assert_eq!(s.open_step, None);

        // A message stop reason wins over the envelope, even when it is not an end.
        let message_wins = json!({
            "type": "assistant",
            "timestamp": T0,
            "stop_reason": "end_turn",
            "message": {"content": "still working", "stop_reason": "tool_use"}
        });
        let s = fold_session("sid", &[message_wins], 1);
        assert_eq!(s.open_step, Some(1));

        let still_open = fold_session("sid", &[user.clone(), open.clone()], 1);
        for ending in [
            json!({"type":"result","timestamp":T0+300}),
            json!({"type":"last-prompt","timestamp":T0+300}),
            json!({"type":"system","subtype":"stop_hook_summary","timestamp":T0+300}),
            json!({"type":"system","subtype":"Turn_Complete","timestamp":T0+300}),
            json!({"type":"system","subtype":"END_TURN","timestamp":T0+300}),
        ] {
            let mut events = vec![user.clone(), open.clone()];
            events.push(ending.clone());
            let s = fold_session("sid", &events, 1);
            assert_eq!(s.open_step, None, "ending record {ending}");
        }
        for irrelevant in [
            json!({"type":"system","subtype":"init","timestamp":T0+300}),
            json!({"type":"system","subtype":"compact_boundary","timestamp":T0+300}),
            json!({"type":"system","subtype":"api_error","timestamp":T0+300}),
            json!({"type":"mode","timestamp":T0+300}),
        ] {
            let mut events = vec![user.clone(), open.clone()];
            events.push(irrelevant.clone());
            let s = fold_session("sid", &events, 1);
            assert_eq!(s.open_step, Some(1), "non-ending record {irrelevant}");
        }
        assert_eq!(still_open.open_step, Some(1));
    }

    #[test]
    fn assistant_content_arrays_count_text_and_open_tools() {
        let events = vec![json!({
            "type": "assistant",
            "timestamp": T0,
            "message": {
                "stop_reason": "tool_use",
                "content": [
                    {"type": "tool_use", "id": "a", "name": "Read", "input": {"file_path": "src/lib.rs"}},
                    {"type": "text", "text": "Reading"},
                    {"type": "input_text", "text": "now"}
                ]
            }
        })];
        let s = fold_session("sid", &events, 1);
        assert_eq!(s.turns, 1);
        assert_eq!(s.msgs.len(), 1);
        assert_eq!(s.msgs[0].role, "assistant");
        assert_eq!(s.msgs[0].text, "Reading now");
        assert_eq!(s.current, Some(0));
        assert_eq!(s.open_step, None);
        assert_eq!(s.calls[0].label, "src/lib.rs");

        // Fold only records assistant array text when a block has the literal
        // `text` type, even though text_of also recognises input_text.
        let input_only = vec![json!({
            "type": "assistant",
            "timestamp": T0,
            "message": {"content": [{"type": "input_text", "text": "only"}]}
        })];
        let s = fold_session("sid", &input_only, 1);
        assert_eq!(s.turns, 0);
        assert!(s.msgs.is_empty());
        assert_eq!(s.open_step, Some(1));
    }

    #[test]
    fn tool_calls_pair_results_and_collect_snippets_todos_and_failures() {
        let events = vec![
            json!({"type":"user","timestamp":T0,"message":"Build it"}),
            json!({
                "type": "assistant",
                "timestamp": T0 + 1000,
                "message": {
                    "stop_reason": "tool_use",
                    "content": [
                        {"type":"tool_use","id":"t1","name":"Write","input":{"file_path":"src/main.rs","content":"fn main() {}\n"}},
                        {"type":"tool_use","id":"t2","name":"Bash","input":{"command":"cargo test","description":"  Run   tests  "}},
                        {"type":"tool_use","id":"t3","name":"Edit","input":{"path":"src/lib.rs","new_string":"let x = 1;"}},
                        {"type":"tool_use","id":"t4","name":"MultiEdit","input":{"file_path":"src/a.rs","content":"   "}},
                        {"type":"tool_use","id":"t5","name":"TodoWrite","input":{"todos":[
                            {"content":"port source","status":"in_progress"},
                            {"content":"add tests"},
                            {"content":123,"status":0}
                        ]}}
                    ]
                }
            }),
            json!({
                "type":"user","timestamp":T0+1500,
                "message":{"content":[
                    {"type":"tool_result","tool_use_id":"t1","content":"written"},
                    {"type":"tool_result","tool_use_id":"t2","is_error":true,
                     "content":[{"type":"text","text":"Process exited with code 7: tests failed\n\tmore"}]},
                    {"type":"tool_result","tool_use_id":"missing","is_error":true,"content":"ignored"}
                ]}
            }),
        ];
        let s = fold_session("demo-session", &events, 99);
        assert_eq!(s.title, "Build it");
        assert_eq!(s.calls.len(), 5);
        assert_eq!(s.calls[0].call_id, "t1");
        assert_eq!(s.calls[0].name, "Write");
        assert_eq!(s.calls[0].label, "src/main.rs");
        assert!(s.calls[0].done);
        assert!(!s.calls[0].error);
        assert_eq!(s.calls[0].end, T0 + 1500);
        assert_eq!(s.calls[0].start, T0 + 1000);
        assert_eq!(s.calls[1].label, "Run tests");
        assert_eq!(
            s.calls[1].arg_bytes,
            json!({"command":"cargo test","description":"  Run   tests  "})
                .to_string()
                .len()
        );
        assert!(s.calls[1].error);
        assert_eq!(s.calls[1].reason, "exit 7 · tests failed more");
        assert!(!s.calls[2].done);
        assert!(!s.calls[3].done);
        assert_eq!(s.done, 1);
        assert_eq!(s.failed, 1);
        assert_eq!(s.current, Some(4));
        assert_eq!(s.open_step, None);
        let failure = s.last_fail.as_ref().unwrap();
        assert_eq!(failure.name, "Bash");
        assert_eq!(failure.label, "Run tests");
        assert_eq!(failure.reason, "exit 7 · tests failed more");
        assert_eq!(failure.at, T0 + 1500);

        assert_eq!(s.snippets.len(), 2);
        assert_eq!(s.snippets[0].file, "src/main.rs");
        assert_eq!(s.snippets[0].code, "fn main() {}\n");
        assert_eq!(s.snippets[0].at, T0 + 1000);
        assert_eq!(s.snippets[1].file, "src/lib.rs");
        assert_eq!(s.snippets[1].code, "let x = 1;");

        assert_eq!(s.todos.len(), 3);
        assert_eq!(s.todos[0].content, "port source");
        assert_eq!(s.todos[0].status, "in_progress");
        assert_eq!(s.todos[1].status, "pending");
        assert_eq!(s.todos[2].content, "123");
        assert_eq!(s.todos[2].status, "pending");

        // The successful tool_result had no text blocks, so only the two real
        // user messages and no assistant text messages are present.
        assert_eq!(s.msgs.len(), 1);
        assert_eq!(s.turns, 0);
    }

    #[test]
    fn snippets_fall_back_to_tool_name_and_accept_stringified_content() {
        let events = vec![
            json!({"type":"assistant","timestamp":T0,"message":{"content":[
                {"type":"tool_use","id":"a","name":"notebookedit","input":{"content":"cell()","new_string":"ignored"}},
                {"type":"tool_use","id":"b","name":"Write","input":{"content":123,"file_path":""}},
                {"type":"tool_use","id":"c","name":"create_file","input":{"file_path":"ignored.rs","content":"no snippet"}}
            ]}}),
            json!({"type":"assistant","timestamp":T0+1,"message":{"content":[
                {"type":"tool_use","id":"d","name":"Edit","input":{"content":null,"new_string":"fallback","file_path":"a.rs","path":"b.rs"}},
                {"type":"tool_use","id":"e","name":"Edit","input":{"new_string":"  \n ","file_path":"a.rs"}}
            ]}}),
            json!({"type":"assistant","timestamp":T0+2,"message":{"content":"not a tool block"}}),
        ];
        let s = fold_session("sid", &events, 1);
        assert_eq!(s.snippets.len(), 3);
        assert_eq!(s.snippets[0].file, "notebookedit");
        assert_eq!(s.snippets[0].code, "cell()");
        assert_eq!(s.snippets[1].file, "Write");
        assert_eq!(s.snippets[1].code, "123");
        assert_eq!(s.snippets[2].file, "a.rs");
        assert_eq!(s.snippets[2].code, "fallback");
    }

    #[test]
    fn open_call_map_uses_last_insertion_position_and_truthy_error_flags() {
        let tool = |id: &str, name: &str| {
            json!({"type":"assistant","timestamp":T0,"message":{
                "stop_reason":"tool_use",
                "content":[{"type":"tool_use","id":id,"name":name,"input":{}}]
            }})
        };
        let events = vec![
            tool("dup", "First"),
            tool("other", "Second"),
            tool("dup", "Replacement"),
            tool("", "NoId"),
            json!({"type":"user","timestamp":T0+1,"message":{"content":[
                {"type":"tool_result","tool_use_id":"dup","is_error":"yes","content":"  failed here  "}
            ]}}),
            json!({"type":"user","timestamp":T0+2,"message":{"content":[
                {"type":"tool_result","tool_use_id":"","is_error":true,"content":"not paired"},
                {"type":"tool_result","tool_use_id":"other","is_error":0,"content":"ok"},
                {"type":"tool_result","tool_use_id":"dup","is_error":true,"content":"already closed"}
            ]}}),
        ];
        let s = fold_session("sid", &events, 1);
        assert_eq!(s.calls.len(), 4);
        assert_eq!(s.calls[0].name, "First");
        assert!(!s.calls[0].done);
        assert_eq!(s.calls[1].name, "Second");
        assert!(s.calls[1].done);
        assert!(!s.calls[1].error);
        assert_eq!(s.calls[2].name, "Replacement");
        assert!(s.calls[2].error);
        assert_eq!(s.calls[2].reason, "failed here");
        assert_eq!(s.calls[3].name, "NoId");
        assert!(!s.calls[3].done);
        assert_eq!(s.done, 1);
        assert_eq!(s.failed, 1);
        assert_eq!(s.current, None);
        assert_eq!(s.open_step, Some(1));
        assert_eq!(s.last_fail.as_ref().unwrap().name, "Replacement");

        // Map.set on an existing key does not move it to the end.
        let events = vec![
            tool("dup", "First"),
            tool("other", "Second"),
            tool("dup", "Replacement"),
        ];
        let s = fold_session("sid", &events, 1);
        assert_eq!(s.current, Some(1));

        // Calls without ids never enter the open map.
        let s = fold_session("sid", &[tool("", "NoId")], 1);
        assert_eq!(s.current, None);
        assert_eq!(s.open_step, Some(1));
        assert_eq!(s.calls.len(), 1);
    }

    #[test]
    fn todowrite_requires_an_array_and_only_truthy_names_update_it() {
        let todo_call = |id: &str, name: &str, input: Value| {
            json!({"type":"assistant","timestamp":T0,"message":{"content":[
                {"type":"tool_use","id":id,"name":name,"input":input}
            ]}})
        };
        let events = vec![
            todo_call(
                "a",
                "TODOWRITE",
                json!({"todos":[{"content":"one","status":"done"}]}),
            ),
            todo_call("b", "todowrite", json!({"todos":"not an array"})),
            todo_call("c", "TodoWrite", json!({"content":"no todos key"})),
            todo_call("d", "todowrite", json!({"todos":[]})),
            todo_call("e", "TodoWrite", json!({"todos":[{"content":"two"}]})),
        ];
        assert_eq!(fold_session("sid", &events[..2], 1).todos.len(), 1);
        assert_eq!(fold_session("sid", &events[..3], 1).todos.len(), 1);
        assert!(fold_session("sid", &events[..4], 1).todos.is_empty());
        let s = fold_session("sid", &events, 1);
        assert_eq!(s.todos.len(), 1);
        assert_eq!(s.todos[0].content, "two");
        assert_eq!(s.todos[0].status, "pending");
    }

    #[test]
    fn titles_use_custom_title_cwd_basename_or_id_prefix() {
        let user = json!({"type":"user","timestamp":T0,"message":"hello"});
        let custom = json!({"type":"custom-title","timestamp":T0+1,"customTitle":"  Custom   Title  ","message":"ignored"});
        let s = fold_session("sid", &[user.clone(), custom], 1);
        assert_eq!(s.title, "  Custom   Title  ");

        let attachment = json!({
            "type":"attachment","timestamp":T0,
            "attachment":{"snapshot":{"workingDirectory":"C:\\work\\project\\"}},
            "message":"not a message"
        });
        let s = fold_session("sid-1234567890", &[attachment], 1);
        assert_eq!(s.cwd, "C:\\work\\project\\");
        assert_eq!(s.title, "project");
        assert!(s.msgs.is_empty());

        let first_cwd = json!({"type":"user","timestamp":T0,"cwd":"D:\\first\\dir","message":"hi"});
        let later_cwd =
            json!({"type":"user","timestamp":T0+1,"cwd":"E:\\second\\dir","message":"hi"});
        let s = fold_session("sid", &[first_cwd, later_cwd], 1);
        assert_eq!(s.cwd, "D:\\first\\dir");
        assert_eq!(s.title, "hi");

        let root = json!({"type":"user","timestamp":T0,"cwd":"C:\\","message":""});
        let s = fold_session("sid", &[root], 1);
        assert_eq!(s.title, "");
        assert!(s.msgs.is_empty());

        let long = "a".repeat(50);
        let s = fold_session(
            "sid",
            &[json!({"type":"user","timestamp":T0,"message":long})],
            1,
        );
        assert_eq!(s.title.chars().count(), 40);
        assert!(s.title.ends_with('…'));

        let s = fold_session(
            "sid-1234567890",
            &[json!({"type":"mode","timestamp":T0})],
            1,
        );
        assert_eq!(s.title, "sid-1234");
    }

    #[test]
    fn timestamps_gaps_depth_and_cwd_sidechain_details() {
        let events = vec![
            json!({"type":"mode","timestamp":T0}),
            json!({"type":"mode","timestamp":T0+1000}),
            json!({"type":"mode","timestamp":T0+500}),
            json!({"type":"mode","timestamp":T0+2000}),
            json!({"type":"mode"}),
            json!({"type":"mode","timestamp":T0+1_000_000}),
            json!({"type":"mode","timestamp":"2023-11-15T00:00:00.000Z"}),
            json!({"type":"mode","isSidechain":true,"cwd":123,"timestamp":T0+2_000_000}),
            json!({"type":"mode","isSidechain":false,"cwd":"later","timestamp":T0+2_000_001}),
        ];
        let s = fold_session("sid", &events, 7);
        assert_eq!(s.gaps, vec![1000, 1500, 600_000, 600_000, 1]);
        assert_eq!(s.last_time, T0 + 6_400_000);
        assert_eq!(s.depth, 1);
        assert_eq!(s.cwd, "123");
    }

    #[test]
    fn retained_tail_limits_match_js_slice_bounds() {
        let mut events = vec![json!({"type":"user","timestamp":T0,"message":"first"})];
        for i in 0..410 {
            events.push(json!({
                "type":"assistant","timestamp":T0 + 10 + i,
                "message":{
                    "stop_reason":"tool_use",
                    "content":[{"type":"tool_use","id":format!("c{i}"),"name":"Write",
                        "input":{"file_path":format!("f{i}.rs"),"content":format!("code{i}")}}]
                }
            }));
        }
        for i in 0..45 {
            events.push(json!({
                "type":"assistant","timestamp":T0+1000+i,"message":{"content":format!("message {i}")}
            }));
        }
        let s = fold_session("sid", &events, 1);
        assert_eq!(s.calls.len(), 400);
        assert_eq!(s.calls.first().unwrap().call_id, "c10");
        assert_eq!(s.calls.last().unwrap().call_id, "c409");
        assert_eq!(s.current, Some(399));
        assert_eq!(s.snippets.len(), 8);
        assert_eq!(s.snippets.first().unwrap().file, "f402.rs");
        assert_eq!(s.snippets.last().unwrap().file, "f409.rs");
        assert_eq!(s.msgs.len(), 40);
        assert_eq!(s.msgs.first().unwrap().text, "message 5");
        assert_eq!(s.msgs.last().unwrap().text, "message 44");
        assert_eq!(s.turns, 45);
        assert_eq!(s.open_step, None);

        let mut gap_events = Vec::new();
        for i in 0..810i64 {
            gap_events.push(json!({"type":"mode","timestamp":T0 + i * 10}));
        }
        let s = fold_session("sid", &gap_events, 1);
        assert_eq!(s.gaps.len(), 800);
        assert_eq!(s.gaps[0], 10);
        assert_eq!(*s.gaps.last().unwrap(), 10);
    }

    #[test]
    fn short_reason_extracts_exit_code_and_caps_at_46_characters() {
        assert_eq!(
            short_reason("Process exited with code 7: tests failed\nmore"),
            "exit 7 · tests failed more"
        );
        assert_eq!(short_reason("exit code 12"), "exit 12");
        assert_eq!(
            short_reason("  exited with code 3 - boom  "),
            "exit 3 · boom"
        );
        assert_eq!(
            short_reason("plain\t error\r\n message"),
            "plain error message"
        );
        assert_eq!(short_reason("   "), "");
        let long = "x".repeat(60);
        let reason = short_reason(&long);
        assert_eq!(reason.chars().count(), 46);
        assert!(reason.ends_with('…'));
        assert_eq!(short_reason(&"y".repeat(46)), "y".repeat(46));
    }

    #[test]
    fn feed_handles_messages_and_ignores_non_message_records() {
        let mut names = HashMap::new();
        assert!(
            events_to_feed(
                &json!({"type":"custom-title","customTitle":"x","message":"hidden"}),
                &mut names
            )
            .is_none()
        );
        assert!(events_to_feed(&json!({"type":"result","message":"done"}), &mut names).is_none());
        assert!(events_to_feed(&json!({"type":"user","message":""}), &mut names).is_some());
        assert!(events_to_feed(&json!({"type":"user","message":null}), &mut names).is_none());
        assert!(events_to_feed(&json!({"type":"user","message":false}), &mut names).is_none());

        let user = events_to_feed(
            &json!({"type":"user","message":"  raw input  "}),
            &mut names,
        )
        .unwrap();
        assert_eq!(
            (
                user.verb.as_str(),
                user.name.as_str(),
                user.kind.as_str(),
                user.ok
            ),
            ("read", "  raw input  ", "msg", true)
        );

        let assistant = events_to_feed(
            &json!({"type":"assistant","message":"  reply  "}),
            &mut names,
        )
        .unwrap();
        assert_eq!(
            (
                assistant.verb.as_str(),
                assistant.name.as_str(),
                assistant.kind.as_str()
            ),
            ("review", "reply", "msg")
        );
        assert!(events_to_feed(&json!({"type":"assistant","message":"   "}), &mut names).is_none());

        // Unlike fold, the feed accepts input_text/output_text arrays directly.
        let input_only = events_to_feed(&json!({"type":"assistant","message":{"content":[{"type":"input_text","text":"alpha"},{"type":"output_text","text":"beta"}]}}), &mut names).unwrap();
        assert_eq!(
            (input_only.verb.as_str(), input_only.name.as_str()),
            ("review", "alpha beta")
        );
        assert!(events_to_feed(&json!({"type":"assistant","message":{"content":[{"type":"thinking","text":"hidden"}]}}), &mut names).is_none());
    }

    #[test]
    fn feed_tools_are_remembered_and_first_tool_becomes_the_item() {
        let mut names = HashMap::new();
        let event = json!({"type":"assistant","message":{"content":[
            {"type":"tool_use","id":"r","name":"Read","input":{"file_path":"src/read.rs"}},
            {"type":"tool_use","id":"b","name":"bash","input":{"command":"cargo test"}},
            {"type":"tool_use","id":"w","name":"","input":null}
        ]}});
        let item = events_to_feed(&event, &mut names).unwrap();
        assert_eq!(item.verb, "read");
        assert_eq!(item.name, "src/read.rs");
        assert_eq!(item.kind, "tool");
        assert!(item.ok);
        assert_eq!(names.get("r").unwrap(), "Read");
        assert_eq!(names.get("b").unwrap(), "bash");
        assert_eq!(names.get("w").unwrap(), "工具");

        let failed = json!({"type":"user","message":{"content":[
            {"type":"tool_result","tool_use_id":"ignored","content":"not an error"},
            {"type":"tool_result","tool_use_id":"b","is_error":true,
             "content":[{"type":"text","text":"Process exited with code 2: failed"}]}
        ]}});
        let item = events_to_feed(&failed, &mut names).unwrap();
        assert_eq!(
            (
                item.verb.as_str(),
                item.name.as_str(),
                item.kind.as_str(),
                item.ok
            ),
            ("check", "bash · exit 2 · failed", "tool", false)
        );

        let unknown = json!({"type":"user","message":{"content":[
            {"type":"tool_result","tool_use_id":"unknown","is_error":1,"content":"boom"}
        ]}});
        let item = events_to_feed(&unknown, &mut names).unwrap();
        assert_eq!(item.name, "工具 · boom");

        let empty = json!({"type":"user","message":{"content":[
            {"type":"tool_result","tool_use_id":"b","is_error":true,"content":""}
        ]}});
        let item = events_to_feed(&empty, &mut names).unwrap();
        assert_eq!(item.name, "bash 失败");

        let ok = json!({"type":"user","message":{"content":[
            {"type":"tool_result","tool_use_id":"b","content":"ok"}
        ]}});
        assert!(events_to_feed(&ok, &mut names).is_none());
        assert!(
            events_to_feed(&json!({"type":"user","message":{"content":[]}}), &mut names).is_none()
        );
    }

    #[test]
    fn feed_call_name_table_clears_after_800_entries() {
        let mut names = HashMap::new();
        for i in 0..800 {
            let event = json!({"type":"assistant","message":{"content":[
                {"type":"tool_use","id":format!("id{i}"),"name":"Read","input":{}}
            ]}});
            assert!(events_to_feed(&event, &mut names).is_some());
        }
        assert_eq!(names.len(), 800);
        let event = json!({"type":"assistant","message":{"content":[
            {"type":"tool_use","id":"trigger","name":"Read","input":{}}
        ]}});
        assert!(events_to_feed(&event, &mut names).is_some());
        assert!(names.is_empty());
    }

    #[test]
    fn source_discovers_project_jsonl_files_reports_metadata_and_stats() {
        let temp = TempRoot::new();
        temp.write("project-one", "session-a.jsonl", &lines(&[
            json!({"type":"user","timestamp":T0,"message":"Alpha task"}),
            json!({"type":"assistant","timestamp":T0+1,"message":{"content":"working","stop_reason":"tool_use"}}),
        ]));
        temp.write(
            "project-two",
            "session-b.jsonl",
            &lines(&[json!({"type":"user","timestamp":T0,"message":"Beta task"})]),
        );
        temp.write(
            "project-three",
            "valid.jsonl",
            &lines(&[json!({"type":"user","timestamp":T0,"message":"Gamma task"})]),
        );
        temp.write("project-three", "empty.jsonl", "");
        temp.write("project-three", "bad.jsonl", "{not json\n{\"half\":");
        temp.write("project-one", "notes.txt", "ignored");
        temp.write(
            "project-one",
            "UPPER.JSONL",
            &lines(&[json!({"type":"user","message":"ignored"})]),
        );
        fs::write(
            temp.path.join("top.jsonl"),
            lines(&[json!({"type":"user","message":"ignored"})]),
        )
        .unwrap();
        let deep_dir = temp.path.join("project-two").join("deep");
        fs::create_dir_all(&deep_dir).unwrap();
        fs::write(
            deep_dir.join("ignored.jsonl"),
            lines(&[json!({"type":"user","message":"ignored"})]),
        )
        .unwrap();

        let active_ms = 60_000;
        let now = latest_mtime(&temp.path) + 1000;
        let mut source = ClaudeSource::new(&temp.path, active_ms);
        assert_eq!(source.id(), "claude");
        assert_eq!(source.name(), "Claude Code");
        assert_eq!(source.note(), "Anthropic Claude Code 会话");
        assert_eq!(source.path(), source.root.to_string_lossy());
        assert!(!source.available());
        assert_eq!(source.file_count(), 0);

        let emissions = source.scan(true, now);
        assert!(source.available());
        assert_eq!(source.file_count(), 5);
        assert_eq!(source.stats(now), (3, 3, 1, 5));

        let mut rows = emissions.iter().map(tuple).collect::<Vec<_>>();
        rows.sort();
        assert_eq!(
            rows,
            vec![
                (
                    "session-a".into(),
                    "Alpha t…".into(),
                    "read".into(),
                    "Alpha task".into(),
                    "msg".into(),
                    true
                ),
                (
                    "session-a".into(),
                    "Alpha t…".into(),
                    "review".into(),
                    "working".into(),
                    "msg".into(),
                    true
                ),
                (
                    "session-b".into(),
                    "Beta ta…".into(),
                    "read".into(),
                    "Beta task".into(),
                    "msg".into(),
                    true
                ),
                (
                    "valid".into(),
                    "Gamma t…".into(),
                    "read".into(),
                    "Gamma task".into(),
                    "msg".into(),
                    true
                ),
            ]
        );

        let sessions = source.sessions();
        assert_eq!(sessions.len(), 3);
        let alpha = sessions.iter().find(|s| s.id == "session-a").unwrap();
        assert_eq!(alpha.src, "claude");
        assert_eq!(alpha.title, "Alpha task");
        assert_eq!(alpha.open_step, Some(1));
        assert_eq!(alpha.seen_seq, 2);
        assert_eq!(
            alpha.file.as_deref().map(Path::new),
            Some(
                temp.path
                    .join("project-one")
                    .join("session-a.jsonl")
                    .as_path()
            )
        );
        let beta = sessions.iter().find(|s| s.id == "session-b").unwrap();
        assert!(!beta.running());
        assert_eq!(beta.seen_seq, 1);
        assert_eq!(source.stats(now + active_ms + 1), (3, 0, 1, 5));
    }

    #[test]
    fn source_marks_missing_root_unavailable_and_refreshes_after_throttle() {
        let temp = TempRoot::new();
        let missing = temp.path.join("not-yet");
        let now = now_ms();
        let mut source = ClaudeSource::new(&missing, 60_000);
        assert!(source.scan(false, now).is_empty());
        assert!(!source.available());
        assert_eq!(source.stats(now), (0, 0, 0, 0));

        fs::create_dir_all(&missing).unwrap();
        fs::create_dir_all(missing.join("project")).unwrap();
        fs::write(
            missing.join("project").join("one.jsonl"),
            lines(&[json!({"type":"user","message":"one"})]),
        )
        .unwrap();

        // Refresh throttle applies after the attempt that made it unreachable.
        assert!(source.scan(false, now + 4_999).is_empty());
        assert!(!source.available());
        assert_eq!(source.stats(now + 4_999).3, 0);

        let emissions = source.scan(false, now + 5_000);
        assert!(source.available());
        assert_eq!(emissions.len(), 1);
        assert_eq!(source.stats(now + 5_000), (1, 1, 0, 1));

        // A new file is not listed until the next five-second refresh.
        fs::write(
            missing.join("project").join("two.jsonl"),
            lines(&[json!({"type":"user","message":"two"})]),
        )
        .unwrap();
        assert!(source.scan(false, now + 9_999).is_empty());
        assert_eq!(source.stats(now + 9_999).3, 1);
        let emissions = source.scan(false, now + 10_000);
        assert_eq!(emissions.len(), 1);
        assert_eq!(emissions[0].sid, "two");
        assert_eq!(source.stats(now + 10_000), (2, 2, 0, 2));
    }

    #[test]
    fn source_cache_emits_only_new_events_and_rebuilds_changed_session() {
        let temp = TempRoot::new();
        let path = temp.write("project", "session-cache.jsonl", &lines(&[
            json!({"type":"user","timestamp":T0,"message":"Initial question"}),
            json!({"type":"assistant","timestamp":T0+10,"message":{
                "stop_reason":"tool_use",
                "content":[{"type":"tool_use","id":"read-1","name":"Read","input":{"file_path":"src/lib.rs"}}]
            }}),
        ]));
        let active_ms = 60_000;
        let mut source = ClaudeSource::new(&temp.path, active_ms);
        let now = latest_mtime(&temp.path) + 1000;
        let first = source
            .scan(false, now)
            .iter()
            .map(tuple)
            .collect::<Vec<_>>();
        assert_eq!(
            first,
            vec![
                (
                    "session-cache".into(),
                    "Initial…".into(),
                    "read".into(),
                    "Initial question".into(),
                    "msg".into(),
                    true
                ),
                (
                    "session-cache".into(),
                    "Initial…".into(),
                    "read".into(),
                    "src/lib.rs".into(),
                    "tool".into(),
                    true
                ),
            ]
        );
        let s = &source.sessions()[0];
        assert_eq!(s.seen_seq, 2);
        assert_eq!(s.current, Some(0));
        assert_eq!(s.mtime, modified_ms(&fs::metadata(&path).unwrap()));

        // Unchanged mtime and size: no read, no new emissions, same cache.
        assert!(source.scan(false, now + 1).is_empty());
        assert_eq!(source.sessions()[0].seen_seq, 2);

        let mut content = fs::read_to_string(&path).unwrap();
        content.push_str(&lines(&[
            json!({"type":"user","timestamp":T0+20,"message":{"content":[
                {"type":"tool_result","tool_use_id":"read-1","content":"ok"}
            ]}}),
            json!({"type":"assistant","timestamp":T0+30,"message":{"content":"  Finished  ","stop_reason":"end_turn"}}),
        ]));
        fs::write(&path, content).unwrap();
        let second = source
            .scan(false, now + 2)
            .iter()
            .map(tuple)
            .collect::<Vec<_>>();
        assert_eq!(
            second,
            vec![(
                "session-cache".into(),
                "Initial…".into(),
                "review".into(),
                "Finished".into(),
                "msg".into(),
                true
            ),]
        );
        let s = &source.sessions()[0];
        assert_eq!(s.seen_seq, 4);
        assert_eq!(s.done, 1);
        assert_eq!(s.turns, 1);
        assert_eq!(s.current, None);
        assert_eq!(s.open_step, None);
        assert_eq!(s.msgs.last().unwrap().text, "Finished");
        assert_eq!(s.last_time, T0 + 30);

        // Non-feed events still advance seenSeq and update the folded title.
        let mut content = fs::read_to_string(&path).unwrap();
        content.push_str(&lines(&[
            json!({"type":"custom-title","timestamp":T0+40,"customTitle":"Next title"}),
        ]));
        fs::write(&path, content).unwrap();
        assert!(source.scan(false, now + 3).is_empty());
        let s = &source.sessions()[0];
        assert_eq!(s.title, "Next title");
        assert_eq!(s.seen_seq, 5);

        let mut content = fs::read_to_string(&path).unwrap();
        content.push_str(&lines(&[
            json!({"type":"assistant","timestamp":T0+50,"message":{"content":"Next update","stop_reason":"end_turn"}}),
        ]));
        fs::write(&path, content).unwrap();
        let third = source
            .scan(false, now + 4)
            .iter()
            .map(tuple)
            .collect::<Vec<_>>();
        assert_eq!(
            third,
            vec![(
                "session-cache".into(),
                "Next ti…".into(),
                "review".into(),
                "Next update".into(),
                "msg".into(),
                true
            ),]
        );
        assert_eq!(source.sessions()[0].seen_seq, 6);
        assert_eq!(source.sessions()[0].turns, 2);
    }

    #[test]
    fn source_detects_same_size_rewrite_when_mtime_changes() {
        let temp = TempRoot::new();
        let path = temp.write(
            "project",
            "same-size.jsonl",
            &lines(&[json!({"type":"user","timestamp":T0,"message":"Initial question"})]),
        );
        let mut source = ClaudeSource::new(&temp.path, 60_000);
        let now = now_ms() + 1000;
        assert_eq!(source.scan(false, now).len(), 1);
        let original = fs::read_to_string(&path).unwrap();
        std::thread::sleep(Duration::from_millis(30));
        let replaced = original.replace("Initial question", "Changed question");
        assert_eq!(original.len(), replaced.len());
        fs::write(&path, replaced).unwrap();
        // No new events because prev.seenSeq points at the end of the rebuilt
        // transcript, but the session must be folded and cached again.
        assert!(source.scan(false, now + 5).is_empty());
        assert_eq!(source.sessions()[0].title, "Changed question");
    }

    #[test]
    fn source_stale_nonbusy_files_wait_while_running_files_keep_updating() {
        let temp = TempRoot::new();
        let idle = temp.write(
            "project",
            "idle.jsonl",
            &lines(&[json!({"type":"user","timestamp":T0,"message":"idle old"})]),
        );
        let busy = temp.write("project", "busy.jsonl", &lines(&[
            json!({"type":"user","timestamp":T0,"message":"busy old"}),
            json!({"type":"assistant","timestamp":T0+1,"message":{
                "stop_reason":"tool_use",
                "content":[{"type":"tool_use","id":"still-open","name":"Bash","input":{"command":"sleep"}}]
            }}),
        ]));
        let active_ms = 500;
        let mut source = ClaudeSource::new(&temp.path, active_ms);
        let first_now = now_ms();
        let first = source.scan(false, first_now);
        assert_eq!(first.len(), 3);
        assert_eq!(source.stats(first_now), (2, 2, 1, 2));

        std::thread::sleep(Duration::from_millis(30));
        let mut content = fs::read_to_string(&idle).unwrap();
        content.push_str(&lines(&[
            json!({"type":"user","timestamp":T0+10,"message":"idle new"}),
        ]));
        fs::write(&idle, content).unwrap();
        let mut content = fs::read_to_string(&busy).unwrap();
        content.push_str(&lines(&[
            json!({"type":"user","timestamp":T0+10,"message":"busy new"}),
        ]));
        fs::write(&busy, content).unwrap();

        let later = latest_mtime(&temp.path) + active_ms + 5000;
        let emissions = source.scan(false, later);
        assert_eq!(emissions.len(), 1);
        assert_eq!(
            (emissions[0].sid.as_str(), emissions[0].item.name.as_str()),
            ("busy", "busy new")
        );
        assert_eq!(source.stats(later), (2, 0, 1, 2));
        let sessions = source.sessions();
        let idle_session = sessions.iter().find(|s| s.id == "idle").unwrap();
        let busy_session = sessions.iter().find(|s| s.id == "busy").unwrap();
        assert_eq!(idle_session.msgs.len(), 1);
        assert_eq!(idle_session.seen_seq, 1);
        assert_eq!(busy_session.msgs.len(), 2);
        assert_eq!(busy_session.seen_seq, 3);
    }

    #[test]
    fn warmup_decodes_only_three_newest_stale_files_unless_they_are_active() {
        let temp = TempRoot::new();
        let mut paths = Vec::new();
        for i in 0..4 {
            if i > 0 {
                std::thread::sleep(Duration::from_millis(20));
            }
            paths.push(temp.write(
                "project",
                &format!("s{i}.jsonl"),
                &lines(&[json!({"type":"user","timestamp":T0+i,"message":format!("session {i}")})]),
            ));
        }
        let active_ms = 1000;
        let mut source = ClaudeSource::new(&temp.path, active_ms);
        let now = latest_mtime(&temp.path) + active_ms + 5000;
        assert!(source.scan(false, now).is_empty());
        assert_eq!(source.stats(now), (0, 0, 0, 4));

        let emissions = source.scan(true, now);
        assert_eq!(emissions.len(), 3);
        assert_eq!(source.stats(now), (3, 0, 0, 4));
        let ids = source
            .sessions()
            .into_iter()
            .map(|s| s.id)
            .collect::<std::collections::HashSet<_>>();
        assert!(ids.contains("s3"));
        assert!(ids.contains("s2"));
        assert!(ids.contains("s1"));
        assert!(!ids.contains("s0"));

        assert!(source.scan(true, now + 1).is_empty());
        assert_eq!(source.stats(now + 1), (3, 0, 0, 4));

        // A warmup scan still processes recent files on the normal active path.
        std::thread::sleep(Duration::from_millis(20));
        fs::write(
            &paths[0],
            lines(&[json!({"type":"user","timestamp":T0+100,"message":"s0 refreshed"})]),
        )
        .unwrap();
        let refreshed_now = latest_mtime(&temp.path) + 10;
        let emissions = source.scan(true, refreshed_now);
        let fresh = emissions
            .iter()
            .find(|e| e.sid == "s0")
            .expect("active file decoded");
        assert_eq!(fresh.item.name, "s0 refreshed");
        assert!(source.sessions().iter().any(|s| s.id == "s0"));
    }

    #[test]
    fn source_keeps_cache_entries_if_files_disappear() {
        let temp = TempRoot::new();
        let path = temp.write(
            "project",
            "gone.jsonl",
            &lines(&[json!({"type":"user","timestamp":T0,"message":"remember me"})]),
        );
        let active_ms = 1000;
        let mut source = ClaudeSource::new(&temp.path, active_ms);
        let now = latest_mtime(&temp.path) + 10;
        assert_eq!(source.scan(false, now).len(), 1);
        fs::remove_file(&path).unwrap();
        assert!(source.scan(false, now + 5000).is_empty());
        assert!(source.available());
        assert_eq!(source.stats(now + 5000), (1, 0, 0, 0));
        assert_eq!(source.sessions()[0].title, "remember me");
    }
}
