//! Read-only DSH session adapter. Supports concatenated zstd frames as well as
//! plain JSONL, folds tool calls/todos/snippets and emits incremental feed rows.

use super::Emission;
use crate::core::*;
use crate::models::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Cursor, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicUsize;
use std::time::SystemTime;

const ZSTD_MAGIC: &[u8] = &[0x28, 0xb5, 0x2f, 0xfd];
const DISK_CACHE_VERSION: u32 = 1;
const DISK_CACHE_MAX_BYTES: u64 = 128 * 1024 * 1024;

fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(a)) => !a.is_empty(),
        Some(Value::Object(_)) => true,
    }
}

fn stringish(v: Option<&Value>, default: &str) -> String {
    match v {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        Some(Value::Number(n)) if truthy(v) => n.to_string(),
        Some(Value::Bool(true)) => "true".into(),
        _ => default.to_string(),
    }
}

fn number(v: Option<&Value>) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.trim().parse().unwrap_or(0.0),
        _ => 0.0,
    }
}

fn data_of(event: &Value) -> &Value {
    event.get("data").filter(|d| d.is_object()).unwrap_or(event)
}

fn decode_frames(buf: &[u8]) -> String {
    let mut offsets = Vec::new();
    let mut p = 0;
    while p + ZSTD_MAGIC.len() <= buf.len() {
        if &buf[p..p + ZSTD_MAGIC.len()] == ZSTD_MAGIC {
            offsets.push(p);
            p += 4;
        } else {
            p += 1;
        }
    }
    let mut parts = String::new();
    let mut i = 0;
    while i < offsets.len() {
        let mut ok = false;
        for span in 1..=3 {
            if i + span > offsets.len() {
                break;
            }
            let end = offsets.get(i + span).copied().unwrap_or(buf.len());
            let mut decoded = Vec::new();
            if zstd::stream::read::Decoder::new(Cursor::new(&buf[offsets[i]..end]))
                .ok()
                .and_then(|mut d| std::io::Read::read_to_end(&mut d, &mut decoded).ok())
                .is_some()
                && let Ok(text) = String::from_utf8(decoded)
            {
                parts.push_str(&text);
                i += span;
                ok = true;
                break;
            }
        }
        if !ok {
            i += 1;
        }
    }
    parts
}

pub fn parse_session(buf: &[u8]) -> Vec<Value> {
    let text = if buf.starts_with(ZSTD_MAGIC) {
        decode_frames(buf)
    } else {
        String::from_utf8_lossy(buf).into_owned()
    };
    text.lines()
        .filter_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
        .collect()
}

