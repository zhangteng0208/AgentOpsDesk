# AgentOps Desk · Rust 工作区

根目录的 `AgentOpsDesk.exe` 和 `AgentOpsDesk.Updater.exe` 已是 Rust release 构建。运行时不再启动 Node 桥，也不加载 .NET。界面仍是现有的 HTML/CSS/Canvas 与皮肤，通过宿主 WebView2 呈现，保留原有视觉与交互。

## 环境与构建

- Windows 10/11 x64、WebView2 Runtime。
- 实测 Rust stable `1.100.0`；`Cargo.toml` 最低声明 `1.92`。
- workspace 版本 `1.1.18`，锁定依赖见 `Cargo.lock`。

```powershell
$env:CARGO_TARGET_DIR = "$PWD\rust\target"

# 格式、静态检查、测试
cargo fmt --manifest-path rust\Cargo.toml --all -- --check
cargo clippy --manifest-path rust\Cargo.toml --offline --workspace --all-targets -- -D warnings
cargo test --manifest-path rust\Cargo.toml --offline --workspace --quiet

# 宿主与事务更新器发布构建
cargo build --manifest-path rust\Cargo.toml --release --locked -p desk-app -p desk-updater

# 打包或发布（默认仅本地打包）
pwsh -File scripts\release.ps1 -Version 1.1.18
pwsh -File scripts\release.ps1 -Version 1.1.18 -Publish
```

## 模块

| crate / 路径 | 职责 |
| --- | --- |
| `crates/desk-core` | 配置、JSON5、路径、URL、端口与默认值，附纯逻辑单测 |
| `crates/desk-app` | tao/Wry 宿主、WebView2、Win32 桌面层、托盘、主题/品牌/皮肤注入、用量/系统/进程/Git/天气采集、内嵌桥看护、自动更新客户端 |
| `crates/desk-bridge` | 纯 Rust 本地 HTTP 桥、DSH/Codex/Claude 会话适配与聚合、实时事件/环形快照、原生 TLS IMAP 邮件缓存、企业微信状态与 OCR 编排 |
| `crates/desk-updater` | 更新检查/包校验/安全解压 `lib`；独立事务替换器 `main.rs`，备份、原子替换、新版存活验证与失败回滚 |
| `assets` | 从原项目提取的天气城市表与运行时内嵌托盘图标 |

`app/` 的页面和皮肤是运行时静态资产。旧 Node 桥与数据源源码保留用于兼容对拍/回退参考；正式发布不携带 `app/lib`、`app/sources`、`app/*.mjs` 或 `node/`，常规启动也不创建 Node 桥。

## 运行状态与日志

宿主默认使用原目录配置，负责托管桥生命周期；WebView2 数据与日志仍在 `%LOCALAPPDATA%\AgentOpsDesk\RustPreview`（沿用预览期路径以保留已有状态），日志为 `logs\app.preview.log`。生命周期日志包含桥就绪、WebView 页面就绪、桌面层挂载与自检。`--smoke` 使用临时端口/配置验证真实进程、页面和采集后自动退出；`--root`、`--config`、`--port` 可用于隔离验证。

DSH 派生缓存位于同级 `cache\dsh-fold-v1.json`；只保存可重建的聚合状态，不写入原始会话目录。缓存按文件身份、截短、损坏或版本不符时自动回退完整解析。`AGENTOPS_CACHE_DIR` 可指定其他派生缓存目录；删除该缓存不影响日志与配置。

**用量登录**：托盘的「DSH 余额与用量 → 一键生成 Open Design 登录凭据…」由 `desk-app` 启动独立的 tao/Wry 登录窗口，在 `%LOCALAPPDATA%\AgentOpsDesk\OpenDesignLogin` 保存独立 WebView 配置。官方登录会话只保存在本机 `od-session.json`；程序在检测到会话后向官方接口确认当前工作区及套餐用量，再原子写入并触发原生采集。关闭登录窗口不改动已有凭据。`--od-login --root ROOT` 是该窗口的内部入口，也可用于隔离排障。

**兼容接口**：`UsageCmd` 是用户可配置的数据命令。包含旧 `od-usage` 适配器标识的配置由 Rust 原生采集直接处理，不启动外部 Node 进程；其他自定义命令才由 Rust 定时启动、限时回收并归一化 JSON 输出。企业微信可选检测/OCR 仍由 Rust 调度随附的 PowerShell 辅助脚本。禁用相应配置时不会启动它们。

## 更新与回退

托盘更新客户端读取 GitHub Release，仅接受正式 release 与完整资产，下载后校验 SHA-256 和安全解压，再启动独立更新器。更新器不在代码内静默安装；安装前显示确认与日志。`desk-updater` 提供 `examples/check.rs`（检查真实最新发布）与 `examples/restart_stub.rs`（离线替换成功/失败回滚验收）。

本机二进制由 `_backup-rust-cutover-20261223-1110`（旧 .NET）及 `_backup-rust-node-bridge-20261223-1228`（Rust 宿主+Node 桥）保留可回退副本。源码与运行证据见 [进度记录](../docs/rust-migration/progress.md)、[行为基线](../docs/rust-migration/baseline.md) 与 [实屏截图](runtime-evidence.png)。
