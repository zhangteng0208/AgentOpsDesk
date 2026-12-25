//! Native transactional updater helper. Runs from a cache directory, waits for
//! the host to exit, backs up changed files, replaces them and verifies that
//! the restarted executable remains alive before committing.
use anyhow::{Context, Result, anyhow, bail};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
    time::{Duration, Instant},
};
static LOG: Mutex<Option<File>> = Mutex::new(None);

fn log(level: &str, message: &str) {
    let line = format!(
        "{} [{level}] {message}\r\n",
        chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f")
    );
    if let Some(file) = LOG.lock().unwrap_or_else(|p| p.into_inner()).as_mut() {
        let _ = file.write_all(line.as_bytes());
        let _ = file.flush();
    }
}

struct Options {
    pid: u32,
    source: PathBuf,
    target: PathBuf,
    restart: PathBuf,
    backup: PathBuf,
    cleanup: Option<PathBuf>,
    version: String,
}

fn parse() -> Result<Options> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut map = BTreeMap::new();
    let mut i = 0;
    while i + 1 < args.len() {
        if args[i].starts_with("--") {
            map.insert(args[i].clone(), args[i + 1].clone());
            i += 2;
        } else {
            i += 1;
        }
    }
    let need = |key: &str| -> Result<String> {
        map.get(key)
            .filter(|v| !v.trim().is_empty())
            .cloned()
            .ok_or_else(|| anyhow!("缺少参数 {key}"))
    };
    let full = |value: String| -> Result<PathBuf> {
        fs::canonicalize(&value).with_context(|| format!("路径不存在：{value}"))
    };
    let local = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let backup = match map.get("--backup").filter(|v| !v.trim().is_empty()) {
        Some(v) => PathBuf::from(v),
        None => local.join("AgentOpsDesk").join("backups"),
    };
    Ok(Options {
        pid: need("--pid")?.parse().context("--pid 格式错误")?,
        source: full(need("--source")?)?,
        target: full(need("--target")?)?,
        restart: full(need("--restart")?)?,
        backup,
        cleanup: map
            .get("--cleanup")
            .filter(|v| !v.trim().is_empty())
            .map(PathBuf::from),
        version: map
            .get("--version")
            .cloned()
            .unwrap_or_else(|| "unknown".into()),
    })
}

fn inside(path: &Path, root: &Path) -> bool {
    path.components()
        .zip(root.components())
        .all(|(a, b)| a == b)
        && path.components().count() >= root.components().count()
}

fn collect(root: &Path, dir: &Path, out: &mut Vec<(PathBuf, PathBuf)>) -> Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let ty = entry.file_type()?;
        if ty.is_dir() {
            collect(root, &path, out)?;
        } else if ty.is_file() {
            out.push((path.strip_prefix(root)?.to_path_buf(), path));
        }
    }
    Ok(())
}

fn priority(rel: &Path) -> u8 {
    let name = rel.file_name().and_then(|s| s.to_str()).unwrap_or("");
    if name.eq_ignore_ascii_case("AgentOpsDesk.exe") {
        3
    } else if name.eq_ignore_ascii_case("AgentOpsDesk.Updater.exe") {
        2
    } else {
        0
    }
}
fn same_file(a: &Path, b: &Path) -> bool {
    let (Ok(ma), Ok(mb)) = (fs::metadata(a), fs::metadata(b)) else {
        return false;
    };
    if ma.len() != mb.len() {
        return false;
    }
    let (Ok(mut fa), Ok(mut fb)) = (File::open(a), File::open(b)) else {
        return false;
    };
    let (mut ba, mut bb) = (vec![0u8; 128 * 1024], vec![0u8; 128 * 1024]);
    loop {
        let na = match fa.read(&mut ba) {
            Ok(n) => n,
            Err(_) => return false,
        };
        let nb = match fb.read(&mut bb) {
            Ok(n) => n,
            Err(_) => return false,
        };
        if na != nb || ba[..na] != bb[..nb] {
            return false;
        }
        if na == 0 {
            return true;
        }
    }
}

struct Applied {
    target: PathBuf,
    backup: Option<PathBuf>,
}

fn replace(source: &Path, target: &Path) -> Result<()> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    let temp = target.with_extension(format!("ao-new-{}", std::process::id()));
    fs::copy(source, &temp).with_context(|| format!("复制到暂存 {}", temp.display()))?;
    if target.exists() {
        // Read-only files can be replaced because the backup already exists.
        if let Ok(meta) = fs::metadata(target) {
            let mut permissions = meta.permissions();
            if permissions.readonly() {
                #[allow(clippy::permissions_set_readonly_false)]
                permissions.set_readonly(false);
                let _ = fs::set_permissions(target, permissions);
            }
        }
        fs::remove_file(target).with_context(|| format!("移除旧文件 {}", target.display()))?;
    }
    fs::rename(&temp, target).with_context(|| format!("替换 {}", target.display()))?;
    Ok(())
}