pub fn short_reason(text: &str) -> String {
    let mut s = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let re =
        regex::Regex::new(r"(?i)(?:process\s+)?exit(?:ed)?\s*(?:with\s*)?code[:\s]*(\d+)").unwrap();
    let code = re
        .captures(&s)
        .map(|m| m[1].to_string())
        .unwrap_or_default();
    let prefix = regex::Regex::new(
        r"(?i)^(?:process\s+)?exit(?:ed)?\s*(?:with\s*)?code[:\s]*\d+\s*[:：-]?\s*",
    )
    .unwrap();
    s = prefix.replace(&s, "").to_string();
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

/// Stateful fold for an append-only transcript. Keeping the folding state
/// instead of re-decoding all historical zstd frames makes live updates cost
/// time proportional to the newly appended data, not the whole transcript.
#[derive(Clone, Serialize, Deserialize)]
struct FoldState {
    session: Session,
    open: Vec<(String, usize)>,
    prev_t: i64,
}

impl FoldState {
    fn new(id: &str, mtime: i64) -> Self {
        Self {
            session: Session {
                src: "dsh".into(),
                id: id.into(),
                origin: "user".into(),
                mtime,
                ..Default::default()
            },
            open: Vec::new(),
            prev_t: 0,
        }
    }

    fn push(&mut self, event: &Value) {
        let s = &mut self.session;
        let open = &mut self.open;
        let prev_t = &mut self.prev_t;
        let d = data_of(event);
        let t = number(Some(event.get("time").unwrap_or(&Value::Null))) as i64;
        if t > s.last_time {
            s.last_time = t;
        }
        if *prev_t != 0 && t > *prev_t {
            s.gaps.push((t - *prev_t).min(600_000));
        }
        if t != 0 {
            *prev_t = t;
        }
        let ty = event.get("type").and_then(Value::as_str).unwrap_or("");
        match ty {
            "session" => {
                if truthy(d.get("cwd")) {
                    s.cwd = stringish(d.get("cwd"), "");
                }
                s.depth = number(d.get("delegationDepth")) as i64;
                if truthy(d.get("parentSession")) {
                    s.parent = stringish(d.get("parentSession"), "");
                }
                if truthy(d.get("origin")) {
                    s.origin = stringish(d.get("origin"), "");
                }
            }
            "session/title" => {
                if truthy(d.get("title")) {
                    s.title = stringish(d.get("title"), "");
                }
            }
            "turn/start" => s.turns += 1,
            "step/start" => {
                s.open_step =
                    Some((number(d.get("turn")) as i64) * 1000 + number(d.get("step")) as i64);
            }
            "step/end" => {
                let step = (number(d.get("turn")) as i64) * 1000 + number(d.get("step")) as i64;
                if s.open_step == Some(step) {
                    s.open_step = None;
                }
            }
            "user/message" => {
                if d.get("source")
                    .and_then(|v| v.get("kind"))
                    .and_then(Value::as_str)
                    == Some("user")
                {
                    let text = text_of(d.get("content").unwrap_or(&Value::Null));
                    if !text.is_empty() {
                        s.msgs.push(Message {
                            role: "user".into(),
                            text,
                        });
                    }
                }
            }
            "assistant/message" => {
                let content = d
                    .get("message")
                    .and_then(|v| v.get("content"))
                    .unwrap_or(&Value::Null);
                let text = text_of(content);
                if !text.is_empty() {
                    s.msgs.push(Message {
                        role: "assistant".into(),
                        text,
                    });
                }
            }
            "todo/write" => {
                s.todos = d
                    .get("todos")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .map(|x| Todo {
                                content: stringish(x.get("content"), ""),
                                status: stringish(x.get("status"), "pending"),
                            })
                            .collect()
                    })
                    .unwrap_or_default();
            }
            "tool/call" => {
                let call_id = stringish(d.get("callId"), "");
                let name = stringish(d.get("name"), "tool");
                let args = d.get("arguments").unwrap_or(&Value::Null);
                let arg_text = match args {
                    Value::Null => "".into(),
                    Value::String(v) => v.clone(),
                    other => other.to_string(),
                };
                let idx = s.calls.len();
                s.calls.push(ToolCall {
                    call_id: call_id.clone(),
                    name: name.clone(),
                    label: tool_label(&name, args),
                    start: t,
                    end: 0,
                    done: false,
                    error: false,
                    arg_bytes: arg_text.len(),
                    reason: String::new(),
                });
                if !call_id.is_empty() {
                    open.push((call_id, idx));
                }
                if matches!(
                    name.to_ascii_lowercase().as_str(),
                    "write" | "edit" | "multiedit"
                ) {
                    let parsed = match args {
                        Value::String(raw) => serde_json::from_str::<Value>(raw).ok(),
                        Value::Object(_) => Some(args.clone()),
                        _ => None,
                    };
                    if let Some(a) = parsed.filter(|v| v.is_object()) {
                        let content = [a.get("content"), a.get("new_string")]
                            .into_iter()
                            .flatten()
                            .find(|v| !v.is_null())
                            .map(|v| match v {
                                Value::String(t) => t.clone(),
                                other => other.to_string(),
                            })
                            .unwrap_or_default();
                        let file = [a.get("file_path"), a.get("path")]
                            .into_iter()
                            .flatten()
                            .find(|v| truthy(Some(v)))
                            .map(|v| stringish(Some(v), "untitled"))
                            .unwrap_or_else(|| "untitled".into());
                        if !content.trim().is_empty() {
                            s.snippets.push(Snippet {
                                file,
                                code: content,
                                at: t,
                            });
                        }
                    }
                }
            }
            "tool/result" => {
                let msg = d.get("message");
                let key = d
                    .get("toolCallId")
                    .filter(|v| truthy(Some(v)))
                    .or_else(|| msg.and_then(|m| m.get("toolCallId")))
                    .map(|v| stringish(Some(v), ""))
                    .unwrap_or_default();
                if let Some(pos) = open.iter().position(|(k, _)| k == &key) {
                    let (_, idx) = open.remove(pos);
                    let error = truthy(msg.and_then(|m| m.get("isError")));
                    let (name, label, failed_at) = {
                        let c = &mut s.calls[idx];
                        c.done = true;
                        c.end = t;
                        c.error = error;
                        (c.name.clone(), c.label.clone(), c.end)
                    };
                    if error {
                        let reason = short_reason(&text_of(
                            msg.and_then(|m| m.get("content")).unwrap_or(&Value::Null),
                        ));
                        s.calls[idx].reason = reason.clone();
                        s.failed += 1;
                        s.last_fail = Some(Failure {
                            name,
                            label,
                            reason,
                            at: failed_at,
                        });
                    } else {
                        s.done += 1;
                    }
                }
            }
            _ => {}
        }
    }

    /// Retain the same bounded windows as a full fold, then return a snapshot.
    fn finish(&mut self) -> Session {
        let s = &mut self.session;
        s.current = self.open.last().map(|(_, idx)| *idx);
        if s.title.is_empty() {
            let leaf = if s.cwd.is_empty() {
                ""
            } else {
                s.cwd.rsplit(['/', '\\']).next().unwrap_or("")
            };
            s.title = if !leaf.is_empty() {
                leaf.to_string()
            } else {
                s.id.chars()
                    .rev()
                    .take(8)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect()
            };
        }
        if s.calls.len() > 400 {
            let drop = s.calls.len() - 400;
            s.calls.drain(..drop);
            // Open-call positions refer to the bounded calls vector. Remap
            // them as well so a long session keeps producing live updates.
            self.open.retain_mut(|(_, idx)| {
                *idx = idx.checked_sub(drop).unwrap_or(usize::MAX);
                *idx != usize::MAX
            });
            if let Some(c) = s.current {
                s.current = c.checked_sub(drop);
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
        s.clone()
    }
}

pub fn fold_session(id: &str, events: &[Value], mtime: i64) -> Session {
    let mut state = FoldState::new(id, mtime);
    for event in events {
        state.push(event);
    }
    state.finish()
}

fn event_to_feed(event: &Value, names: &mut HashMap<String, String>) -> Option<LiveEventInput> {
    let d = data_of(event);
    match event.get("type").and_then(Value::as_str).unwrap_or("") {
        "user/message" => {
            if d.get("source")
                .and_then(|v| v.get("kind"))
                .and_then(Value::as_str)
                == Some("user")
            {
                let text = text_of(d.get("content").unwrap_or(&Value::Null));
                return (!text.is_empty()).then(|| LiveEventInput::new("read", text, "msg"));
            }
            None
        }
        "assistant/message" => {
            let text = text_of(
                d.get("message")
                    .and_then(|m| m.get("content"))
                    .unwrap_or(&Value::Null),
            );
            (!text.is_empty()).then(|| LiveEventInput::new("review", text, "msg"))
        }
        "tool/call" => {
            let key = d
                .get("callId")
                .or_else(|| d.get("toolCallId"))
                .or_else(|| d.get("id"))
                .map(|v| stringish(Some(v), ""))
                .unwrap_or_default();
            let name = stringish(d.get("name"), "tool");
            if names.len() > 800 {
                names.clear();
            }
            names.insert(key, name.clone());
            let label = tool_label(&name, d.get("arguments").unwrap_or(&Value::Null));
            Some(LiveEventInput::new(verb_for(&name), label, "tool"))
        }
        "tool/result" => {
            let msg = d.get("message");
            if !truthy(msg.and_then(|m| m.get("isError"))) {
                return None;
            }
            let key = d
                .get("toolCallId")
                .or_else(|| msg.and_then(|m| m.get("toolCallId")))
                .map(|v| stringish(Some(v), ""))
                .unwrap_or_default();
            let tool = names.get(&key).cloned().unwrap_or_else(|| "工具".into());
            let reason = short_reason(&text_of(
                msg.and_then(|m| m.get("content")).unwrap_or(&Value::Null),
            ));
            let mut item = LiveEventInput::new(
                "check",
                if reason.is_empty() {
                    format!("{tool} 失败")
                } else {
                    format!("{tool} · {reason}")
                },
                "tool",
            );
            item.ok = false;
            Some(item)
        }
        "job/settled" => {
            let name = stringish(d.get("label").or_else(|| d.get("kind")), "job");
            Some(LiveEventInput::new("check", name, "tool"))
        }
        "todo/write" => Some(LiveEventInput::new("review", "更新任务清单", "tool")),
        "agent/inbox/spliced" => Some(LiveEventInput::new("read", "接收上游消息", "tool")),
        _ => None,
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Cached {
    mtime_ms: i64,
    size: u64,
    session: Session,
    // Only compressed transcripts use the incremental path. Plain JSONL and
    // any rewritten/truncated zstd file continue through a full fold.
    fold: Option<FoldState>,
    names: HashMap<String, String>,
    pending: String,
    processed: u64,
    anchor: u64,
    /// Last initial-feed items emitted for this transcript. Stored so a warm
    /// start can repopulate the live panel without decoding the file again.
    #[serde(default)]
    recent: Vec<LiveEventInput>,
    /// True only for entries restored from disk. Cleared once their recent
    /// feed has been announced to the current bridge process.
    #[serde(default)]
    announce: bool,
}

#[derive(Serialize, Deserialize)]
struct DiskCache {
    version: u32,
    root: String,
    entries: Vec<(String, Cached)>,
}

pub struct DshSource {
    pub root: PathBuf,
    active_ms: i64,
    cache: Vec<(String, Cached)>,
    files: Vec<String>,
    files_at: i64,
    reachable: bool,
    cache_path: Option<PathBuf>,
    dirty: bool,
    last_save_ms: i64,
}

impl DshSource {
    pub fn new(root: impl Into<PathBuf>, active_ms: i64) -> Self {
        Self {
            root: root.into(),
            active_ms,
            cache: Vec::new(),
            files: Vec::new(),
            files_at: 0,
            reachable: false,
            cache_path: None,
            dirty: false,
            last_save_ms: 0,
        }
    }

    /// Enable the derived per-transcript cache. Entries are validated against
    /// the live file metadata before reuse; incompatible or damaged caches are
    /// ignored and fall back to a fresh scan.
    pub fn with_cache_path(mut self, path: impl Into<PathBuf>) -> Self {
        let path = path.into();
        self.cache_path = Some(path.clone());
        self.load_cache(&path);
        self
    }

    fn load_cache(&mut self, path: &Path) {
        let Ok(meta) = fs::metadata(path) else {
            return;
        };
        if !meta.is_file() || meta.len() > DISK_CACHE_MAX_BYTES {
            return;
        }
        let Ok(bytes) = fs::read(path) else {
            return;
        };
        let Ok(disk) = serde_json::from_slice::<DiskCache>(&bytes) else {
            return;
        };
        let root = self.root.to_string_lossy();
        if disk.version != DISK_CACHE_VERSION || disk.root != root {
            return;
        }
        for (file, mut cached) in disk.entries {
            let path = Path::new(&file);
            if !path.starts_with(&self.root) {
                continue;
            }
            let Ok(st) = fs::metadata(path) else {
                continue;
            };
            let compressed = file.ends_with(".zstd");
            let fold_ok = if compressed {
                cached.fold.is_some() && cached.processed > 0
            } else {
                cached.fold.is_none()
            };
            if !st.is_file() || !fold_ok || st.len() < cached.processed || st.len() < cached.size {
                continue;
            }
            // Session.file is an internal path and is deliberately omitted
            // from the JSON model; restore it from the validated cache key.
            cached.session.file = Some(file.clone());
            if let Some(fold) = &mut cached.fold {
                fold.session.file = Some(file.clone());
            }
            cached.announce = true;
            self.cache.push((file, cached));
        }
    }

    fn save_cache(&mut self, now: i64) {
        let Some(path) = self.cache_path.clone() else {
            return;
        };
        if !self.dirty || (self.last_save_ms != 0 && now - self.last_save_ms < 5_000) {
            return;
        }
        let disk = DiskCache {
            version: DISK_CACHE_VERSION,
            root: self.root.to_string_lossy().into_owned(),
            entries: self
                .cache
                .iter()
                .map(|(file, cached)| (file.clone(), cached.clone()))
                .collect(),
        };
        let Ok(bytes) = serde_json::to_vec(&disk) else {
            return;
        };
        if let Some(parent) = path.parent()
            && fs::create_dir_all(parent).is_err()
        {
            return;
        }
        let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
        if fs::write(&tmp, bytes).is_ok() {
            if fs::rename(&tmp, &path).is_ok() {
                self.dirty = false;
                self.last_save_ms = now;
            } else {
                let _ = fs::remove_file(&tmp);
            }
        }
    }

    pub const fn id(&self) -> &'static str {
        "dsh"
    }
    pub const fn name(&self) -> &'static str {
        "DSH"
    }
    pub const fn note(&self) -> &'static str {
        "DeepSeek Harness 会话"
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
        if self.files_at != 0 && now - self.files_at < 5000 {
            return;
        }
        // The condition above is deliberately conservative; a newly created
        // source becomes reachable immediately when files_at is still zero.
        self.files_at = now;
        self.files.clear();
        let Ok(ws_dirs) = fs::read_dir(&self.root) else {
            self.reachable = false;
            return;
        };
        self.reachable = true;
        for ws in ws_dirs
            .flatten()
            .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        {
            let Ok(session_dirs) = fs::read_dir(ws.path()) else {
                continue;
            };
            for sd in session_dirs
                .flatten()
                .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
            {
                for leaf in ["session.v4.jsonl.zstd", "session.v4.jsonl"] {
                    let path = sd.path().join(leaf);
                    if let Ok(st) = fs::metadata(&path)
                        && st.is_file()
                    {
                        self.files.push(path.to_string_lossy().into_owned());
                        break;
                    }
                }
            }
        }
    }

    pub fn scan(&mut self, warmup: bool, now: i64) -> Vec<Emission> {
        self.refresh_files(now);
        let mut entries: Vec<(String, i64, u64, Option<usize>, bool)> = Vec::new();
        let mut stale: Vec<(String, i64)> = Vec::new();
        let mut jobs: Vec<DecodeJob> = Vec::new();
        let mut emissions = Vec::new();
        for file in self.files.clone() {
            let Ok(st) = fs::metadata(&file) else {
                continue;
            };
            let mtime = st
                .modified()
                .ok()
                .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            let hit_idx = self.cache.iter().position(|(f, _)| f == &file);
            let was_busy = hit_idx.is_some_and(|i| self.cache[i].1.session.running());
            let is_stale = now - mtime > self.active_ms && !was_busy;
            if is_stale {
                stale.push((file.clone(), mtime));
            }
            entries.push((file, mtime, st.len(), hit_idx, is_stale));
        }
        if warmup {
            stale.sort_by_key(|x| std::cmp::Reverse(x.1));
        }
        let warmed: HashSet<String> = if warmup {
            stale.into_iter().take(3).map(|(file, _)| file).collect()
        } else {
            HashSet::new()
        };
        let mut changed = false;
        for (file, mtime, size, hit_idx, is_stale) in entries {
            let warm_selected = warmup && warmed.contains(&file);
            if is_stale && !warm_selected {
                continue;
            }
            let unchanged = hit_idx.is_some_and(|i| {
                let h = &self.cache[i].1;
                h.mtime_ms == mtime && h.size == size
            });
            if unchanged {
                if let Some(i) = hit_idx {
                    let h = &mut self.cache[i].1;
                    if h.announce {
                        let sid = h.session.id.clone();
                        let name = trunc(&h.session.title, 8);
                        emissions.extend(h.recent.iter().cloned().map(|item| Emission {
                            item,
                            sid: sid.clone(),
                            name: name.clone(),
                        }));
                        h.announce = false;
                    }
                }
                continue;
            }
            // A stale file selected for warmup was historically decoded from
            // scratch. If it changed since the checkpoint, keep that behaviour.
            if warm_selected {
                jobs.push(DecodeJob {
                    file,
                    mtime,
                    size,
                    prev_seen: 0,
                    had_prev: false,
                });
                continue;
            }
            // The overwhelmingly common live case is an append to one of a
            // handful of compressed transcripts. Read and decode only those
            // new frames. A rewrite, truncation or anchor mismatch falls back
            // to the full parallel fold below.
            if let Some(i) = hit_idx
                && let Some(added) =
                    append_zstd(&mut self.cache[i].1, Path::new(&file), mtime, size)
            {
                emissions.extend(added);
                changed = true;
                continue;
            }
            jobs.push(DecodeJob {
                file,
                mtime,
                size,
                prev_seen: hit_idx
                    .map(|i| self.cache[i].1.session.seen_seq)
                    .unwrap_or(0),
                had_prev: hit_idx.is_some(),
            });
        }
        if jobs.is_empty() {
            if changed {
                self.dirty = true;
                self.save_cache(now);
            }
            return emissions;
        }
        // DSH keeps multi-megabyte compressed transcripts. Fold independent
        // sessions on a small worker pool instead of serialising hundreds of
        // megabytes of JSON through one core at cold start.
        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .min(jobs.len())
            .max(1);
        let next = AtomicUsize::new(0);
        let results: Vec<std::sync::Mutex<Option<Decoded>>> = (0..jobs.len())
            .map(|_| std::sync::Mutex::new(None))
            .collect();
        std::thread::scope(|scope| {
            let mut handles = Vec::with_capacity(workers);
            for _ in 0..workers {
                let jobs = &jobs;
                let next = &next;
                let results = &results;
                handles.push(scope.spawn(move || {
                    let mut names: HashMap<String, String> = HashMap::new();
                    loop {
                        let idx = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        if idx >= jobs.len() {
                            break;
                        }
                        let decoded = decode_job(&jobs[idx], &mut names);
                        *results[idx].lock().unwrap_or_else(|p| p.into_inner()) = decoded;
                    }
                }));
            }
            for h in handles {
                let _ = h.join();
            }
        });
        for (job, slot) in jobs.into_iter().zip(results) {
            let Some(decoded) = slot.into_inner().unwrap_or_else(|p| p.into_inner()) else {
                continue;
            };
            let hit_idx = self.cache.iter().position(|(f, _)| f == &job.file);
            if let Some(i) = hit_idx {
                self.cache[i].1 = decoded.cached;
            } else {
                self.cache.push((job.file, decoded.cached));
            }
            emissions.extend(decoded.emissions);
            changed = true;
        }
        if changed {
            self.dirty = true;
            self.save_cache(now);
        }
        emissions
    }

    pub fn sessions(&self) -> Vec<Session> {
        self.cache.iter().map(|(_, c)| c.session.clone()).collect()
    }

    pub fn stats(&self, now: i64) -> (usize, usize, usize, usize) {
        let ss: Vec<&Session> = self.cache.iter().map(|(_, c)| &c.session).collect();
        (
            self.cache.len(),
            ss.iter().filter(|s| now - s.mtime < self.active_ms).count(),
            ss.iter().filter(|s| s.running()).count(),
            self.files.len(),
        )
    }
}

