use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// Repo-root `config.json` 的 Rust 模型。
///
/// 字段沿用旧宿主的 PascalCase；缺省字段取旧宿主默认值，未知字段忽略。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "PascalCase")]
pub struct AppConfig {
    pub port: u16,
    pub source: String,
    pub monitor: String,
    pub desktop_layer: bool,
    pub interactive: bool,
    pub no_activate: bool,
    pub palette: String,
    pub title: String,
    pub subtitle: String,
    pub active_min: i32,
    pub app_dir: String,
    pub node_path: String,
    pub skin_dir: String,
    pub usage_cmd: String,
    pub usage_min: i32,
    pub sys_sec: i32,
    pub weather_province: String,
    pub weather_city: String,
    pub weather_lat: Option<f64>,
    pub weather_lon: Option<f64>,
    pub weather_min: i32,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            port: 8778,
            source: String::new(),
            monitor: "primary".into(),
            desktop_layer: true,
            interactive: true,
            no_activate: false,
            palette: "gold".into(),
            title: "AgentOps".into(),
            subtitle: "调度中心".into(),
            active_min: 45,
            app_dir: "app".into(),
            node_path: r"node\node.exe".into(),
            skin_dir: "skin".into(),
            usage_cmd: String::new(),
            usage_min: 5,
            sys_sec: 2,
            weather_province: String::new(),
            weather_city: String::new(),
            weather_lat: None,
            weather_lon: None,
            weather_min: 10,
        }
    }
}

impl AppConfig {
    /// 读取配置；文件不存在时返回默认配置。语法错误返回 `ConfigError`，
    /// 由宿主决定是否沿用旧行为回退默认值。
    pub fn load(path: &Path) -> Result<Self, ConfigError> {
        let raw = match fs::read_to_string(path) {
            Ok(raw) => raw,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(source) => {
                return Err(ConfigError::Io {
                    path: path.to_path_buf(),
                    source,
                });
            }
        };
        Self::from_json(&raw)
    }

    /// 旧宿主接受注释与尾逗号；严格 JSON 失败时再用 JSON5 兼容解析。
    pub fn from_json(raw: &str) -> Result<Self, ConfigError> {
        if let Ok(config) = serde_json::from_str(raw) {
            return Ok(config);
        }
        json5::from_str(raw).map_err(|error| ConfigError::Parse(error.to_string()))
    }

    /// 与旧 `AppConfig.Load()` 一致：读失败只记录并回退默认值。
    pub fn load_or_default(path: &Path) -> (Self, Option<String>) {
        match Self::load(path) {
            Ok(config) => (config, None),
            Err(error) => (Self::default(), Some(error.to_string())),
        }
    }

    /// 原子写回配置（保留旧宿主的 PascalCase 与两空格缩进）。
    pub fn save(&self, path: &Path) -> Result<(), ConfigError> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|source| ConfigError::Io {
                path: parent.to_path_buf(),
                source,
            })?;
        }
        let mut json =
            serde_json::to_string_pretty(self).map_err(|e| ConfigError::Parse(e.to_string()))?;
        json.push('\n');
        let temp = path.with_extension("json.tmp");
        fs::write(&temp, json).map_err(|source| ConfigError::Io {
            path: temp.clone(),
            source,
        })?;
        fs::rename(&temp, path).map_err(|source| ConfigError::Io {
            path: path.to_path_buf(),
            source,
        })
    }

    /// 配置里的相对目录始终相对于程序根目录解析。
    pub fn resolve_dir(&self, root: &Path, value: &str) -> PathBuf {
        let value = value.trim();
        let joined = Path::new(value);
        let path = if joined.is_absolute() {
            joined.to_path_buf()
        } else {
            root.join(joined)
        };
        normalize_lexically(&path)
    }

    pub fn app_dir(&self, root: &Path) -> PathBuf {
        self.resolve_dir(root, &self.app_dir)
    }

    pub fn node_path(&self, root: &Path) -> PathBuf {
        self.resolve_dir(root, &self.node_path)
    }

    pub fn skin_dir(&self, root: &Path) -> PathBuf {
        self.resolve_dir(root, &self.skin_dir)
    }

    /// 0 与非法值沿用旧默认端口，避免把 0 当成可连接端口。
    pub fn start_port(&self) -> u16 {
        if self.port == 0 { 8778 } else { self.port }
    }

    pub fn effective_usage_minutes(&self) -> i64 {
        i64::from(self.usage_min.clamp(1, 1440))
    }

    pub fn effective_sys_seconds(&self) -> Option<i64> {
        (self.sys_sec > 0).then(|| i64::from(self.sys_sec.clamp(1, 60)))
    }

    /// 页面地址：原型固定 dark，保留 `source` 透传与 UTF-8 百分号编码。
    pub fn dashboard_url(&self, port: u16) -> DashboardUrl {
        let source = self.source.trim();
        let mut query = String::from("theme=dark");
        if !source.is_empty() {
            query.push_str("&source=");
            query.push_str(&percent_encode(source));
        }
        DashboardUrl {
            origin: format!("http://127.0.0.1:{port}/"),
            url: format!("http://127.0.0.1:{port}/?{query}"),
        }
    }
}

