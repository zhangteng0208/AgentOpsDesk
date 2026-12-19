# AgentOps Desk

<p align="center"><img src="logo/final/logo-256.png" width="128" height="128" alt="AgentOps Desk logo"></p>

**把 AI 编程助手的调度工作台，做成一块常驻 Windows 桌面的实时看板。**
AgentOps Desk 将本机会话统计、Git、系统资源、日程与可选的消息面板整合成一张暗色大屏；程序藏在桌面层，不占任务栏，托盘图标就是控制中心。

## 下载与运行

前往 **[GitHub Releases](https://github.com/zhangteng0208/AgentOpsDesk/releases/latest)** 下载：

- `AgentOpsDesk-win-x64.zip`：完整 Windows x64 包，内含 .NET 运行时和便携版 Node.js，无需单独安装它们。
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

## 从托盘检查更新

新版本通过本仓库的 GitHub Releases 发布。主程序内置更新器和独立替换程序：

1. 右键托盘图标，点击 **检查更新**。程序启动后也会在后台定期检查正式版。
2. 发现新版本时，托盘菜单显示 **发现新版本 vX · 点击更新**，同时弹出一次系统通知。
3. 确认后自动下载完整包，校验发布的 SHA-256，并安全解压到 `%LOCALAPPDATA%\AgentOpsDesk\updates\`。
4. 程序自动退出，更新器等待旧进程结束后替换程序文件，再启动新版；**`config.json`、凭据和日志不会被覆盖**。
5. 旧文件备份在 `%LOCALAPPDATA%\AgentOpsDesk\backups\`；替换或新版启动失败时会自动回滚。升级日志在 `%LOCALAPPDATA%\AgentOpsDesk\logs\updater.log`。

下载源与发布资产名固定在程序中，只接受本仓库正式 Release 的 `AgentOpsDesk-win-x64.zip`。当前安装目录需要可写；GitHub 下载需要网络连接。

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

需要 .NET SDK 8 或更高版本、Windows x64。项目无 Python 构建依赖。

```powershell
# 主程序
dotnet build .\src\AgentOpsDesk.csproj -c Release

# 生成可发布压缩包（不带上传参数时仅在本地产出）
pwsh -File .\scripts\release.ps1 -Version 1.1.0

# 构建并发布为 GitHub Release（维护者本机已登录 gh）
pwsh -File .\scripts\release.ps1 -Version 1.1.0 -Publish
```

发布脚本生成自包含单文件主程序与更新器，只打包运行所需脚本、资源和 `node.exe`。版本号需同步写入两个 `.csproj`；GitHub Release 标签为 `v版本号`，标题为 `AgentOps Desk v版本号`。

## 目录

| 路径 | 内容 |
| --- | --- |
| `src/` | WPF 桌面层、托盘、品牌注入、系统监控与更新服务 |
| `updater/` | 独立更新器：备份、原子替换、失败回滚与重启 |
| `app/` | 大屏页面、本机 Node 桥接与数据源适配 |
| `skin/` | 可选的界面增强面板 |
| `tools/wecom-*.ps1` | 可选企业微信通知检测脚本 |
| `logo/final/` | 应用图标、托盘图标与矢量源 |
| `scripts/release.ps1` | 可重复的打包与发布流程 |

## 致谢

项目的界面思路受 [agent-ops-dashboard](https://github.com/Noe1120/agent-ops-dashboard) 启发。Node.js、WebView2 及其他第三方组件归各自作者所有。