struct DecodeJob {
    file: String,
    mtime: i64,
    size: u64,
    prev_seen: u64,
    had_prev: bool,
}

struct Decoded {
    cached: Cached,
    emissions: Vec<Emission>,
}

fn fingerprint(bytes: &[u8]) -> u64 {
    // FNV-1a over at most the final 16 bytes of the processed prefix.
    let start = bytes.len().saturating_sub(16);
    let mut h = 0xcbf29ce484222325u64;
    for b in &bytes[start..] {
        h = (h ^ u64::from(*b)).wrapping_mul(0x100000001b3);
    }
    h
}

/// Decode only complete zstd frames at the beginning of a tail. The returned
/// byte count is the append boundary for the next scan; a partially written
/// final frame stays untouched until a later scan.
fn decode_zstd_prefix(buf: &[u8]) -> Option<(String, usize)> {
    let mut offset = 0usize;
    let mut text = String::new();
    while offset < buf.len() && &buf[offset..offset.saturating_add(4).min(buf.len())] == ZSTD_MAGIC
    {
        let rest = &buf[offset..];
        let Ok(size) = zstd::zstd_safe::find_frame_compressed_size(rest) else {
            break;
        };
        if size == 0 || size > rest.len() {
            break;
        }
        let mut decoded = Vec::new();
        let ok = zstd::stream::read::Decoder::new(Cursor::new(&rest[..size]))
            .ok()
            .and_then(|mut d| d.read_to_end(&mut decoded).ok())
            .is_some();
        if !ok {
            break;
        }
        match String::from_utf8(decoded) {
            Ok(part) => text.push_str(&part),
            Err(_) => break,
        }
        offset += size;
    }
    (offset > 0).then_some((text, offset))
}

