//! Native local HTTP service.  The desktop host calls [`run`] on a worker
//! thread; no Node process, npm package, or external web framework is needed.

use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use anyhow::{Context, Result, anyhow};
use serde::Serialize;
use serde_json::{Value, json};

use crate::core::{Codes, Live, StateInput, build_state, now_ms};
use crate::mail_service::MailService;
use crate::models::{DashboardState, FeedEvent, LiveEvent, Session, SourceInfo};
use crate::sources::claude::ClaudeSource;
use crate::sources::codex::CodexSource;
use crate::sources::dsh::DshSource;
use crate::wecom::WeComService;

pub const MAX_TASKS: usize = 240;

#[derive(Clone, Debug)]
pub struct ServerConfig {
    pub host: String,
    pub port: u16,
    pub app_dir: PathBuf,
    pub dsh_sessions: PathBuf,
    pub codex_sessions: Vec<PathBuf>,
    pub claude_projects: PathBuf,
    pub active_min: i64,
    pub ws_min: i64,
    pub max_agents: usize,
    pub default_source: String,
    pub token: String,
    pub debug: bool,
    pub allow_origins: Vec<String>,
    pub scan_interval: Duration,
    /// Optional writable directory for derived, rebuildable transcript folds.
    pub cache_dir: Option<PathBuf>,
    /// Tests can disable the background scanner and drive `BridgeEngine::scan` directly.
    pub scan_background: bool,
}

impl ServerConfig {
    pub fn local(port: u16, app_dir: PathBuf, dsh_sessions: PathBuf) -> Self {
        let home = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
            .unwrap_or_default();
        Self {
            host: "127.0.0.1".into(),
            port,
            app_dir,
            dsh_sessions,
            codex_sessions: vec![
                home.join(".codex").join("sessions"),
                home.join(".codex").join("archived_sessions"),
            ],
            claude_projects: home.join(".claude").join("projects"),
            active_min: 45,
            ws_min: 2880,
            max_agents: 12,
            default_source: "dsh".into(),
            token: String::new(),
            debug: false,
            allow_origins: Vec::new(),
            scan_interval: Duration::from_millis(800),
            cache_dir: None,
            scan_background: true,
        }
    }
}

#[derive(Serialize)]
pub struct SourcesPayload<'a> {
    pub current: &'a str,
    pub sources: Vec<SourceInfo>,
}

#[derive(Serialize)]
struct DebugSession {
    src: String,
    id: String,
    title: String,
    depth: i64,
    running: bool,
    #[serde(rename = "ageMin")]
    age_min: i64,
    calls: usize,
    todos: usize,
}

struct SourceSlot<S> {
    source: Option<S>,
    sessions: Vec<Session>,
    stats: (usize, usize, usize, usize),
    live: Live,
}

impl<S> SourceSlot<S> {
    fn new(source: S) -> Self {
        Self {
            source: Some(source),
            sessions: Vec::new(),
            stats: (0, 0, 0, 0),
            live: Live::default(),
        }
    }
}

pub struct BridgeEngine {
    pub cfg: ServerConfig,
    dsh: SourceSlot<DshSource>,
    codex: SourceSlot<CodexSource>,
    claude: SourceSlot<ClaudeSource>,
    global_live: Live,
    codes: HashMap<String, Codes>,
    epoch: String,
}

impl BridgeEngine {
    pub fn new(cfg: ServerConfig) -> Self {
        let mut dsh = DshSource::new(
            &cfg.dsh_sessions,
            (cfg.ws_min.max(cfg.active_min) * 60_000).max(1),
        );
        if let Some(dir) = &cfg.cache_dir {
            dsh = dsh.with_cache_path(dir.join("dsh-fold-v1.json"));
        }
        let active_ms = (cfg.active_min * 60_000).max(1);
        let codex = CodexSource::new(cfg.codex_sessions.iter(), active_ms);
        let claude = ClaudeSource::new(&cfg.claude_projects, active_ms);
        let epoch = format!("{:x}-{:x}", now_ms(), std::process::id());
        Self {
            cfg,
            dsh: SourceSlot::new(dsh),
            codex: SourceSlot::new(codex),
            claude: SourceSlot::new(claude),
            global_live: Live::default(),
            codes: HashMap::new(),
            epoch,
        }
    }

