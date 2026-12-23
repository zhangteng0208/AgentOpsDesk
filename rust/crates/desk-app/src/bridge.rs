//! Lifecycle adapter between the desktop host and the in-process Rust bridge.
//! There is no child Node process and no external JavaScript runtime.

use std::fmt;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use desk_bridge::server::{ServerConfig, run};
use desk_core::AppConfig;

use crate::logging;

const PORT_SCAN_COUNT: u16 = 12;
const READY_TIMEOUT: Duration = Duration::from_secs(50);

/// Owns either an in-process Rust bridge thread or an already-running compatible
/// local bridge discovered on the configured port range.
pub struct BridgeHandle {
    port: u16,
    worker: Option<JoinHandle<Result<()>>>,
    stop: Arc<AtomicBool>,
}

impl BridgeHandle {
    pub fn ensure_running(
        config: &AppConfig,
        root: &Path,
        port_override: Option<u16>,
    ) -> Result<Self> {
        let wanted = port_override.unwrap_or_else(|| config.start_port());
        for offset in 0..PORT_SCAN_COUNT {
            let Some(port) = wanted.checked_add(offset).filter(|port| *port != 0) else {
                break;
            };
            if looks_like_bridge(port) {
                logging::info(format!(
                    "端口 {port} 上已有可用的桥接服务，直接复用（不归本宿主管理）"
                ));
                return Ok(Self {
                    port,
                    worker: None,
                    stop: Arc::new(AtomicBool::new(false)),
                });
            }
            if port_open(port) {
                logging::warn(format!("端口 {port} 被别的程序占用，换一个"));
                continue;
            }
            match Self::spawn(config, root, port) {
                Ok(handle) => return Ok(handle),
                Err(error) => logging::warn(format!("在端口 {port} 上启动 Rust 桥失败：{error:#}")),
            }
        }
        bail!(
            "端口 {wanted}–{} 全都不可用，启动失败",
            wanted.saturating_add(PORT_SCAN_COUNT - 1)
        )
    }

    pub fn port(&self) -> u16 {
        self.port
    }
    pub fn owned(&self) -> bool {
        self.worker.is_some()
    }

    pub fn ensure_alive(&mut self, config: &AppConfig, root: &Path) -> Result<bool> {
        if let Some(worker) = self.worker.as_ref() {
            if !worker.is_finished() {
                return Ok(false);
            }
            logging::warn("Rust 桥工作线程意外退出");
        } else if port_open(self.port) {
            return Ok(false);
        }
        let previous = self.port;
        self.shutdown();
        let mut replacement = Self::ensure_running(config, root, Some(previous))?;
        self.port = replacement.port;
        self.worker = replacement.worker.take();
        self.stop = Arc::clone(&replacement.stop);
        // Do not let Drop stop the thread we just installed.
        std::mem::forget(replacement);
        logging::info(format!(
            "Rust 桥已恢复：old_port={previous} port={} owned={}",
            self.port,
            self.owned()
        ));
        Ok(true)
    }

    #[allow(dead_code)]
    pub fn tail(&self) -> String {
        if self.worker.is_some() {
            "in-process Rust bridge\n".into()
        } else {
            String::new()
        }
    }

