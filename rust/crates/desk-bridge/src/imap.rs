//! Read-only IMAP mail fetcher, ported from `app/lib/imap.mjs`.
//!
//! Required dependencies to be added by the integrator:
//! `tokio = { features = ["io-util", "net", "rt", "sync", "time"] }`,
//! `tokio-rustls = { version = "0.26", default-features = false, features = ["ring", "tls12"] }`,
//! `webpki-roots = "1"`, `base64 = "0.22"`, `encoding_rs = "0.8"`.
//! `anyhow`, `regex`, `serde`, `serde_json`, `chrono` are already workspace dependencies.

use std::{
    collections::HashMap,
    net::IpAddr,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};

use anyhow::{Context, Result, anyhow, bail};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use chrono::{DateTime, SecondsFormat, Utc};
use encoding_rs::{GB18030, GBK};
use regex::Regex;
use serde::{Deserialize, Deserializer, Serialize, de};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    net::{TcpStream, lookup_host},
    task::JoinSet,
    time::{sleep, timeout},
};
use tokio_rustls::{
    TlsConnector,
    client::TlsStream,
    rustls::{self, ClientConfig, RootCertStore, pki_types::ServerName},
};

const DEFAULT_HOST: &str = "imap.gmail.com";
const DEFAULT_PORT: u16 = 993;
const DEFAULT_MAILBOX: &str = "INBOX";
const DEFAULT_LIMIT: usize = 12;
const DEFAULT_TIMEOUT_MS: u64 = 20_000;
const MAX_LINE_BYTES: usize = 1024 * 1024;
const MAX_LITERAL_BYTES: usize = 32 * 1024 * 1024;
const MAX_PROXY_HEADER_BYTES: usize = 64 * 1024;

/// Proxy protocols accepted by the Node implementation. `https://` is HTTP
/// CONNECT, not TLS-to-the-proxy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ProxyKind {
    Http,
    Socks5,
}

impl ProxyKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Http => "http",
            Self::Socks5 => "socks5",
        }
    }

    fn parse(raw: &str) -> Result<Self> {
        match raw.to_ascii_lowercase().as_str() {
            "http" | "https" => Ok(Self::Http),
            "socks" | "socks5" => Ok(Self::Socks5),
            _ => bail!("不认识的代理协议：{raw}（只支持 socks5 和 http）"),
        }
    }
}

/// Parsed proxy endpoint. `user == None` means no SOCKS5 authentication and no
/// HTTP Proxy-Authorization header.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProxyConfig {
    pub kind: ProxyKind,
    pub host: String,
    pub port: u16,
    pub user: Option<String>,
    pub pass: String,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum RawProxy {
    Text(String),
    Object(RawProxyObject),
}

#[derive(Debug, Deserialize)]
struct RawProxyObject {
    host: String,
    #[serde(default)]
    port: Option<PortValue>,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    user: Option<String>,
    #[serde(default)]
    pass: Option<String>,
    #[serde(default, alias = "password")]
    password: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum PortValue {
    Number(u64),
    Text(String),
}

impl<'de> Deserialize<'de> for ProxyConfig {
    fn deserialize<D>(deserializer: D) -> std::result::Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = RawProxy::deserialize(deserializer)?;
        ProxyConfig::from_raw(raw).map_err(de::Error::custom)
    }
}

impl ProxyConfig {
    fn from_raw(raw: RawProxy) -> Result<Self> {
        match raw {
            RawProxy::Text(text) => {
                parse_proxy(&text)?.ok_or_else(|| anyhow!("代理地址解析失败：地址为空"))
            }
            RawProxy::Object(obj) => {
                let kind = ProxyKind::parse(obj.kind.as_deref().unwrap_or("http"))?;
                let port = match obj.port {
                    Some(PortValue::Number(n)) => {
                        u16::try_from(n).map_err(|_| anyhow!("代理地址解析失败：端口超出范围"))?
                    }
                    Some(PortValue::Text(s)) => s
                        .trim()
                        .parse::<u16>()
                        .map_err(|_| anyhow!("代理地址解析失败：{s}"))?,
                    None => bail!("代理地址要写成 host:port：{}", obj.host),
                };
                let user = obj.user.filter(|u| !u.is_empty());
                let pass = if user.is_some() {
                    obj.pass.or(obj.password).unwrap_or_default()
                } else {
                    String::new()
                };
                Ok(Self {
                    kind,
                    host: obj.host,
                    port,
                    user,
                    pass,
                })
            }
        }
    }

    fn route(&self) -> String {
        format!("{}://{}:{}", self.kind.as_str(), self.host, self.port)
    }
}

/// Parse the string form accepted by the bridge settings (`host:port`,
/// `http://...`, `socks5://user:pass@host:port`). Empty input yields `None`.
pub fn parse_proxy(raw: &str) -> Result<Option<ProxyConfig>> {
    let value = raw.trim();
    if value.is_empty() {
        return Ok(None);
    }
    let (kind, rest) = match value.split_once("://") {
        Some((scheme, rest)) => (ProxyKind::parse(scheme)?, rest),
        None => (ProxyKind::Http, value),
    };
    let (auth, hostport) = match rest.rfind('@') {
        Some(index) => (&rest[..index], &rest[index + 1..]),
        None => ("", rest),
    };
    let (host_raw, port_raw) = hostport
        .rsplit_once(':')
        .ok_or_else(|| anyhow!("代理地址要写成 host:port：{value}"))?;
    let port = port_raw
        .trim()
        .parse::<u16>()
        .map_err(|_| anyhow!("代理地址解析失败：{value}"))?;
    let host = host_raw.trim_start_matches('[').trim_end_matches(']');
    if host.is_empty() {
        bail!("代理地址解析失败：{value}");
    }
    let (user, pass) = if auth.is_empty() {
        (None, String::new())
    } else {
        let (user, pass) = auth.split_once(':').unwrap_or((auth, ""));
        (
            if user.is_empty() {
                None
            } else {
                Some(user.to_string())
            },
            if user.is_empty() {
                String::new()
            } else {
                pass.to_string()
            },
        )
    };
    Ok(Some(ProxyConfig {
        kind,
        host: host.to_string(),
        port,
        user,
        pass,
    }))
}

fn deserialize_proxy_opt<'de, D>(
    deserializer: D,
) -> std::result::Result<Option<ProxyConfig>, D::Error>
where
    D: Deserializer<'de>,
{
    let raw = Option::<serde_json::Value>::deserialize(deserializer)?;
    match raw {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(value) => {
            if let Some(text) = value.as_str() {
                return parse_proxy(text).map_err(de::Error::custom);
            }
            let raw = serde_json::from_value::<RawProxy>(value).map_err(de::Error::custom)?;
            ProxyConfig::from_raw(raw)
                .map(Some)
                .map_err(de::Error::custom)
        }
    }
}

fn default_host() -> String {
    DEFAULT_HOST.to_string()
}
fn default_port() -> u16 {
    DEFAULT_PORT
}
fn default_mailbox() -> String {
    DEFAULT_MAILBOX.to_string()
}
fn default_limit() -> usize {
    DEFAULT_LIMIT
}
fn default_timeout_ms() -> u64 {
    DEFAULT_TIMEOUT_MS
}
fn default_retries() -> u32 {
    1
}

/// JSON-friendly mail settings. Unknown fields are ignored, mirroring the
/// bridge's object destructuring. `proxy` accepts the original string or
/// `{ kind, host, port, user, pass }` object; blank strings mean no proxy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct MailConfig {
    pub host: String,
    pub port: u16,
    pub mailbox: String,
    pub user: String,
    pub pass: String,
    pub limit: usize,
    #[serde(rename = "timeoutMs", alias = "timeout_ms")]
    pub timeout_ms: u64,
    pub retries: u32,
    #[serde(default, deserialize_with = "deserialize_proxy_opt")]
    pub proxy: Option<ProxyConfig>,
}

impl Default for MailConfig {
    fn default() -> Self {
        Self {
            host: default_host(),
            port: default_port(),
            mailbox: default_mailbox(),
            user: String::new(),
            pass: String::new(),
            limit: default_limit(),
            timeout_ms: default_timeout_ms(),
            retries: default_retries(),
            proxy: None,
        }
    }
}

impl MailConfig {
    /// Apply the `||` defaults and clamps from `fetchUnread`.
    pub fn normalized(mut self) -> Self {
        if self.host.trim().is_empty() {
            self.host = default_host();
        }
        if self.port == 0 {
            self.port = DEFAULT_PORT;
        }
        if self.mailbox.is_empty() {
            self.mailbox = default_mailbox();
        }
        if self.limit == 0 {
            self.limit = DEFAULT_LIMIT;
        }
        self.limit = self.limit.clamp(1, 50);
        if self.timeout_ms == 0 {
            self.timeout_ms = DEFAULT_TIMEOUT_MS;
        }
        self.retries = self.retries.min(3);
        self
    }
}

/// Single message header projection used by the bridge API.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MailItem {
    pub uid: u64,
    pub from: String,
    /// Display name parsed from the `From` header. The Rust field stays `name`
    /// for callers of this port; JSON uses the original Node key `fromName`.
    #[serde(rename = "fromName")]
    pub name: String,
    pub subject: String,
    pub date: Option<String>,
}