    pub fn scan(&mut self, warmup: bool) {
        let now = now_ms();
        if let Some(mut source) = self.dsh.source.take() {
            let emissions = source.scan(warmup, now);
            let sessions = source.sessions();
            let stats = source.stats(now);
            apply_scan(
                &mut self.dsh,
                &mut self.global_live,
                source,
                sessions,
                stats,
                emissions,
                now,
            );
        }
        if let Some(mut source) = self.codex.source.take() {
            let emissions = source.scan(warmup, now);
            let sessions = source.sessions();
            let stats = source.stats(now);
            apply_scan(
                &mut self.codex,
                &mut self.global_live,
                source,
                sessions,
                stats,
                emissions,
                now,
            );
        }
        if let Some(mut source) = self.claude.source.take() {
            let emissions = source.scan(warmup, now);
            let sessions = source.sessions();
            let stats = source.stats(now);
            apply_scan(
                &mut self.claude,
                &mut self.global_live,
                source,
                sessions,
                stats,
                emissions,
                now,
            );
        }
    }

    fn sources(&self, with_path: bool) -> Vec<SourceInfo> {
        let source_info = |id: &str,
                           name: &str,
                           note: &str,
                           stats: (usize, usize, usize, usize),
                           available: bool,
                           path: Option<String>| SourceInfo {
            id: id.into(),
            name: name.into(),
            note: note.into(),
            available: stats.0 > 0 || available,
            sessions: stats.0,
            active: stats.1,
            running: stats.2,
            files: stats.3,
            path: with_path.then_some(path).flatten(),
        };
        let mut info = vec![source_info(
            "dsh",
            "DSH",
            "DeepSeek Harness 会话",
            self.dsh.stats,
            self.dsh.source.as_ref().is_some_and(|s| s.available()),
            Some(self.cfg.dsh_sessions.to_string_lossy().into_owned()),
        )];
        if (self.codex.source.as_ref().is_some_and(|s| {
            info.push(source_info(
                "codex",
                "Codex",
                "OpenAI Codex 会话",
                self.codex.stats,
                s.available(),
                Some(s.path()),
            ));
            true
        }) || !self.codex.sessions.is_empty()
            || with_path)
            && info.len() == 1
        {
            info.push(source_info(
                "codex",
                "Codex",
                "OpenAI Codex 会话",
                self.codex.stats,
                false,
                Some(
                    self.codex
                        .source
                        .as_ref()
                        .map(|s| s.path())
                        .unwrap_or_default(),
                ),
            ));
        }
        if (self.claude.source.as_ref().is_some_and(|s| {
            info.push(source_info(
                "claude",
                "Claude Code",
                "Anthropic Claude Code 会话",
                self.claude.stats,
                s.available(),
                Some(s.path()),
            ));
            true
        }) || !self.claude.sessions.is_empty()
            || with_path)
            && info.iter().all(|i| i.id != "claude")
        {
            info.push(source_info(
                "claude",
                "Claude Code",
                "Anthropic Claude Code 会话",
                self.claude.stats,
                false,
                Some(
                    self.claude
                        .source
                        .as_ref()
                        .map(|s| s.path())
                        .unwrap_or_default(),
                ),
            ));
        }
        info
    }

    fn pick_source(&self, requested: Option<&str>) -> String {
        match requested.unwrap_or("").trim() {
            "dsh" | "codex" | "claude" | "all" => requested.unwrap_or("").trim().into(),
            _ => self.cfg.default_source.clone(),
        }
    }