fn rollback(applied: &[Applied]) -> bool {
    let mut ok = true;
    for item in applied.iter().rev() {
        let outcome = if let Some(backup) = &item.backup {
            let _ = fs::remove_file(&item.target);
            fs::copy(backup, &item.target).map(|_| ())
        } else {
            fs::remove_file(&item.target)
        };
        if let Err(e) = outcome {
            log("ERROR", &format!("回滚失败 {}：{e}", item.target.display()));
            ok = false;
        }
    }
    ok
}

#[cfg(windows)]
fn wait_parent(pid: u32, timeout_ms: u32) -> Result<bool> {
    unsafe extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut std::ffi::c_void;
        fn WaitForSingleObject(handle: *mut std::ffi::c_void, millis: u32) -> u32;
        fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
    }
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const WAIT_OBJECT_0: u32 = 0;
    let handle = unsafe { OpenProcess(SYNCHRONIZE, 0, pid) };
    if handle.is_null() {
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() == Some(87) {
            return Ok(true);
        }
        return Err(anyhow!("打开旧版主程序进程失败：{error}"));
    }
    let result = unsafe { WaitForSingleObject(handle, timeout_ms) };
    unsafe {
        CloseHandle(handle);
    }
    match result {
        WAIT_OBJECT_0 => Ok(true),
        258 => Ok(false),
        other => bail!("等待旧版主程序退出失败（WaitForSingleObject={other}）"),
    }
}
#[cfg(not(windows))]
fn wait_parent(_pid: u32, _timeout_ms: u32) -> Result<bool> {
    Ok(true)
}

/// Recover from a host that launched the helper but stayed alive. The helper
/// was spawned by that exact PID and only reaches here after the grace period.
#[cfg(windows)]
fn terminate_parent(pid: u32) -> Result<()> {
    unsafe extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut std::ffi::c_void;
        fn WaitForSingleObject(handle: *mut std::ffi::c_void, millis: u32) -> u32;
        fn TerminateProcess(handle: *mut std::ffi::c_void, exit_code: u32) -> i32;
        fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
    }
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const PROCESS_TERMINATE: u32 = 0x0001;
    let handle = unsafe { OpenProcess(SYNCHRONIZE | PROCESS_TERMINATE, 0, pid) };
    if handle.is_null() {
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() == Some(87) {
            return Ok(());
        }
        return Err(anyhow!("打开滞留的旧版宿主进程失败：{error}"));
    }
    let terminated = unsafe { TerminateProcess(handle, 1) };
    let error = (terminated == 0).then(std::io::Error::last_os_error);
    let waited = unsafe { WaitForSingleObject(handle, 5_000) };
    unsafe {
        CloseHandle(handle);
    }
    if waited != 0 {
        return Err(match error {
            Some(error) => anyhow!("结束滞留的旧版宿主进程失败：{error}"),
            None => anyhow!("旧版宿主进程收到结束请求后仍未退出（WaitForSingleObject={waited}）"),
        });
    }
    Ok(())
}
#[cfg(not(windows))]
fn terminate_parent(_pid: u32) -> Result<()> {
    Ok(())
}

