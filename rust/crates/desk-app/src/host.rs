//! Rust 原生桌面宿主：窗口、托盘、桌面层、WebView 桥、后台采集线程与菜单状态机。
use anyhow::{Context, Result};
use desk_core::AppConfig;
use serde_json::{Value, json};
use std::{
    path::Path,
    process::Command,
    rc::Rc,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU8, Ordering},
    },
    time::{Duration, Instant},
};
use tao::{
    dpi::{PhysicalPosition, PhysicalSize},
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoop, EventLoopBuilder, EventLoopProxy},
    platform::run_return::EventLoopExtRunReturn,
    window::WindowBuilder,
};
use tray_icon::{
    TrayIcon, TrayIconBuilder,
    menu::{MenuEvent, MenuItem},
};
use wry::{Theme, WebContext, WebViewBuilder, WebViewBuilderExtWindows};

use crate::{
    appearance,
    bridge::BridgeHandle,
    desktop,
    feeds::{self, FeedOutput},
    git::GitConfig,
    logging, system, tray,
};

const BROWSER_ARGS: &str = "--no-first-run --disable-features=msWebOOUI,msPdfOOUI \
--disable-background-timer-throttling --disable-backgrounding-occluded-windows \
--disable-renderer-backgrounding --autoplay-policy=no-user-gesture-required";

#[cfg(windows)]
unsafe extern "system" {
    fn PostQuitMessage(exit_code: i32);
}

/// Stop dispatching business events and end tao's Win32 message loop. Tao may
/// still deliver already queued proxy events after `ControlFlow::Exit`; the
/// explicit `WM_QUIT` makes exit prompt even when background feeds are busy.
fn request_exit(
    exiting: &mut bool,
    exit_state: &AtomicU8,
    control_flow: &mut ControlFlow,
    code: u8,
) {
    *exiting = true;
    exit_state.store(code, Ordering::Relaxed);
    *control_flow = ControlFlow::Exit;
    #[cfg(windows)]
    unsafe {
        PostQuitMessage(i32::from(code));
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FeedKind {
    Usage,
    Sys,
    Proc,
    Git,
    Weather,
}

impl FeedKind {
    const ALL: [FeedKind; 5] = [Self::Usage, Self::Sys, Self::Proc, Self::Git, Self::Weather];
    fn index(self) -> usize {
        match self {
            Self::Usage => 0,
            Self::Sys => 1,
            Self::Proc => 2,
            Self::Git => 3,
            Self::Weather => 4,
        }
    }
    fn name(self) -> &'static str {
        match self {
            Self::Usage => "用量",
            Self::Sys => "本机",
            Self::Proc => "进程",
            Self::Git => "Git",
            Self::Weather => "天气",
        }
    }
    fn js(self) -> (&'static str, &'static str) {
        match self {
            Self::Usage => ("USAGE", "ao-usage"),
            Self::Sys => ("SYS", "ao-sys"),
            Self::Proc => ("PROC", "ao-proc"),
            Self::Git => ("GIT", "ao-git"),
            Self::Weather => ("WEATHER", "ao-weather"),
        }
    }
}

enum UserEvent {
    Ipc(String),
    Menu(String),
    Feed(FeedKind, Result<FeedOutput, String>, Option<(f64, f64)>),
    UpdateChecked(desk_updater::UpdateInfo, bool),
    UpdateProgress {
        version: String,
        done: u64,
        total: u64,
    },
    UpdateStaged(Result<desk_updater::Prepared, String>),
    OdLogin(i32),
}

struct TrayUpdateUi {
    item: MenuItem,
    label: String,
    busy: bool,
}

impl TrayUpdateUi {
    fn set(&mut self, label: impl Into<String>, busy: bool) {
        self.label = label.into();
        self.busy = busy;
        self.item.set_text(&self.label);
        self.item.set_enabled(!busy);
    }

    fn replace(&mut self, item: MenuItem) {
        self.item = item;
        self.item.set_text(&self.label);
        self.item.set_enabled(!self.busy);
    }
}

const BOOTSTRAP: &str = r#"
(function(){
  if (window.top !== window) return;
  if (!window.ipc) window.ipc = { postMessage: function () {} };
  function post(value){ try { window.ipc.postMessage(JSON.stringify(value)); } catch (_) {} }
  window.__AO_RUST_HOST__ = true;
  window.__AO_PROMPT_CITY__ = function(){
    try {
      var s = window.prompt('设置天气城市\n输入「省/市」或城市名，例如：辽宁/沈阳', '');
      if (!s) return 'cancel';
      s = String(s).trim();
      if (!s) return 'cancel';
      window.ipc.postMessage(JSON.stringify({type:'set-city', value:s}));
      return s;
    } catch (e) { return 'err:' + e; }
  };
  function report(phase){
    post({type:phase, marker:true, title:document.title, href:location.href, ready:document.readyState});
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function(){ report('dom-ready'); }, {once:true});
  } else { report('dom-ready'); }
  window.addEventListener('load', function(){
    report('ready');
    window.__AO_RUST_READY__ = true;
  }, {once:true});
})();
"#;

fn enabled(kind: FeedKind, cfg: &AppConfig, git: &GitConfig) -> bool {
    match kind {
        FeedKind::Usage => !cfg.usage_cmd.trim().is_empty() && cfg.usage_min > 0,
        FeedKind::Sys => cfg.sys_sec > 0,
        FeedKind::Proc => true,
        FeedKind::Git => git.enabled && !git.repos.is_empty(),
        FeedKind::Weather => !cfg.weather_city.trim().is_empty() && cfg.weather_min > 0,
    }
}