fn lines_to_events(text: &str) -> Vec<Value> {
    text.lines()
        .filter_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
        .collect()
}

/// Incrementally consume appended zstd frames. `None` means the cached prefix
/// cannot safely be reused and the caller must perform a full rebuild.
fn append_zstd(
    cached: &mut Cached,
    path: &Path,
    mtime: i64,
    new_size: u64,
) -> Option<Vec<Emission>> {
    if cached.processed == 0 || cached.fold.is_none() || new_size <= cached.processed {
        return None;
    }
    let mut file = File::open(path).ok()?;
    let check_len = cached.processed.min(16) as usize;
    file.seek(SeekFrom::Start(cached.processed - check_len as u64))
        .ok()?;
    let mut anchor = vec![0u8; check_len];
    file.read_exact(&mut anchor).ok()?;
    if fingerprint(&anchor) != cached.anchor {
        return None;
    }
    let mut tail = Vec::new();
    file.read_to_end(&mut tail).ok()?;
    let Some((decoded, consumed)) = decode_zstd_prefix(&tail) else {
        // A frame can be between two writes. Preserve the checkpoint and wait.
        return if tail.starts_with(ZSTD_MAGIC) {
            Some(Vec::new())
        } else {
            None
        };
    };
    let mut text = std::mem::take(&mut cached.pending);
    text.push_str(&decoded);
    let mut events = Vec::new();
    if let Some(end) = text.rfind('\n') {
        events.extend(lines_to_events(&text[..=end]));
        let rest = text[end + 1..].to_string();
        if !rest.trim().is_empty() {
            if let Ok(value) = serde_json::from_str::<Value>(rest.trim()) {
                events.push(value);
            } else {
                cached.pending = rest;
            }
        }
    } else if !text.trim().is_empty() {
        if let Ok(value) = serde_json::from_str::<Value>(text.trim()) {
            events.push(value);
        } else {
            cached.pending = text;
        }
    }
    let mut fold = cached.fold.take()?;
    let prev_seen = cached.session.seen_seq;
    let mut max_seq = prev_seen;
    let mut added_items = Vec::new();
    for event in &events {
        fold.push(event);
        let seq = number(event.get("seq")) as u64;
        if seq > prev_seen
            && let Some(item) = event_to_feed(event, &mut cached.names)
        {
            added_items.push(item);
        }
        max_seq = max_seq.max(seq);
    }
    let mut session = fold.finish();
    session.mtime = mtime;
    session.seen_seq = max_seq;
    fold.session.mtime = mtime;
    fold.session.seen_seq = max_seq;
    cached.fold = Some(fold);
    cached.session = session;
    cached.mtime_ms = mtime;
    cached.processed += consumed as u64;
    cached.size = cached.processed;
    // Keep a rolling fingerprint of the last 16 processed bytes. An appended
    // frame can be smaller than the anchor window.
    let mut window = Vec::with_capacity(16);
    if consumed >= 16 {
        window.extend_from_slice(&tail[consumed - 16..consumed]);
    } else {
        let need = 16 - consumed;
        window.extend_from_slice(&anchor[anchor.len().saturating_sub(need)..]);
        window.extend_from_slice(&tail[..consumed]);
    }
    cached.anchor = fingerprint(&window);
    let short = trunc(&cached.session.title, 8);
    let added: Vec<Emission> = added_items
        .into_iter()
        .map(|item| Emission {
            item,
            sid: cached.session.id.clone(),
            name: short.clone(),
        })
        .collect();
    cached
        .recent
        .extend(added.iter().map(|emission| emission.item.clone()));
    if cached.recent.len() > 10 {
        let drop = cached.recent.len() - 10;
        cached.recent.drain(..drop);
    }
    Some(added)
}

