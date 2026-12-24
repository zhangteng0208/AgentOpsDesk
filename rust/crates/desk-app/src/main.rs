#![cfg_attr(not(test), windows_subsystem = "windows")]

mod appearance;
mod bridge;
mod cli;
mod desktop;
mod feeds;
mod git;
mod host;
mod instance;
mod logging;
mod od_auth;
mod system;
mod tray;

use std::path::{Path, PathBuf};
use std::process::ExitCode;

use anyhow::{Context, Result, anyhow};
use desk_core::AppConfig;

use crate::cli::{Cli, ParseOutcome};

fn main() -> ExitCode {
    match run() {
        Ok(code) => ExitCode::from(code),
        Err(error) => {
            let _ = writeln_stderr(&format!("desk-app: {error:#}"));
            ExitCode::from(1)
        }
    }
}

fn run() -> Result<u8> {
    let cli = match Cli::parse()? {
        ParseOutcome::Help(text) => {
            println!("{text}");
            return Ok(0);
        }
        ParseOutcome::Run(cli) => cli,
    };

    let root = resolve_root(cli.root.as_deref())?;
    let config_path = cli
        .config
        .clone()
        .unwrap_or_else(|| root.join("config.json"));
    let (config, warning) = AppConfig::load_or_default(&config_path);

    let state_dir = preview_state_dir(&root);
    let log_path = logging::init(&state_dir.join("logs"))?;
    if let Some(warning) = warning {
        logging::warn(format!("配置读取失败，回退默认值：{warning}"));
    } else {
        logging::info(format!("已读取配置 {}", config_path.display()));
    }
    logging::info(format!(
        "AgentOps Desk Rust 桌面宿主启动 pid={} root={} log={}",
        std::process::id(),
        root.display(),
        log_path.display()
    ));
    logging::info(format!(
        "模式：{}",
        if cli.smoke {
            "自动冒烟"
        } else if cli.od_login {
            "Open Design 登录助手"
        } else {
            "桌面运行"
        }
    ));
    if cli.od_login {
        return match od_auth::run_login_window(&root) {
            Ok(code) => Ok(code),
            Err(error) => {
                logging::error(format!("Open Design 登录窗口失败：{error:#}"));
                Ok(1)
            }
        };
    }

    // Smoke checks run under a temporary configuration and must also work
    // while the user's real dashboard is open.
    let instance = if cli.smoke {
        None
    } else {
        match instance::acquire() {
            Ok(instance::Acquire::Primary(guard)) => Some(guard),
            Ok(instance::Acquire::AlreadyRunning) => {
                logging::info("已有 AgentOps Desk 实例在运行，已唤醒现有窗口并退出");
                return Ok(2);
            }
            Err(error) => {
                logging::warn(format!("单实例保护不可用，继续启动：{error}"));
                None
            }
        }
    };
    let job = if cli.smoke {
        None
    } else {
        match instance::contain_process_tree() {
            Ok(job) => Some(job),
            Err(error) => {
                logging::warn(format!(
                    "进程树清理保护不可用，正常退出仍会回收桥和助手：{error}"
                ));
                None
            }
        }
    };

    let mut bridge = bridge::BridgeHandle::ensure_running(&config, &root, cli.port)?;
    logging::info(format!(
        "桥接就绪：port={} owned={}，页面 {}",
        bridge.port(),
        bridge.owned(),
        config.dashboard_url(bridge.port()).url
    ));
    let webview_data = state_dir.join(format!("WebView2-{}", bridge.port()));

    let code = host::run(
        &mut bridge,
        config,
        &root,
        &config_path,
        &webview_data,
        cli.smoke,
        instance.as_ref().map_or(0, |guard| guard.show_signal()),
    )?;
    drop(job);
    drop(instance);
    logging::info(format!("Rust 宿主退出 code={code}"));
    Ok(code)
}

fn resolve_root(explicit: Option<&Path>) -> Result<PathBuf> {
    if let Some(explicit) = explicit {
        return explicit
            .canonicalize()
            .with_context(|| format!("程序根目录不存在：{}", explicit.display()));
    }
    if let Some(from_env) = std::env::var_os("AGENTOPS_ROOT") {
        let candidate = PathBuf::from(from_env);
        if is_program_root(&candidate) {
            return candidate.canonicalize().context("解析 AGENTOPS_ROOT 失败");
        }
        return Err(anyhow!(
            "AGENTOPS_ROOT 指向的目录缺少 app/index.html：{}",
            candidate.display()
        ));
    }
    if let Ok(executable) = std::env::current_exe()
        && let Some(root) = executable
            .ancestors()
            .skip(1)
            .find(|candidate| is_program_root(candidate))
    {
        return root.canonicalize().context("解析程序根目录失败");
    }
    let development_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    if is_program_root(&development_root) {
        return development_root.canonicalize().context("解析开发目录失败");
    }
    Err(anyhow!(
        "找不到 AgentOps Desk 根目录；请使用 --root PATH 或设置 AGENTOPS_ROOT"
    ))
}

fn is_program_root(path: &Path) -> bool {
    // 纯 Rust 发布包只含原生页面和皮肤，不再依赖旧的 Node 桥脚本。
    path.join("app").join("index.html").is_file()
}

fn preview_state_dir(root: &Path) -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.to_path_buf())
        .join("AgentOpsDesk")
        .join("RustPreview")
}

fn writeln_stderr(message: &str) -> std::io::Result<()> {
    use std::io::Write;
    let mut stderr = std::io::stderr().lock();
    writeln!(stderr, "{message}")?;
    stderr.flush()
}