/// Successful read-only mailbox result. Field names match the Node object.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MailFetchResult {
    /// Total `* SEARCH` hits before `limit` is applied.
    pub unread: usize,
    pub exists: usize,
    pub items: Vec<MailItem>,
    pub mailbox: String,
    pub host: String,
    /// `direct` or `{kind}://{proxy host}:{proxy port}`.
    pub route: String,
    /// Winning direct IPv4 address, or the target host when using a proxy.
    pub addr: String,
}

/// Fetch unread message headers without changing flags or selecting a mailbox
/// for read-write. Retries and multi-address happy-eyeballs mirror the bridge.
pub async fn fetch_unread(config: &MailConfig) -> Result<MailFetchResult> {
    let cfg = config.clone().normalized();
    let mut last_error = None;
    for attempt in 0..=cfg.retries {
        match run_once(&cfg).await {
            Ok(result) => return Ok(result),
            Err(error) => {
                let retry = attempt < cfg.retries && is_retryable(&error);
                last_error = Some(error);
                if !retry {
                    break;
                }
                sleep(Duration::from_millis(800 + u64::from(attempt) * 700)).await;
            }
        }
    }
    Err(last_error.unwrap_or_else(|| anyhow!("IMAP 邮件读取未执行")))
}

fn is_retryable(error: &anyhow::Error) -> bool {
    let text = format!("{error:#}").to_lowercase();
    [
        "超时",
        "timeout",
        "econn",
        "etimedout",
        "ehostunreach",
        "enetunreach",
        "所有地址",
        "socket hang up",
        "连接被服务端关闭",
        "tls",
    ]
    .iter()
    .any(|needle| text.contains(needle))
}

// ---------------------------------------------------------------------------
// TLS, direct multi-address connection, and proxy CONNECT
// ---------------------------------------------------------------------------

static STICKY_ADDR: LazyLock<Mutex<Option<String>>> = LazyLock::new(|| Mutex::new(None));

struct OpenedTls {
    stream: TlsStream<TcpStream>,
    route: String,
    addr: String,
}

// rustls 0.23 marks the ring-only provider deprecated in favour of a provider
// also containing post-quantum key exchange. The bridge already uses ring;
// pinning it explicitly avoids introducing the uncached aws-lc-rs build.
#[allow(deprecated)]
fn tls_connector() -> Result<TlsConnector> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let versions = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| anyhow!("TLS 配置失败：{e}"))?;
    let roots = RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    let config = versions.with_root_certificates(roots).with_no_client_auth();
    Ok(TlsConnector::from(Arc::new(config)))
}

fn server_name(host: &str) -> Result<ServerName<'static>> {
    let name = host.trim_start_matches('[').trim_end_matches(']');
    ServerName::try_from(name.to_string()).map_err(|_| anyhow!("无效的 TLS 服务器名称：{host}"))
}

async fn open_tls(cfg: &MailConfig) -> Result<OpenedTls> {
    let connector = tls_connector()?;
    let host = cfg.host.trim();
    if let Some(proxy) = &cfg.proxy {
        let tcp = connect_via_proxy(proxy, host, cfg.port).await?;
        let tls = tls_handshake(connector, tcp, host, cfg.timeout_ms).await?;
        return Ok(OpenedTls {
            stream: tls,
            route: proxy.route(),
            addr: cfg.host.clone(),
        });
    }

    let addresses = resolve_ipv4(host, cfg.port).await?;
    let (tls, addr) =
        connect_direct_race(addresses, cfg.port, host, &connector, cfg.timeout_ms).await?;
    Ok(OpenedTls {
        stream: tls,
        route: "direct".to_string(),
        addr,
    })
}

async fn tls_handshake(
    connector: TlsConnector,
    tcp: TcpStream,
    host: &str,
    timeout_ms: u64,
) -> Result<TlsStream<TcpStream>> {
    let name = server_name(host)?;
    match timeout(
        Duration::from_millis(timeout_ms.max(1)),
        connector.connect(name, tcp),
    )
    .await
    {
        Ok(Ok(stream)) => Ok(stream),
        Ok(Err(error)) => Err(anyhow!("TLS 握手失败：{error}")),
        Err(_) => Err(anyhow!("TLS 握手超时")),
    }
}

async fn resolve_ipv4(host: &str, port: u16) -> Result<Vec<String>> {
    let literal = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = literal.parse::<IpAddr>()
        && let IpAddr::V4(v4) = ip
    {
        return Ok(vec![v4.to_string()]);
    }
    let resolved = lookup_host((host, port))
        .await
        .with_context(|| format!("解析不出 {host} 的 IPv4 地址"))?;
    let mut addresses = Vec::new();
    for socket in resolved {
        if let IpAddr::V4(v4) = socket.ip() {
            let text = v4.to_string();
            if !addresses.contains(&text) {
                addresses.push(text);
            }
        }
    }
    if addresses.is_empty() {
        bail!("解析不出 {host} 的 IPv4 地址");
    }
    // Prefer the last address that completed TCP+TLS, without holding a lock
    // across an await.
    let sticky = STICKY_ADDR
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    if let Some(last) = sticky
        && let Some(index) = addresses.iter().position(|address| address == &last)
    {
        let address = addresses.remove(index);
        addresses.insert(0, address);
    }
    Ok(addresses)
}

async fn connect_direct_race(
    addresses: Vec<String>,
    port: u16,
    host: &str,
    connector: &TlsConnector,
    timeout_ms: u64,
) -> Result<(TlsStream<TcpStream>, String)> {
    let name = server_name(host)?;
    let per_try = Duration::from_millis(timeout_ms.clamp(1, 9000));
    let count = addresses.len();
    let mut tasks = JoinSet::new();
    for address in addresses {
        let connector = connector.clone();
        let name = name.clone();
        tasks.spawn(async move {
            let timed_address = address.clone();
            let connect = async move {
                let tcp = TcpStream::connect((address.as_str(), port))
                    .await
                    .map_err(|e| format!("{address} {e}"))?;
                let _ = tcp.set_nodelay(true);
                let stream = connector
                    .connect(name, tcp)
                    .await
                    .map_err(|e| format!("{address} TLS {e}"))?;
                Ok::<(TlsStream<TcpStream>, String), String>((stream, address))
            };
            match timeout(per_try, connect).await {
                Ok(result) => result,
                Err(_) => Err(format!("{timed_address} 握手超时")),
            }
        });
    }

    let mut failures = Vec::new();
    while let Some(joined) = tasks.join_next().await {
        match joined {
            Ok(Ok((stream, address))) => {
                tasks.abort_all();
                *STICKY_ADDR
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(address.clone());
                return Ok((stream, address));
            }
            Ok(Err(error)) => failures.push(error),
            Err(error) => failures.push(format!("TLS 握手任务失败：{error}")),
        }
    }
    *STICKY_ADDR
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
    bail!("所有地址都连不上（{count} 个）：{}", failures.join(" / "))
}

async fn connect_via_proxy(proxy: &ProxyConfig, host: &str, port: u16) -> Result<TcpStream> {
    let tcp = timeout(
        Duration::from_secs(12),
        TcpStream::connect((proxy.host.as_str(), proxy.port)),
    )
    .await
    .map_err(|_| anyhow!("代理握手超时"))?
    .map_err(|e| anyhow!("连代理失败：{e}"))?;
    let _ = tcp.set_nodelay(true);
    match timeout(Duration::from_secs(12), async {
        match proxy.kind {
            ProxyKind::Socks5 => socks5_connect(tcp, proxy, host, port).await,
            ProxyKind::Http => http_connect(tcp, proxy, host, port).await,
        }
    })
    .await
    {
        Ok(result) => result,
        Err(_) => Err(anyhow!("代理握手超时")),
    }
}

fn proxy_auth_user(proxy: &ProxyConfig) -> Option<&str> {
    proxy.user.as_deref().filter(|user| !user.is_empty())
}

