//! Release checking, verified staging and hand-off to the Rust file updater.
//!
//! The public release contract remains `AgentOpsDesk-win-x64.zip` plus its
//! `.sha256` sidecar. Verification happens before the helper can touch the
//! installation directory.
use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    time::Duration,
};

pub const REPOSITORY: &str = "zhangteng0208/AgentOpsDesk";
pub const ASSET: &str = "AgentOpsDesk-win-x64.zip";
const MAX_PACKAGE: u64 = 600 * 1024 * 1024;
const MAX_EXPANDED: u64 = 1500 * 1024 * 1024;
const MAX_ENTRIES: usize = 20_000;

/// Mirror prefixes tried after the canonical GitHub URL. GitHub serves release
/// assets from `objects.githubusercontent.com`, which is unreachable on some
/// networks while `github.com` and `api.github.com` still answer — the metadata
/// request succeeds and only the package download times out. Override with
/// `AGENTOPS_UPDATE_MIRROR` (comma separated prefixes, empty disables them).
const DEFAULT_MIRRORS: [&str; 2] = ["https://gh-proxy.com/", "https://ghproxy.net/"];

fn mirror_prefixes() -> Vec<String> {
    match std::env::var("AGENTOPS_UPDATE_MIRROR") {
        Ok(value) => value
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect(),
        Err(_) => DEFAULT_MIRRORS.iter().map(|s| s.to_string()).collect(),
    }
}

/// Route that last served a package, so a machine behind a blocked GitHub CDN
/// stops paying the direct-connection timeout on every update.
fn route_marker() -> PathBuf {
    update_root().join(".route")
}

fn remembered_route() -> Option<String> {
    fs::read_to_string(route_marker())
        .ok()
        .map(|s| s.trim().to_string())
}

fn remember_route(prefix: &str) {
    let _ = fs::create_dir_all(update_root());
    let _ = fs::write(route_marker(), prefix);
}

/// Prefixes in attempt order. An empty prefix means the canonical GitHub URL.
fn routes() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(remembered) = remembered_route() {
        out.push(remembered);
    }
    for prefix in std::iter::once(String::new()).chain(mirror_prefixes()) {
        if !out.contains(&prefix) {
            out.push(prefix);
        }
    }
    out
}

/// GET a release artifact, falling back to the mirrors on transport failures.
///
/// The first route gets a short deadline: when GitHub serves the release list
/// but its asset CDN is unreachable, that attempt only burns a connect timeout
/// instead of stalling the whole update for minutes.
fn fetch(agent: &ureq::Agent, url: &str, what: &str) -> Result<ureq::Response> {
    let quick = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(30))
        .build();
    let user_agent = format!("AgentOpsDesk/{}", current_version());
    let mut problems: Vec<String> = Vec::new();
    for (index, prefix) in routes().into_iter().enumerate() {
        let candidate = format!("{prefix}{url}");
        if https(&candidate).is_err() {
            continue;
        }
        let chosen = if index == 0 { &quick } else { agent };
        match chosen
            .get(&candidate)
            .set("User-Agent", &user_agent)
            .call()
        {
            Ok(response) => {
                remember_route(&prefix);
                return Ok(response);
            }
            Err(e) => problems.push(format!("{candidate} -> {e}")),
        }
    }
    bail!("{what}失败：{}", problems.join("; "))
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub available: bool,
    pub current_version: String,
    #[serde(default)]
    pub latest_version: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub release_url: Option<String>,
    #[serde(default)]
    pub publisher: Option<String>,
    #[serde(default)]
    pub asset_name: Option<String>,
    #[serde(default)]
    pub download_url: Option<String>,
    #[serde(default)]
    pub checksum_url: Option<String>,
    #[serde(default)]
    pub asset_size: u64,
    #[serde(default)]
    pub error: Option<String>,
}

pub fn current_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

pub fn parse_version(text: &str) -> Option<[u64; 3]> {
    let v = text.trim().trim_start_matches(['v', 'V']);
    let numeric = v.split(['-', '+']).next()?;
    let nums: Vec<u64> = numeric
        .split('.')
        .map(|p| p.parse().ok())
        .collect::<Option<_>>()?;
    if !(2..=4).contains(&nums.len()) {
        return None;
    }
    Some([nums[0], nums[1], *nums.get(2).unwrap_or(&0)])
}