    pub fn state(&mut self, requested: Option<&str>) -> DashboardState {
        let source = self.pick_source(requested);
        let sessions: Vec<Session> = if source == "all" {
            self.dsh
                .sessions
                .iter()
                .chain(self.codex.sessions.iter())
                .chain(self.claude.sessions.iter())
                .cloned()
                .collect()
        } else {
            match source.as_str() {
                "dsh" => self.dsh.sessions.clone(),
                "codex" => self.codex.sessions.clone(),
                "claude" => self.claude.sessions.clone(),
                _ => Vec::new(),
            }
        };
        let live = if source == "all" {
            &self.global_live
        } else {
            match source.as_str() {
                "dsh" => &self.dsh.live,
                "codex" => &self.codex.live,
                "claude" => &self.claude.live,
                _ => &self.global_live,
            }
        };
        let sources = self.sources(false);
        let codes = self.codes.entry(source.clone()).or_default();
        let active_ms = self.cfg.active_min * 60_000;
        let ws_ms = self.cfg.ws_min.max(self.cfg.active_min) * 60_000;
        let mut state = build_state(StateInput {
            sessions: &sessions,
            live: Some(live),
            codes,
            active_ms,
            ws_ms,
            max_agents: self.cfg.max_agents,
            max_tasks: MAX_TASKS,
            served_from: self
                .cfg
                .app_dir
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("app"),
            source: &source,
            now: now_ms(),
        });
        state.source = source;
        state.source_list = sources;
        state.epoch = self.epoch.clone();
        state
    }

    pub fn events(&mut self, requested: Option<&str>, after: u64) -> Vec<FeedEvent> {
        let source = self.pick_source(requested);
        let book = self.codes.entry(source.clone()).or_default();
        let live: &Live = if source == "all" {
            &self.global_live
        } else {
            match source.as_str() {
                "dsh" => &self.dsh.live,
                "codex" => &self.codex.live,
                "claude" => &self.claude.live,
                _ => &self.global_live,
            }
        };
        live.since(after)
            .into_iter()
            .map(|e: LiveEvent| {
                let agent = if source == "all" {
                    ["dsh", "codex", "claude"]
                        .iter()
                        .map(|k| book.get(&format!("{k}:{}", e.sid)))
                        .find(|code| !code.is_empty())
                        .unwrap_or_default()
                } else {
                    book.get(&format!("{source}:{}", e.sid))
                };
                FeedEvent {
                    seq: e.seq,
                    verb: e.verb,
                    task_name: e.task_name,
                    kind: e.kind,
                    name: e.name,
                    agent,
                    ok: e.ok,
                }
            })
            .collect()
    }

    fn debug_payload(&self, requested: Option<&str>) -> Value {
        let source = self.pick_source(requested);
        let sessions: Vec<&Session> = if source == "all" {
            self.dsh
                .sessions
                .iter()
                .chain(self.codex.sessions.iter())
                .chain(self.claude.sessions.iter())
                .collect()
        } else {
            match source.as_str() {
                "dsh" => self.dsh.sessions.iter().collect(),
                "codex" => self.codex.sessions.iter().collect(),
                "claude" => self.claude.sessions.iter().collect(),
                _ => Vec::new(),
            }
        };
        let now = now_ms();
        let mut rows: Vec<(i64, DebugSession)> = sessions
            .into_iter()
            .map(|s| {
                let age = (now - s.mtime + 30_000).div_euclid(60_000);
                let running = s.running();
                (
                    age,
                    DebugSession {
                        src: s.src.clone(),
                        id: s.id.clone(),
                        title: s.title.clone(),
                        depth: s.depth,
                        running,
                        age_min: age,
                        calls: s.calls.len(),
                        todos: s.todos.len(),
                    },
                )
            })
            .collect();
        rows.sort_by_key(|(age, _)| *age);
        json!({ "servedFrom": self.cfg.app_dir.file_name().and_then(|s| s.to_str()).unwrap_or("app"),
            "servedDir": self.cfg.app_dir, "source": source, "defaultSource": self.cfg.default_source,
            "activeMin": self.cfg.active_min, "sources": self.sources(true),
            "sessions": rows.into_iter().take(20).map(|(_, r)| r).collect::<Vec<_>>() })
    }
}