fn interval(kind: FeedKind, cfg: &AppConfig, git: &GitConfig) -> Duration {
    match kind {
        FeedKind::Usage => Duration::from_secs(60 * cfg.usage_min.clamp(1, 1440) as u64),
        FeedKind::Sys => Duration::from_secs(cfg.sys_sec.clamp(1, 60) as u64),
        FeedKind::Proc => Duration::from_secs(3),
        FeedKind::Git => Duration::from_secs(git.interval_sec.clamp(20, 3600) as u64),
        FeedKind::Weather => Duration::from_secs(60 * cfg.weather_min.clamp(1, 720) as u64),
    }
}

fn dispatch(
    kind: FeedKind,
    proxy: &EventLoopProxy<UserEvent>,
    cfg: &AppConfig,
    root: &Path,
    git: &GitConfig,
    monitor: &Arc<Mutex<system::Monitor>>,
    processes: &Arc<Mutex<system::Processes>>,
) {
    let proxy = proxy.clone();
    match kind {
        FeedKind::Usage => {
            let cmd = cfg.usage_cmd.clone();
            let root = root.to_path_buf();
            std::thread::spawn(move || {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    feeds::usage(&cmd, &root)
                }))
                .map_err(|_| "用量采集线程异常".to_owned());
                let _ = proxy.send_event(UserEvent::Feed(FeedKind::Usage, result, None));
            });
        }
        FeedKind::Git => {
            let config = git.clone();
            std::thread::spawn(move || {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    feeds::git_refresh(&config)
                }))
                .map_err(|_| "Git 采集线程异常".to_owned());
                let _ = proxy.send_event(UserEvent::Feed(FeedKind::Git, result, None));
            });
        }
        FeedKind::Weather => {
            let config = cfg.clone();
            std::thread::spawn(move || {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    feeds::weather(&config)
                }))
                .map_err(|_| "天气采集线程异常".to_owned());
                match result {
                    Ok((output, coords)) => {
                        let _ = proxy.send_event(UserEvent::Feed(
                            FeedKind::Weather,
                            Ok(output),
                            coords,
                        ));
                    }
                    Err(error) => {
                        let _ =
                            proxy.send_event(UserEvent::Feed(FeedKind::Weather, Err(error), None));
                    }
                }
            });
        }
        FeedKind::Sys => {
            let monitor = Arc::clone(monitor);
            std::thread::spawn(move || {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    monitor.lock().unwrap_or_else(|p| p.into_inner()).sample()
                }))
                .map_err(|_| "系统监控线程异常".to_owned());
                let _ = proxy.send_event(UserEvent::Feed(FeedKind::Sys, result, None));
            });
        }
        FeedKind::Proc => {
            let processes = Arc::clone(processes);
            std::thread::spawn(move || {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    processes.lock().unwrap_or_else(|p| p.into_inner()).sample()
                }))
                .map_err(|_| "进程采集线程异常".to_owned());
                let _ = proxy.send_event(UserEvent::Feed(FeedKind::Proc, result, None));
            });
        }
    }
}

fn screen_options<T>(event_loop: &EventLoop<T>) -> Vec<tray::ScreenChoice> {
    let primary = event_loop.primary_monitor();
    let primary_key = primary.as_ref().map(|m| {
        (
            m.position().x,
            m.position().y,
            m.size().width,
            m.size().height,
        )
    });
    let mut slots: Vec<(i32, i32, i32, i32, bool)> = event_loop
        .available_monitors()
        .map(|m| {
            let p = m.position();
            let s = m.size();
            let key = (p.x, p.y, s.width, s.height);
            (
                p.x,
                p.y,
                s.width as i32,
                s.height as i32,
                primary_key == Some(key),
            )
        })
        .collect();
    slots.sort_by(|a, b| b.4.cmp(&a.4).then(a.0.cmp(&b.0)).then(a.1.cmp(&b.1)));
    if slots.is_empty() {
        return vec![tray::ScreenChoice {
            key: "1".to_owned(),
            label: "屏幕 1 · 1280×720".to_owned(),
            bounds: (0, 0, 1280, 720),
        }];
    }
    let mut choices: Vec<_> = slots
        .iter()
        .enumerate()
        .map(|(i, slot)| tray::ScreenChoice {
            key: (i + 1).to_string(),
            label: format!(
                "屏幕 {} · {}×{}{}",
                i + 1,
                slot.2,
                slot.3,
                if slot.4 { "（主屏）" } else { "" }
            ),
            bounds: (slot.0, slot.1, slot.2, slot.3),
        })
        .collect();
    let x = slots.iter().map(|s| s.0).min().unwrap_or(0);
    let y = slots.iter().map(|s| s.1).min().unwrap_or(0);
    let right = slots.iter().map(|s| s.0 + s.2).max().unwrap_or(1280);
    let bottom = slots.iter().map(|s| s.1 + s.3).max().unwrap_or(720);
    choices.push(tray::ScreenChoice {
        key: "all".to_owned(),
        label: format!("全部屏幕 · {}×{}（整张虚拟桌面）", right - x, bottom - y),
        bounds: (x, y, right - x, bottom - y),
    });
    choices
}

fn bounds_for_screen(screens: &[tray::ScreenChoice], selected: &str) -> (i32, i32, i32, i32) {
    let choice = selected.trim().to_ascii_lowercase();
    if choice == "all"
        && let Some(screen) = screens.iter().find(|s| s.key == "all")
    {
        return screen.bounds;
    }
    let index = choice
        .parse::<usize>()
        .ok()
        .map(|n| if n == 0 { 0 } else { n.saturating_sub(1) });
    screens
        .iter()
        .find(|s| s.key != "all")
        .map(|first| {
            index
                .and_then(|i| screens.iter().filter(|s| s.key != "all").nth(i))
                .unwrap_or(first)
                .bounds
        })
        .unwrap_or((0, 0, 1280, 720))
}