fn decode_job(job: &DecodeJob, _shared_names: &mut HashMap<String, String>) -> Option<Decoded> {
    let buf = fs::read(&job.file).ok()?;
    if buf.is_empty() {
        return None;
    }
    let events = parse_session(&buf);
    if events.is_empty() {
        return None;
    }
    let path = Path::new(&job.file);
    let sid = path
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .unwrap_or("session");
    let mut state = FoldState::new(sid, job.mtime);
    for event in &events {
        state.push(event);
    }
    let mut session = state.finish();
    session.file = Some(job.file.clone());
    let compressed = buf.starts_with(ZSTD_MAGIC);
    let (processed, pending, anchor) = if compressed {
        let (text, processed) = decode_zstd_prefix(&buf)?;
        let pending = text
            .rsplit('\n')
            .next()
            .filter(|last| {
                !last.trim().is_empty() && serde_json::from_str::<Value>(last.trim()).is_err()
            })
            .unwrap_or("")
            .to_string();
        let anchor = fingerprint(&buf[processed.saturating_sub(16)..processed]);
        (processed as u64, pending, anchor)
    } else {
        (buf.len() as u64, String::new(), 0)
    };
    // A fresh fold only needs names for this transcript's live calls. Keeping
    // them with the cache lets later appended frames resolve failed tools.
    let mut names = HashMap::new();
    let batch: Vec<&Value> = events
        .iter()
        .filter(|e| number(e.get("seq")) > job.prev_seen as f64)
        .collect();
    let short = trunc(&session.title, 8);
    let mut emissions = Vec::new();
    if job.had_prev {
        for event in &batch {
            if let Some(item) = event_to_feed(event, &mut names) {
                emissions.push(Emission {
                    item,
                    sid: sid.into(),
                    name: short.clone(),
                });
            }
        }
    } else {
        let tail: Vec<&Value> = batch.iter().rev().take(80).rev().copied().collect();
        let items: Vec<LiveEventInput> = tail
            .iter()
            .filter_map(|e| event_to_feed(e, &mut names))
            .collect();
        for item in items.iter().rev().take(10).rev() {
            emissions.push(Emission {
                item: item.clone(),
                sid: sid.into(),
                name: short.clone(),
            });
        }
    }
    let max_seq = batch
        .iter()
        .map(|e| number(e.get("seq")) as u64)
        .max()
        .unwrap_or(job.prev_seen);
    session.seen_seq = max_seq.max(job.prev_seen);
    session.file = Some(job.file.clone());
    if compressed {
        state.session = session.clone();
    }
    // Retain the same bounded recent-feed window that a cold start would
    // announce, independently of incremental emissions for this refresh.
    let mut recent_names = HashMap::new();
    let recent_items: Vec<LiveEventInput> = events
        .iter()
        .rev()
        .take(80)
        .rev()
        .filter_map(|event| event_to_feed(event, &mut recent_names))
        .collect();
    let recent: Vec<LiveEventInput> = recent_items.iter().rev().take(10).rev().cloned().collect();
    Some(Decoded {
        cached: Cached {
            mtime_ms: job.mtime,
            size: if compressed { processed } else { job.size },
            session,
            fold: compressed.then_some(state),
            names,
            pending,
            processed,
            anchor,
            recent,
            announce: false,
        },
        emissions,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn folds_stream_and_builds_real_snippet() {
        let events = vec![
            json!({"type":"session","time":1000,"data":{"cwd":"D:\\work\\demo","delegationDepth":0}}),
            json!({"type":"session/title","time":1100,"data":{"title":"Rust 桥迁移"}}),
            json!({"type":"turn/start","time":1200,"data":{}}),
            json!({"type":"step/start","time":1300,"data":{"turn":1,"step":2}}),
            json!({"type":"tool/call","time":2000,"data":{"callId":"a","name":"write","arguments":"{\"file_path\":\"src/lib.rs\",\"content\":\"fn main() {}\\n\"}"}}),
            json!({"type":"tool/result","time":2500,"data":{"toolCallId":"a","message":{"content":[{"type":"text","text":"ok"}]}}}),
            json!({"type":"step/end","time":2600,"data":{"turn":1,"step":2}}),
            json!({"type":"todo/write","time":2700,"data":{"todos":[{"content":"cut over","status":"in_progress"}]}}),
        ];
        let s = fold_session("sid123", &events, 3000);
        assert_eq!(s.title, "Rust 桥迁移");
        assert_eq!(s.done, 1);
        assert_eq!(s.turns, 1);
        assert_eq!(s.open_step, None);
        assert_eq!(s.current, None);
        assert_eq!(s.snippets[0].file, "src/lib.rs");
        assert_eq!(s.todos[0].status, "in_progress");
        assert_eq!(s.gaps, vec![100, 100, 100, 700, 500, 100, 100]);
    }

    #[test]
    fn decodes_concatenated_zstd_frames_and_plain_jsonl() {
        let a = br#"{"type":"turn/start","seq":1,"time":1}
"#;
        let b = br#"{"type":"turn/start","seq":2,"time":2}
"#;
        let mut bytes = zstd::encode_all(Cursor::new(a), 1).unwrap();
        bytes.extend(zstd::encode_all(Cursor::new(b), 1).unwrap());
        let events = parse_session(&bytes);
        assert_eq!(events.len(), 2);
        let plain = br#"{"type":"turn/start","seq":3,"time":3}
not json
"#;
        assert_eq!(parse_session(plain).len(), 1);
    }

    #[test]
    fn failure_reason_keeps_exit_code_and_summary() {
        assert_eq!(
            short_reason("Process exited with code 7: tests failed\nmore"),
            "exit 7 · tests failed more"
        );
    }

    #[test]
    fn incremental_zstd_matches_full_fold_and_ignores_partial_tail() {
        let dir = std::env::temp_dir().join(format!("ao-dsh-inc-{}", std::process::id()));
        let session_dir = dir.join("ws").join("sid-inc");
        fs::create_dir_all(&session_dir).unwrap();
        let path = session_dir.join("session.v4.jsonl.zstd");
        let line = |v: Value| format!("{v}\n").into_bytes();
        let first =
            line(json!({"type":"session/title","seq":1,"time":1000,"data":{"title":"增量测试"}}));
        let mut both = first.clone();
        both.extend(line(json!({"type":"turn/start","seq":2,"time":1100})));
        fs::write(&path, zstd::encode_all(Cursor::new(both), 1).unwrap()).unwrap();
        let mut source = DshSource::new(&dir, 600_000);
        let now = now_ms();
        let initial = source.scan(true, now);
        assert!(initial.is_empty());
        let second = zstd::encode_all(
            Cursor::new(line(json!({"type":"turn/start","seq":3,"time":1200}))),
            1,
        )
        .unwrap();
        let third = zstd::encode_all(
            Cursor::new(line(json!({"type":"tool/call","seq":4,"time":1300,"data":{"callId":"c1","name":"write","arguments":"{}"}}))),
            1,
        )
        .unwrap();
        let mut a = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        std::io::Write::write_all(&mut a, &second).unwrap();
        drop(a);
        let added = source.scan(false, now + 10);
        assert!(added.is_empty());
        let cached = &source.cache[0].1;
        assert!(cached.fold.is_some());
        assert_eq!(cached.session.turns, 2);
        assert_eq!(cached.session.seen_seq, 3);
        let before = cached.processed;
        let mut a = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        std::io::Write::write_all(&mut a, &third[..third.len() / 2]).unwrap();
        drop(a);
        let waiting = source.scan(false, now + 20);
        assert!(waiting.is_empty());
        assert_eq!(source.cache[0].1.processed, before);
        let mut a = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        std::io::Write::write_all(&mut a, &third[third.len() / 2..]).unwrap();
        drop(a);
        let completed = source.scan(false, now + 30);
        assert_eq!(completed.len(), 1);
        let cached = &source.cache[0].1;
        let full = fold_session(
            "sid-inc",
            &parse_session(&fs::read(&path).unwrap()),
            now + 30,
        );
        assert_eq!(cached.session.turns, full.turns);
        assert_eq!(cached.session.seen_seq, 4);
        assert_eq!(cached.session.current, full.current);
        assert_eq!(cached.session.calls.len(), full.calls.len());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn disk_cache_restores_recent_feed_and_continues_incrementally() {
        let dir = std::env::temp_dir().join(format!("ao-dsh-disk-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let session_dir = dir.join("ws").join("sid-disk");
        fs::create_dir_all(&session_dir).unwrap();
        let path = session_dir.join("session.v4.jsonl.zstd");
        let line = |v: Value| format!("{v}\n").into_bytes();
        let mut first =
            line(json!({"type":"session/title","seq":1,"time":1000,"data":{"title":"磁盘缓存"}}));
        first.extend(line(
            json!({"type":"turn/start","seq":2,"time":1010,"data":{}}),
        ));
        first.extend(line(json!({"type":"tool/call","seq":3,"time":1020,"data":{"callId":"c1","name":"write","arguments":"{}"}})));
        fs::write(&path, zstd::encode_all(Cursor::new(first), 1).unwrap()).unwrap();
        let cache_path = dir.join("cache").join("dsh-fold-v1.json");
        let now = now_ms();

        let mut first_process = DshSource::new(&dir, 600_000).with_cache_path(&cache_path);
        let cold = first_process.scan(true, now);
        assert_eq!(cold.len(), 1);
        assert!(cache_path.is_file());
        assert!(!first_process.cache[0].1.announce);
        assert_eq!(first_process.cache[0].1.recent.len(), 1);

        let mut second_process = DshSource::new(&dir, 600_000).with_cache_path(&cache_path);
        assert_eq!(second_process.cache.len(), 1);
        assert!(second_process.cache[0].1.announce);
        let warm = second_process.scan(true, now + 10);
        assert_eq!(warm.len(), 1);
        assert_eq!(warm[0].item.name, cold[0].item.name);
        assert_eq!(warm[0].item.verb, cold[0].item.verb);
        assert!(!second_process.cache[0].1.announce);
        assert_eq!(second_process.cache[0].1.session.turns, 1);

        let appended = zstd::encode_all(
            Cursor::new(line(json!({"type":"assistant/message","seq":4,"time":1100,"data":{"message":{"content":[{"type":"text","text":"重启后的增量"}]}}}))),
            1,
        )
        .unwrap();
        let mut handle = fs::OpenOptions::new().append(true).open(&path).unwrap();
        std::io::Write::write_all(&mut handle, &appended).unwrap();
        drop(handle);
        let added = second_process.scan(false, now + 20);
        assert_eq!(added.len(), 1);
        assert_eq!(added[0].item.name, "重启后的增量");
        assert_eq!(second_process.cache[0].1.session.seen_seq, 4);
        assert_eq!(second_process.cache[0].1.recent.len(), 2);
        assert!(!second_process.cache[0].1.announce);
        drop(second_process);

        let mut third_process = DshSource::new(&dir, 600_000).with_cache_path(&cache_path);
        assert_eq!(third_process.cache.len(), 1);
        let restored = third_process.scan(true, now + 30);
        assert_eq!(restored.len(), 2);
        assert_eq!(restored[0].item.name, cold[0].item.name);
        assert_eq!(restored[1].item.name, "重启后的增量");
        assert_eq!(third_process.cache[0].1.session.seen_seq, 4);

        // Replacing a transcript with a shorter one invalidates its saved
        // checkpoint; a fresh fold must win instead of leaking the old title.
        let replacement = zstd::encode_all(
            Cursor::new(line(
                json!({"type":"session/title","seq":1,"time":1200,"data":{"title":"已重写"}}),
            )),
            1,
        )
        .unwrap();
        fs::write(&path, replacement).unwrap();
        let mut rewritten = DshSource::new(&dir, 600_000).with_cache_path(&cache_path);
        assert!(rewritten.cache.is_empty());
        rewritten.scan(true, now + 40);
        assert_eq!(rewritten.cache[0].1.session.title, "已重写");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn damaged_or_foreign_disk_cache_is_ignored() {
        let dir = std::env::temp_dir().join(format!("ao-dsh-badcache-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let cache_path = dir.join("cache.json");
        fs::create_dir_all(&dir).unwrap();
        fs::write(&cache_path, b"{not-json").unwrap();
        let mut source = DshSource::new(&dir, 600_000).with_cache_path(&cache_path);
        assert!(source.cache.is_empty());
        assert!(source.scan(true, now_ms()).is_empty());

        let other = dir.join("other");
        fs::create_dir_all(&other).unwrap();
        let foreign = DshSource::new(&other, 600_000).with_cache_path(&cache_path);
        assert!(foreign.cache.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }
}
