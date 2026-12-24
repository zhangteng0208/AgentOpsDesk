//! Open Design 控制台的内嵌登录：由官方登录页签发凭据，校验后原子写入本地会话文件。
//! Cookie 只在本机 WebView 与官方 API 之间传递，不写日志、不由网页脚本读取。

use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy},
    platform::run_return::EventLoopExtRunReturn,
    window::WindowBuilder,
};
use wry::{NewWindowResponse, Theme, WebContext, WebViewBuilder, WebViewBuilderExtWindows};

use crate::logging;

const SESSION_FILE: &str = "od-session.json";
const HOST: &str = "amr-api.open-design.ai";
const ORIGIN: &str = "https://open-design.ai";
const LOGIN_URL: &str = "https://open-design.ai/cloud/login?redirect=%2Fcloud%2Fdashboard";
const DASHBOARD_URL: &str = "https://open-design.ai/cloud/dashboard";
const API_ROOT: &str = "https://amr-api.open-design.ai/api/v1";
const COOKIE_BASE: &str = "__Secure-better-auth.session_token";
const MAX_RESPONSE: u64 = 256 * 1024;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Session {
    exported_at: String,
    host: String,
    workspace_id: String,
    cookie: String,
}

enum LoginEvent {
    Tick,
    Checked(Result<(), String>),
}

/// 仅保留 Better Auth 的会话 cookie 对（基础 token 与多实例后缀 token）。
/// 排序并去重，避免把无关追踪 cookie 写进本地凭据或请求头。
fn session_cookie_header<'a>(cookies: impl IntoIterator<Item = (&'a str, &'a str)>) -> String {
    let mut session: Vec<(&str, &str)> = cookies
        .into_iter()
        .filter(|(name, value)| {
            let expected = *name == COOKIE_BASE
                || name.starts_with(&format!("{COOKIE_BASE}_"))
                || name.starts_with(&format!("{COOKIE_BASE}."));
            expected
                && !value.is_empty()
                && value
                    .bytes()
                    .all(|byte| byte > 0x20 && byte < 0x7f && byte != b';')
        })
        .collect();
    session.sort_by_key(|(name, _)| *name);
    session.dedup_by_key(|(name, _)| *name);
    session
        .into_iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("; ")
}

fn valid_workspace_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn workspace_id_from_current(body: &Value) -> Option<&str> {
    [
        body.get("workspaceId"),
        body.pointer("/data/workspaceId"),
        body.pointer("/workspace/workspaceId"),
        body.get("activeWorkspaceId"),
        body.pointer("/data/activeWorkspaceId"),
    ]
    .into_iter()
    .flatten()
    .filter_map(Value::as_str)
    .find(|id| valid_workspace_id(id))
}

fn http_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(12))
        .redirects(0)
        .build()
}

fn call_api(request: ureq::Request, cookie: &str) -> Result<ureq::Response, String> {
    request
        .set("accept", "application/json")
        .set("origin", ORIGIN)
        .set("referer", DASHBOARD_URL)
        .set("cookie", cookie)
        .call()
        .map_err(|error| match error {
            ureq::Error::Status(code, _) => format!("Open Design 登录校验返回 HTTP {code}"),
            ureq::Error::Transport(_) => "连接 Open Design 失败，请检查网络后重试".to_owned(),
        })
}

/// 从控制台绑定的当前工作区读取 ID，并确认该会话能读取套餐用量。
/// 错误只含状态或网络类别，不携带响应正文、cookie 或工作区私有信息。
fn discover_workspace(cookie: &str) -> Result<String, String> {
    let agent = http_agent();
    let response = call_api(agent.get(&format!("{API_ROOT}/workspaces/current")), cookie)?;
    let mut body = String::new();
    response
        .into_reader()
        .take(MAX_RESPONSE)
        .read_to_string(&mut body)
        .map_err(|_| "读取 Open Design 工作区信息失败".to_owned())?;
    let value: Value =
        serde_json::from_str(&body).map_err(|_| "Open Design 工作区响应格式异常".to_owned())?;
    let workspace = workspace_id_from_current(&value)
        .ok_or_else(|| "当前 Open Design 账号没有可用工作区".to_owned())?;
    let usage_url = format!("{API_ROOT}/workspaces/{workspace}/billing/coding-plan-usage");
    let usage = call_api(agent.get(&usage_url), cookie)?;
    if usage.status() != 200 {
        return Err(format!("Open Design 用量接口返回 HTTP {}", usage.status()));
    }
    Ok(workspace.to_owned())
}