fn initialization_scripts(root: &Path, cfg: &AppConfig, git: &GitConfig) -> Result<Vec<String>> {
    // 每个脚本单独注册（对应 WebView2 AddScriptToExecuteOnDocumentCreated），
    // 某个旧皮肤在页面创建阶段抛错不会阻断后续皮肤和宿主握手。
    let mut scripts = vec![
        appearance::palette_script(appearance::palette(&cfg.palette)),
        appearance::branding_script(&cfg.title, &cfg.subtitle),
        format!(
            "window.__AO_GIT_SHOW__={};\nwindow.__AO_USAGE_NOSRC__={};",
            if git.show_panel { "true" } else { "false" },
            if cfg.usage_cmd.trim().is_empty() {
                "true"
            } else {
                "false"
            }
        ),
    ];
    let skin_dir = cfg.skin_dir(root);
    let mut files: Vec<_> = std::fs::read_dir(&skin_dir)
        .with_context(|| format!("读取皮肤目录失败：{}", skin_dir.display()))?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            p.extension()
                .and_then(|x| x.to_str())
                .is_some_and(|x| x.eq_ignore_ascii_case("js"))
        })
        .collect();
    files.sort_by(|a, b| a.file_name().cmp(&b.file_name()));
    for path in files {
        let js = std::fs::read_to_string(&path)
            .with_context(|| format!("读取皮肤失败：{}", path.display()))?;
        logging::info(format!(
            "皮肤已注入：{}（{} 字节）",
            path.file_name().unwrap_or_default().to_string_lossy(),
            js.len()
        ));
        scripts.push(js);
    }
    scripts.push(BOOTSTRAP.to_owned());
    if std::env::var_os("AO_DUMP_INIT").is_some() {
        let _ = std::fs::write(
            std::env::temp_dir().join("ao-desk-init.js"),
            scripts.join("\n;\n"),
        );
    }
    Ok(scripts)
}

#[allow(clippy::too_many_arguments)] // Tray inputs plus the live Windows updater menu item.
fn rebuild_menu(
    tray: &TrayIcon,
    cfg: &AppConfig,
    git: &GitConfig,
    usage_summary: &str,
    weather_summary: &str,
    hidden: bool,
    screens: &[tray::ScreenChoice],
    update_ui: &mut TrayUpdateUi,
) {
    match tray::build(cfg, git, usage_summary, weather_summary, hidden, screens) {
        Ok(menu) => {
            update_ui.replace(menu.update_item);
            tray.set_menu(Some(Box::new(menu.menu)));
        }
        Err(error) => logging::warn(format!("重建托盘菜单失败：{error}")),
    }
}

fn push_snapshot(webview: &wry::WebView, kind: FeedKind, payload: &str) {
    let (name, event) = kind.js();
    let js = format!(
        "window.__AO_{name}__={payload};try{{window.dispatchEvent(new CustomEvent('{event}'));}}catch(e){{}}"
    );
    if let Err(error) = webview.evaluate_script(&js) {
        logging::warn(format!("推送 {} 到页面失败：{error}", kind.name()));
    }
}

fn province_of(city: &str) -> Option<(String, String)> {
    let map: Value = serde_json::from_str(include_str!("../assets/weather-cities.json")).ok()?;
    let object = map.as_object()?;
    for (province, cities) in object {
        if cities
            .as_array()
            .is_some_and(|a| a.iter().any(|v| v.as_str() == Some(city)))
        {
            return Some((province.clone(), city.to_owned()));
        }
    }
    None
}

fn open_external(url: &str) {
    if let Err(error) = Command::new("rundll32")
        .args(["url.dll,FileProtocolHandler", url])
        .spawn()
    {
        logging::warn(format!("打开浏览器失败：{error}"));
    }
}

#[cfg(windows)]
fn native_hwnd(window: &tao::window::Window) -> *mut std::ffi::c_void {
    use tao::platform::windows::WindowExtWindows;
    window.hwnd() as *mut std::ffi::c_void
}

#[cfg(windows)]
fn apply_desktop_layer(
    window: &tao::window::Window,
    cfg: &AppConfig,
    bounds: (i32, i32, i32, i32),
    host: &mut isize,
    attached: &mut bool,
) {
    let owner = native_hwnd(window);
    if owner.is_null() {
        logging::warn("无法获取原生窗口句柄");
        return;
    }
    let hwnd = owner as isize;
    desktop::make_tool_window(owner, cfg.no_activate);
    if !cfg.desktop_layer {
        desktop::send_to_bottom(owner, bounds);
        *attached = false;
        *host = 0;
        return;
    }
    let target = if cfg.interactive {
        desktop::find_icon_host()
    } else {
        desktop::find_wallpaper_host()
    };
    if !cfg.interactive && target == 0 {
        desktop::send_to_bottom(owner, bounds);
        *attached = false;
        *host = 0;
        logging::warn("未找到可用桌面宿主，退化为底层窗口");
        return;
    }
    let ok = desktop::attach(owner, target, bounds);
    logging::info(format!(
        "桌面层：模式={} host=0x{target:X} hwnd=0x{hwnd:X} bounds=({},{}) {}×{} attached={ok}",
        if cfg.interactive {
            "鼠标可交互/图标层之上"
        } else {
            "壁纸层/图标之下"
        },
        bounds.0,
        bounds.1,
        bounds.2,
        bounds.3
    ));
    if !ok {
        desktop::send_to_bottom(owner, bounds);
    }
    *attached = ok;
    *host = target;
}