    fn spawn(config: &AppConfig, root: &Path, port: u16) -> Result<Self> {
        let app_dir = config.app_dir(root);
        let app_dir = app_dir.canonicalize().unwrap_or(app_dir);
        if !app_dir.join("index.html").is_file() {
            bail!("找不到 index.html：{}", app_dir.display());
        }
        let home = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
            .unwrap_or_else(|| root.to_path_buf());
        let dsh = std::env::var_os("DSH_SESSIONS")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".dsh").join("sessions"));
        let codex_sessions = std::env::var_os("CODEX_SESSIONS")
            .map(|v| std::env::split_paths(&v).collect::<Vec<_>>())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| {
                vec![
                    home.join(".codex").join("sessions"),
                    home.join(".codex").join("archived_sessions"),
                ]
            });
        let claude_projects = std::env::var_os("CLAUDE_PROJECTS")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".claude").join("projects"));
        let env_i64 = |key: &str, fallback: i64| {
            std::env::var(key)
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(fallback)
        };
        let active_min = i64::from(config.active_min).max(1);
        let ws_min = env_i64("WS_MIN", 2880).max(active_min);
        let max_agents = env_i64("MAX_AGENTS", 12).clamp(1, 96) as usize;
        let source = if config.source.trim().is_empty() {
            "dsh".to_string()
        } else {
            config.source.trim().to_string()
        };
        let cache_dir = std::env::var_os("AGENTOPS_CACHE_DIR")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("LOCALAPPDATA").map(|base| {
                    PathBuf::from(base)
                        .join("AgentOpsDesk")
                        .join("RustPreview")
                        .join("cache")
                })
            });
        let cfg = ServerConfig {
            host: "127.0.0.1".into(),
            port,
            app_dir,
            dsh_sessions: dsh,
            codex_sessions,
            claude_projects,
            active_min,
            ws_min,
            max_agents,
            default_source: source,
            token: std::env::var("TOKEN")
                .unwrap_or_default()
                .trim()
                .to_string(),
            debug: std::env::var("DEBUG").ok().as_deref() == Some("1"),
            allow_origins: std::env::var("ALLOW_ORIGIN")
                .unwrap_or_default()
                .split(',')
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect(),
            scan_interval: Duration::from_millis(800),
            cache_dir,
            scan_background: true,
        };
        let stop = Arc::new(AtomicBool::new(false));
        let signal = Arc::clone(&stop);
        let worker = thread::Builder::new()
            .name("agentops-native-bridge".into())
            .spawn(move || run(cfg, signal))
            .context("创建 Rust 桥工作线程失败")?;
        logging::info(format!(
            "已启动进程内 Rust 桥 (PORT={port}, pid={})",
            std::process::id()
        ));
        let deadline = Instant::now() + READY_TIMEOUT;
        while Instant::now() < deadline {
            if looks_like_bridge(port) {
                return Ok(Self {
                    port,
                    worker: Some(worker),
                    stop,
                });
            }
            if worker.is_finished() {
                stop.store(true, Ordering::Relaxed);
                match worker.join() {
                    Ok(Err(error)) => bail!("Rust 桥启动失败：{error:#}"),
                    _ => bail!("Rust 桥工作线程提前退出"),
                }
            }
            thread::sleep(Duration::from_millis(120));
        }
        stop.store(true, Ordering::Relaxed);
        let _ = worker.join();
        bail!("等待 Rust 桥就绪超时（{} 秒）", READY_TIMEOUT.as_secs());
    }

    fn shutdown(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(worker) = self.worker.take() {
            logging::info("回收进程内 Rust 桥工作线程");
            if let Err(error) = worker.join() {
                logging::warn(format!("等待 Rust 桥退出失败：{error:?}"));
            }
        }
    }
}

impl Drop for BridgeHandle {
    fn drop(&mut self) {
        if self.worker.is_none() {
            logging::info("桥接服务为复用实例，保持原样不关闭");
        } else {
            self.shutdown();
        }
    }
}

fn loopback(port: u16) -> SocketAddr {
    SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port)
}

fn port_open(port: u16) -> bool {
    TcpStream::connect_timeout(&loopback(port), Duration::from_millis(300)).is_ok()
}

/// Compatible with the former bridge health probe: GET /api/sources must be
/// 200 JSON and include both `sources` and `available`.
fn looks_like_bridge(port: u16) -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(&loopback(port), Duration::from_millis(300))
    else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(900)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    let request = format!(
        "GET /api/sources HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut response = Vec::with_capacity(4096);
    let mut chunk = [0_u8; 4096];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(read) => {
                response.extend_from_slice(&chunk[..read]);
                if response.len() >= 65_536 {
                    break;
                }
            }
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock
                        | std::io::ErrorKind::TimedOut
                        | std::io::ErrorKind::ConnectionReset
                ) =>
            {
                break;
            }
            Err(_) => return false,
        }
    }
    let response = String::from_utf8_lossy(&response);
    let Some((headers, body)) = response.split_once("\r\n\r\n") else {
        return false;
    };
    let status_ok = headers.lines().next().is_some_and(|line| {
        line.starts_with("HTTP/") && line.split_whitespace().nth(1) == Some("200")
    });
    status_ok && body.contains("\"sources\"") && body.contains("\"available\"")
}

impl fmt::Debug for BridgeHandle {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("BridgeHandle")
            .field("port", &self.port)
            .field("owned", &self.owned())
            .finish()
    }
}
