# AgentOps Desk

<p align="center"><img src="logo/final/logo-256.png" width="128" height="128" alt="AgentOps Desk logo"></p>

**把 AI 编程助手的调度工作台，做成一块常驻 Windows 桌面的实时看板。**
AgentOps Desk 将本机会话统计、Git、系统资源、日程与可选的消息面板整合成一张暗色大屏；程序藏在桌面层，不占任务栏，托盘图标就是控制中心。

## 下载与运行

前往 **[GitHub Releases](https://github.com/zhangteng0208/AgentOpsDesk/releases/latest)** 下载：

- `AgentOpsDesk-win-x64.zip`：Windows x64 包，内含 Rust 宿主、Rust 事务更新器、看板页面/皮肤及必要的企微辅助脚本；无需安装 .NET 或 Node.js。
- `AgentOpsDesk-win-x64.zip.sha256`：安装包 SHA-256 校验值。

解压到一个可写的固定目录，双击 `AgentOpsDesk.exe`。首次运行会在程序目录生成通用 `config.json`；退出程序后可以自行修改标题、配色、端口等配置。升级不会覆盖该文件。

系统要求：64 位 Windows 10 / 11；WebView2 Runtime（Windows 11 通常已自带）。

## 功能

- **桌面常驻**：大屏挂在桌面层，跟随所选屏幕；托盘菜单可显示、隐藏、重贴桌面和重新加载。
- **多数据源**：支持读取 DSH、Codex、Claude Code 的本机会话与用量，也可以合并查看。
- **系统与效率卡片**：实时 CPU、内存、磁盘、网络、Git 仓库、日历、时钟与天气。
- **可定制外观**：多套暗色主题、自定义品牌标题，托盘右键随时切换。
- **可选连接**：邮件提醒与企业微信告警的脚本随项目提供；凭据只保存在本机被 Git 忽略的文件中。

具体面板取决于本机已安装的助手与已配置的数据源；没有配置的可选功能保持静默。

## 更新与回退

新版本通过本仓库的 GitHub Releases 发布。托盘「检查更新」会读取 GitHub Release、下载并校验 SHA-256、检查包结构，然后启动独立 Rust 更新器：等待旧进程退出、备份被替换文件、重启新版本并验证存活，失败时回滚旧版。升级只替换程序文件；`config.json`、凭据、仓库与日志保持不动。离线升级也可退出程序后解压新包覆盖程序文件。

从早期 .NET 宿主升级时，旧可执行文件、DLL 与独立更新器已移入 `_backup-rust-cutover-*` 目录，不参与 Rust 运行。

## 配置

首次启动自动生成 `config.json`，常用字段：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `Title` / `Subtitle` | `AgentOps` / `调度中心` | 标题与副标题 |
| `Palette` | `gold` | 配色：`gold`、`ice`、`violet`、`spacex`、`ignition`、`green` |
| `Port` | `8778` | 本机桥接端口；占用时自动顺延 |
| `Source` | 空 | `dsh`、`codex`、`claude`、`all`；空为自动 |
| `Monitor` / `DesktopLayer` | `primary` / `true` | 屏幕选择与桌面层模式 |
| `WeatherProvince` / `WeatherCity` | 空 | 在托盘的「天气城市」中选择 |
| `UsageCmd` | 空 | 可选：输出用量 JSON 的本机命令 |

邮件提醒使用程序目录下的 `mail.json`，企业微信告警使用 `wecom.json`；这些文件与 `od-session.json`、日志均不进入安装包或代码仓库。

## 从源码构建

需要 Rust stable 1.92 或更高版本、Windows x64。项目无 .NET、Python 构建依赖。

```powershell
# 原生宿主
cargo build --manifest-path .\rust\Cargo.toml --release -p desk-app

# 测试
cargo test --manifest-path .\rust\Cargo.toml --workspace

# 生成可发布压缩包（不带上传参数时仅在本地产出）
pwsh -File .\scripts\release.ps1 -Version 1.1.0

# 构建并发布为 GitHub Release（维护者本机已登录 gh）
pwsh -File .\scripts\release.ps1 -Version 1.1.0 -Publish
```

发布脚本运行 Rust 测试与发布构建，只打包 Rust 主程序、Rust 更新器、页面/皮肤和企微辅助脚本；不会打包 `.NET`、Node 或旧桥源码。GitHub Release 标签为 `v版本号`，标题为 `AgentOps Desk v版本号`。

## 目录

| 路径 | 内容 |
| --- | --- |
| `rust/` | Rust 宿主、原生 HTTP 桥与会话/邮件/企微模块、桌面层、托盘、品牌注入、采集、事务更新器 |
| `src/`、`updater/` | 已停用的 .NET 参考实现；不参与构建与运行 |
| `app/` | 大屏页面、保留用于兼容对拍的旧 Node 桥源码；正式运行时不启动它 |
| `skin/` | 可选的界面增强面板 |
| `tools/wecom-*.ps1` | 可选企业微信通知检测/OCR 辅助脚本，仍在配置启用时由 Rust 调度 |
| `logo/final/` | 应用图标、托盘图标与矢量源 |
| `scripts/release.ps1` | 可重复的打包与发布流程 |

## 致谢

项目的界面思路受 [agent-ops-dashboard](https://github.com/Noe1120/agent-ops-dashboard) 启发。Node.js、WebView2 及其他第三方组件归各自作者所有。