/// 启动完整 Rust 宿主并进入消息循环；`--smoke` 在真实页面就绪且系统/进程首轮送达后自动退出。
pub fn run(
    bridge: &mut BridgeHandle,
    config: AppConfig,
    root: &Path,
    config_path: &Path,
    user_data_dir: &Path,
    smoke: bool,
    show_event: isize,
) -> Result<u8> {
    std::fs::create_dir_all(user_data_dir)
        .with_context(|| format!("创建 WebView 数据目录失败：{}", user_data_dir.display()))?;
    let mut cfg = config;
    let mut target = cfg.dashboard_url(bridge.port());
    let mut gcfg = GitConfig::load(root);
    let mut event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    let screens = screen_options(&event_loop);
    let mut bounds = bounds_for_screen(&screens, &cfg.monitor);
    logging::info(format!(
        "目标屏幕「{}」→ ({},{}) {}×{}",
        cfg.monitor, bounds.0, bounds.1, bounds.2, bounds.3
    ));

    let window = WindowBuilder::new()
        .with_title(
            format!("{} · {}", cfg.title.trim(), cfg.subtitle.trim())
                .trim_matches(' ')
                .trim_matches('·'),
        )
        .with_inner_size(PhysicalSize::new(
            bounds.2.max(320) as u32,
            bounds.3.max(240) as u32,
        ))
        .with_position(PhysicalPosition::new(bounds.0, bounds.1))
        .with_resizable(false)
        .with_decorations(false)
        .with_visible(false)
        .build(&event_loop)
        .context("创建原生窗口失败")?;

    let menu_proxy = proxy.clone();
    MenuEvent::set_event_handler(Some(Arc::new(move |event: MenuEvent| {
        let _ = menu_proxy.send_event(UserEvent::Menu(event.id.0.clone()));
    })));

    let mut usage_summary = "尚未查询".to_owned();
    let mut weather_summary = if cfg.weather_city.trim().is_empty() {
        "未设置城市".to_owned()
    } else {
        format!("{}{} · 正在更新", cfg.weather_province, cfg.weather_city)
    };
    let mut hidden = false;
    let tray::TrayMenu {
        menu: first_menu,
        update_item,
    } = tray::build(
        &cfg,
        &gcfg,
        &usage_summary,
        &weather_summary,
        hidden,
        &screens,
    )?;
    let tray = Rc::new(
        TrayIconBuilder::new()
            .with_tooltip(format!("{} · {}", cfg.title.trim(), cfg.subtitle.trim()))
            .with_icon(tray::icon()?)
            .with_menu(Box::new(first_menu))
            .build()
            .context("创建系统托盘失败")?,
    );
    let mut update_ui = TrayUpdateUi {
        item: update_item,
        label: "检查更新…".to_owned(),
        busy: false,
    };

    let scripts = initialization_scripts(root, &cfg, &gcfg)?;
    let mut context = WebContext::new(Some(user_data_dir.to_path_buf()));
    let ipc_proxy = proxy.clone();
    let allowed_origin = Arc::new(Mutex::new(target.origin.clone()));
    let navigation_origin = Arc::clone(&allowed_origin);
    let mut builder = WebViewBuilder::new_with_web_context(&mut context)
        .with_url(&target.url)
        .with_devtools(!smoke)
        .with_browser_accelerator_keys(false)
        .with_default_context_menus(false)
        .with_theme(Theme::Dark)
        .with_additional_browser_args(BROWSER_ARGS)
        .with_navigation_handler(move |destination| {
            let origin = navigation_origin
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone();
            let allowed = destination == "about:blank" || destination.starts_with(&origin);
            if !allowed {
                logging::warn(format!("已拦截离开本地看板的导航：{destination}"));
            }
            allowed
        })
        .with_ipc_handler(move |request| {
            let _ = ipc_proxy.send_event(UserEvent::Ipc(request.body().clone()));
        });
    for script in &scripts {
        builder = builder.with_initialization_script(script);
    }
    let webview = builder
        .build(&window)
        .context("创建 WebView2 / Wry 视图失败")?;
    window.set_visible(true);

    let mut host: isize = 0;
    let mut attached = false;
    #[cfg(windows)]
    apply_desktop_layer(&window, &cfg, bounds, &mut host, &mut attached);

    let monitor = Arc::new(Mutex::new(system::Monitor::new(if cfg.sys_sec > 0 {
        cfg.sys_sec.clamp(1, 60) as u64
    } else {
        2
    })));
    let processes = Arc::new(Mutex::new(system::Processes::new()));
    let now0 = Instant::now();
    let mut next = [now0; 5];
    let mut busy = [false; 5];
    let mut snapshots: [Option<String>; 5] = [None, None, None, None, None];
    let mut ready = false;
    let mut loaded_at: Option<Instant> = None;
    let mut started = Instant::now();
    let mut last_watchdog = Instant::now();
    let mut od_login_busy = false;
    let mut next_update_check = Instant::now() + Duration::from_secs(12);
    let exit_state = Arc::new(AtomicU8::new(if smoke { 2 } else { 0 }));
    let loop_exit = Arc::clone(&exit_state);
    // Tao can dispatch already queued proxy events after an exit is requested.
    // Never run feeds, dialogs, or watchdog work during that teardown phase.
    let mut exiting = false;
    let smoke_timeout = Duration::from_secs(40);
    logging::info(format!(
        "WebView2 已创建并加载 {}，等待页面 ready",
        target.url
    ));

    event_loop.run_return(move |event, _, control_flow| {
        if exiting {
            return;
        }
        match event {
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                logging::info("收到窗口关闭请求");
                request_exit(&mut exiting, &loop_exit, control_flow, 0);
                return;
            }
            Event::UserEvent(UserEvent::Ipc(body)) => {
                let Ok(message) = serde_json::from_str::<Value>(&body) else {
                    logging::warn("WebView IPC 不是合法 JSON，已忽略");
                    return;
                };
                let kind = message.get("type").and_then(Value::as_str).unwrap_or("");
                match kind {
                    "dom-ready" => logging::info("页面 DOM 已就绪"),
                    "ready" => {
                        if !ready {
                            ready = true;
                            loaded_at = Some(Instant::now());
                            started = Instant::now();
                            logging::info(format!("页面加载完成：title={:?} href={:?}", message.get("title").and_then(Value::as_str).unwrap_or(""), message.get("href").and_then(Value::as_str).unwrap_or("")));
                            for k in FeedKind::ALL {
                                if let Some(payload) = &snapshots[k.index()] { push_snapshot(&webview, k, payload); }
                            }
                        }
                    }
                    "page-error" => logging::warn(format!("页面脚本错误：{}", message.get("message").and_then(Value::as_str).unwrap_or("unknown"))),
                    "set-city" => {
                        let raw = message.get("value").and_then(Value::as_str).unwrap_or("").trim();
                        let parts: Vec<&str> = raw.split(['/', ' ', '／', '·']).map(str::trim).filter(|s| !s.is_empty()).collect();
                        let resolved = if parts.len() >= 2 { Some((parts[0].to_owned(), parts[1].to_owned())) } else { province_of(raw) };
                        if let Some((province, city)) = resolved {
                            cfg.weather_province = province; cfg.weather_city = city; cfg.weather_lat = None; cfg.weather_lon = None;
                            if let Err(error) = cfg.save(config_path) { logging::warn(format!("保存天气城市失败：{error}")); }
                            weather_summary = format!("{}{} · 正在更新", cfg.weather_province, cfg.weather_city);
                            rebuild_menu(&tray, &cfg, &gcfg, &usage_summary, &weather_summary, hidden, &screens, &mut update_ui);
                            next[FeedKind::Weather.index()] = Instant::now();
                            logging::info(format!("天气城市已更新：{}{}", cfg.weather_province, cfg.weather_city));
                        } else {
                            let payload = json!({"ok":false,"needCity":true,"city":raw,"err":"城市不在内置行政区列表；请输入 省/市，例如 辽宁/沈阳"}).to_string();
                            snapshots[FeedKind::Weather.index()] = Some(payload.clone());
                            if ready { push_snapshot(&webview, FeedKind::Weather, &payload); }
                        }
                    }
                    _ => logging::warn(format!("未知 WebView IPC 类型：{kind}")),
                }
            }
            Event::UserEvent(UserEvent::Menu(id)) => {
                logging::info(format!("托盘动作：{id}"));
                let now = Instant::now();
                match id.as_str() {
                    "show" => { hidden = false; desktop::set_visible(native_hwnd(&window), true); rebuild_menu(&tray, &cfg, &gcfg, &usage_summary, &weather_summary, hidden, &screens, &mut update_ui); }
                    "hide" => { hidden = true; desktop::set_visible(native_hwnd(&window), false); rebuild_menu(&tray, &cfg, &gcfg, &usage_summary, &weather_summary, hidden, &screens, &mut update_ui); }
                    "refresh" => {
                        for k in FeedKind::ALL { if enabled(k, &cfg, &gcfg) && !busy[k.index()] { next[k.index()] = now; } }
                    }
                    "dashboard" => open_external(&target.url),
                    "exit" => { logging::info("托盘请求退出"); request_exit(&mut exiting, &loop_exit, control_flow, 0); return; }
                    "update:check" => {
                        if !update_ui.busy {
                            update_ui.set("正在检查更新…", true);
                            let p = proxy.clone();
                            std::thread::spawn(move || { let info = desk_updater::check_latest(); let _ = p.send_event(UserEvent::UpdateChecked(info, true)); });
                            logging::info("正在检查正式版更新");
                        }
                    }
                    "usage:refresh" => { if !cfg.usage_cmd.trim().is_empty() && !busy[0] { next[0] = now; } }
                    "usage:login" => {
                        if !od_login_busy {
                            od_login_busy = true;
                            let proxy = proxy.clone();
                            let login_root = root.to_path_buf();
                            logging::info("正在打开 Open Design 官方登录窗口");
                            std::thread::spawn(move || {
                                use std::process::Stdio;
                                let status = std::env::current_exe()
                                    .context("定位 AgentOps Desk 程序失败")
                                    .and_then(|executable| {
                                        let mut child = Command::new(executable);
                                        child
                                            .arg("--od-login")
                                            .arg("--root")
                                            .arg(&login_root)
                                            .stdin(Stdio::null())
                                            .stdout(Stdio::null())
                                            .stderr(Stdio::null());
                                        #[cfg(windows)]
                                        {
                                            use std::os::windows::process::CommandExt;
                                            // GUI 子系统登录窗口不创建控制台。
                                            child.creation_flags(0x0800_0000);
                                        }
                                        child.status().context("启动 Open Design 登录窗口失败")
                                    });
                                let code = match status {
                                    Ok(status) => status.code().unwrap_or(-1),
                                    Err(error) => {
                                        logging::error(format!("{error:#}"));
                                        -1
                                    }
                                };
                                let _ = proxy.send_event(UserEvent::OdLogin(code));
                            });
                        }
                    }
                    "usage:open" => open_external(&target.url),
                    "git:refresh" => { if !gcfg.repos.is_empty() && !busy[3] { next[3] = now; } }
                    "git:toggle" => {
                        gcfg.show_panel = !gcfg.show_panel;
                        if let Err(error) = gcfg.save(root) { logging::warn(format!("保存 Git 面板开关失败：{error}")); }
                        let on = gcfg.show_panel;
                        let js = format!("window.__AO_GIT_SHOW__={on};(window.__AO_GIT_SET_SHOW__?String(window.__AO_GIT_SET_SHOW__({on})):'no-skin')");
                        if let Err(error) = webview.evaluate_script(&js) { logging::warn(format!("切换 Git 面板失败：{error}")); }
                        rebuild_menu(&tray, &cfg, &gcfg, &usage_summary, &weather_summary, hidden, &screens, &mut update_ui);
                        if gcfg.enabled && !gcfg.repos.is_empty() && !busy[3] { next[3] = now; }
                    }
                    "git:add" => {
                        if let Some(folder) = rfd::FileDialog::new().set_title("选择 Git 仓库文件夹（内含 .git）").pick_folder() {
                            match gcfg.add(root, &folder.to_string_lossy()) {
                                Ok(message) => logging::info(format!("Git 仓库「{}」：{message}", folder.display())),
                                Err(error) => logging::warn(format!("添加 Git 仓库失败：{error}")),
                            }
                            rebuild_menu(&tray, &cfg, &gcfg, &usage_summary, &weather_summary, hidden, &screens, &mut update_ui);
                            if gcfg.enabled && !gcfg.repos.is_empty() && !busy[3] { next[3] = now; }
                        }
                    }
                    "weather:set" => { if let Err(error) = webview.evaluate_script("window.__AO_PROMPT_CITY__&&window.__AO_PROMPT_CITY__()") { logging::warn(format!("打开城市输入框失败：{error}")); } }
                    "weather:refresh" => { if !cfg.weather_city.trim().is_empty() && !busy[4] { next[4] = now; } }
                    "weather:clear" => {
                        cfg.weather_city.clear(); cfg.weather_province.clear(); cfg.weather_lat = None; cfg.weather_lon = None;
                        if let Err(error) = cfg.save(config_path) { logging::warn(format!("保存清除城市失败：{error}")); }
                        weather_summary = "未设置城市".to_owned();
                        let payload = feeds::weather_empty().payload;
                        snapshots[4] = Some(payload.clone());
                        if ready { push_snapshot(&webview, FeedKind::Weather, &payload); }
                        rebuild_menu(&tray, &cfg, &gcfg, &usage_summary, &weather_summary, hidden, &screens, &mut update_ui);
                    }
                    other if other.starts_with("monitor:") => {
                        let key = other.trim_start_matches("monitor:");
                        if screens.iter().any(|screen| screen.key == key) {
                            cfg.monitor = key.to_owned();
                            bounds = bounds_for_screen(&screens, &cfg.monitor);
                            if let Err(error) = cfg.save(config_path) {
                                logging::warn(format!("保存显示屏幕失败：{error}"));
                            }
                            #[cfg(windows)]
                            {
                                apply_desktop_layer(&window, &cfg, bounds, &mut host, &mut attached);
                                if hidden {
                                    desktop::set_visible(native_hwnd(&window), false);
                                }
                            }
                            logging::info(format!(
                                "已切换显示屏幕「{}」→ ({},{}) {}×{}",
                                cfg.monitor, bounds.0, bounds.1, bounds.2, bounds.3
                            ));
                            rebuild_menu(&tray, &cfg, &gcfg, &usage_summary, &weather_summary, hidden, &screens, &mut update_ui);
                        }
                    }
                    "interactive" => {
                        cfg.interactive = !cfg.interactive;
                        if cfg.interactive { cfg.no_activate = false; }
                        if let Err(error) = cfg.save(config_path) { logging::warn(format!("保存交互模式失败：{error}")); }
                        #[cfg(windows)] apply_desktop_layer(&window, &cfg, bounds, &mut host, &mut attached);
                        rebuild_menu(&tray, &cfg, &gcfg, &usage_summary, &weather_summary, hidden, &screens, &mut update_ui);
                    }
                    other if other.starts_with("palette:") => {
                        let p = appearance::palette(other.trim_start_matches("palette:"));
                        cfg.palette = p.key.to_owned();
                        if let Err(error) = cfg.save(config_path) { logging::warn(format!("保存配色失败：{error}")); }
                        match webview.evaluate_script(&appearance::palette_script(p)) {
                            Ok(()) => logging::info(format!("已切换配色：{}", p.label)),
                            Err(error) => logging::warn(format!("切换配色失败：{error}")),
                        }
                        rebuild_menu(&tray, &cfg, &gcfg, &usage_summary, &weather_summary, hidden, &screens, &mut update_ui);
                    }
                    other if other.starts_with("git:remove:") => {
                        if let Ok(index) = other.trim_start_matches("git:remove:").parse::<usize>()
                            && let Some(path) = gcfg.repos.get(index).cloned() {
                                gcfg.remove(root, &path);
                                rebuild_menu(&tray, &cfg, &gcfg, &usage_summary, &weather_summary, hidden, &screens, &mut update_ui);
                                if !busy[3] { next[3] = now; }
                            }
                    }
                    _ => {}
                }
            }
            Event::UserEvent(UserEvent::Feed(kind, result, coords)) => {
                let index = kind.index();
                busy[index] = false;
                next[index] = Instant::now() + interval(kind, &cfg, &gcfg);
                match result {
                    Ok(output) => {
                        clear_summary(kind, &output.summary, &mut usage_summary, &mut weather_summary);
                        logging::info(format!("采集 {}：{}", kind.name(), output.summary));
                        if kind == FeedKind::Weather
                            && let Some((lat, lon)) = coords {
                                cfg.weather_lat = Some(lat); cfg.weather_lon = Some(lon);
                                if let Err(error) = cfg.save(config_path) { logging::warn(format!("保存天气坐标失败：{error}")); }
                            }
                        snapshots[index] = Some(output.payload.clone());
                        if ready { push_snapshot(&webview, kind, &output.payload); }
                    }
                    Err(error) => {
                        logging::error(format!("采集 {} 失败：{error}", kind.name()));
                        if kind == FeedKind::Weather {
                            weather_summary = format!("更新失败：{error}");
                            let payload = json!({"ok":false,"city":cfg.weather_city,"prov":cfg.weather_province,"err":error}).to_string();
                            snapshots[index] = Some(payload.clone());
                            if ready { push_snapshot(&webview, kind, &payload); }
                        }
                    }
                }
                // 后台采集会每 2–3 秒完成一次；不要为此替换托盘菜单。
                // Windows 原生菜单在 set_menu 时会销毁仍打开的旧菜单，导致用户无法选择。
                // 菜单状态只在用户操作引起实际变化时重建。
            }
            Event::UserEvent(UserEvent::UpdateChecked(info, interactive)) => {
                update_ui.set("检查更新…", false);
                next_update_check = Instant::now() + Duration::from_secs(6 * 3600);
                if let Some(error) = info.error.as_deref() {
                    logging::warn(format!("检查更新失败：{error}"));
                    if interactive {
                        rfd::MessageDialog::new().set_title("AgentOps Desk 更新").set_description(format!("检查更新失败：\n{error}")).set_level(rfd::MessageLevel::Warning).show();
                    }
                } else if !info.available {
                    logging::info(format!("当前已是最新版本 v{}", info.current_version));
                    if interactive {
                        rfd::MessageDialog::new().set_title("AgentOps Desk 更新").set_description(format!("当前已是最新版本 v{}。", info.current_version)).show();
                    }
                } else {
                    let latest = info.latest_version.as_deref().unwrap_or("新版本");
                    let notes: String = info.notes.as_deref().unwrap_or("").chars().take(900).collect();
                    logging::info(format!("发现新版本 {}（当前 {}）", latest, info.current_version));
                    let answer = rfd::MessageDialog::new().set_title("AgentOps Desk 更新")
                        .set_description(format!("发现新版本 {latest}（当前 {}）。\n\n{notes}\n\n现在下载、校验并重启更新吗？", info.current_version))
                        .set_level(rfd::MessageLevel::Info).set_buttons(rfd::MessageButtons::YesNo).show();
                    if answer == rfd::MessageDialogResult::Yes {
                        let version = info.latest_version.clone().unwrap_or_else(|| "新版本".to_owned());
                        update_ui.set(tray::download_progress(&version, 0, info.asset_size), true);
                        let p = proxy.clone();
                        std::thread::spawn(move || {
                            let mut last_logged = 0u64;
                            let mut last_percent = u64::MAX;
                            let result = desk_updater::prepare(&info, &mut |done, total| {
                                let percent = tray::download_percent(done, total);
                                if percent != last_percent {
                                    last_percent = percent;
                                    let _ = p.send_event(UserEvent::UpdateProgress { version: version.clone(), done, total });
                                }
                                if total > 0 && done.saturating_sub(last_logged) >= 8 * 1024 * 1024 {
                                    last_logged = done;
                                    logging::info(format!("更新下载 {:.1} / {:.1} MB", done as f64 / 1_048_576.0, total as f64 / 1_048_576.0));
                                }
                            });
                            let _ = p.send_event(UserEvent::UpdateStaged(result.map_err(|e| format!("{e:#}"))));
                        });
                    }
                }
            }
            Event::UserEvent(UserEvent::UpdateProgress { version, done, total }) => {
                update_ui.set(tray::download_progress(&version, done, total), true);
            }
            Event::UserEvent(UserEvent::OdLogin(code)) => {
                od_login_busy = false;
                match code {
                    0 => {
                        logging::info("Open Design 登录凭据已生成，刷新原生用量");
                        let mut changed = false;
                        if cfg.usage_cmd.trim().is_empty() {
                            cfg.usage_cmd = "od-usage".to_owned();
                            changed = true;
                        }
                        if cfg.usage_min <= 0 {
                            cfg.usage_min = 5;
                            changed = true;
                        }
                        if changed && let Err(error) = cfg.save(config_path) {
                            logging::warn(format!("保存原生用量数据源设置失败：{error}"));
                        }
                        if let Err(error) = webview.evaluate_script("window.__AO_USAGE_NOSRC__=false;") {
                            logging::warn(format!("启用用量面板失败：{error}"));
                        }
                        next[0] = Instant::now();
                    }
                    3 => logging::info("Open Design 登录窗口已关闭，未改动现有凭据"),
                    _ => {
                        logging::error(format!("Open Design 登录未完成，退出码 {code}"));
                        rfd::MessageDialog::new()
                            .set_title("Open Design 用量")
                            .set_description("登录窗口未能完成凭据生成。\n\n请确认网络可访问 Open Design 后重试；详细原因已记录在应用日志。")
                            .set_level(rfd::MessageLevel::Warning)
                            .show();
                    }
                }
            }
            Event::UserEvent(UserEvent::UpdateStaged(result)) => match result {
                Err(error) => {
                    update_ui.set("检查更新…", false);
                    logging::error(format!("更新准备失败：{error}"));
                    rfd::MessageDialog::new().set_title("AgentOps Desk 更新").set_description(format!("更新准备失败：\n{error}\n\n当前版本保持运行。")).set_level(rfd::MessageLevel::Error).show();
                }
                Ok(prepared) => {
                    let backup = std::env::var_os("LOCALAPPDATA").map(std::path::PathBuf::from).unwrap_or_else(std::env::temp_dir).join("AgentOpsDesk").join("backups");
                    match desk_updater::launch(&prepared, root, &backup) {
                        Ok(pid) => {
                            logging::info(format!("Rust 更新器已启动 pid={pid}，宿主退出以替换文件并重启"));
                            // The helper owns the swap and restart. ExitProcess
                            // terminates tao's loop and releases the EXE lock
                            // now; waiting for queued proxy events can leave the
                            // updater waiting on a host that never exits.
                            std::process::exit(0);
                        }
                        Err(error) => {
                            update_ui.set("检查更新…", false);
                            logging::error(format!("启动 Rust 更新器失败：{error:#}"));
                            rfd::MessageDialog::new().set_title("AgentOps Desk 更新").set_description(format!("启动更新器失败：\n{error:#}")).set_level(rfd::MessageLevel::Error).show();
                        }
                    }
                }
            },
            _ => {}
        }
        if crate::instance::take_show(show_event) {
            hidden = false;
            window.set_visible(true);
            #[cfg(windows)]
            desktop::set_visible(native_hwnd(&window), true);
            rebuild_menu(&tray, &cfg, &gcfg, &usage_summary, &weather_summary, hidden, &screens, &mut update_ui);
            logging::info("收到重复启动请求：已显示现有大屏");
        }
        if ready {
            let now = Instant::now();
            for kind in FeedKind::ALL {
                let i = kind.index();
                if enabled(kind, &cfg, &gcfg) && !busy[i] && now >= next[i] {
                    busy[i] = true;
                    dispatch(kind, &proxy, &cfg, root, &gcfg, &monitor, &processes);
                }
            }
            if now.duration_since(last_watchdog) >= Duration::from_secs(4) {
                last_watchdog = now;
                match bridge.ensure_alive(&cfg, root) {
                    Ok(true) => {
                        target = cfg.dashboard_url(bridge.port());
                        *allowed_origin
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner()) = target.origin.clone();
                        match webview.load_url(&target.url) {
                            Ok(()) => {
                                ready = false;
                                loaded_at = None;
                                started = Instant::now();
                                logging::info(format!("桥接恢复后重新载入本地看板：{}", target.url));
                            }
                            Err(error) => logging::error(format!("重新载入本地看板失败：{error}")),
                        }
                    }
                    Ok(false) => {}
                    Err(error) => logging::warn(format!("自动恢复桥接失败，稍后重试：{error:#}")),
                }
                if !hidden && cfg.desktop_layer {
                    #[cfg(windows)]
                    {
                        {
                            let owner = native_hwnd(&window);
                            let wanted = if cfg.interactive { desktop::find_icon_host() } else { desktop::find_wallpaper_host() };
                            if !owner.is_null()
                                && wanted != 0
                                && (!attached
                                    || !desktop::is_attached_and_placed(owner, wanted, bounds))
                            {
                                apply_desktop_layer(&window, &cfg, bounds, &mut host, &mut attached);
                            }
                        }
                    }
                }
            }
            if !update_ui.busy && !smoke && now >= next_update_check {
                update_ui.set("正在检查更新…", true);
                let p = proxy.clone();
                std::thread::spawn(move || { let info = desk_updater::check_latest(); let _ = p.send_event(UserEvent::UpdateChecked(info, false)); });
            }
        }

        if smoke {
            if ready && snapshots[1].is_some() && snapshots[2].is_some() && loaded_at.is_some_and(|t| t.elapsed() >= Duration::from_millis(900)) {
                logging::info(format!("冒烟通过：真实看板与 Rust 宿主 IPC 就绪，系统/进程首轮已完成，耗时 {:.2}s", started.elapsed().as_secs_f64()));
                request_exit(&mut exiting, &loop_exit, control_flow, 0);
                return;
            }
            if started.elapsed() >= smoke_timeout {
                logging::error(format!("冒烟超时（{}s）：ready={ready} sys={} proc={}", smoke_timeout.as_secs(), snapshots[1].is_some(), snapshots[2].is_some()));
                request_exit(&mut exiting, &loop_exit, control_flow, 2);
                return;
            }
        }

        // Windows 的 WaitUntil 需要较短的唤醒节拍；采集仍按各 feed 的 next 截止时间触发。
        let mut wake = Instant::now() + Duration::from_millis(120);
        if ready {
            for kind in FeedKind::ALL {
                let i = kind.index();
                if enabled(kind, &cfg, &gcfg) && !busy[i] && next[i] < wake { wake = next[i]; }
            }
        }
        if smoke {
            let deadline = started + smoke_timeout;
            if deadline < wake { wake = deadline; }
        }
        *control_flow = ControlFlow::WaitUntil(wake);
    });
    let exit_code = exit_state.load(Ordering::Relaxed);
    logging::info(format!("Rust 宿主退出 code={exit_code}"));
    Ok(exit_code)
}

