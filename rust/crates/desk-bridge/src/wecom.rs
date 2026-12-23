//! WeCom alert orchestration.
//!
//! The existing pixel detector, list crop and Windows OCR helpers are kept as
//! isolated child processes. The bridge owns their lifecycle, merges their
//! event stream and exposes the same state contract as the former Node server.
use anyhow::{Result, anyhow};
use serde::Serialize;
use serde_json::Value;
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::{
    io::{BufRead, BufReader, Read},
    path::PathBuf,
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Clone)]
struct WeComCfg {
    enabled: bool,
    interval_ms: u64,
    debounce_sec: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WeComState {
    ok: bool,
    watching: bool,
    pid: u32,
    badge: i64,
    base: i64,
    popups: i64,
    fresh: i64,
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pills: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rail: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rows: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    diff: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    busy: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    iconic: Option<bool>,
    unread: u64,
    seq: u64,
    at: Option<String>,
    src: Option<String>,
    note: String,
    text: String,
    text_at: Option<String>,
}

impl Default for WeComState {
    fn default() -> Self {
        Self {
            ok: false,
            watching: false,
            pid: 0,
            badge: -1,
            base: -1,
            popups: 0,
            fresh: 0,
            title: String::new(),
            pills: None,
            rail: None,
            rows: None,
            diff: None,
            busy: None,
            iconic: None,
            unread: 0,
            seq: 0,
            at: None,
            src: None,
            note: "未启动".into(),
            text: String::new(),
            text_at: None,
        }
    }
}

pub struct WeComService {
    state: Arc<Mutex<WeComState>>,
    ocr_lock: Arc<Mutex<()>>,
    cfg_path: PathBuf,
    watcher: PathBuf,
    crop: PathBuf,
    ocr: PathBuf,
    worker: Mutex<Option<thread::JoinHandle<()>>>,
}

impl WeComService {
    pub fn start(root: PathBuf, stop: Arc<std::sync::atomic::AtomicBool>) -> Arc<Self> {
        let env_path = |key: &str, fallback: PathBuf| {
            std::env::var_os(key)
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .unwrap_or(fallback)
        };
        let tools = root.join("tools");
        let svc = Arc::new(Self {
            state: Arc::new(Mutex::new(WeComState::default())),
            ocr_lock: Arc::new(Mutex::new(())),
            cfg_path: env_path("WECOM_CONFIG", root.join("wecom.json")),
            watcher: env_path("WECOM_SCRIPT", tools.join("wecom-watch.ps1")),
            crop: env_path("WECOM_CROP", tools.join("wecom-crop.ps1")),
            ocr: env_path("WECOM_OCR", tools.join("wecom-ocr.ps1")),
            worker: Mutex::new(None),
        });
        let worker = Arc::clone(&svc);
        let handle = thread::spawn(move || worker.watch_loop(stop));
        *svc.worker.lock().unwrap_or_else(|p| p.into_inner()) = Some(handle);
        svc
    }

    /// Stop has already been raised by the server. Wait for the watcher child
    /// to be terminated so an embedded bridge never leaks it across restarts.
    pub fn shutdown(&self) {
        if let Some(handle) = self.worker.lock().unwrap_or_else(|p| p.into_inner()).take() {
            let _ = handle.join();
        }
    }

    fn config(&self) -> WeComCfg {
        let raw = std::fs::read_to_string(&self.cfg_path).unwrap_or_default();
        let raw = raw.trim_start_matches('\u{feff}');
        let value: Value = serde_json::from_str(raw).unwrap_or(Value::Null);
        let number =
            |key: &str, fallback: f64| value.get(key).and_then(Value::as_f64).unwrap_or(fallback);
        WeComCfg {
            enabled: value
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(true),
            interval_ms: number("intervalMs", 800.0).clamp(300.0, 5000.0) as u64,
            debounce_sec: number("debounceSec", 8.0).clamp(3.0, 120.0) as u64,
        }
    }

    fn update(&self, patch: impl FnOnce(&mut WeComState)) {
        patch(&mut self.state.lock().unwrap_or_else(|p| p.into_inner()));
    }

    pub fn payload(&self) -> Value {
        let cfg = self.config();
        let mut value =
            serde_json::to_value(&*self.state.lock().unwrap_or_else(|p| p.into_inner()))
                .unwrap_or_default();
        if let Some(map) = value.as_object_mut() {
            map.extend([
                ("enabled".into(), Value::Bool(cfg.enabled)),
                ("intervalMs".into(), Value::from(cfg.interval_ms)),
                ("debounceSec".into(), Value::from(cfg.debounce_sec)),
                ("pollSec".into(), Value::from(2)),
            ]);
        }
        value
    }