async fn socks5_connect(
    mut tcp: TcpStream,
    proxy: &ProxyConfig,
    target_host: &str,
    target_port: u16,
) -> Result<TcpStream> {
    const CONTEXT: &str = "SOCKS5 代理握手失败";
    let greeting: Vec<u8> = if proxy_auth_user(proxy).is_some() {
        vec![5, 2, 0, 2]
    } else {
        vec![5, 1, 0]
    };
    tcp.write_all(&greeting).await.context(CONTEXT)?;
    let mut method = [0u8; 2];
    tcp.read_exact(&mut method).await.context(CONTEXT)?;
    if method[0] != 5 {
        bail!("代理回复的 SOCKS 版本不是 5");
    }
    match method[1] {
        0 => {}
        2 => {
            let user =
                proxy_auth_user(proxy).ok_or_else(|| anyhow!("代理要求认证，但没有配置用户名"))?;
            let user = user.as_bytes();
            let pass = proxy.pass.as_bytes();
            if user.len() > 255 || pass.len() > 255 {
                bail!("SOCKS5 代理用户名或密码过长");
            }
            let mut auth = Vec::with_capacity(3 + user.len() + pass.len());
            auth.push(1);
            auth.push(user.len() as u8);
            auth.extend_from_slice(user);
            auth.push(pass.len() as u8);
            auth.extend_from_slice(pass);
            tcp.write_all(&auth).await.context(CONTEXT)?;
            let mut reply = [0u8; 2];
            tcp.read_exact(&mut reply).await.context(CONTEXT)?;
            if reply[1] != 0 {
                bail!("代理认证失败");
            }
        }
        other => bail!("代理不接受可用的认证方式（{other}）"),
    }

    let host_bytes = target_host.as_bytes();
    if host_bytes.len() > 255 {
        bail!("目标主机名过长，SOCKS5 域名地址最多 255 字节");
    }
    let mut request = Vec::with_capacity(7 + host_bytes.len());
    request.extend_from_slice(&[5, 1, 0, 3, host_bytes.len() as u8]);
    request.extend_from_slice(host_bytes);
    request.extend_from_slice(&target_port.to_be_bytes());
    tcp.write_all(&request).await.context(CONTEXT)?;

    let mut head = [0u8; 4];
    tcp.read_exact(&mut head).await.context(CONTEXT)?;
    if head[0] != 5 {
        bail!("代理回复的 SOCKS 版本不是 5");
    }
    if head[1] != 0 {
        bail!("代理拒绝连接（SOCKS 代码 {}）", head[1]);
    }
    let skip = match head[3] {
        1 => 4 + 2,
        3 => {
            let mut length = [0u8; 1];
            tcp.read_exact(&mut length).await.context(CONTEXT)?;
            usize::from(length[0]) + 2
        }
        4 => 16 + 2,
        other => bail!("代理回复里有不认识的地址类型（{other}）"),
    };
    let mut remainder = vec![0u8; skip];
    tcp.read_exact(&mut remainder).await.context(CONTEXT)?;
    Ok(tcp)
}

fn http_connect_status_ok(line: &str) -> bool {
    let bytes = line.as_bytes();
    let prefix = if bytes.starts_with(b"HTTP/1.0 ") || bytes.starts_with(b"HTTP/1.1 ") {
        9
    } else {
        return false;
    };
    bytes.len() >= prefix + 3
        && bytes[prefix] == b'2'
        && bytes[prefix + 1].is_ascii_digit()
        && bytes[prefix + 2].is_ascii_digit()
}

async fn http_connect(
    mut tcp: TcpStream,
    proxy: &ProxyConfig,
    target_host: &str,
    target_port: u16,
) -> Result<TcpStream> {
    const CONTEXT: &str = "HTTP 代理握手失败";
    let authority = format!("{target_host}:{target_port}");
    let mut request = format!("CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n");
    if let Some(user) = proxy_auth_user(proxy) {
        let token = STANDARD.encode(format!("{user}:{}", proxy.pass));
        request.push_str(&format!("Proxy-Authorization: Basic {token}\r\n"));
    }
    request.push_str("\r\n");
    tcp.write_all(request.as_bytes()).await.context(CONTEXT)?;

    let mut head = Vec::new();
    let mut one = [0u8; 1];
    loop {
        let read = tcp.read(&mut one).await.context(CONTEXT)?;
        if read == 0 {
            bail!("连代理失败：代理提前关闭连接");
        }
        head.push(one[0]);
        if head.len() > MAX_PROXY_HEADER_BYTES {
            bail!("代理 CONNECT 响应头过长");
        }
        if head.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    let header = String::from_utf8_lossy(&head[..head.len() - 4]);
    let status_line = header.lines().next().unwrap_or("").trim_end_matches('\r');
    if !http_connect_status_ok(status_line) {
        bail!("代理 CONNECT 失败：{status_line}");
    }
    Ok(tcp)
}

// ---------------------------------------------------------------------------
// Header / MIME decoding
// ---------------------------------------------------------------------------

static ENCODED_BETWEEN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\?=\s+=\?").expect("常量正则必然有效"));
static ENCODED_WORD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"=\?([^?]+)\?([BbQq])\?([^?]*)\?=").expect("常量正则必然有效"));
static WHITESPACE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s+").expect("常量正则必然有效"));
static FROM_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(.*?)\s*<([^>]+)>\s*$").expect("常量正则必然有效"));
static UNFOLD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\r?\n[ \t]+").expect("常量正则必然有效"));
static UID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"UID ([0-9]+)").expect("常量正则必然有效"));

fn decode_base64_forgiving(input: &str) -> Vec<u8> {
    let mut output = Vec::new();
    let mut group = [0u8; 4];
    let mut length = 0usize;
    for byte in input.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            _ => continue,
        };
        group[length] = value;
        length += 1;
        if length == 4 {
            output.push((group[0] << 2) | (group[1] >> 4));
            output.push((group[1] << 4) | (group[2] >> 2));
            output.push((group[2] << 6) | group[3]);
            length = 0;
        }
    }
    if length == 2 {
        output.push((group[0] << 2) | (group[1] >> 4));
    } else if length == 3 {
        output.push((group[0] << 2) | (group[1] >> 4));
        output.push((group[1] << 4) | (group[2] >> 2));
    }
    output
}

fn decode_q_forgiving(input: &str) -> Vec<u8> {
    fn hex(byte: u8) -> Option<u8> {
        match byte {
            b'0'..=b'9' => Some(byte - b'0'),
            b'A'..=b'F' => Some(byte - b'A' + 10),
            b'a'..=b'f' => Some(byte - b'a' + 10),
            _ => None,
        }
    }
    let chars: Vec<char> = input.chars().collect();
    let mut output = Vec::new();
    let mut index = 0;
    while index < chars.len() {
        let current = chars[index];
        if current == '_' {
            output.push(b' ');
            index += 1;
        } else if current == '=' && index + 2 < chars.len() {
            let high = if chars[index + 1].is_ascii() {
                hex(chars[index + 1] as u8)
            } else {
                None
            };
            let low = if chars[index + 2].is_ascii() {
                hex(chars[index + 2] as u8)
            } else {
                None
            };
            if let (Some(high), Some(low)) = (high, low) {
                output.push((high << 4) | low);
                index += 3;
            } else {
                output.push((current as u32 & 0xff) as u8);
                index += 1;
            }
        } else {
            output.push((current as u32 & 0xff) as u8);
            index += 1;
        }
    }
    output
}

fn decode_charset(bytes: &[u8], charset: &str) -> String {
    let charset = charset.to_ascii_lowercase();
    match charset.as_str() {
        "utf-8" | "utf8" => String::from_utf8_lossy(bytes).into_owned(),
        "gb2312" | "gbk" | "gb18030" => {
            let (first, _, _) = GBK.decode(bytes);
            if first.contains('\u{fffd}') {
                let (fallback, _, _) = GB18030.decode(bytes);
                fallback.into_owned()
            } else {
                first.into_owned()
            }
        }
        "iso-8859-1" | "latin1" | "us-ascii" | "ascii" => {
            bytes.iter().map(|&byte| char::from(byte)).collect()
        }
        _ => String::from_utf8_lossy(bytes).into_owned(),
    }
}

/// Decode RFC 2047 encoded words, including adjacency whitespace and GBK / GB2312.
pub fn decode_mime_words(input: &str) -> String {
    let joined = ENCODED_BETWEEN_RE.replace_all(input, "?==?");
    ENCODED_WORD_RE
        .replace_all(&joined, |captures: &regex::Captures<'_>| {
            let charset = &captures[1];
            let encoding = &captures[2];
            let payload = &captures[3];
            let bytes = if encoding.eq_ignore_ascii_case("B") {
                decode_base64_forgiving(payload)
            } else {
                decode_q_forgiving(payload)
            };
            decode_charset(&bytes, charset)
        })
        .into_owned()
}

fn decode_header_bytes(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(text) => text.to_string(),
        Err(_) => GB18030.decode(bytes).0.into_owned(),
    }
}

fn parse_headers(text: &str) -> HashMap<String, String> {
    let unfolded = UNFOLD_RE.replace_all(text, " ");
    let mut headers = HashMap::new();
    for line in unfolded.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if let Some((key, value)) = line.split_once(':') {
            headers
                .entry(key.trim().to_ascii_lowercase())
                .or_insert_with(|| value.trim().to_string());
        }
    }
    headers
}

fn parse_from(raw: &str) -> (String, String) {
    let collapsed = WHITESPACE_RE.replace_all(raw, " ");
    let decoded = decode_mime_words(collapsed.trim());
    if let Some(captures) = FROM_RE.captures(&decoded) {
        let mut name = captures[1].trim();
        if let Some(rest) = name.strip_prefix('"') {
            name = rest;
        }
        if let Some(rest) = name.strip_suffix('"') {
            name = rest;
        }
        (name.trim().to_string(), captures[2].trim().to_string())
    } else {
        (String::new(), decoded.trim().to_string())
    }
}

fn parse_date(raw: &str) -> Option<String> {
    let text = raw.trim();
    if text.is_empty() {
        return None;
    }
    let parsed: DateTime<Utc> = DateTime::parse_from_rfc2822(text)
        .or_else(|_| DateTime::parse_from_rfc3339(text))
        .ok()?
        .with_timezone(&Utc);
    Some(parsed.to_rfc3339_opts(SecondsFormat::Millis, true))
}

