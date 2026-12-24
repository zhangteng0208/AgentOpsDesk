use std::path::PathBuf;

use anyhow::{Result, bail};

#[derive(Debug, Default)]
pub struct Cli {
    pub root: Option<PathBuf>,
    pub config: Option<PathBuf>,
    pub port: Option<u16>,
    pub smoke: bool,
    /// 由托盘宿主启动的独立 Open Design 登录窗口。
    pub od_login: bool,
}

pub enum ParseOutcome {
    Help(&'static str),
    Run(Cli),
}

impl Cli {
    pub fn parse() -> Result<ParseOutcome> {
        let mut cli = Self::default();
        let mut arguments = std::env::args_os().skip(1);
        while let Some(argument) = arguments.next() {
            let text = argument.to_string_lossy();
            match text.as_ref() {
                "-h" | "--help" => return Ok(ParseOutcome::Help(HELP)),
                "--smoke" => cli.smoke = true,
                "--od-login" => cli.od_login = true,
                "--root" => cli.root = Some(next_path(&mut arguments, "--root")?),
                "--config" => cli.config = Some(next_path(&mut arguments, "--config")?),
                "--port" => {
                    let raw = arguments
                        .next()
                        .ok_or_else(|| anyhow::anyhow!("--port 需要一个端口号"))?;
                    let raw = raw.to_string_lossy();
                    let port = raw
                        .parse::<u16>()
                        .map_err(|_| anyhow::anyhow!("--port 不是有效端口：{raw}"))?;
                    if port == 0 {
                        bail!("--port 必须大于 0");
                    }
                    cli.port = Some(port);
                }
                other => bail!("未知参数 {other}；使用 --help 查看可用参数"),
            }
        }
        Ok(ParseOutcome::Run(cli))
    }
}

fn next_path(
    arguments: &mut impl Iterator<Item = std::ffi::OsString>,
    option: &str,
) -> Result<PathBuf> {
    arguments
        .next()
        .map(PathBuf::from)
        .ok_or_else(|| anyhow::anyhow!("{option} 需要一个路径"))
}

const HELP: &str = "\
AgentOps Desk · Rust/Wry 原型

用法：
  desk-app [--root PATH] [--config PATH] [--port PORT] [--smoke] [--od-login]
  desk-app --help

选项：
  --root PATH     AgentOps Desk 根目录（含 app/index.html）；默认自动发现
  --config PATH   只读配置路径；默认 ROOT/config.json
  --port PORT     桥接起始端口；默认取配置里的 Port
  --smoke         加载真实看板、确认初始化脚本与页面资产后自动退出
  --od-login      打开 Open Design 官方登录页，校验会话后写入 od-session.json
  -h, --help      显示此帮助

说明：
  原型只创建普通预览窗口，不改配置、不修改桌面壁纸层、不接管托盘和更新。
  状态与日志写入 %LOCALAPPDATA%\\AgentOpsDesk\\RustPreview，与旧宿主隔离。";
