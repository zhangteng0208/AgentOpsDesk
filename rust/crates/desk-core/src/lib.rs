//! AgentOps Desk 新宿主的纯逻辑层。
//!
//! 这里不依赖窗口、WebView、注册表或子进程，便于跨平台单测和与旧 C# 宿主对拍。

pub mod config;

pub use config::{AppConfig, ConfigError, DashboardUrl};