pub fn check_latest() -> UpdateInfo {
    let repo = std::env::var("AGENTOPS_UPDATE_REPO")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| REPOSITORY.into());
    let current = current_version().to_string();
    let mut info = UpdateInfo {
        available: false,
        current_version: current.clone(),
        latest_version: None,
        notes: None,
        release_url: None,
        publisher: None,
        asset_name: None,
        download_url: None,
        checksum_url: None,
        asset_size: 0,
        error: None,
    };
    let url = format!("https://api.github.com/repos/{repo}/releases/latest");
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(10))
        .timeout(Duration::from_secs(25))
        .build();
    let mut response = None;
    let mut problems: Vec<String> = Vec::new();
    for prefix in routes() {
        let candidate = format!("{prefix}{url}");
        match agent
            .get(&candidate)
            .set("User-Agent", &format!("AgentOpsDesk/{current}"))
            .set("Accept", "application/vnd.github+json")
            .set("X-GitHub-Api-Version", "2022-11-28")
            .call()
        {
            Ok(r) => {
                remember_route(&prefix);
                response = Some(r);
                break;
            }
            Err(ureq::Error::Status(code, _)) => {
                info.error = Some(format!("更新服务返回 HTTP {code}"));
                return info;
            }
            Err(e) => problems.push(format!("{candidate} -> {e}")),
        }
    }
    let Some(response) = response else {
        info.error = Some(format!("连接更新服务失败：{}", problems.join("; ")));
        return info;
    };
    let value: serde_json::Value = match response
        .into_string()
        .map_err(|e| e.to_string())
        .and_then(|s| serde_json::from_str(&s).map_err(|e| e.to_string()))
    {
        Ok(v) => v,
        Err(e) => {
            info.error = Some(format!("更新清单格式异常：{e}"));
            return info;
        }
    };
    if value.get("draft").and_then(|v| v.as_bool()) == Some(true)
        || value.get("prerelease").and_then(|v| v.as_bool()) == Some(true)
    {
        info.error = Some("最新发布不是正式版".into());
        return info;
    }
    let Some(tag) = value.get("tag_name").and_then(|v| v.as_str()) else {
        info.error = Some("更新清单缺少版本标签".into());
        return info;
    };
    let Some(latest) = parse_version(tag) else {
        info.error = Some(format!("无法识别版本号：{tag}"));
        return info;
    };
    let Some(now) = parse_version(&current) else {
        info.error = Some(format!("当前版本号异常：{current}"));
        return info;
    };
    info.latest_version = Some(tag.trim_start_matches(['v', 'V']).to_string());
    info.notes = value
        .get("body")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    info.release_url = value
        .get("html_url")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    info.publisher = value
        .pointer("/author/login")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let assets = value.get("assets").and_then(|v| v.as_array());
    let asset = assets.and_then(|a| {
        a.iter()
            .find(|x| x.get("name").and_then(|v| v.as_str()) == Some(ASSET))
    });
    let checksum = assets.and_then(|a| {
        a.iter().find(|x| {
            x.get("name").and_then(|v| v.as_str()) == Some("AgentOpsDesk-win-x64.zip.sha256")
        })
    });
    if let Some(a) = asset {
        info.asset_name = a.get("name").and_then(|v| v.as_str()).map(str::to_string);
        info.download_url = a
            .get("browser_download_url")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        info.asset_size = a.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
    }
    if let Some(a) = checksum {
        info.checksum_url = a
            .get("browser_download_url")
            .and_then(|v| v.as_str())
            .map(str::to_string);
    }
    info.available = latest > now;
    if info.available && (info.download_url.is_none() || info.checksum_url.is_none()) {
        info.available = false;
        info.error = Some("最新发布缺少完整安装包或 SHA-256 校验文件".into());
    }
    info
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Prepared {
    pub release: UpdateInfo,
    pub payload_dir: PathBuf,
    pub package_dir: PathBuf,
    pub package_bytes: u64,
}

fn update_root() -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join("AgentOpsDesk")
        .join("updates")
}

fn https(url: &str) -> Result<()> {
    if url.starts_with("https://") {
        Ok(())
    } else {
        bail!("更新地址不是 HTTPS")
    }
}