// ---------------------------------------------------------------------------
// IMAP wire parsing (literal-safe, generic over AsyncRead + AsyncWrite)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
struct WireEvent {
    /// Latin-1 decoding of the protocol lines, with each literal replaced by `{}`.
    text: String,
    /// Raw unmodified literal payloads in wire order.
    literals: Vec<Vec<u8>>,
}

fn bytes_to_latin1(bytes: &[u8]) -> String {
    bytes.iter().map(|&byte| char::from(byte)).collect()
}

fn trailing_literal_length(line: &[u8]) -> Option<usize> {
    if line.last().copied() != Some(b'}') {
        return None;
    }
    let open = line.iter().rposition(|&byte| byte == b'{')?;
    let digits = &line[open + 1..line.len() - 1];
    if digits.is_empty() || !digits.iter().all(u8::is_ascii_digit) {
        return None;
    }
    std::str::from_utf8(digits).ok()?.parse::<usize>().ok()
}

struct Session<S> {
    stream: BufReader<S>,
    timeout: Duration,
}

impl<S> Session<S>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    fn new(stream: S, timeout: Duration) -> Self {
        Self {
            stream: BufReader::new(stream),
            timeout,
        }
    }

    async fn send_line(&mut self, line: &str) -> Result<()> {
        if line.contains('\r') || line.contains('\n') {
            bail!("IMAP 命令包含非法换行");
        }
        let mut bytes = Vec::with_capacity(line.len() + 2);
        bytes.extend_from_slice(line.as_bytes());
        bytes.extend_from_slice(b"\r\n");
        self.stream
            .get_mut()
            .write_all(&bytes)
            .await
            .context("发送 IMAP 命令失败")?;
        self.stream
            .get_mut()
            .flush()
            .await
            .context("发送 IMAP 命令失败")
    }

    async fn read_wire_event(&mut self) -> Result<WireEvent> {
        let mut text = String::new();
        let mut literals = Vec::new();
        loop {
            let mut line = Vec::new();
            let count = self
                .stream
                .read_until(b'\n', &mut line)
                .await
                .context("读取 IMAP 响应失败")?;
            if count == 0 {
                bail!("连接被服务端关闭");
            }
            if line.len() > MAX_LINE_BYTES {
                bail!("IMAP 响应行过长");
            }
            let content = if line.ends_with(b"\r\n") {
                &line[..line.len() - 2]
            } else if line.ends_with(b"\n") {
                // Some test relays normalize line endings; real servers use CRLF.
                &line[..line.len() - 1]
            } else {
                bail!("IMAP 响应行未以 CRLF 结束");
            };
            if let Some(length) = trailing_literal_length(content) {
                if length > MAX_LITERAL_BYTES {
                    bail!("IMAP 响应字面量过大：{length} 字节");
                }
                let open = content
                    .iter()
                    .rposition(|&byte| byte == b'{')
                    .expect("已确认存在左花括号");
                text.push_str(&bytes_to_latin1(&content[..open]));
                text.push_str("{}");
                let mut literal = vec![0u8; length];
                self.stream
                    .read_exact(&mut literal)
                    .await
                    .context("读取 IMAP 字面量失败")?;
                literals.push(literal);
            } else {
                text.push_str(&bytes_to_latin1(content));
                break;
            }
        }
        Ok(WireEvent { text, literals })
    }

    async fn read_event(&mut self, limit: Duration) -> Result<WireEvent> {
        match timeout(limit, self.read_wire_event()).await {
            Ok(result) => result,
            Err(_) => Err(anyhow!("IMAP 响应超时")),
        }
    }

    async fn command(&mut self, tag: &str, line: &str) -> Result<Vec<WireEvent>> {
        self.send_line(line).await?;
        let mut events = Vec::new();
        loop {
            let event = self.read_event(self.timeout).await?;
            let tagged = event.text.len() > tag.len()
                && event.text.starts_with(tag)
                && event.text.as_bytes().get(tag.len()) == Some(&b' ');
            events.push(event);
            if tagged {
                return Ok(events);
            }
        }
    }
}

fn ascii_prefix_ci(text: &str, prefix: &str) -> bool {
    text.len() >= prefix.len()
        && text.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
}

fn tagged_ok(text: &str, tag: &str) -> bool {
    let Some(rest) = text
        .strip_prefix(tag)
        .and_then(|rest| rest.strip_prefix(' '))
    else {
        return false;
    };
    ascii_prefix_ci(rest, "OK")
}

fn strip_tag_prefix(text: &str) -> &str {
    if let Some((tag, rest)) = text.split_once(' ') {
        let bytes = tag.as_bytes();
        if bytes.len() >= 2 && bytes[0] == b'A' && bytes[1..].iter().all(u8::is_ascii_digit) {
            return rest;
        }
    }
    text
}

fn login_error(last_response: &str) -> String {
    let lower = last_response.to_lowercase();
    if lower.contains("imap access is disabled") {
        "Gmail 设置里没有开启 IMAP（需要在 Gmail 网页版「设置 → 转发和 POP/IMAP」里启用）"
            .to_string()
    } else if lower.contains("invalid credentials")
        || lower.contains("authenticationfailed")
        || lower.contains("application-specific password required")
    {
        "账号或应用专用密码不对（Gmail 需要用「应用专用密码」，不能用登录密码）".to_string()
    } else {
        format!("IMAP 登录失败：{}", strip_tag_prefix(last_response))
    }
}

fn quote_imap(value: &str) -> String {
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('"');
    for ch in value.chars() {
        if ch == '\\' || ch == '"' {
            quoted.push('\\');
        }
        quoted.push(ch);
    }
    quoted.push('"');
    quoted
}

fn password_candidates(password: &str) -> Vec<String> {
    let stripped: String = password.chars().filter(|ch| !ch.is_whitespace()).collect();
    let mut candidates = vec![password.to_string()];
    if stripped != password {
        candidates.push(stripped);
    }
    candidates
}

fn parse_exists(events: &[WireEvent]) -> usize {
    for event in events {
        if let Some(rest) = event.text.strip_prefix("* ") {
            let mut parts = rest.split_whitespace();
            if let (Some(count), Some(keyword)) = (parts.next(), parts.next())
                && keyword.eq_ignore_ascii_case("EXISTS")
                && let Ok(value) = count.parse::<usize>()
            {
                return value;
            }
        }
    }
    0
}

fn parse_search_uids(events: &[WireEvent]) -> Result<Vec<u64>> {
    let Some(event) = events
        .iter()
        .find(|event| ascii_prefix_ci(&event.text, "* SEARCH"))
    else {
        return Ok(Vec::new());
    };
    let mut uids = Vec::new();
    for token in event.text["* SEARCH".len()..].split_whitespace() {
        match token.parse::<u64>() {
            Ok(uid) => uids.push(uid),
            Err(_) => bail!("IMAP SEARCH 响应包含非法 UID：{token}"),
        }
    }
    Ok(uids)
}

fn parse_fetch_item(text: &str, literal: &[u8]) -> MailItem {
    let uid = UID_RE
        .captures(text)
        .and_then(|captures| captures[1].parse::<u64>().ok())
        .unwrap_or(0);
    let raw_headers = decode_header_bytes(literal);
    let headers = parse_headers(&raw_headers);
    let (name, from) = parse_from(headers.get("from").map(String::as_str).unwrap_or(""));
    let raw_subject = headers
        .get("subject")
        .map(String::as_str)
        .unwrap_or("(无主题)");
    let decoded = decode_mime_words(raw_subject);
    let subject = if decoded.is_empty() {
        "(无主题)".to_string()
    } else {
        decoded
    };
    let date = headers.get("date").and_then(|raw| parse_date(raw));
    MailItem {
        uid,
        from,
        name,
        subject,
        date,
    }
}

fn parse_fetch_events(events: &[WireEvent], limit: usize) -> Vec<MailItem> {
    let mut items: Vec<MailItem> = events
        .iter()
        .filter_map(|event| {
            event
                .literals
                .first()
                .map(|literal| parse_fetch_item(&event.text, literal))
        })
        .collect();
    items.sort_by(|left, right| {
        let left_date = left.date.as_deref().unwrap_or("");
        let right_date = right.date.as_deref().unwrap_or("");
        right_date
            .cmp(left_date)
            .then_with(|| right.uid.cmp(&left.uid))
    });
    items.truncate(limit);
    items
}

#[derive(Debug)]
struct SessionOutcome {
    unread: usize,
    exists: usize,
    items: Vec<MailItem>,
}