fn write_session(root: &Path, session: &Session) -> Result<PathBuf, String> {
    // 序列化结构和字段名与旧 tools/od-usage.mjs、原生 feeds::od_usage 保持一致。
    let mut bytes = serde_json::to_vec_pretty(session)
        .map_err(|_| "生成 Open Design 会话文件失败".to_owned())?;
    bytes.push(b'\n');
    let target = root.join(SESSION_FILE);
    let temp = root.join(format!(".od-session-{}.tmp", std::process::id()));
    let write = || -> std::io::Result<()> {
        let mut options = OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        Ok(())
    };
    let result = write().and_then(|()| fs::rename(&temp, &target));
    if let Err(error) = result {
        let _ = fs::remove_file(&temp);
        return Err(format!("保存 Open Design 会话文件失败：{error}"));
    }
    Ok(target)
}

fn verify_and_save(root: &Path, cookie: &str) -> Result<(), String> {
    if cookie.is_empty() {
        return Err("尚未检测到 Open Design 登录凭据".to_owned());
    }
    let workspace = discover_workspace(cookie)?;
    let session = Session {
        exported_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        host: HOST.to_owned(),
        workspace_id: workspace,
        cookie: cookie.to_owned(),
    };
    write_session(root, &session)?;
    Ok(())
}

fn allowed_login_url(destination: &str) -> bool {
    if destination == "about:blank" {
        return true;
    }
    let Ok(url) = destination.parse::<url::Url>() else {
        return false;
    };
    if url.scheme() != "https" {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let exact = |domain: &str| host == domain || host.ends_with(&format!(".{domain}"));
    exact("open-design.ai")
        || exact("google.com")
        || exact("github.com")
        || exact("apple.com")
        || exact("microsoft.com")
        || exact("live.com")
}

fn login_data_dir(root: &Path) -> PathBuf {
    if let Some(override_dir) = std::env::var_os("AGENTOPS_OD_LOGIN_DATA") {
        return PathBuf::from(override_dir);
    }
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.to_path_buf())
        .join("AgentOpsDesk")
        .join("OpenDesignLogin")
}

fn ticker(proxy: EventLoopProxy<LoginEvent>, stop: Arc<AtomicBool>) {
    while !stop.load(Ordering::Relaxed) {
        thread::sleep(Duration::from_millis(500));
        if stop.load(Ordering::Relaxed) || proxy.send_event(LoginEvent::Tick).is_err() {
            break;
        }
    }
}