fn normalize_lexically(path: &Path) -> PathBuf {
    use std::path::Component;

    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !normalized.pop() {
                    normalized.push(component.as_os_str());
                }
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

fn percent_encode(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(char::from(byte));
        } else {
            use std::fmt::Write;
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    encoded
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DashboardUrl {
    /// 允许导航的本地源（含结尾斜杠）。
    pub origin: String,
    pub url: String,
}

#[derive(Debug)]
pub enum ConfigError {
    Io { path: PathBuf, source: io::Error },
    Parse(String),
}

impl fmt::Display for ConfigError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io { path, source } => {
                write!(formatter, "读取配置 {} 失败：{source}", path.display())
            }
            Self::Parse(message) => write!(formatter, "解析配置失败：{message}"),
        }
    }
}

impl std::error::Error for ConfigError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io { source, .. } => Some(source),
            Self::Parse(_) => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn defaults_match_the_csharp_host() {
        let config = AppConfig::default();
        assert_eq!(config.port, 8778);
        assert_eq!(config.monitor, "primary");
        assert!(config.desktop_layer);
        assert!(config.interactive);
        assert!(!config.no_activate);
        assert_eq!(config.palette, "gold");
        assert_eq!(config.active_min, 45);
        assert_eq!(config.usage_min, 5);
        assert_eq!(config.sys_sec, 2);
        assert_eq!(config.weather_min, 10);
        assert_eq!(config.node_path, r"node\node.exe");
    }

    #[test]
    fn accepts_pascal_case_comments_trailing_commas_and_unknown_fields() {
        let raw = r#"{
            // 旧配置允许注释
            "Port": 9001,
            "Source": "codex",
            "DesktopLayer": false,
            "WeatherLat": 31.23,
            "WeatherLatTypoThatIsIgnored": 1,
        }"#;
        let config = AppConfig::from_json(raw).expect("compatible config");
        assert_eq!(config.port, 9001);
        assert_eq!(config.source, "codex");
        assert!(!config.desktop_layer);
        assert_eq!(config.weather_lat, Some(31.23));
        assert_eq!(config.title, "AgentOps");
        assert!(config.node_path.ends_with("node.exe"));
    }

    #[test]
    fn missing_file_is_default_and_malformed_file_is_an_error() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("desk-core-{unique}"));
        fs::create_dir_all(&dir).expect("temp dir");
        let missing = dir.join("missing.json");
        assert_eq!(
            AppConfig::load(&missing).expect("missing"),
            AppConfig::default()
        );
        let broken = dir.join("broken.json");
        fs::write(&broken, "{ nope").expect("write fixture");
        assert!(matches!(
            AppConfig::load(&broken),
            Err(ConfigError::Parse(_))
        ));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn dashboard_url_keeps_local_origin_and_encodes_source() {
        let config = AppConfig {
            source: "all sources/中文".into(),
            ..AppConfig::default()
        };
        let url = config.dashboard_url(19001);
        assert_eq!(url.origin, "http://127.0.0.1:19001/");
        assert_eq!(
            url.url,
            "http://127.0.0.1:19001/?theme=dark&source=all%20sources%2F%E4%B8%AD%E6%96%87"
        );
    }

    #[test]
    fn interval_clamps_are_explicit() {
        let low = AppConfig {
            usage_min: 0,
            sys_sec: 0,
            ..AppConfig::default()
        };
        assert_eq!(low.effective_usage_minutes(), 1);
        assert_eq!(low.effective_sys_seconds(), None);
        let high = AppConfig {
            usage_min: 99999,
            sys_sec: 999,
            port: 0,
            ..AppConfig::default()
        };
        assert_eq!(high.effective_usage_minutes(), 1440);
        assert_eq!(high.effective_sys_seconds(), Some(60));
        assert_eq!(high.start_port(), 8778);
    }

    #[test]
    fn paths_are_root_relative_and_absolute_paths_survive() {
        let config = AppConfig::default();
        let root = Path::new(r"D:\AgentOpsDesk");
        assert_eq!(config.app_dir(root), PathBuf::from(r"D:\AgentOpsDesk\app"));
        assert_eq!(
            config.node_path(root),
            PathBuf::from(r"D:\AgentOpsDesk\node\node.exe")
        );
        let absolute = AppConfig {
            app_dir: r"E:\fixture\app".into(),
            ..AppConfig::default()
        };
        assert_eq!(absolute.app_dir(root), PathBuf::from(r"E:\fixture\app"));
    }
}