    /// Manual test uses the same state transition as a detector alert. The
    /// alert clears any previous OCR text before the new capture starts.
    pub fn test(&self, image: Option<String>) {
        let now = rfc3339_now();
        self.update(|s| {
            s.ok = true;
            s.watching = true;
            s.seq = s.seq.saturating_add(1);
            s.at = Some(now);
            s.src = Some("test".into());
            s.text.clear();
            s.text_at = None;
            s.unread = s.unread.max(1);
            s.note = "有新消息".into();
        });
        let seq = self.state.lock().unwrap_or_else(|p| p.into_inner()).seq;
        if let Some(path) = image {
            let lock = Arc::clone(&self.ocr_lock);
            let state = Arc::clone(&self.state);
            let ocr = self.ocr.clone();
            thread::spawn(move || {
                let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
                if let Some(text) = run_ocr(&ocr, &path) {
                    let mut s = state.lock().unwrap_or_else(|p| p.into_inner());
                    if s.seq == seq {
                        s.text = text;
                        s.text_at = Some(rfc3339_now());
                    }
                }
            });
        } else {
            let lock = Arc::clone(&self.ocr_lock);
            let state = Arc::clone(&self.state);
            let crop = self.crop.clone();
            let ocr = self.ocr.clone();
            thread::spawn(move || {
                let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
                if let Some(text) = crop_and_ocr(&crop, &ocr) {
                    let mut s = state.lock().unwrap_or_else(|p| p.into_inner());
                    if s.seq == seq {
                        s.text = text;
                        s.text_at = Some(rfc3339_now());
                    }
                }
            });
        }
    }

    fn start_ocr(&self, seq: u64, path: Option<String>) {
        let lock = Arc::clone(&self.ocr_lock);
        let state = Arc::clone(&self.state);
        let crop = self.crop.clone();
        let ocr = self.ocr.clone();
        thread::spawn(move || {
            let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
            let text = match path {
                Some(p) if !p.trim().is_empty() => run_ocr(&ocr, &p),
                _ => crop_and_ocr(&crop, &ocr),
            };
            if let Some(text) = text {
                let mut s = state.lock().unwrap_or_else(|p| p.into_inner());
                if s.seq == seq && s.src.as_deref() != Some("test") {
                    s.text = text;
                    s.text_at = Some(rfc3339_now());
                }
            }
        });
    }

    fn watch_loop(self: Arc<Self>, stop: Arc<std::sync::atomic::AtomicBool>) {
        let mut restarts = 0u32;
        while !stop.load(std::sync::atomic::Ordering::Relaxed) {
            let cfg = self.config();
            if !cfg.enabled {
                thread::sleep(Duration::from_secs(2));
                continue;
            }
            match self.spawn_watcher(&cfg) {
                Ok(mut child) => {
                    let stdout = child.stdout.take();
                    let Some(stdout) = stdout else { continue };
                    let (lines_tx, lines_rx) = std::sync::mpsc::channel::<String>();
                    let reader = thread::spawn(move || {
                        let mut reader = BufReader::new(stdout);
                        let mut line = String::new();
                        while let Ok(n) = reader.read_line(&mut line) {
                            if n == 0 {
                                break;
                            }
                            if lines_tx.send(std::mem::take(&mut line)).is_err() {
                                break;
                            }
                        }
                    });
                    let stderr = child.stderr.take();
                    // Keep the stderr pipe drained so the helper cannot block
                    // while enough warnings accumulate.
                    let drain = thread::spawn(move || {
                        if let Some(mut err) = stderr {
                            let mut sink = Vec::new();
                            let _ = err.read_to_end(&mut sink);
                        }
                    });
                    // stdout blocks while the desktop is idle. Poll the child and
                    // stop flag here so shutdown always terminates the watcher.
                    let status = loop {
                        while let Ok(line) = lines_rx.try_recv() {
                            if let Ok(msg) = serde_json::from_str::<Value>(line.trim()) {
                                self.handle(&msg);
                            }
                        }
                        if let Ok(Some(status)) = child.try_wait() {
                            break Some(status);
                        }
                        if stop.load(std::sync::atomic::Ordering::Relaxed) {
                            let _ = child.kill();
                            break child.wait().ok();
                        }
                        thread::sleep(Duration::from_millis(35));
                    };
                    let _ = reader.join();
                    let _ = drain.join();
                    if stop.load(std::sync::atomic::Ordering::Relaxed) {
                        break;
                    }
                    restarts = restarts.saturating_add(1);
                    let exit = status.and_then(|s| s.code()).unwrap_or(-1);
                    let note = format!("检测器已退出（{exit}），稍后重启");
                    self.update(|s| {
                        s.watching = false;
                        s.ok = false;
                        s.note = note;
                    });
                }
                Err(e) => {
                    restarts = restarts.saturating_add(1);
                    self.update(|s| {
                        s.watching = false;
                        s.ok = false;
                        s.note = format!("启动失败：{e}");
                    });
                }
            }
            let backoff = Duration::from_millis((5000 + restarts as u64 * 5000).min(30000));
            let until = Instant::now() + backoff;
            while !stop.load(std::sync::atomic::Ordering::Relaxed) && Instant::now() < until {
                thread::sleep(Duration::from_millis(100));
            }
        }
    }