/// 独立登录窗口。父宿主以 `--od-login` 启动本进程；成功后返回 0，取消返回 3。
pub fn run_login_window(root: &Path) -> Result<u8> {
    logging::info("打开 Open Design 官方登录窗口，等待账号会话");
    let mut event_loop = EventLoopBuilder::<LoginEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    let window = WindowBuilder::new()
        .with_title("Open Design 登录 · AgentOps Desk")
        .with_inner_size(LogicalSize::new(1080.0, 800.0))
        .build(&event_loop)
        .context("创建 Open Design 登录窗口失败")?;
    let data_dir = login_data_dir(root);
    fs::create_dir_all(&data_dir)
        .with_context(|| format!("创建登录数据目录失败：{}", data_dir.display()))?;
    let mut context = WebContext::new(Some(data_dir));
    let webview = WebViewBuilder::new_with_web_context(&mut context)
        .with_url(LOGIN_URL)
        .with_theme(Theme::Dark)
        .with_navigation_handler(|destination| {
            let allowed = allowed_login_url(&destination);
            if !allowed {
                logging::warn("Open Design 登录窗口已拦截非 HTTPS 或未知站点的导航");
            }
            allowed
        })
        .with_new_window_req_handler(|destination, _| {
            if allowed_login_url(&destination) {
                NewWindowResponse::Allow
            } else {
                NewWindowResponse::Deny
            }
        })
        .build(&window)
        .context("创建 Open Design 登录 WebView 失败")?;
    window.set_visible(true);
    let stop = Arc::new(AtomicBool::new(false));
    let ticker = {
        let stop = Arc::clone(&stop);
        let proxy = proxy.clone();
        thread::spawn(move || ticker(proxy, stop))
    };
    let root = root.to_path_buf();
    let mut in_flight = false;
    let mut last_cookie = String::new();
    let mut last_attempt: Option<Instant> = None;
    let mut last_error: Option<String> = None;
    let mut code = 3;
    event_loop.run_return(|event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                code = 3;
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(LoginEvent::Tick) => {
                if in_flight || code == 0 {
                    return;
                }
                if last_attempt.is_some_and(|at| at.elapsed() < Duration::from_secs(6))
                    && last_error.is_some()
                {
                    return;
                }
                let Ok(cookies) = webview.cookies_for_url(API_ROOT) else {
                    return;
                };
                let header = session_cookie_header(cookies.iter().map(|c| (c.name(), c.value())));
                if header.is_empty() {
                    return;
                }
                if header == last_cookie
                    && last_attempt.is_some_and(|at| at.elapsed() < Duration::from_secs(6))
                {
                    return;
                }
                last_cookie.clone_from(&header);
                last_attempt = Some(Instant::now());
                in_flight = true;
                let proxy = proxy.clone();
                let root = root.clone();
                thread::spawn(move || {
                    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        verify_and_save(&root, &header)
                    }))
                    .unwrap_or_else(|_| Err("校验 Open Design 登录凭据时发生内部错误".to_owned()));
                    let _ = proxy.send_event(LoginEvent::Checked(result));
                });
            }
            Event::UserEvent(LoginEvent::Checked(result)) => {
                in_flight = false;
                match result {
                    Ok(()) => {
                        code = 0;
                        logging::info(format!(
                            "Open Design 登录成功，已校验套餐接口并原子写入 {}",
                            root.join(SESSION_FILE).display()
                        ));
                        *control_flow = ControlFlow::Exit;
                    }
                    Err(error) => {
                        if last_error.as_deref() != Some(error.as_str()) {
                            logging::warn(format!("Open Design 登录暂未完成：{error}"));
                            last_error = Some(error);
                        }
                    }
                }
            }
            _ => {}
        }
    });
    stop.store(true, Ordering::Relaxed);
    let _ = ticker.join();
    Ok(code)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn keeps_only_better_auth_pair_with_stable_order() {
        let header = session_cookie_header([
            ("_ga", "tracker"),
            ("__Secure-better-auth.session_token_multi-b", "two"),
            ("__Secure-better-auth.session_token", "one"),
            ("__Secure-better-auth.session_token_multi-b", "duplicate"),
            ("__Secure-better-auth.other", "unrelated"),
            ("__Secure-better-auth.session_token_bad", "x; injected"),
        ]);
        assert_eq!(
            header,
            "__Secure-better-auth.session_token=one; __Secure-better-auth.session_token_multi-b=two"
        );
        assert!(session_cookie_header([("theme", "dark")]).is_empty());
    }

    #[test]
    fn workspace_parser_accepts_only_safe_ids_and_rejects_unknown_shapes() {
        assert_eq!(
            workspace_id_from_current(&json!({"workspaceId":"abcDEF123_-","name":"private"})),
            Some("abcDEF123_-")
        );
        assert_eq!(
            workspace_id_from_current(&json!({"data":{"workspaceId":"w123"}})),
            Some("w123")
        );
        assert_eq!(
            workspace_id_from_current(&json!({"activeWorkspaceId":"ws_9"})),
            Some("ws_9")
        );
        assert_eq!(
            workspace_id_from_current(&json!({"workspaceId":"x/../private"})),
            None
        );
        assert_eq!(workspace_id_from_current(&json!({"workspaceId":""})), None);
        assert_eq!(
            workspace_id_from_current(&json!({"id":"not-a-workspace"})),
            None
        );
    }

    #[test]
    fn writes_compatible_document_and_atomically_replaces_previous_session() {
        let dir = std::env::temp_dir().join(format!("ao-od-auth-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let first = Session {
            exported_at: "2026-12-24T00:00:00.000Z".into(),
            host: HOST.into(),
            workspace_id: "workspace_one".into(),
            cookie: "__Secure-better-auth.session_token=old".into(),
        };
        let target = write_session(&dir, &first).unwrap();
        let second = Session {
            exported_at: "2026-12-24T01:00:00.000Z".into(),
            host: HOST.into(),
            workspace_id: "workspace_two".into(),
            cookie: "__Secure-better-auth.session_token=new".into(),
        };
        write_session(&dir, &second).unwrap();
        let saved: Value = serde_json::from_slice(&fs::read(&target).unwrap()).unwrap();
        assert_eq!(saved["exportedAt"], second.exported_at);
        assert_eq!(saved["host"], HOST);
        assert_eq!(saved["workspaceId"], "workspace_two");
        assert_eq!(saved["cookie"], second.cookie);
        assert_eq!(saved.as_object().unwrap().len(), 4);
        let leftovers = fs::read_dir(&dir)
            .unwrap()
            .filter_map(std::result::Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .count();
        assert_eq!(leftovers, 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn login_allowlist_is_https_only_and_host_anchored() {
        assert!(allowed_login_url("about:blank"));
        assert!(allowed_login_url("https://open-design.ai/cloud/login"));
        assert!(allowed_login_url(
            "https://accounts.google.com/o/oauth2/auth"
        ));
        assert!(!allowed_login_url("http://open-design.ai/cloud/login"));
        assert!(!allowed_login_url("https://open-design.ai.evil.example/"));
        assert!(!allowed_login_url("https://evilopen-design.ai/"));
        assert!(!allowed_login_url("file:///C:/secret.txt"));
        assert!(!allowed_login_url("javascript:alert(1)"));
    }
}
