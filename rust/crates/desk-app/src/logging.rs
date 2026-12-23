use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use chrono::Local;

static SINK: OnceLock<Mutex<File>> = OnceLock::new();
static STARTED: OnceLock<Instant> = OnceLock::new();

pub fn init(log_dir: &Path) -> Result<PathBuf> {
    fs::create_dir_all(log_dir)
        .with_context(|| format!("创建原型日志目录失败：{}", log_dir.display()))?;
    let path = log_dir.join("app.preview.log");
    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .with_context(|| format!("打开原型日志失败：{}", path.display()))?;
    let _ = SINK.set(Mutex::new(file));
    let _ = STARTED.set(Instant::now());
    Ok(path)
}

pub fn info(message: impl AsRef<str>) {
    write("INFO", message.as_ref());
}

pub fn warn(message: impl AsRef<str>) {
    write("WARN", message.as_ref());
}

pub fn error(message: impl AsRef<str>) {
    write("ERR ", message.as_ref());
}

fn write(level: &str, message: &str) {
    let elapsed = STARTED
        .get()
        .map_or(Duration::ZERO, |started| started.elapsed());
    let timestamp = Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
    let line = format!(
        "{timestamp} [{level}] +{:>8.3}s {message}",
        elapsed.as_secs_f64()
    );
    let _ = writeln!(std::io::stderr().lock(), "{line}");
    if let Some(sink) = SINK.get()
        && let Ok(mut file) = sink.lock()
    {
        let _ = writeln!(file, "{line}");
        let _ = file.flush();
    }
}