pub fn scan_loop(engine: Arc<Mutex<BridgeEngine>>, stop: Arc<AtomicBool>) {
    loop {
        if stop.load(Ordering::Relaxed) {
            return;
        }
        let (dsh, interval) = {
            let mut g = engine.lock().unwrap_or_else(|p| p.into_inner());
            (g.dsh.source.take(), g.cfg.scan_interval)
        };
        if let Some(mut source) = dsh {
            // Expensive disk/decompression work happens without the HTTP state
            // lock: the dashboard keeps serving the previous coherent snapshot.
            let now = now_ms();
            let emissions = source.scan(false, now);
            let sessions = source.sessions();
            let stats = source.stats(now);
            let mut g = engine.lock().unwrap_or_else(|p| p.into_inner());
            let BridgeEngine {
                dsh: slot,
                global_live,
                ..
            } = &mut *g;
            apply_scan(slot, global_live, source, sessions, stats, emissions, now);
        }
        scan_siblings(&engine, now_ms());
        thread::sleep(interval);
    }
}

fn scan_siblings(engine: &Arc<Mutex<BridgeEngine>>, now: i64) {
    let (codex, claude) = {
        let mut g = engine.lock().unwrap_or_else(|p| p.into_inner());
        (g.codex.source.take(), g.claude.source.take())
    };
    if let Some(mut source) = codex {
        let emissions = source.scan(false, now);
        let sessions = source.sessions();
        let stats = source.stats(now);
        let mut g = engine.lock().unwrap_or_else(|p| p.into_inner());
        let BridgeEngine {
            codex: slot,
            global_live,
            ..
        } = &mut *g;
        apply_scan(slot, global_live, source, sessions, stats, emissions, now);
    }
    if let Some(mut source) = claude {
        let emissions = source.scan(false, now);
        let sessions = source.sessions();
        let stats = source.stats(now);
        let mut g = engine.lock().unwrap_or_else(|p| p.into_inner());
        let BridgeEngine {
            claude: slot,
            global_live,
            ..
        } = &mut *g;
        apply_scan(slot, global_live, source, sessions, stats, emissions, now);
    }
}

fn apply_scan<S>(
    slot: &mut SourceSlot<S>,
    global: &mut Live,
    source: S,
    sessions: Vec<Session>,
    stats: (usize, usize, usize, usize),
    emissions: Vec<crate::sources::Emission>,
    now: i64,
) {
    for e in &emissions {
        let item = &e.item;
        slot.live.push(item, &e.sid, &e.name, now);
        global.push(item, &e.sid, &e.name, now);
    }
    slot.sessions = sessions;
    slot.stats = stats;
    slot.source = Some(source);
}

/// Run until `stop` is raised. Binds synchronously before returning `Ok`, which
/// lets the desktop host know that a failed bind never leaves a ghost ready state.
pub fn run(cfg: ServerConfig, stop: Arc<AtomicBool>) -> Result<()> {
    let addr: SocketAddr = format!("{}:{}", cfg.host, cfg.port)
        .parse()
        .context("invalid bridge address")?;
    let listener = TcpListener::bind(addr).with_context(|| format!("bind bridge {addr}"))?;
    listener.set_nonblocking(true)?;
    let root = cfg.app_dir.parent().unwrap_or(&cfg.app_dir).to_path_buf();
    let mail_path = std::env::var_os("MAIL_CONFIG")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join("mail.json"));
    let mut engine = BridgeEngine::new(cfg);
    engine.scan(true);
    let engine = Arc::new(Mutex::new(engine));
    let mail = MailService::start(mail_path, Arc::clone(&stop));
    let wecom = WeComService::start(root, Arc::clone(&stop));
    if engine
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .cfg
        .scan_background
    {
        let e = Arc::clone(&engine);
        let s = Arc::clone(&stop);
        thread::spawn(move || scan_loop(e, s));
    }
    while !stop.load(Ordering::Relaxed) {
        match listener.accept() {
            Ok((stream, _)) => {
                let e = Arc::clone(&engine);
                let m = Arc::clone(&mail);
                let w = Arc::clone(&wecom);
                thread::spawn(move || {
                    let _ = serve_connection(stream, e, m, w);
                });
            }
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(12))
            }
            Err(err) => return Err(anyhow!("bridge accept: {err}")),
        }
    }
    wecom.shutdown();
    Ok(())
}