async fn run_session<S>(stream: S, cfg: &MailConfig) -> Result<SessionOutcome>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let mut session = Session::new(stream, Duration::from_millis(cfg.timeout_ms.max(1)));
    let _greeting = timeout(Duration::from_secs(10), session.read_wire_event())
        .await
        .map_err(|_| anyhow!("等待 IMAP 欢迎语超时"))??;

    let mut logged_in = false;
    let mut last_response = String::new();
    for (index, password) in password_candidates(&cfg.pass).iter().enumerate() {
        let tag = format!("A{}", index + 1);
        let command = format!(
            "{tag} LOGIN {} {}",
            quote_imap(&cfg.user),
            quote_imap(password)
        );
        let events = session.command(&tag, &command).await?;
        let last = events.last().map(|event| event.text.as_str()).unwrap_or("");
        if tagged_ok(last, &tag) {
            logged_in = true;
            break;
        }
        last_response = last.to_string();
    }
    if !logged_in {
        bail!("{}", login_error(&last_response));
    }

    let examine = format!("B1 EXAMINE {}", quote_imap(&cfg.mailbox));
    let events = session.command("B1", &examine).await?;
    let last = events.last().map(|event| event.text.as_str()).unwrap_or("");
    if !tagged_ok(last, "B1") {
        let reason = last.strip_prefix("B1 ").unwrap_or(last);
        bail!("打不开邮箱 {}：{}", cfg.mailbox, reason);
    }
    let exists = parse_exists(&events);

    let events = session.command("B2", "B2 UID SEARCH UNSEEN").await?;
    let uids = parse_search_uids(&events)?;
    let unread = uids.len();
    if uids.is_empty() {
        let _ = session.command("B3", "B3 LOGOUT").await;
        return Ok(SessionOutcome {
            unread,
            exists,
            items: Vec::new(),
        });
    }

    let start = uids.len().saturating_sub(cfg.limit);
    let requested = uids[start..]
        .iter()
        .map(u64::to_string)
        .collect::<Vec<_>>()
        .join(",");
    let fetch =
        format!("B4 UID FETCH {requested} (UID BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)])");
    let events = session.command("B4", &fetch).await?;
    let items = parse_fetch_events(&events, cfg.limit);
    let _ = session.command("B5", "B5 LOGOUT").await;
    Ok(SessionOutcome {
        unread,
        exists,
        items,
    })
}