fn run(opts: &Options) -> Result<i32> {
    log(
        "INFO",
        &format!(
            "===== Rust 更新器 v{} 启动 pid={} =====",
            opts.version,
            std::process::id()
        ),
    );
    log("INFO", &format!("载荷 {}", opts.source.display()));
    log("INFO", &format!("安装 {}", opts.target.display()));
    if !opts.source.is_dir() || !opts.target.is_dir() {
        bail!("载荷或目标目录不存在");
    }
    if inside(&opts.source, &opts.target) {
        bail!("更新载荷不能位于被替换的程序目录内");
    }
    if !opts.source.join("AgentOpsDesk.exe").is_file() {
        bail!("更新载荷缺少主程序");
    }
    if !wait_parent(opts.pid, 20_000)? {
        log(
            "WARN",
            &format!("旧版主程序 20 秒内未退出，结束滞留宿主 pid={}", opts.pid),
        );
        terminate_parent(opts.pid)?;
    }
    log("INFO", "旧版主程序已退出，开始更新");
    let backup_dir = opts.backup.join(format!(
        "v{}-{}",
        opts.version.trim_start_matches('v'),
        chrono::Local::now().format("%Y%m%d-%H%M%S%.3f")
    ));
    let mut files = Vec::new();
    collect(&opts.source, &opts.source, &mut files)?;
    files.sort_by(|a, b| {
        priority(&a.0).cmp(&priority(&b.0)).then_with(|| {
            a.0.to_string_lossy()
                .to_lowercase()
                .cmp(&b.0.to_string_lossy().to_lowercase())
        })
    });
    log(
        "INFO",
        &format!(
            "载荷共 {} 个文件，备份目录 {}",
            files.len(),
            backup_dir.display()
        ),
    );
    let mut applied = Vec::new();
    let mut skipped = 0usize;
    for (rel, source) in &files {
        if !rel
            .components()
            .all(|c| matches!(c, std::path::Component::Normal(_)))
        {
            bail!("载荷路径非法");
        }
        let target = opts.target.join(rel);
        if same_file(source, &target) {
            skipped += 1;
            continue;
        }
        let existed = target.exists();
        let backup = if existed {
            let backup = backup_dir.join(rel);
            if let Some(parent) = backup.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::copy(&target, &backup)?;
            Some(backup)
        } else {
            None
        };
        if let Err(error) = replace(source, &target) {
            log("ERROR", &format!("复制失败：{error}"));
            let restored = rollback(&applied);
            let _ = fs::remove_file(&target);
            log(
                "ERROR",
                &format!(
                    "已回滚 {} 个文件，回滚{}",
                    applied.len(),
                    if restored { "成功" } else { "不完整" }
                ),
            );
            return Ok(10);
        }
        applied.push(Applied {
            target: target.clone(),
            backup,
        });
        log(
            "INFO",
            &format!(
                "{} {}",
                if existed { "替换" } else { "新增" },
                rel.display()
            ),
        );
    }
    log(
        "INFO",
        &format!("文件阶段完成：变更 {}，未变化跳过 {skipped}", applied.len()),
    );
    let launched = Command::new(&opts.restart)
        .current_dir(&opts.target)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    let mut child = match launched {
        Ok(child) => child,
        Err(e) => {
            log("ERROR", &format!("新版主程序启动失败：{e}"));
            rollback(&applied);
            let _ = Command::new(&opts.restart)
                .current_dir(&opts.target)
                .spawn();
            return Ok(11);
        }
    };
    std::thread::sleep(Duration::from_secs(3));
    if let Ok(Some(status)) = child.try_wait() {
        log("ERROR", &format!("新版主程序启动后立即退出：{status}"));
        rollback(&applied);
        let _ = Command::new(&opts.restart)
            .current_dir(&opts.target)
            .spawn();
        return Ok(11);
    }
    log(
        "INFO",
        &format!("更新成功，新版主程序 pid={} 正在运行", child.id()),
    );
    if let Some(cleanup) = &opts.cleanup
        && !inside(cleanup, &opts.target)
        && !inside(&opts.target, cleanup)
        && let Err(e) = fs::remove_dir_all(cleanup)
    {
        log("WARN", &format!("清理缓存失败（可忽略）：{e}"));
    }
    Ok(0)
}

fn main() {
    let fallback = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join("AgentOpsDesk")
        .join("logs")
        .join("update-fatal.log");
    let started = Instant::now();
    let options = parse();
    let log_path = std::env::args()
        .skip_while(|a| a != "--log")
        .nth(1)
        .map(PathBuf::from)
        .unwrap_or_else(|| fallback.clone());
    if let Some(parent) = log_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(file) = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
    {
        *LOG.lock().unwrap_or_else(|p| p.into_inner()) = Some(file);
    }
    let code = match options.and_then(|o| run(&o)) {
        Ok(code) => code,
        Err(e) => {
            log("ERROR", &format!("更新器异常终止：{e:#}"));
            90
        }
    };
    log(
        "INFO",
        &format!(
            "更新器退出 code={code} elapsed={:.2}s",
            started.elapsed().as_secs_f64()
        ),
    );
    std::process::exit(code);
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn force_terminates_parent_when_grace_period_expires() {
        let mut child = Command::new("ping")
            .args(["-n", "30", "127.0.0.1"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("启动测试子进程");
        let pid = child.id();
        assert!(
            !wait_parent(pid, 50).expect("查询测试子进程"),
            "测试子进程应仍在运行"
        );
        terminate_parent(pid).expect("超时后应能终止滞留宿主");
        assert!(
            wait_parent(pid, 1_000).expect("等待测试子进程结束"),
            "结束请求后子进程应退出"
        );
        let _ = child.wait();
    }
}