fn clear_summary(kind: FeedKind, summary: &str, usage: &mut String, weather: &mut String) {
    match kind {
        FeedKind::Usage => *usage = summary.to_owned(),
        FeedKind::Weather => *weather = summary.to_owned(),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn monitor_layout() -> Vec<tray::ScreenChoice> {
        vec![
            tray::ScreenChoice {
                key: "1".to_owned(),
                label: "primary".to_owned(),
                bounds: (0, 0, 2560, 1440),
            },
            tray::ScreenChoice {
                key: "2".to_owned(),
                label: "left".to_owned(),
                bounds: (-1920, 0, 1920, 1080),
            },
            tray::ScreenChoice {
                key: "all".to_owned(),
                label: "combined".to_owned(),
                bounds: (-1920, 0, 4480, 1440),
            },
        ]
    }

    #[test]
    fn selects_each_physical_screen_and_the_virtual_desktop() {
        let screens = monitor_layout();
        assert_eq!(bounds_for_screen(&screens, "1"), (0, 0, 2560, 1440));
        assert_eq!(bounds_for_screen(&screens, "2"), (-1920, 0, 1920, 1080));
        assert_eq!(bounds_for_screen(&screens, "all"), (-1920, 0, 4480, 1440));
    }

    #[test]
    fn selection_handles_legacy_values_and_keeps_screen_keys_separate_from_all() {
        let screens = monitor_layout();
        assert_eq!(bounds_for_screen(&screens, "primary"), (0, 0, 2560, 1440));
        assert_eq!(bounds_for_screen(&screens, "0"), (0, 0, 2560, 1440));
        assert_eq!(bounds_for_screen(&screens, "3"), (0, 0, 2560, 1440));
        assert_eq!(bounds_for_screen(&screens, ""), (0, 0, 2560, 1440));
    }
}
