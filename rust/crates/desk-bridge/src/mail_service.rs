//! Cached, read-only IMAP mailbox projection for the native dashboard.
//! Credentials stay in the background worker; responses only carry display fields.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{Value, json};

use crate::imap::{MailConfig, MailItem, fetch_unread};

#[derive(Clone, Serialize, Default)]
struct MailState {
    ok: bool,
    at: Option<String>,
    unread: usize,
    items: Vec<MailItem>,
    error: Option<String>,
    user: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    exists: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mailbox: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    route: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    addr: Option<String>,
}

impl MailState {
    fn waiting() -> Self {
        Self {
            ok: false,
            at: None,
            unread: 0,
            items: Vec::new(),
            error: Some("等待首次取信".into()),
            user: String::new(),
            exists: None,
            mailbox: None,
            route: None,
            addr: None,
        }
    }
}

struct Control {
    force: u64,
    reply: Option<std::sync::mpsc::SyncSender<Value>>,
}

pub struct MailService {
    path: PathBuf,
    state: Arc<Mutex<MailState>>,
    control: Arc<(Mutex<Control>, Condvar)>,
    stop: Arc<AtomicBool>,
}

impl MailService {
    pub fn start(path: PathBuf, stop: Arc<AtomicBool>) -> Arc<Self> {
        let state = Arc::new(Mutex::new(MailState::waiting()));
        let control = Arc::new((
            Mutex::new(Control {
                force: 0,
                reply: None,
            }),
            Condvar::new(),
        ));
        let service = Arc::new(Self {
            path,
            state,
            control,
            stop,
        });
        let worker = Arc::clone(&service);
        let _ = thread::Builder::new()
            .name("agentops-imap".into())
            .spawn(move || worker.worker_loop());
        service
    }

    /// Snapshot for `/api/mail`. `refresh=1` coalesces forced refreshes on the
    /// single worker and waits for that worker's result.
    pub fn snapshot(&self, force: bool) -> Value {
        if force {
            let (tx, rx) = std::sync::mpsc::sync_channel(1);
            {
                let (lock, cv) = &*self.control;
                let mut c = lock.lock().unwrap_or_else(|p| p.into_inner());
                c.force = c.force.wrapping_add(1);
                c.reply = Some(tx);
                cv.notify_all();
            }
            let _ = rx.recv_timeout(Duration::from_secs(35));
        }
        let file = read_config(&self.path);
        let Some((raw, cfg)) = file else {
            return json!({ "ok": false, "configured": false, "unread": 0, "items": [],
                "error": "未配置邮箱：请在 mail.json 里填 user / pass", "at": null });
        };
        if cfg.user.trim().is_empty() || cfg.pass.is_empty() {
            return json!({ "ok": false, "configured": false, "unread": 0, "items": [],
                "error": "未配置邮箱：请在 mail.json 里填 user / pass", "at": null });
        }
        let state = self.state.lock().unwrap_or_else(|p| p.into_inner()).clone();
        let mut value = serde_json::to_value(state).unwrap_or_else(|_| json!({}));
        if let Some(obj) = value.as_object_mut() {
            obj.insert("configured".into(), Value::Bool(true));
            obj.insert(
                "pollSec".into(),
                json!(clamp_number(&raw, "pollSec", 60.0, 15.0, 600.0)),
            );
            obj.insert(
                "scrollSec".into(),
                json!(clamp_number(&raw, "scrollSec", 0.0, 0.0, 60.0)),
            );
        }
        value
    }

    fn worker_loop(self: Arc<Self>) {
        let Ok(rt) = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        else {
            return;
        };
        let mut last_try = 0u64;
        let mut last_force = 0u64;
        let mut current_user = String::new();
        let mut ttl_ms: u64;
        loop {
            if self.stop.load(Ordering::Relaxed) {
                return;
            }
            let now = epoch_ms();
            let force_count = {
                let (lock, _) = &*self.control;
                lock.lock().unwrap_or_else(|p| p.into_inner()).force
            };
            let force = force_count != last_force;
            let cfg = read_config(&self.path);
            let needs = if let Some((raw, cfg)) = &cfg {
                if cfg.user.trim().is_empty() || cfg.pass.is_empty() {
                    false
                } else {
                    ttl_ms = clamp_number(raw, "ttlSec", 120.0, 30.0, 1800.0) as u64 * 1000;
                    if cfg.user != current_user || last_try == 0 {
                        true
                    } else {
                        force || now.saturating_sub(last_try) >= ttl_ms
                    }
                }
            } else {
                false
            };
            if needs {
                if let Some((_, cfg)) = &cfg {
                    last_try = now;
                    current_user = cfg.user.clone();
                    let cfg = cfg.clone();
                    let result = rt.block_on(async {
                        tokio::time::timeout(Duration::from_secs(30), fetch_unread(&cfg))
                            .await
                            .unwrap_or_else(|_| Err(anyhow::anyhow!("IMAP 取信超时")))
                    });
                    let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
                    match result {
                        Ok(r) => {
                            *state = MailState {
                                ok: true,
                                at: Some(iso_now()),
                                unread: r.unread,
                                items: r.items,
                                error: None,
                                user: current_user.clone(),
                                exists: Some(r.exists),
                                mailbox: Some(r.mailbox),
                                route: Some(r.route),
                                addr: Some(r.addr),
                            };
                        }
                        Err(err) => {
                            state.ok = false;
                            state.error = Some(format!("{err:#}"));
                            state.user = current_user.clone();
                        }
                    }
                }
                last_force = force_count;
                let snapshot = self.snapshot(false);
                let (lock, cv) = &*self.control;
                let mut c = lock.lock().unwrap_or_else(|p| p.into_inner());
                if let Some(tx) = c.reply.take() {
                    let _ = tx.try_send(snapshot);
                }
                let _ = cv;
            } else if force {
                last_force = force_count;
                let snapshot = self.snapshot(false);
                let (lock, _) = &*self.control;
                let mut c = lock.lock().unwrap_or_else(|p| p.into_inner());
                if let Some(tx) = c.reply.take() {
                    let _ = tx.try_send(snapshot);
                }
            }
            let (lock, cv) = &*self.control;
            let guard = lock.lock().unwrap_or_else(|p| p.into_inner());
            let wait = if self.stop.load(Ordering::Relaxed) {
                50
            } else if guard.force != last_force {
                1
            } else {
                200
            };
            if wait > 1 {
                let _ = cv.wait_timeout(guard, Duration::from_millis(wait));
            } else {
                drop(guard);
                thread::sleep(Duration::from_millis(wait));
            }
        }
    }
}

fn read_config(path: &PathBuf) -> Option<(Value, MailConfig)> {
    let raw: Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    let cfg: MailConfig = serde_json::from_value(raw.clone()).ok()?;
    Some((raw, cfg))
}

fn clamp_number(raw: &Value, key: &str, default: f64, min: f64, max: f64) -> i64 {
    raw.get(key)
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite())
        .unwrap_or(default)
        .clamp(min, max) as i64
}

fn epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn iso_now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
