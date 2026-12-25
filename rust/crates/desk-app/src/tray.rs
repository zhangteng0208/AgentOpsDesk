//! 原生托盘菜单：静态定义动作，按配置状态动态重建条目。
use anyhow::Result;
use desk_core::AppConfig;
use std::io::Cursor;
use tray_icon::{
    Icon,
    menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
};

use crate::{appearance::PALETTES, git::GitConfig};

pub const ICON: &[u8] = include_bytes!("../assets/tray-24.png");

#[derive(Clone, Debug)]
pub struct ScreenChoice {
    pub key: String,
    pub label: String,
    pub bounds: (i32, i32, i32, i32),
}

pub fn icon() -> Result<Icon> {
    let decoder = png::Decoder::new(Cursor::new(ICON));
    let mut reader = decoder.read_info()?;
    let mut pixels = vec![0; reader.output_buffer_size()];
    let info = reader.next_frame(&mut pixels)?;
    Ok(Icon::from_rgba(
        pixels[..info.buffer_size()].to_vec(),
        info.width,
        info.height,
    )?)
}

fn normal(id: &str, text: &str) -> Result<MenuItem> {
    Ok(MenuItem::with_id(id, text, true, None))
}

pub struct TrayMenu {
    pub menu: Menu,
    pub update_item: MenuItem,
}

pub fn download_percent(done: u64, total: u64) -> u64 {
    done.min(total)
        .saturating_mul(100)
        .checked_div(total)
        .unwrap_or(0)
}

pub fn download_progress(version: &str, done: u64, total: u64) -> String {
    let percent = download_percent(done, total);
    format!(
        "正在下载更新 v{version} · {percent}% · {:.1}/{:.1} MB",
        done as f64 / 1_048_576.0,
        total as f64 / 1_048_576.0
    )
}

pub fn build(
    cfg: &AppConfig,
    git: &GitConfig,
    _usage_summary: &str,
    _weather_summary: &str,
    hidden: bool,
    screens: &[ScreenChoice],
) -> Result<TrayMenu> {
    let menu = Menu::new();
    let title = format!("{} · {}", cfg.title.trim(), cfg.subtitle.trim());
    menu.append(&MenuItem::with_id(
        "info",
        title.trim_matches(' ').trim_matches('·'),
        false,
        None,
    ))?;
    menu.append(&PredefinedMenuItem::separator())?;
    menu.append(&normal(
        if hidden { "show" } else { "hide" },
        if hidden {
            "显示桌面层"
        } else {
            "隐藏桌面层"
        },
    )?)?;
    menu.append(&normal("refresh", "全部刷新")?)?;
    menu.append(&normal("dashboard", "打开 Web 管理台")?)?;
    menu.append(&PredefinedMenuItem::separator())?;

    let screens_menu = Submenu::new("显示屏幕", true);
    let selected = selected_screen(&cfg.monitor, screens);
    for screen in screens {
        let mark = if screen.key == selected {
            "✓ "
        } else {
            "　"
        };
        screens_menu.append(&normal(
            &format!("monitor:{}", screen.key),
            &format!("{mark}{}", screen.label),
        )?)?;
    }
    menu.append(&screens_menu)?;

    let palettes = Submenu::new("配色主题", true);
    for p in PALETTES {
        let checked = if cfg.palette.eq_ignore_ascii_case(p.key) {
            "✓ "
        } else {
            "　"
        };
        palettes.append(&normal(
            &format!("palette:{}", p.key),
            &format!("{checked}{}", p.label),
        )?)?;
    }
    menu.append(&palettes)?;

    let usage_menu = Submenu::new("DSH 余额与用量", true);
    usage_menu.append(&normal("usage:refresh", "立即刷新用量")?)?;
    usage_menu.append(&normal("usage:login", "一键生成 Open Design 登录凭据…")?)?;
    usage_menu.append(&normal("usage:open", "打开用量配置")?)?;
    menu.append(&usage_menu)?;

    let git_menu = Submenu::new("Git 仓库", true);
    git_menu.append(&normal(
        "git:toggle",
        if git.show_panel {
            "✓ 显示 Git 面板"
        } else {
            "　显示 Git 面板"
        },
    )?)?;
    git_menu.append(&normal("git:refresh", "立即刷新 Git")?)?;
    git_menu.append(&normal("git:add", "添加仓库…")?)?;
    if !git.repos.is_empty() {
        git_menu.append(&PredefinedMenuItem::separator())?;
        for (index, path) in git.repos.iter().enumerate() {
            let name = std::path::Path::new(path)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(path);
            git_menu.append(&normal(
                &format!("git:remove:{index}"),
                &format!("移除 · {name}"),
            )?)?;
        }
    }
    menu.append(&git_menu)?;

    let weather_menu = Submenu::new("天气", true);
    weather_menu.append(&normal("weather:set", "设置城市…")?)?;
    weather_menu.append(&normal("weather:refresh", "立即刷新天气")?)?;
    weather_menu.append(&normal("weather:clear", "清除城市")?)?;
    menu.append(&weather_menu)?;

    let update_item = normal("update:check", "检查更新…")?;
    menu.append(&update_item)?;
    menu.append(&PredefinedMenuItem::separator())?;
    menu.append(&normal(
        "interactive",
        if cfg.interactive {
            "✓ 鼠标可交互（会盖住本屏桌面图标）"
        } else {
            "　鼠标可交互（点击大屏；当前为壁纸层）"
        },
    )?)?;
    menu.append(&normal("exit", "退出 AgentOps Desk")?)?;
    Ok(TrayMenu { menu, update_item })
}

fn selected_screen(wanted: &str, screens: &[ScreenChoice]) -> String {
    let wanted = wanted.trim().to_ascii_lowercase();
    let screen_count = screens.iter().filter(|s| s.key != "all").count();
    if wanted == "all" && screens.iter().any(|s| s.key == "all") {
        return "all".to_owned();
    }
    wanted
        .parse::<usize>()
        .ok()
        .map(|n| if n == 0 { 1 } else { n })
        .filter(|n| (1..=screen_count).contains(n))
        .unwrap_or(1)
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marks_actual_screen_and_handles_legacy_selection() {
        let screens = [(1, "primary"), (2, "secondary")].map(|(number, label)| ScreenChoice {
            key: number.to_string(),
            label: label.to_owned(),
            bounds: (number * 100, 0, 1920, 1080),
        });
        assert_eq!(selected_screen("2", &screens), "2");
        assert_eq!(selected_screen("primary", &screens), "1");
        assert_eq!(selected_screen("0", &screens), "1");
        assert_eq!(selected_screen("99", &screens), "1");
        assert_eq!(selected_screen("-1", &screens), "1");
        assert_eq!(selected_screen("all", &screens), "1");
    }

    #[test]
    fn shows_download_percent_and_size() {
        let mb = 1_048_576;
        assert_eq!(
            download_progress("1.2.3", 0, 4 * mb),
            "正在下载更新 v1.2.3 · 0% · 0.0/4.0 MB"
        );
        assert_eq!(
            download_progress("1.2.3", 2 * mb, 4 * mb),
            "正在下载更新 v1.2.3 · 50% · 2.0/4.0 MB"
        );
        assert_eq!(
            download_progress("1.2.3", 5 * mb, 4 * mb),
            "正在下载更新 v1.2.3 · 100% · 5.0/4.0 MB"
        );
        assert!(download_progress("1.2.3", 1, 0).contains(" · 0% · "));
    }
}