async fn run_once(cfg: &MailConfig) -> Result<MailFetchResult> {
    let opened = open_tls(cfg).await?;
    let OpenedTls {
        stream,
        route,
        addr,
    } = opened;
    let outcome = run_session(stream, cfg).await?;
    Ok(MailFetchResult {
        unread: outcome.unread,
        exists: outcome.exists,
        items: outcome.items,
        mailbox: cfg.mailbox.clone(),
        host: cfg.host.clone(),
        route,
        addr,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, duplex};
    use tokio::net::TcpListener;
    use tokio::time::sleep;

    #[test]
    fn proxy_strings_and_blank_values() {
        assert!(parse_proxy("   ").unwrap().is_none());
        let socks = parse_proxy(" SOCKS5://user:p:ss@127.0.0.1:7890 ")
            .unwrap()
            .unwrap();
        assert_eq!(socks.kind, ProxyKind::Socks5);
        assert_eq!(socks.host, "127.0.0.1");
        assert_eq!(socks.port, 7890);
        assert_eq!(socks.user.as_deref(), Some("user"));
        assert_eq!(socks.pass, "p:ss");
        assert_eq!(socks.route(), "socks5://127.0.0.1:7890");

        let http = parse_proxy("[::1]:3128").unwrap().unwrap();
        assert_eq!(http.kind, ProxyKind::Http);
        assert_eq!(http.host, "::1");
        assert_eq!(http.port, 3128);
        assert!(http.user.is_none());

        let bracketed = parse_proxy("https://[2001:db8::1]:8080").unwrap().unwrap();
        assert_eq!(bracketed.kind, ProxyKind::Http);
        assert_eq!(bracketed.host, "2001:db8::1");

        let user_only = parse_proxy("http://alice@proxy.test:80").unwrap().unwrap();
        assert_eq!(user_only.user.as_deref(), Some("alice"));
        assert_eq!(user_only.pass, "");

        assert!(
            parse_proxy("ftp://host:21")
                .unwrap_err()
                .to_string()
                .contains("不认识的代理协议")
        );
        assert!(parse_proxy("host-only").is_err());
        assert!(parse_proxy("host:99999").is_err());
    }

    #[test]
    fn config_defaults_camel_case_proxy_and_clamps() {
        let empty = MailConfig::default().normalized();
        assert_eq!(empty.host, DEFAULT_HOST);
        assert_eq!(empty.port, 993);
        assert_eq!(empty.mailbox, "INBOX");
        assert_eq!(empty.limit, 12);
        assert_eq!(empty.retries, 1);
        assert_eq!(empty.timeout_ms, 20_000);

        let config: MailConfig = serde_json::from_value(json!({
            "user": "alice@example.com",
            "pass": "app-password",
            "host": "",
            "port": 0,
            "limit": 100,
            "timeoutMs": 0,
            "retries": 9,
            "proxy": "socks5://alice:secret@127.0.0.1:1080",
            "unknownField": true
        }))
        .unwrap();
        assert_eq!(config.timeout_ms, 0);
        assert_eq!(config.proxy.as_ref().unwrap().kind, ProxyKind::Socks5);
        let normalized = config.normalized();
        assert_eq!(normalized.host, DEFAULT_HOST);
        assert_eq!(normalized.port, 993);
        assert_eq!(normalized.limit, 50);
        assert_eq!(normalized.timeout_ms, 20_000);
        assert_eq!(normalized.retries, 3);
        assert_eq!(normalized.user, "alice@example.com");
        assert_eq!(normalized.pass, "app-password");

        let blank_proxy: MailConfig = serde_json::from_value(json!({"proxy": ""})).unwrap();
        assert!(blank_proxy.proxy.is_none());
        let object_proxy: MailConfig = serde_json::from_value(json!({
            "limit": 2, "retries": 0,
            "proxy": {"host": "proxy.test", "port": "8080", "kind": "socks5", "user": "u", "pass": "p"}
        }))
        .unwrap();
        assert_eq!(object_proxy.limit, 2);
        assert_eq!(object_proxy.retries, 0);
        assert_eq!(object_proxy.proxy.as_ref().unwrap().host, "proxy.test");
        assert_eq!(object_proxy.proxy.as_ref().unwrap().kind, ProxyKind::Socks5);
        assert_eq!(object_proxy.clone().normalized().retries, 0);

        let oversized: MailConfig =
            serde_json::from_value(json!({"limit": 999, "retries": 3})).unwrap();
        assert_eq!(oversized.normalized().limit, 50);

        // Wire names stay compatible with the Node bridge in both directions.
        let serialized = serde_json::to_value(MailConfig::default()).unwrap();
        assert_eq!(serialized["timeoutMs"], 20_000);
        assert!(serialized.get("timeout_ms").is_none());
        let snake_case: MailConfig = serde_json::from_value(json!({"timeout_ms": 1234})).unwrap();
        assert_eq!(snake_case.timeout_ms, 1234);
        let item = MailItem {
            uid: 7,
            from: "zhangsan@example.com".to_string(),
            name: "张三".to_string(),
            subject: "测试".to_string(),
            date: None,
        };
        let item_json = serde_json::to_value(&item).unwrap();
        assert_eq!(
            item_json,
            json!({
                "uid": 7, "fromName": "张三", "from": "zhangsan@example.com",
                "subject": "测试", "date": null
            })
        );
        assert!(item_json.get("name").is_none());
    }

    #[test]
    fn rfc2047_b_q_adjacency_gbk_and_fallbacks() {
        assert_eq!(decode_mime_words("=?UTF-8?B?5L2g5aW9?="), "你好");
        assert_eq!(
            decode_mime_words("=?UTF-8?B?5L2g5aW9?=  \r\n\t =?UTF-8?B?5LiW55WM?="),
            "你好世界"
        );
        assert_eq!(
            decode_mime_words("=?utf-8?Q?Hello_=E4=B8=96=E7=95=8C?="),
            "Hello 世界"
        );
        assert_eq!(decode_mime_words("=?GBK?Q?=D6=D0=CE=C4?="), "中文");
        assert_eq!(decode_mime_words("=?gb2312?B?suLK1A==?="), "测试");
        assert_eq!(decode_mime_words("=?GB18030?B?1cu6xcr9vt0=?="), "账号数据");
        assert_eq!(decode_mime_words("=?ISO-8859-1?Q?caf=E9?="), "café");
        assert_eq!(
            decode_mime_words("Re: =?UTF-8?B?5L2g5aW9?= tail"),
            "Re: 你好 tail"
        );
        // Bare encoded words with non-whitespace text between them stay separate.
        assert_eq!(decode_mime_words("=?UTF-8?Q?A?=x=?UTF-8?Q?B?="), "AxB");
        // Unknown charsets fall back to UTF-8; malformed words pass through.
        assert_eq!(decode_mime_words("=?x-unknown?Q?Hello?="), "Hello");
        assert_eq!(
            decode_mime_words("plain =?broken?Q?oops"),
            "plain =?broken?Q?oops"
        );
        // Forgiving base64 accepts omitted padding.
        assert_eq!(
            decode_mime_words("=?UTF-8?B?5L2g5aW9?= =?UTF-8?B?5LiW55WM?="),
            "你好世界"
        );
    }

    #[test]
    fn from_header_name_and_address() {
        assert_eq!(
            parse_from("=?UTF-8?B?5byg5LiJ?= <zhang@example.com>"),
            ("张三".to_string(), "zhang@example.com".to_string())
        );
        assert_eq!(
            parse_from("  \"Doe,   John\" <john@example.com> "),
            ("Doe, John".to_string(), "john@example.com".to_string())
        );
        assert_eq!(
            parse_from("bare@example.com"),
            (String::new(), "bare@example.com".to_string())
        );
        assert_eq!(
            parse_from("=?UTF-8?B?5L2g5aW9?= <a@b.test>"),
            ("你好".to_string(), "a@b.test".to_string())
        );
    }

    #[test]
    fn unfolded_headers_keep_first_duplicate_and_decode_fields() {
        let raw = "From: =?UTF-8?B?5byg5LiJ?= <first@example.com>\r\n\
                   From: second@example.com\r\n\
                   SUBJECT: =?UTF-8?B?5L2g5aW9?=\r\n =?GBK?Q?=D6=D0=CE=C4?=\r\n\
                   Date: Tue, 20 Oct 2026 08:30:00 +0800\r\n\r\n";
        let parsed = parse_headers(raw);
        assert_eq!(
            parsed.get("from").unwrap(),
            "=?UTF-8?B?5byg5LiJ?= <first@example.com>"
        );
        let subject = decode_mime_words(parsed.get("subject").unwrap());
        assert_eq!(subject, "你好中文");
        let (name, from) = parse_from(parsed.get("from").unwrap());
        assert_eq!(name, "张三");
        assert_eq!(from, "first@example.com");
        let date = parse_date(parsed.get("date").unwrap()).unwrap();
        assert_eq!(date, "2026-10-20T00:30:00.000Z");
    }

    #[test]
    fn dates_are_utc_iso_or_null() {
        assert_eq!(
            parse_date("Tue, 20 Oct 2026 08:30:00 +0800").as_deref(),
            Some("2026-10-20T00:30:00.000Z")
        );
        assert_eq!(
            parse_date("Mon, 19 Oct 2026 09:00:00 +0000").as_deref(),
            Some("2026-10-19T09:00:00.000Z")
        );
        assert_eq!(
            parse_date("2026-10-20T00:30:00Z").as_deref(),
            Some("2026-10-20T00:30:00.000Z")
        );
        assert_eq!(parse_date("not a date"), None);
        assert_eq!(parse_date("   "), None);
    }

    #[test]
    fn header_literal_gbk_fallback_and_missing_fields() {
        let header =
            b"From: old@example.com\r\nSubject: =?GBK?B?1cu6xcr9vt0=?=\r\nDate: bad\r\n\r\n";
        let event = WireEvent {
            text: "* 1 FETCH (UID 3 BODY[HEADER.FIELDS (FROM SUBJECT DATE)] {})".to_string(),
            literals: vec![header.to_vec()],
        };
        let items = parse_fetch_events(&[event], 12);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].uid, 3);
        assert_eq!(items[0].from, "old@example.com");
        assert_eq!(items[0].subject, "账号数据");
        assert_eq!(items[0].date, None);

        // Raw GBK bytes in a header literal become text instead of U+FFFD mojibake.
        let raw_gbk: &[u8] =
            b"From: =?GBK?Q?=D6=D0=CE=C4?= <gbk@example.com>\r\nSubject: \xD6\xD0\xCE\xC4\r\n\r\n";
        let decoded = decode_header_bytes(raw_gbk);
        let headers = parse_headers(&decoded);
        let (name, from) = parse_from(headers.get("from").unwrap());
        assert_eq!(name, "中文");
        assert_eq!(from, "gbk@example.com");
        assert_eq!(headers.get("subject").unwrap(), "中文");

        let empty_subject = parse_fetch_item("* FETCH (UID 8)", b"From: x@y.test\r\n\r\n");
        assert_eq!(empty_subject.uid, 8);
        assert_eq!(empty_subject.subject, "(无主题)");
        assert_eq!(empty_subject.from, "x@y.test");
        assert!(empty_subject.date.is_none());
    }

    #[test]
    fn date_then_uid_descending_sort_and_limit() {
        let make_event = |uid: u64, date: Option<&str>| WireEvent {
            text: format!("* FETCH (UID {uid} BODY[HEADER.FIELDS (FROM SUBJECT DATE)] {{}})"),
            literals: vec![
                format!(
                    "From: u{uid}@example.com\r\nSubject: mail {uid}\r\n{}\r\n\r\n",
                    date.map(|d| format!("Date: {d}\r\n")).unwrap_or_default()
                )
                .into_bytes(),
            ],
        };
        let events = vec![
            make_event(3, Some("Mon, 19 Oct 2026 09:00:00 +0000")),
            make_event(9, Some("Tue, 20 Oct 2026 08:30:00 +0800")),
            make_event(10, Some("Tue, 20 Oct 2026 08:30:00 +0800")),
            make_event(11, None),
        ];
        let items = parse_fetch_events(&events, 3);
        let uids: Vec<u64> = items.iter().map(|item| item.uid).collect();
        assert_eq!(uids, vec![10, 9, 3]);
        let no_limit = parse_fetch_events(&events, 12);
        assert_eq!(no_limit.last().unwrap().uid, 11);
    }

    impl<S: AsyncRead + AsyncWrite + Unpin> Session<S> {
        // Test-side helpers share this private module's generic session.
        async fn write_for_test(&mut self, bytes: &[u8]) -> Result<()> {
            self.stream.get_mut().write_all(bytes).await?;
            Ok(())
        }
    }

    #[tokio::test]
    async fn wire_literal_is_byte_exact_and_does_not_split_on_embedded_crlf() {
        let (client, server) = duplex(16 * 1024);
        let header = b"From: =?GBK?Q?=D6=D0=CE=C4?= <a@b.test>\r\nSubject: literal\r\n\r\n";
        let second = b"second literal\r\nline";
        let server_task = tokio::spawn(async move {
            let mut session = Session::new(server, Duration::from_secs(2));
            let mut first = format!(
                "* 1 FETCH (UID 42 BODY[HEADER.FIELDS (FROM SUBJECT DATE)] {{{}}}\r\n",
                header.len()
            )
            .into_bytes();
            first.extend_from_slice(header);
            first.extend_from_slice(format!(" BODY[TEST] {{{}}}\r\n", second.len()).as_bytes());
            first.extend_from_slice(second);
            first.extend_from_slice(b")\r\n");
            // Split inside the first literal; read_exact must wait for both halves.
            let cut = first.iter().position(|&b| b == b'\n').unwrap() + 1 + header.len() / 2;
            session.write_for_test(&first[..cut]).await.unwrap();
            sleep(Duration::from_millis(5)).await;
            session.write_for_test(&first[cut..]).await.unwrap();
            session
                .write_for_test(b"A1 OK NOOP completed\r\n")
                .await
                .unwrap();
            let mut line = String::new();
            session.stream.read_line(&mut line).await.unwrap();
            assert_eq!(line, "A1 NOOP\r\n");
        });
        let mut session = Session::new(client, Duration::from_secs(2));
        let events = session.command("A1", "A1 NOOP").await.unwrap();
        server_task.await.unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[1].text, "A1 OK NOOP completed");
        assert_eq!(events[0].literals.len(), 2);
        assert_eq!(events[0].literals[0], header);
        assert_eq!(events[0].literals[1], second);
        assert_eq!(events[0].text.matches("{}").count(), 2);
        assert!(!events[0].text.contains("Subject: literal"));
        assert!(
            events[0]
                .text
                .starts_with("* 1 FETCH (UID 42 BODY[HEADER.FIELDS (FROM SUBJECT DATE)] {}")
        );
    }

    async fn read_command_line(reader: &mut BufReader<tokio::io::DuplexStream>) -> String {
        let mut line = String::new();
        let count = reader.read_line(&mut line).await.unwrap();
        assert!(count > 0, "client closed before its next command");
        assert!(line.ends_with("\r\n"), "command must end in CRLF: {line:?}");
        line.trim_end_matches("\r\n").to_string()
    }

    async fn mock_session(server: tokio::io::DuplexStream, empty_unread: bool) -> Vec<String> {
        let mut reader = BufReader::new(server);
        let mut seen = Vec::new();
        reader
            .get_mut()
            .write_all(b"* OK mock IMAP ready\r\n")
            .await
            .unwrap();

        let first = read_command_line(&mut reader).await;
        seen.push(first.clone());
        assert!(first.starts_with("A1 LOGIN "), "{first}");
        reader
            .get_mut()
            .write_all(b"A1 NO [AUTHENTICATIONFAILED] Invalid credentials\r\n")
            .await
            .unwrap();

        let second = read_command_line(&mut reader).await;
        seen.push(second.clone());
        assert!(second.starts_with("A2 LOGIN "), "{second}");
        reader
            .get_mut()
            .write_all(b"A2 OK LOGIN completed\r\n")
            .await
            .unwrap();

        let examine = read_command_line(&mut reader).await;
        seen.push(examine.clone());
        assert_eq!(examine, "B1 EXAMINE \"INBOX\"");
        reader
            .get_mut()
            .write_all(b"* 5 EXISTS\r\n* 0 RECENT\r\nB1 OK [READ-ONLY] EXAMINE completed\r\n")
            .await
            .unwrap();

        let search = read_command_line(&mut reader).await;
        seen.push(search.clone());
        assert_eq!(search, "B2 UID SEARCH UNSEEN");
        if empty_unread {
            reader
                .get_mut()
                .write_all(b"* SEARCH\r\nB2 OK SEARCH completed\r\n")
                .await
                .unwrap();
            let logout = read_command_line(&mut reader).await;
            seen.push(logout.clone());
            assert_eq!(logout, "B3 LOGOUT");
            reader
                .get_mut()
                .write_all(b"* BYE closing\r\nB3 OK LOGOUT completed\r\n")
                .await
                .unwrap();
            return seen;
        }
        reader
            .get_mut()
            .write_all(b"* SEARCH 2 7 9\r\nB2 OK SEARCH completed\r\n")
            .await
            .unwrap();

        let fetch = read_command_line(&mut reader).await;
        seen.push(fetch.clone());
        assert_eq!(
            fetch,
            "B4 UID FETCH 7,9 (UID BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)])"
        );

        let header_new = b"From: =?UTF-8?B?5byg5LiJ?= <zhang@example.com>\r\nSubject: =?UTF-8?B?5L2g5aW9?= =?UTF-8?B?5LiW55WM?=\r\nDate: Tue, 20 Oct 2026 08:30:00 +0800\r\n\r\n";
        let header_old = b"From: Old Sender <old@example.com>\r\nSubject: =?GBK?Q?=D6=D0=CE=C4?=\r\nDate: Mon, 19 Oct 2026 09:00:00 +0000\r\n\r\n";
        let mut wire = Vec::new();
        wire.extend_from_slice(
            format!(
                "* 2 FETCH (UID 7 BODY[HEADER.FIELDS (FROM SUBJECT DATE)] {{{}}}\r\n",
                header_old.len()
            )
            .as_bytes(),
        );
        wire.extend_from_slice(header_old);
        wire.extend_from_slice(b")\r\n");
        let second_prefix_len = wire.len();
        wire.extend_from_slice(
            format!(
                "* 4 FETCH (UID 9 BODY[HEADER.FIELDS (FROM SUBJECT DATE)] {{{}}}\r\n",
                header_new.len()
            )
            .as_bytes(),
        );
        wire.extend_from_slice(header_new);
        wire.extend_from_slice(b")\r\nB4 OK FETCH completed\r\n");
        // Fragment both protocol lines and literals across writes.
        let cut = second_prefix_len + 8;
        reader.get_mut().write_all(&wire[..cut]).await.unwrap();
        sleep(Duration::from_millis(4)).await;
        reader.get_mut().write_all(&wire[cut..]).await.unwrap();

        let logout = read_command_line(&mut reader).await;
        seen.push(logout.clone());
        assert_eq!(logout, "B5 LOGOUT");
        reader
            .get_mut()
            .write_all(b"* BYE closing\r\nB5 OK LOGOUT completed\r\n")
            .await
            .unwrap();
        seen
    }

    #[tokio::test]
    async fn full_session_login_fallback_readonly_fetch_and_sort() {
        let (client, server) = duplex(64 * 1024);
        let cfg = MailConfig {
            user: "alice@example.com".to_string(),
            pass: " ab cd ".to_string(),
            host: "mock.invalid".to_string(),
            mailbox: "INBOX".to_string(),
            limit: 2,
            timeout_ms: 3_000,
            retries: 0,
            proxy: None,
            ..MailConfig::default()
        };
        let server_task = tokio::spawn(mock_session(server, false));
        let outcome = run_session(client, &cfg).await.unwrap();
        let commands = server_task.await.unwrap();
        assert_eq!(commands.len(), 6);
        assert_eq!(commands[0], "A1 LOGIN \"alice@example.com\" \" ab cd \"");
        assert_eq!(commands[1], "A2 LOGIN \"alice@example.com\" \"abcd\"");
        assert_eq!(outcome.unread, 3);
        assert_eq!(outcome.exists, 5);
        assert_eq!(outcome.items.len(), 2);
        assert_eq!(outcome.items[0].uid, 9);
        assert_eq!(outcome.items[0].name, "张三");
        assert_eq!(outcome.items[0].from, "zhang@example.com");
        assert_eq!(outcome.items[0].subject, "你好世界");
        assert_eq!(
            outcome.items[0].date.as_deref(),
            Some("2026-10-20T00:30:00.000Z")
        );
        assert_eq!(outcome.items[1].uid, 7);
        assert_eq!(outcome.items[1].name, "Old Sender");
        assert_eq!(outcome.items[1].from, "old@example.com");
        assert_eq!(outcome.items[1].subject, "中文");
        assert_eq!(
            outcome.items[1].date.as_deref(),
            Some("2026-10-19T09:00:00.000Z")
        );
        for command in &commands {
            assert!(
                !command.contains("STORE"),
                "unexpected write command: {command}"
            );
            assert!(
                !command.contains("SELECT "),
                "unexpected SELECT command: {command}"
            );
            assert!(
                !command.contains("BODY[]"),
                "fetch must use BODY.PEEK: {command}"
            );
            if command.contains("FETCH") {
                assert!(command.contains("BODY.PEEK[HEADER.FIELDS"));
            }
        }
        assert!(
            commands
                .iter()
                .any(|command| command.starts_with("B1 EXAMINE"))
        );
    }

    #[tokio::test]
    async fn full_session_empty_unread_logs_out_without_fetch() {
        let (client, server) = duplex(16 * 1024);
        let cfg = MailConfig {
            user: "alice".to_string(),
            pass: "same".to_string(),
            timeout_ms: 3_000,
            retries: 0,
            ..MailConfig::default()
        };
        // No whitespace means the same password is attempted once (A1 only).
        let server_task = tokio::spawn(async move {
            let mut reader = BufReader::new(server);
            reader.get_mut().write_all(b"* OK ready\r\n").await.unwrap();
            let mut seen = Vec::new();
            let line = read_command_line(&mut reader).await;
            assert_eq!(line, "A1 LOGIN \"alice\" \"same\"");
            seen.push(line);
            reader
                .get_mut()
                .write_all(b"A1 OK login\r\n")
                .await
                .unwrap();
            let line = read_command_line(&mut reader).await;
            assert_eq!(line, "B1 EXAMINE \"INBOX\"");
            seen.push(line);
            reader
                .get_mut()
                .write_all(b"* 0 EXISTS\r\nB1 OK done\r\n")
                .await
                .unwrap();
            let line = read_command_line(&mut reader).await;
            assert_eq!(line, "B2 UID SEARCH UNSEEN");
            seen.push(line);
            reader
                .get_mut()
                .write_all(b"* SEARCH\r\nB2 OK done\r\n")
                .await
                .unwrap();
            let line = read_command_line(&mut reader).await;
            assert_eq!(line, "B3 LOGOUT");
            seen.push(line);
            reader.get_mut().write_all(b"B3 OK bye\r\n").await.unwrap();
            seen
        });
        let outcome = run_session(client, &cfg).await.unwrap();
        let commands = server_task.await.unwrap();
        assert_eq!(commands.len(), 4);
        assert_eq!(outcome.unread, 0);
        assert_eq!(outcome.exists, 0);
        assert!(outcome.items.is_empty());
    }

    #[tokio::test]
    async fn login_errors_are_classified_and_quotes_are_escaped() {
        assert!(
            login_error("A1 NO [AUTHENTICATIONFAILED] Invalid credentials")
                .contains("应用专用密码")
        );
        assert!(login_error("A2 NO IMAP access is disabled").contains("没有开启 IMAP"));
        assert_eq!(
            login_error("A3 NO [UNAVAILABLE] busy"),
            "IMAP 登录失败：NO [UNAVAILABLE] busy"
        );
        assert_eq!(quote_imap("a\"b\\c"), "\"a\\\"b\\\\c\"");

        let (client, server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            let mut reader = BufReader::new(server);
            reader.get_mut().write_all(b"* OK ready\r\n").await.unwrap();
            let line = read_command_line(&mut reader).await;
            assert_eq!(line, "A1 LOGIN \"u\" \"bad\"");
            reader
                .get_mut()
                .write_all(b"A1 NO [UNAVAILABLE] busy\r\n")
                .await
                .unwrap();
        });
        let cfg = MailConfig {
            user: "u".to_string(),
            pass: "bad".to_string(),
            timeout_ms: 3_000,
            retries: 0,
            ..MailConfig::default()
        };
        let error = run_session(client, &cfg).await.unwrap_err();
        assert_eq!(error.to_string(), "IMAP 登录失败：NO [UNAVAILABLE] busy");
        assert!(!is_retryable(&error));
        assert!(is_retryable(&anyhow!("所有地址都连不上（2 个）：test")));
        assert!(is_retryable(&anyhow!("代理握手超时")));
        server_task.await.unwrap();
    }

    #[test]
    fn protocol_helpers_bounds_and_status_checks() {
        assert!(tagged_ok("A1 OK LOGIN completed", "A1"));
        assert!(tagged_ok("B4 ok done", "B4"));
        assert!(!tagged_ok("A1 NO denied", "A1"));
        assert!(!tagged_ok("A10 OK unrelated", "A1"));
        assert!(http_connect_status_ok(
            "HTTP/1.1 200 Connection established"
        ));
        assert!(http_connect_status_ok("HTTP/1.0 204 No Content"));
        assert!(!http_connect_status_ok(
            "HTTP/1.1 407 Proxy Authentication Required"
        ));
        assert!(!http_connect_status_ok("HTTP/2 200 OK"));
        assert_eq!(trailing_literal_length(b"* 1 FETCH {12}"), Some(12));
        assert_eq!(trailing_literal_length(b"a {3} {4}"), Some(4));
        assert_eq!(trailing_literal_length(b"* OK no literal {}"), None);
        assert_eq!(trailing_literal_length(b"{12} tail"), None);
    }

    #[tokio::test]
    async fn socks5_no_auth_domain_connect_is_wire_exact() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server_task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut greeting = [0u8; 3];
            socket.read_exact(&mut greeting).await.unwrap();
            assert_eq!(greeting, [5, 1, 0]);
            socket.write_all(&[5, 0]).await.unwrap();
            let mut request_head = [0u8; 5];
            socket.read_exact(&mut request_head).await.unwrap();
            assert_eq!(&request_head[..4], &[5, 1, 0, 3]);
            assert_eq!(request_head[4] as usize, "imap.example.test".len());
            let mut host_port = vec![0u8; "imap.example.test".len() + 2];
            socket.read_exact(&mut host_port).await.unwrap();
            assert_eq!(&host_port[..host_port.len() - 2], b"imap.example.test");
            assert_eq!(&host_port[host_port.len() - 2..], &993u16.to_be_bytes());
            // IPv4 reply, split across writes so read_exact has to refill.
            socket.write_all(&[5, 0, 0]).await.unwrap();
            socket
                .write_all(&[1, 127, 0, 0, 1, 0x1f, 0x90])
                .await
                .unwrap();
            socket.write_all(b"READY").await.unwrap();
        });
        let proxy = ProxyConfig {
            kind: ProxyKind::Socks5,
            host: "127.0.0.1".to_string(),
            port,
            user: None,
            pass: String::new(),
        };
        let result = timeout(Duration::from_secs(3), async {
            let client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            let mut tunnel = socks5_connect(client, &proxy, "imap.example.test", 993)
                .await
                .unwrap();
            let mut marker = [0u8; 5];
            tunnel.read_exact(&mut marker).await.unwrap();
            assert_eq!(&marker, b"READY");
        })
        .await;
        assert!(result.is_ok(), "SOCKS5 mock timed out");
        server_task.await.unwrap();
    }

    #[tokio::test]
    async fn socks5_username_password_and_domain_reply() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server_task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut greeting = [0u8; 4];
            socket.read_exact(&mut greeting).await.unwrap();
            assert_eq!(greeting, [5, 2, 0, 2]);
            socket.write_all(&[5, 2]).await.unwrap();
            let mut auth_header = [0u8; 2];
            socket.read_exact(&mut auth_header).await.unwrap();
            assert_eq!(auth_header, [1, 5]);
            let mut username = [0u8; 5];
            socket.read_exact(&mut username).await.unwrap();
            assert_eq!(&username, b"alice");
            let mut pass_len = [0u8; 1];
            socket.read_exact(&mut pass_len).await.unwrap();
            assert_eq!(pass_len[0], 6);
            let mut password = [0u8; 6];
            socket.read_exact(&mut password).await.unwrap();
            assert_eq!(&password, b"secret");
            socket.write_all(&[1, 0]).await.unwrap();

            let mut head = [0u8; 5];
            socket.read_exact(&mut head).await.unwrap();
            assert_eq!(&head[..4], &[5, 1, 0, 3]);
            assert_eq!(head[4] as usize, "imap.example.test".len());
            let mut target = vec![0u8; head[4] as usize + 2];
            socket.read_exact(&mut target).await.unwrap();
            assert_eq!(&target[..target.len() - 2], b"imap.example.test");
            assert_eq!(&target[target.len() - 2..], &993u16.to_be_bytes());
            // Domain-form reply: the parser consumes length + host + port.
            socket
                .write_all(&[5, 0, 0, 3, 5, b'l', b'o', b'c', b'a', b'l', 0, 80])
                .await
                .unwrap();
            socket.write_all(b"AUTH-OK").await.unwrap();
        });
        let proxy = ProxyConfig {
            kind: ProxyKind::Socks5,
            host: "127.0.0.1".to_string(),
            port,
            user: Some("alice".to_string()),
            pass: "secret".to_string(),
        };
        let result = timeout(Duration::from_secs(3), async {
            let client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            let mut tunnel = socks5_connect(client, &proxy, "imap.example.test", 993)
                .await
                .unwrap();
            let mut marker = [0u8; 7];
            tunnel.read_exact(&mut marker).await.unwrap();
            assert_eq!(&marker, b"AUTH-OK");
        })
        .await;
        assert!(result.is_ok(), "authenticated SOCKS5 mock timed out");
        server_task.await.unwrap();
    }

    #[tokio::test]
    async fn socks5_auth_failure_and_rejection_are_reported() {
        // Subnegotiation failure.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server_task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut greeting = [0u8; 4];
            socket.read_exact(&mut greeting).await.unwrap();
            assert_eq!(greeting, [5, 2, 0, 2]);
            socket.write_all(&[5, 2]).await.unwrap();
            let mut header = [0u8; 2];
            socket.read_exact(&mut header).await.unwrap();
            let mut user_and_pass_len = vec![0u8; header[1] as usize + 1];
            socket.read_exact(&mut user_and_pass_len).await.unwrap();
            let pass_len = *user_and_pass_len.last().unwrap() as usize;
            let mut password = vec![0u8; pass_len];
            socket.read_exact(&mut password).await.unwrap();
            socket.write_all(&[1, 1]).await.unwrap();
        });
        let proxy = ProxyConfig {
            kind: ProxyKind::Socks5,
            host: "127.0.0.1".to_string(),
            port,
            user: Some("alice".to_string()),
            pass: "wrong".to_string(),
        };
        let error = timeout(Duration::from_secs(3), async {
            let client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            socks5_connect(client, &proxy, "imap.example.test", 993)
                .await
                .unwrap_err()
        })
        .await
        .unwrap();
        assert_eq!(error.to_string(), "代理认证失败");
        server_task.await.unwrap();

        // CONNECT reply with a non-zero status.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server_task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut greeting = [0u8; 3];
            socket.read_exact(&mut greeting).await.unwrap();
            assert_eq!(greeting, [5, 1, 0]);
            socket.write_all(&[5, 0]).await.unwrap();
            let mut head = [0u8; 5];
            socket.read_exact(&mut head).await.unwrap();
            let mut target = vec![0u8; head[4] as usize + 2];
            socket.read_exact(&mut target).await.unwrap();
            socket
                .write_all(&[5, 5, 0, 1, 0, 0, 0, 0, 0, 0])
                .await
                .unwrap();
        });
        let proxy = ProxyConfig {
            kind: ProxyKind::Socks5,
            host: "127.0.0.1".to_string(),
            port,
            user: None,
            pass: String::new(),
        };
        let error = timeout(Duration::from_secs(3), async {
            let client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            socks5_connect(client, &proxy, "imap.example.test", 993)
                .await
                .unwrap_err()
        })
        .await
        .unwrap();
        assert_eq!(error.to_string(), "代理拒绝连接（SOCKS 代码 5）");
        server_task.await.unwrap();
    }

    #[tokio::test]
    async fn http_connect_auth_header_and_status_failure() {
        for authorized in [true, false] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server_task = tokio::spawn(async move {
                let (socket, _) = listener.accept().await.unwrap();
                let mut reader = BufReader::new(socket);
                let mut request = String::new();
                loop {
                    let mut line = String::new();
                    let count = reader.read_line(&mut line).await.unwrap();
                    assert!(count > 0);
                    if line == "\r\n" {
                        break;
                    }
                    request.push_str(&line);
                }
                assert!(request.starts_with(
                    "CONNECT imap.example.test:993 HTTP/1.1\r\nHost: imap.example.test:993\r\n"
                ));
                let expected_auth = format!(
                    "Proxy-Authorization: Basic {}\r\n",
                    STANDARD.encode("alice:s:ecret")
                );
                if authorized {
                    assert!(request.contains(&expected_auth), "{request:?}");
                    reader
                        .get_mut()
                        .write_all(
                            b"HTTP/1.1 200 Connection established\r\nX-Mock: one\r\n\r\nTUNNEL",
                        )
                        .await
                        .unwrap();
                } else {
                    assert!(!request.contains("Proxy-Authorization"));
                    reader
                        .get_mut()
                        .write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
                        .await
                        .unwrap();
                }
            });
            let proxy = ProxyConfig {
                kind: ProxyKind::Http,
                host: "127.0.0.1".to_string(),
                port,
                user: authorized.then(|| "alice".to_string()),
                pass: if authorized {
                    "s:ecret".to_string()
                } else {
                    String::new()
                },
            };
            let result = timeout(Duration::from_secs(3), async {
                let client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
                match http_connect(client, &proxy, "imap.example.test", 993).await {
                    Ok(mut tunnel) => {
                        assert!(authorized);
                        let mut marker = [0u8; 6];
                        tunnel.read_exact(&mut marker).await.unwrap();
                        assert_eq!(&marker, b"TUNNEL");
                    }
                    Err(error) => {
                        assert!(!authorized);
                        assert_eq!(
                            error.to_string(),
                            "代理 CONNECT 失败：HTTP/1.1 407 Proxy Authentication Required"
                        );
                    }
                }
            })
            .await;
            assert!(result.is_ok(), "HTTP CONNECT mock timed out");
            server_task.await.unwrap();
        }
    }
}