struct Request {
    target: String,
    headers: HashMap<String, String>,
}
fn parse_request(stream: &mut TcpStream) -> Option<Request> {
    stream.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
    let mut raw = Vec::with_capacity(2048);
    let mut buf = [0u8; 4096];
    while raw.len() < 64 * 1024 && !raw.windows(4).any(|w| w == b"\r\n\r\n") {
        let n = stream.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&buf[..n]);
    }
    let head = std::str::from_utf8(&raw).ok()?.split("\r\n\r\n").next()?;
    let mut lines = head.lines();
    let mut first = lines.next()?.split_whitespace();
    if first.next()? != "GET" {
        return None;
    }
    let target = first.next()?.to_string();
    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    Some(Request { target, headers })
}

fn host_only(value: &str) -> String {
    let mut value = value.trim().to_ascii_lowercase();
    for prefix in ["https://", "http://"] {
        if let Some(rest) = value.strip_prefix(prefix) {
            value = rest.into();
        }
    }
    if value.starts_with('[') {
        return value
            .split_once(']')
            .map(|(h, _)| format!("{h}]"))
            .unwrap_or(value);
    }
    value
        .rsplit_once(':')
        .filter(|(_, p)| p.chars().all(|c| c.is_ascii_digit()))
        .map(|(h, _)| h.to_string())
        .unwrap_or(value)
}

fn check_request(req: &Request, cfg: &ServerConfig) -> Option<&'static str> {
    let host = host_only(req.headers.get("host").map(String::as_str).unwrap_or(""));
    if !matches!(host.as_str(), "127.0.0.1" | "localhost" | "::1" | "[::1]") {
        return Some("bad host");
    }
    if let Some(origin) = req.headers.get("origin") {
        let o = origin.trim().to_ascii_lowercase();
        if cfg.allow_origins.iter().any(|a| a == &o) {
            return None;
        }
        if !matches!(
            host_only(&o).as_str(),
            "127.0.0.1" | "localhost" | "::1" | "[::1]"
        ) {
            return Some("bad origin");
        }
    }
    None
}

fn decode_component(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16)
        {
            out.push(v);
            i += 3;
            continue;
        }
        out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn query_value<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    query.split('&').find_map(|part| {
        let (k, v) = part.split_once('=')?;
        (decode_component(k) == key).then_some(v)
    })
}