/// Download the checksummed release and unpack it into an isolated cache
/// directory. `progress` receives bytes read and total bytes.
pub fn prepare(info: &UpdateInfo, progress: &mut dyn FnMut(u64, u64)) -> Result<Prepared> {
    if !info.available {
        bail!("没有可安装的新版本");
    }
    let url = info
        .download_url
        .as_deref()
        .ok_or_else(|| anyhow!("缺少安装包地址"))?;
    let checksum_url = info
        .checksum_url
        .as_deref()
        .ok_or_else(|| anyhow!("缺少校验文件地址"))?;
    https(url)?;
    https(checksum_url)?;
    if info.asset_size > MAX_PACKAGE {
        bail!("安装包超出大小上限");
    }
    let latest = info.latest_version.as_deref().unwrap_or("unknown");
    let package_dir = update_root().join(latest);
    if package_dir.exists() {
        fs::remove_dir_all(&package_dir)
            .with_context(|| format!("清理旧缓存 {}", package_dir.display()))?;
    }
    fs::create_dir_all(&package_dir)?;
    let archive_path = package_dir.join(ASSET);
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(15))
        .timeout_read(Duration::from_secs(90))
        .build();
    let response = fetch(&agent, url, "下载安装包")?;
    let total = info.asset_size;
    let mut reader = response.into_reader().take(MAX_PACKAGE + 1);
    let mut file = File::create(&archive_path)?;
    let mut hasher = Sha256::new();
    let mut bytes = 0u64;
    let mut buf = vec![0u8; 128 * 1024];
    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|e| anyhow!("读取安装包失败：{e}"))?;
        if n == 0 {
            break;
        }
        bytes += n as u64;
        if bytes > MAX_PACKAGE {
            bail!("安装包下载超过大小上限");
        }
        file.write_all(&buf[..n])?;
        hasher.update(&buf[..n]);
        progress(bytes, total);
    }
    file.sync_all()?;
    drop(file);
    if bytes == 0 {
        bail!("安装包为空");
    }
    let actual = format!("{:x}", hasher.finalize());
    let checksum = fetch(&agent, checksum_url, "下载校验文件")?
        .into_string()
        .map_err(|e| anyhow!("读取校验文件失败：{e}"))?;
    let expected = checksum
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if expected.len() != 64 || !expected.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!("SHA-256 校验文件格式异常");
    }
    if expected != actual {
        bail!("安装包 SHA-256 不匹配：期望 {expected}，实际 {actual}");
    }
    let payload_dir = package_dir.join("payload");
    fs::create_dir_all(&payload_dir)?;
    extract_verified(&archive_path, &payload_dir)?;
    for required in ["AgentOpsDesk.exe", "app/index.html", "skin/sys-panel.js"] {
        if !payload_dir.join(required).is_file() {
            bail!("更新载荷缺少 {required}");
        }
    }
    Ok(Prepared {
        release: info.clone(),
        payload_dir,
        package_dir,
        package_bytes: bytes,
    })
}

fn extract_verified(archive_path: &Path, payload_dir: &Path) -> Result<()> {
    let file = File::open(archive_path)?;
    let mut zip = zip::ZipArchive::new(file).context("安装包不是有效 ZIP")?;
    if zip.len() > MAX_ENTRIES {
        bail!("安装包文件数超过上限");
    }
    let mut expanded = 0u64;
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(|e| anyhow!("解压条目失败：{e}"))?;
        let enclosed = entry
            .enclosed_name()
            .map(|p| p.to_path_buf())
            .ok_or_else(|| anyhow!("安装包含越界路径"))?;
        if enclosed
            .components()
            .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
        {
            bail!("安装包含非法路径");
        }
        expanded = expanded
            .checked_add(entry.size())
            .ok_or_else(|| anyhow!("展开体积溢出"))?;
        if expanded > MAX_EXPANDED {
            bail!("安装包展开体积超过上限");
        }
        let out = payload_dir.join(&enclosed);
        if entry.is_dir() {
            fs::create_dir_all(&out)?;
            continue;
        }
        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut dest = File::create(&out).with_context(|| format!("创建载荷 {}", out.display()))?;
        std::io::copy(&mut entry, &mut dest)?;
    }
    Ok(())
}

/// Run a copied helper outside the installation directory so it can replace
/// both main executable and updater before restarting the new version.
pub fn launch(prepared: &Prepared, root: &Path, backup_root: &Path) -> Result<u32> {
    let root = fs::canonicalize(root)?;
    let source_helper = root.join("AgentOpsDesk.Updater.exe");
    if !source_helper.is_file() {
        bail!("缺少 Rust 更新器：{}", source_helper.display());
    }
    let helper = prepared.package_dir.join("AgentOpsDesk.Updater.exe");
    fs::copy(&source_helper, &helper)?;
    let log_dir = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join("AgentOpsDesk")
        .join("logs");
    fs::create_dir_all(&log_dir)?;
    let log = log_dir.join("update.log");
    let restart = root.join("AgentOpsDesk.exe");
    let version = prepared
        .release
        .latest_version
        .as_deref()
        .unwrap_or("unknown");
    let mut command = std::process::Command::new(&helper);
    command
        .current_dir(&prepared.package_dir)
        .arg("--pid")
        .arg(std::process::id().to_string())
        .arg("--source")
        .arg(&prepared.payload_dir)
        .arg("--target")
        .arg(&root)
        .arg("--restart")
        .arg(&restart)
        .arg("--log")
        .arg(&log)
        .arg("--version")
        .arg(format!("v{version}"))
        .arg("--cleanup")
        .arg(&prepared.package_dir)
        .arg("--backup")
        .arg(backup_root)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // The host owns a kill-on-close job. The updater must survive that
        // host exiting, so explicitly leave the job in its own process.
        command.creation_flags(0x0800_0000 | 0x0100_0000);
    }
    let child = command.spawn().context("启动 Rust 更新器失败")?;
    Ok(child.id())
}