    fn spawn_watcher(&self, cfg: &WeComCfg) -> Result<std::process::Child> {
        let mut cmd = powershell();
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(&self.watcher)
        .arg("-IntervalMs")
        .arg(cfg.interval_ms.to_string())
        .arg("-DebounceSec")
        .arg(cfg.debounce_sec.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
        cmd.spawn().map_err(|e| anyhow!("PowerShell: {e}"))
    }

    fn handle(&self, msg: &Value) {
        let kind = msg.get("t").and_then(Value::as_str).unwrap_or("");
        match kind {
            "hello" => self.update(|s| {
                s.ok = true;
                s.watching = false;
                s.note = "检测器已启动".into();
            }),
            "state" => {
                let mut s = self.state.lock().unwrap_or_else(|p| p.into_inner());
                s.ok = true;
                if let Some(v) = msg.get("pid").and_then(Value::as_u64) {
                    s.pid = v as u32;
                }
                if let Some(v) = msg.get("pills").and_then(Value::as_i64) {
                    s.badge = v;
                }
                if let Some(v) = msg.get("base").and_then(Value::as_i64) {
                    s.base = v;
                }
                if let Some(v) = msg.get("pills").and_then(Value::as_i64) {
                    s.pills = Some(v);
                }
                if let Some(v) = msg.get("rail").and_then(Value::as_i64) {
                    s.rail = Some(v);
                }
                if let Some(v) = msg.get("rows").and_then(Value::as_i64) {
                    s.rows = Some(v);
                }
                if let Some(v) = msg.get("diff").and_then(Value::as_f64) {
                    s.diff = Some(v);
                }
                if let Some(v) = msg.get("busy").and_then(Value::as_bool) {
                    s.busy = Some(v);
                }
                if let Some(v) = msg.get("iconic").and_then(Value::as_bool) {
                    s.iconic = Some(v);
                }
                if let Some(v) = msg.get("popups").and_then(Value::as_i64) {
                    s.popups = v;
                }
                if let Some(v) = msg.get("fresh").and_then(Value::as_i64) {
                    s.fresh = v;
                }
                if let Some(v) = msg
                    .get("title")
                    .and_then(Value::as_str)
                    .filter(|v| !v.is_empty())
                {
                    s.title = v.into();
                }
                s.watching = msg.get("watched").and_then(Value::as_bool).unwrap_or(true);
                let iconic = msg.get("iconic").and_then(Value::as_bool) == Some(true);
                s.note = msg
                    .get("note")
                    .and_then(Value::as_str)
                    .filter(|v| !v.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| {
                        if !s.watching {
                            "企业微信未运行".into()
                        } else if iconic {
                            "窗口已最小化：只能响铃，取不到内容".into()
                        } else {
                            "监听中".into()
                        }
                    });
            }
            "alert" => {
                let at = msg
                    .get("at")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .unwrap_or_else(rfc3339_now);
                let src = msg
                    .get("src")
                    .and_then(Value::as_str)
                    .unwrap_or("pills")
                    .to_owned();
                let badge = msg.get("pills").and_then(Value::as_i64);
                let diff = msg.get("diff").and_then(Value::as_f64);
                let unread = msg
                    .get("unread")
                    .and_then(Value::as_u64)
                    .unwrap_or(1)
                    .max(1);
                let seq = {
                    let mut s = self.state.lock().unwrap_or_else(|p| p.into_inner());
                    s.ok = true;
                    s.watching = true;
                    s.seq = s.seq.saturating_add(1);
                    s.at = Some(at);
                    s.src = Some(src.clone());
                    s.text.clear();
                    s.text_at = None;
                    if let Some(v) = badge {
                        s.badge = v;
                        s.pills = Some(v);
                    }
                    if let Some(v) = diff {
                        s.diff = Some(v);
                    }
                    s.unread = unread;
                    s.note = "有新消息".into();
                    s.seq
                };
                let path = msg.get("crop").and_then(Value::as_str).map(str::to_owned);
                if path.is_some() || src != "test" {
                    self.start_ocr(seq, path);
                }
            }
            "fatal" | "warn" => {
                let note: String = msg
                    .get("msg")
                    .and_then(Value::as_str)
                    .unwrap_or("异常")
                    .chars()
                    .take(200)
                    .collect();
                self.update(|s| {
                    s.ok = false;
                    s.watching = false;
                    s.note = note;
                });
            }
            _ => {}
        }
    }
}

fn powershell() -> Command {
    let mut cmd = Command::new("powershell.exe");
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

fn run_ocr(script: &PathBuf, image: &str) -> Option<String> {
    let output = powershell()
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(script)
        .arg("-Path")
        .arg(image)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let lines: Vec<&str> = stdout
        .lines()
        .map(str::trim)
        .filter(|v| v.chars().count() >= 2)
        .take(2)
        .collect();
    if lines.is_empty() {
        return None;
    }
    Some(lines.join("\n").chars().take(160).collect())
}

fn crop_and_ocr(crop: &PathBuf, ocr: &PathBuf) -> Option<String> {
    let output = powershell()
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(crop)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let path = stdout.lines().map(str::trim).rfind(|v| !v.is_empty())?;
    run_ocr(ocr, path)
}

fn rfc3339_now() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|v| v.as_secs() as i64)
        .unwrap_or(0);
    // Only a stable timestamp string is consumed by the renderer; millisecond
    // precision is unnecessary for the alert ordering, which uses `seq`.
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}
fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}