fn send(stream: &mut TcpStream, status: &str, mime: &str, body: &[u8], origin: Option<&str>) {
    let len = body.len();
    let extra = origin.map(|o| format!("access-control-allow-origin: {o}\r\naccess-control-allow-headers: x-dsh-token, content-type\r\nvary: Origin\r\n")).unwrap_or_default();
    let head = format!(
        "HTTP/1.1 {status}\r\ncontent-type: {mime}\r\ncontent-length: {len}\r\ncache-control: no-store\r\nx-content-type-options: nosniff\r\nconnection: close\r\n{extra}\r\n"
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn serve_connection(
    mut stream: TcpStream,
    shared: Arc<Mutex<BridgeEngine>>,
    mail: Arc<MailService>,
    wecom: Arc<WeComService>,
) -> Result<()> {
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let Some(req) = parse_request(&mut stream) else {
        send(
            &mut stream,
            "400 Bad Request",
            "text/plain; charset=utf-8",
            b"bad request",
            None,
        );
        return Ok(());
    };
    let (before, query) = req.target.split_once('?').unwrap_or((&req.target, ""));
    let path = if before.starts_with('/') {
        before.to_string()
    } else {
        // Absolute-form request target, still restricted to local paths below.
        before
            .strip_prefix("http://")
            .and_then(|s| s.split_once('/'))
            .map(|(_, p)| format!("/{p}"))
            .unwrap_or_else(|| "/".into())
    };
    let (cfg_allow, cfg_token, cfg_debug, cfg_app) = {
        let g = shared.lock().unwrap_or_else(|p| p.into_inner());
        (
            g.cfg.allow_origins.clone(),
            g.cfg.token.clone(),
            g.cfg.debug,
            g.cfg.app_dir.clone(),
        )
    };
    let check_cfg = ServerConfig {
        allow_origins: cfg_allow.clone(),
        ..ServerConfig::local(0, cfg_app.clone(), PathBuf::new())
    };
    if let Some(reason) = check_request(&req, &check_cfg) {
        send(
            &mut stream,
            "403 Forbidden",
            "text/plain; charset=utf-8",
            reason.as_bytes(),
            None,
        );
        return Ok(());
    }
    let origin = req.headers.get("origin").map(String::as_str).filter(|o| {
        cfg_allow
            .iter()
            .any(|a| a == &o.trim().to_ascii_lowercase())
    });
    if !cfg_token.is_empty() {
        let got = query_value(query, "token")
            .map(decode_component)
            .or_else(|| req.headers.get("x-dsh-token").cloned())
            .unwrap_or_default();
        if got != cfg_token {
            if path.starts_with("/api/") {
                send(
                    &mut stream,
                    "401 Unauthorized",
                    "application/json; charset=utf-8",
                    br#"{"error":"unauthorized"}"#,
                    origin,
                );
            } else {
                send(
                    &mut stream,
                    "401 Unauthorized",
                    "text/plain; charset=utf-8",
                    "需要访问令牌".as_bytes(),
                    origin,
                );
            }
            return Ok(());
        }
    }
    if path == "/" || path == "/index.html" {
        match fs::read_to_string(cfg_app.join("index.html")) {
            Ok(html) => send(
                &mut stream,
                "200 OK",
                "text/html; charset=utf-8",
                html.as_bytes(),
                origin,
            ),
            Err(e) => send(
                &mut stream,
                "500 Internal Server Error",
                "text/plain; charset=utf-8",
                format!("读不到 index.html：{e}").as_bytes(),
                origin,
            ),
        }
        return Ok(());
    }
    if path == "/api/mail/probe" || path == "/api/ui/probe" {
        send(
            &mut stream,
            "200 OK",
            "text/plain; charset=utf-8",
            b"ok",
            origin,
        );
        return Ok(());
    }
    if path == "/api/mail" {
        let force = query_value(query, "refresh")
            .map(decode_component)
            .as_deref()
            == Some("1");
        let body = serde_json::to_vec(&mail.snapshot(force))?;
        send(
            &mut stream,
            "200 OK",
            "application/json; charset=utf-8",
            &body,
            origin,
        );
        return Ok(());
    }
    if path == "/api/wecom" {
        let body = serde_json::to_vec(&wecom.payload())?;
        send(
            &mut stream,
            "200 OK",
            "application/json; charset=utf-8",
            &body,
            origin,
        );
        return Ok(());
    }
    if path == "/api/wecom/test" {
        let image = query_value(query, "img").map(decode_component);
        wecom.test(image);
        let body = serde_json::to_vec(&wecom.payload())?;
        send(
            &mut stream,
            "200 OK",
            "application/json; charset=utf-8",
            &body,
            origin,
        );
        return Ok(());
    }
    if path == "/api/sources" {
        let g = shared.lock().unwrap_or_else(|p| p.into_inner());
        let current = g.pick_source(
            query_value(query, "source")
                .map(decode_component)
                .as_deref(),
        );
        let payload = SourcesPayload {
            current: &current,
            sources: g.sources(false),
        };
        send(
            &mut stream,
            "200 OK",
            "application/json; charset=utf-8",
            serde_json::to_vec(&payload)?.as_slice(),
            origin,
        );
        return Ok(());
    }
    if !path.starts_with("/api/agent-ops/") {
        send(
            &mut stream,
            "404 Not Found",
            "text/plain; charset=utf-8",
            b"not found",
            origin,
        );
        return Ok(());
    }
    let requested = query_value(query, "source").map(decode_component);
    let body = match path.as_str() {
        "/api/agent-ops/state" => serde_json::to_vec(
            &shared
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .state(requested.as_deref()),
        )?,
        "/api/agent-ops/events" => {
            let after = query_value(query, "after")
                .map(decode_component)
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(0);
            serde_json::to_vec(
                &shared
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .events(requested.as_deref(), after),
            )?
        }
        "/api/agent-ops/debug" if cfg_debug => serde_json::to_vec(
            &shared
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .debug_payload(requested.as_deref()),
        )?,
        _ => {
            send(
                &mut stream,
                "404 Not Found",
                "text/plain; charset=utf-8",
                b"not found",
                origin,
            );
            return Ok(());
        }
    };
    send(
        &mut stream,
        "200 OK",
        "application/json; charset=utf-8",
        &body,
        origin,
    );
    Ok(())
}
