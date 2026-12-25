# AgentOps Desk Rust 迁移：交付记录

> 当前交付：2026-12-25，`main`，workspace 版本 `1.1.18`；v1.1.18 发布记录见 [GitHub Release](https://github.com/zhangteng0208/AgentOpsDesk/releases/tag/v1.1.18)，此前 [v1.1.17](https://github.com/zhangteng0208/AgentOpsDesk/releases/tag/v1.1.17)、[v1.1.16](https://github.com/zhangteng0208/AgentOpsDesk/releases/tag/v1.1.16)、[v1.1.15](https://github.com/zhangteng0208/AgentOpsDesk/releases/tag/v1.1.15)、[v1.1.14](https://github.com/zhangteng0208/AgentOpsDesk/releases/tag/v1.1.14)、[v1.1.13](https://github.com/zhangteng0208/AgentOpsDesk/releases/tag/v1.1.13) 与 [v1.1.12](https://github.com/zhangteng0208/AgentOpsDesk/releases/tag/v1.1.12) 的交付证据保留在下方。
> 本机已切换根入口为纯 Rust 宿主与桥，旧 Node 桥不作为常规进程启动。本页第 2–4 节中标注 v1.1.11 的数字、产物和 PID 是当时验收快照；v1.1.12 的记录见第 6 节，v1.1.13 见第 7 节，v1.1.14 见第 8 节，v1.1.15 见第 9 节，v1.1.16、v1.1.17 与 v1.1.18 见第 10–12 节。

## 1. 迁移后的实际架构

```text
AgentOpsDesk.exe（Rust / tao + Wry）
 ├─ 桌面层：Win32 Progman / WorkerW 子窗口、鼠标可交互或壁纸模式、4 秒归属复核
 ├─ 托盘与原生对话框：主题、显示器、Git、天气、交互、显示隐藏、重新加载、更新
 ├─ WebView2：保留 app/index.html + 11 个随包皮肤，初始化前注入配色、品牌和标志
 ├─ desk-bridge 线程：127.0.0.1 原生 HTTP、三源解析/事件、IMAP 后台缓存、企微状态
 ├─ 定时采集：Rust 系统/进程/Git/天气/用量命令调度
 └─ 更新客户端/独立 AgentOpsDesk.Updater.exe：校验、备份、替换、重启确认与回滚
```

- `desk-core`：配置与路径兼容；`desk-app`：宿主、采集、桌面、托盘、桥看护；`desk-bridge`：浏览器 API 与三源、邮件/企微集成；`desk-updater`：更新和事务替换。`Cargo.lock` 锁定依赖。
- `.NET` 源码 `src/`、`updater/` 已停用，只作参考；发布脚本不构建、不复制旧产物。便携 Node 和旧 Node 服务不再进入发布包，也不由宿主启动。
- 网页本身仍由系统 WebView2 承载；保留 HTML/CSS/Canvas 前端是为保证全部动效和皮肤保真，而不是保留第二套运行时。

## 2. 已验证的功能

| 范围 | 实测证据 |
| --- | --- |
| 配置、路径、JSON5、品牌、调色、用量解析、Git 解析、DSH 增量解析与跨进程缓存、更新语义、登录 URL 白名单、会话 cookie 筛选与原子写入 | v1.1.12：`cargo test --offline --workspace --quiet` 共 88 passed、1 ignored（desk-app 9、desk-bridge 73、desk-core 6），`cargo fmt --check` 与 `cargo clippy --workspace --all-targets -- -D warnings` 通过；v1.1.11 记录的 84 passed 为历史基线 |
| DSH / Codex / Claude 三源 | 原生 HTTP 与旧隔离桥对拍：DSH 15 会话/12 活跃/1 运行/301 文件，Codex 3 会话/75 文件，Claude 1 会话/1 文件；合并状态 155 任务、6 智能体、5 工作流、12 代码片段、6 活跃（实时演进数据会继续变化） |
| 原生 HTTP 与快照 | 正式实例 `GET /api/sources` 200 且三源 available；`state?source=all` 200，返回会话、任务、智能体、工作流、代码环、用量统计等完整结构；events 200；`ui/probe` 按旧约定返回纯文本 `ok`；调试路由默认关闭返回 404 |
| 系统、进程、Git、天气、用量 | 实屏与日志显示 CPU/内存/网络/磁盘、活动进程、6 仓库 277 提交、辽宁沈阳实时天气、Open Design 额度；Rust 直接采集前四类，`UsageCmd` 由 Rust 调度与归一化 |
| IMAP 邮件 | Rustls 只读客户端、配置解析、MIME/主题解码、代理握手与协议边界共 17 个离线测试；后台按 TTL 缓存。正式实例 `/api/mail` 配置已读取但不泄露密码；当前出口到 Gmail 两个地址握手超时，页面显示真实不可达状态，未把该网络失败记为收信成功 |
| 企业微信 | 正式实例 `/api/wecom` 200、`ok:true`、`watching:true`，由 Rust 启动并托管原有只读检测/OCR 脚本；退出回收 watcher |
| 桌面层 | 正式实例命中 `attached=true`，HWND 作为桌面层可见子窗口存在；实屏 `PrintWindow` 成功，见 [runtime-evidence.png](../../rust/runtime-evidence.png) |
| 托盘/主题/注入/定时 | 宿主发射与日志验证页面加载、完整皮肤渲染；交互式菜单、手动检查更新、Git/天气/配色等行为由编译后的同一宿主实现。没有把每个菜单动作都伪报为人工点击验收，冷门手动交互仍需实际使用确认 |
| 性能与退出 | 最终 release 打包冒烟退出码 0，真实看板约 1.03 秒完成 IPC 握手；最终正式实例 15.05 秒整树采样见下。旧版 162 秒退出由企微 watcher 阻塞导致，已修复为可控停止并加入线程 join |
| 更新下载/校验/替换 | 检查真实 GitHub Release；20 秒联网超时、仅正式版、双资产、600MB 包/1.5GB 展开上限、SHA-256、安全解压。离线事务验收：替换成功 exit 0、升级重启失败 exit 11 自动回滚，备份与清理按预期。v1.1.11 发布前尚未执行“通过在线更新下载本机新版本并替换正式盘”的端到端升级；正式盘由本轮本地发布构建直接切换。 |

## 3. 正式实例与发布物（v1.1.11 历史快照）

- 根 `AgentOpsDesk.exe`：8,743,936 字节，SHA-256 `ae035d3f2d2d280c6e889cfeb092c5f1e9ee218284e902458d7cc627cb2f9e18`，与从 GitHub Release 下载并解压的 payload 一致。
- 根 `AgentOpsDesk.Updater.exe`：421,376 字节，SHA-256 `6dc5390b1c89052896f7734166bfd4ca336abf33ae8f6eb5c084e23ed839f818`，与 GitHub Release 解压的 payload 一致。
- `_dist\v1.1.11\AgentOpsDesk-win-x64.zip`：4,043,797 字节，SHA-256 `1a1ca9c8648b3ec6d37bdfc8c0a383d753f2b0d5a1ec66aededd0177bdf72ea1`，与同名 `.sha256`、GitHub 资产摘要及重新下载的资产一致。包内 16 个文件：两 Rust EXE、页面、10 个皮肤和 3 个企微辅助脚本；没有 `.mjs`、`.dll`、`.pdb`、`node.exe` 或本机配置。
- v1.1.11 已发布到 [GitHub Releases](https://github.com/zhangteng0208/AgentOpsDesk/releases/tag/v1.1.11)，上传 ZIP 与 `.sha256` 两个资产；此前阶段性的 v1.1.10 交付记录仍保留在 CHANGELOG 和 `v1.1.10.md`。
- 最终真实运行 PID 13640（2026-12-23 16:06:04 起，已换为 GitHub Release 发布的构建）：独占监听 `127.0.0.1:8778`，进程内运行原生桥，没有 Node 桥进程；完整保留 `Interactive=true`，桌面层日志为“鼠标可交互/图标层之上”，`attached=true`。重启后桥接 1.067 秒就绪，页面与三源数据就绪，用量/Git/天气采集与“当前已是最新版本 v1.1.11”正常。此前 PID 3776 的实屏及整树分析见上，最终图未开放诊断端口。
- 旧版回退：`_backup-rust-v1.1.11-pre-published` 保存结构化验收和截图时运行的 v1.1.11 候选构建；`_backup-rust-dshcache-v1.1.11-pre\AgentOpsDesk.exe` 保存加入磁盘缓存但尚未升级为最终版本号的 Rust 构建；`_backup-rust-node-bridge-20261223-1228` 为前一版 Rust+Node 入口；`_backup-rust-cutover-20261223-1110` 为 .NET 宿主及依赖；`_backup-rust-page24-20261223-1454` 为原生桥、尚未收紧页面帧率的 Rust 版本。均未删除。v1.1.10 的 82 项通过记录及发布物摘要为上一轮历史基线。

## 4. 性能复测

### 原生桥：只处理新增日志

纯 Rust 桥的首轮冷启动仍读取并折叠已有日志，实测日志就绪约 10–21 秒，取决于缓存与磁盘状态；问题在于此后每个 800ms 活动采集周期也重读飞快增长的整份 zstd 日志。增量实现验证旧尾锚点，只解压完整追加帧，保留不完整尾行；帧不连续、文件截断或重写时回退全量解析。真实 DSH 会话在 release 探针中连续 10 次扫描耗时约 8–72ms，多数 8–18ms，新增事件仍能形成实时 feed；旧采样中宿主线程一度持续占约 0.46 单核，最终正式实例稳态降至约 0.06 单核。冷启动未做假缓存或跳过历史记录。

### v1.1.11：重启恢复派生折叠缓存

全部历史日志每轮都重新解压是冷启动慢的根因。现在按会话把折叠结果、最近事件和帧尾锚点写入 `%LOCALAPPDATA%\AgentOpsDesk\RustPreview\cache\dsh-fold-v1.json`。下次启动校验版本、根路径、原文件元数据、帧边界和滚动锚点后直接恢复最近快照；只在有新日志时增量追加，每 5 秒至多原子写盘一次。截短、重写、损坏或不兼容均回退完整解析；原日志不会被修改。缓存不保存配置或凭据，只保存可从本机会话日志重建的派生数据。

同机连续实测（实时 DSH 日志持续增长、后台有其他负载，不是受控微基准）：

| 启动方式 | 桥接就绪 | 页面加载完成 | 备注 |
| --- | ---: | ---: | --- |
| 上一 Rust 构建无缓存，隔离配置 | 20.936 s | 29.476 s | 冷解析；隔离 smoke 退出码 0，未改正式配置 |
| v1.1.11 构建从无缓存启动 | 24.772 s | 29.715 s | 实时活动负载更高；落盘约 2.2 MB |
| 同一构建退出重启，恢复磁盘缓存 | 0.798 s | 2.272 s | 另一次样本；桥约 26 倍、页面约 13 倍提速 |
| 最终 v1.1.11 正式二进制再次从关闭到启动 | 0.776 s | 2.493 s | PID 3776；桥就绪与恢复一致，差异主要在 WebView/机器负载 |
| 最终 v1.1.11 带缓存、可交互桌面模式 | 1.315 s | 5.609 s | 同为最终二进制的另一次样本；UI 与桌面挂载正常 |
| GitHub Release 发布的 v1.1.11 二进制重启 | 1.067 s | 9.048 s | PID 13640；本机重建的发布产物，桥接保持约 1 秒，本次 WebView 初始化较慢 |

页面加载是日志给出的真实 ready 时间，包含 WebView2 创建、皮肤初始化等；桥接就绪是进程内缓存恢复完成并可服务的时刻。多次热启动桥接约 0.8–1.3 s，页面约 2.3–5.6 s，差异主要来自 WebView 与机器负载，不把最佳一次当作固定保证。

v1.1.11 候选构建 PID 3776 在 15.029 秒内宿主 CPU 时间增加 0.812 秒，平均约 0.054 core，工作集约 57 MB。换成 GitHub Release 发布的构建后，PID 13640 在 15.019 秒内宿主 CPU 时间增加 0.703 秒，平均约 0.047 core，工作集约 59 MB。该数字只覆盖 Rust 主进程（含进程内桥）；没有把系统其他进程的时间算入，也没有把早期构建的 WebView 数字冒充本版全树复测。

### v1.1.10 历史整树对照

2026-12-23 14:55:57 起对根入口 PID 17428 做 15.045 秒稳态采样（12 逻辑核机器）：

| 进程 | CPU 时间 | 平均单核 |
| --- | ---: | ---: |
| Rust 宿主（含内嵌桥、三源增量扫描、采集） | 0.891 s | 0.059 core |
| WebView2 GPU | 7.781 s | 0.517 core |
| WebView2 Renderer | 8.344 s | 0.555 core |
| 其他 WebView 子进程（browser/utility/crashpad） | 0.407 s | 0.027 core |
| 合计 | 17.422 s | 1.158 core，约全机 12 逻辑核的 9.65% |

工作集：原生宿主约 133MB、Renderer 约 302MB、GPU 约 145MB、browser 约 108MB、utility 合计约 59MB。该表是固定应用进程树，不包含可选企微 PowerShell/OCR 辅助进程、外部用量命令或系统其他程序；机器同时有其他负载，因此绝对数字只代表这次实机样本。

### 页面帧率对照

在同一次诊断实例中只调整页面帧率并重新加载，用相同方法测应用进程树：30fps 为 15.007 秒 / 20.328 CPU 秒（1.355 单核）；24fps 为 15.042 秒 / 16.734 CPU 秒（1.113 单核），降低约 17.9%。CDP 帧统计确认主舞台为 24fps、帧数持续增长、页面无握手异常；Git/邮件/系统皮肤保留动画与数据刷新，帧间隔仅影响采样平滑度，位移、旋转、粒子与打字机速度均按真实 dt 推进。没有隐藏面板、删皮肤、停粒子或改 WebView 为静帧。诊断端口随后关闭并以干净环境重启，最终实例见上表。

## 5. 明确保留的边界

1. **AI 用量外部命令**：当前机器 `UsageCmd` 字符串仍保留旧 `node ... tools\od-usage.mjs` 兼容标识；v1.1.12 的原生采集识别其中的 `od-usage` 标识并直接请求 Open Design，不再启动该 Node 进程。若改成其他自定义命令，Rust 才作为外部适配器启动、超时回收并归一化 JSON；发布包不携带旧适配脚本。
2. **企业微信可选辅助脚本**：通知 OCR/截屏排障仍调用 `tools\wecom-*.ps1`，由 Rust 监控生命周期并提供状态 API。它是可选集成的辅助工具，不是原来 Node HTTP 桥或主程序依赖；若要求字面意义上“全仓库零 PowerShell/外部命令”，这一步尚未完成。
3. **磁盘链路速率**：原生系统面板已将链路速率设为 0（界面显示未知）；其他 CPU/内存/磁盘/网络字节计数正常。此小字段不等价于原 WMI 链路速率，如强依赖该标注需补网络适配器带宽查询。
4. **更新发布**：v1.1.11 已合并至 `main`、打标签并发布 GitHub Release；v1.1.12 的提交、标签、发布资产与本机部署见下一节。真实在线下载安装及长时间休眠、远程桌面、Explorer 强制重启等场景仍属于发布后实机回归范围。
5. **回退兼容源码**：旧 `.mjs`、C# 文件保留作参考/对拍，默认构建与包均不使用。清理历史源码属于独立整理工作，不与运行栈切换混为一谈。

## 6. v1.1.12：布局整合与原生 Open Design 登录

### 桌面布局

- `skin/calendar-panel.js` 由独立舞台卡片改为 `aoClock` 的子模块，数据、月份网格、今日高亮、月末补位、周数说明与跨天刷新保留。`skin/clock-panel.js` 把时间、天气、日历排成同一卡片的三列，宽屏下将整卡放入 `.panels` 第五栏；其他皮肤以右上 `.ctls` 或 `aoUsage` 为锚，不依赖 CLOCK 的旧位置。
- 1920×1080 窗口实测内部视口 1904×1071：五栏各占 `263.5 / 263.5 / 786 / 263.5 / 263.5 px`，底栏左右两张 TASK FEED 与 AGENTS 外边缘到 16 与 1888，CLOCK 中心在 952；五栏互不重叠。求解器标题完整显示 214px 自然宽度，状态换行；2 个智能体时单列全宽，状态完整；>6 个时回退两列。6 周月份仅使 CLOCK 增高 16px，底栏整体仍对齐，不挤压两翼。
- 窗口缩到 1700×1000（内部 1684×991）实测恢复舞台内底部时钟 + 四张底栏面板 `407px` 等宽；恢复 1920×1080 自动回到五栏。`node --check` 全部皮肤通过，最终恢复正常模式运行且无诊断端口。
- 布局实测图保存在本机 `_dist\ui-bottom-docked-final.png`（测试产物不随源码提交；图中是当天真实采样，日期、事件与额度会随时间变化）。

### 原生登录与凭据

- `rust/crates/desk-app/src/od_auth.rs` 使用 tao/Wry 创建独立登录窗口，访问 Open Design 官方登录页。导航与新窗口仅允许 `https` 及官方登录/身份提供方白名单（含 `about:blank` 初始页），拒绝 `http`、`file`、`javascript` 与其他主机。WebView 数据目录独立，不暴露页面内 cookie 给 JavaScript，也不把凭据写入日志。
- 每 500ms 只检查官方 API 域的 Better Auth 会话 cookie；过滤无关 cookie 与非法字符，排序去重后请求官方当前工作区及套餐用量接口。只有 API 校验成功才写入 `od-session.json`：临时文件、`sync_all`、原子替换，结构仍是 `exportedAt / host / workspaceId / cookie` 四字段，不打印内容。父宿主收到成功退出后保持 `od-usage` 原生采集并刷新面板；取消时保留既有凭据。
- 隔离实机验收：独立 profile 打开真实官方登录页并进入 Google 身份验证流程；诊断脚本仅在隔离 profile 注入既有的本机测试会话以模拟登录完成，随后子进程自动验证 API、生成凭据、退出码 0。逐字段核对了生成文件与既有有效会话的一致性，没有输出凭据，没有登录或修改用户账号。关闭诊断进程后无相关 WebView 残留。该测试不等于人工完整走完一次真实账号登录。
- 另修正 `main.rs` 对程序根目录的判定为存在 `app/index.html`，原生发布包可直接定位根。v1.1.12 发布前已在本机正式目录以该发布二进制运行，桌面挂载、原生桥与用量采集正常。

### v1.1.12 正式实例与发布物

- 源码提交 `dd782dbf899d194087bc01a6f3db66d186ddf2ab`（`feat: refine dashboard layout and add native Open Design login`），标签 `v1.1.12`；提交已推送至 `origin/main`，标签已推送至 `origin`。发布说明见 `release-notes/v1.1.12.md`。
- `_dist\v1.1.12\AgentOpsDesk-win-x64.zip`：4,107,799 字节，SHA-256 `1fcf8d4ee14ce5b4fee0a34a06aeff2af91a45035dacb02ae30de23dc2cdc787`，与同名 `.sha256`、GitHub 资产摘要及重新下载的资产一致。包内 16 个文件：两 Rust EXE、页面、10 个皮肤和 3 个企微辅助脚本；没有 `.mjs`、`.cjs`、`.dll`、`.pdb`、`node.exe`、日志或本机配置。
- [GitHub Release v1.1.12](https://github.com/zhangteng0208/AgentOpsDesk/releases/tag/v1.1.12) 已发布并标记为 latest，非草稿、非预发布，发布时间 `2026-12-24T04:37:01Z`；ZIP 与 `.sha256` 两个资产已上传并重新下载核对。
- 包内及部署后的 `AgentOpsDesk.exe`：8,929,792 字节，SHA-256 `cf7a30f70c3ea11812b0dd8c6c6d756686176a482dc7d17af3b39f0d8e935e3c`；`AgentOpsDesk.Updater.exe`：421,376 字节，SHA-256 `a35c2f5abb16129e7f9e24c539999f76b075ab9e40a48c3228e9573ec536bf69`。根入口与更新器已切换为从 GitHub 下载并解压的正式 payload。
- staged payload 直接运行 `--smoke --config` 隔离配置：自动识别自身根目录，真实看板与 IPC、系统/进程首轮正常，退出码 0，约 10.4 秒；未改正式配置，未残留测试进程。
- 最终正式实例 PID 13864（2026-12-24 12:39:06 启动）：监听 `127.0.0.1:8778`，三源 API available，`/api/sources` 实测 `dsh:True, codex:True, claude:True`；桌面层 `attached=true`、`Interactive=true`；桥接就绪 0.631 s，桌面挂载 6.047 s，页面加载完成 8.424 s，用量在 10.728 s 原生采集成功。诊断端口 9222/9223/19031 等未在监听；原生更新器检查示例返回 `currentVersion=1.1.12`、`latestVersion=1.1.12`、`available=false`。
- 部署前备份：`_backup-rust-v1.1.12-pre-published-20261224-123905` 保存本轮开发构建（含布局与登录功能，尚未升正式版本号）及旧更新器；`_backup-rust-od-login-20261224-105137` 保存 v1.1.11 发布版。更早各轮备份保持原样。

## 7. v1.1.13：HUD 切角外框与 OPEN DESIGN 遥测卡

### 界面增量

- 新增 `skin/00-hud-frame.js`，为 SYS MONITOR、PROCESSES、MAIL、GIT 与 WORKFLOW / REVIEW STATE 提供统一切角 HUD 外框。外轮廓右上/左下切角 15px，内层缩进 1px 形成描边；颜色全部由现有主题变量混色，保留各面板数据、动效、位置及显示开关。过期状态继续降亮，`prefers-reduced-motion` 下关闭装饰动画。
- 外框在文档 `loading` 阶段只注册 `DOMContentLoaded`，就绪后再插入样式，避免宿主 `AddScriptToExecuteOnDocumentCreated` 的早期执行落在过渡文档中；该问题曾导致仅日志显示“已注入”但实屏仍是旧直角框。
- 重写 `skin/usage-panel.js` 的 OPEN DESIGN 主视觉：环形仪表按真实剩余百分比绘制，右侧显示钱包与刷新倒计时；28 段余量轨按剩余额度逐段填充，末段可为部分长度，扫光裁切在相同范围。多周期只取最紧者做主仪表，其余保留紧凑行；无额度窗口时不画空环或空进度条。错误、过期、取消续订及订阅状态提示继续展示。
- 新增读屏标签、亮色主题文本阴影收敛和容器宽度自适应。额度数据来源、秒级倒计时更新、主题切换与其他数据源渲染路径保持原约定。

### 验证记录

- 隔离预览环境以真实宿主样式和皮肤加载 mock 额度数据，检查深色/亮色主题、主仪表与分段余量轨、钱包/倒计时、多周期、无数据与过期状态。1920×1080 主场景中，SYS、PROCESS、OPEN DESIGN、GIT、MAIL 与 NOTE 六个区域无根节点交叠。
- 10:23:40 启动的正式实例加载修改后的真实数据，实屏像素核对 SYS 外轮廓右上边在切角处终止并由斜边连接，确认外框已保留到最终文档，而非停留在样式注入日志。
- `node --check` 遍历全部 11 个随包皮肤通过，`cargo fmt --check`、`cargo clippy --offline --workspace --all-targets -- -D warnings` 与 PowerShell 语法解析通过；`git diff --check` 无空白问题。
- 发布脚本实跑 `cargo test --workspace`：`desk-app` 9 passed / 1 ignored，`desk-bridge` 73 passed，`desk-core` 6 passed，其余目标无失败用例；`cargo build --release --locked` 生成 v1.1.13 宿主与更新器。

### v1.1.13 验收实例与发布物

- 源码提交 `cc42c31e23c7b656b39dafc9ff31c5b0c39dda8d`（`feat: add HUD telemetry frame and redesign usage card`），标签 `v1.1.13`；`origin/main` 与标签均指向该提交。发布说明见 `release-notes/v1.1.13.md`。
- `_dist\v1.1.13\AgentOpsDesk-win-x64.zip`：4,116,230 字节，SHA-256 `20e7fdfceb6b7f64a99ac67ae3e0519ec45486c8f33774845fe2807aca098dfc`，与同名 `.sha256`、GitHub 资产摘要及重新下载的资产一致。包内 17 个文件：两 Rust EXE、页面、11 个皮肤和 3 个企微辅助脚本；15 个页面/皮肤/脚本逐文件与工作树哈希一致，未包含日志、本机配置、会话或备份。
- [GitHub Release v1.1.13](https://github.com/zhangteng0208/AgentOpsDesk/releases/tag/v1.1.13) 已发布并标记为 latest，非草稿、非预发布，发布时间 `2026-12-25T02:32:59Z`；ZIP 与 `.sha256` 两个资产均为 `uploaded`，重新下载 ZIP 的 SHA-256 与上述摘要一致，包内新 HUD 皮肤与遥测卡标记可读。
- 包内 `AgentOpsDesk.exe`：8,929,792 字节，SHA-256 `9fd841cd79dc4b371db44b93ce3c9b9c78a0cfc30cd4b73e5ebc1171b919704f`；`AgentOpsDesk.Updater.exe`：421,376 字节，SHA-256 `ad20f9e8cdebe4b003e74d27e1eb4782af365980fcb51705f9e128f2062d5a53`。
- staged payload 以 `--smoke --root ... --config _dist\verify-v1.1.13\smoke-config.json --port 19033` 隔离运行：退出码 0，进程墙钟约 7.31 秒；日志确认自动识别自身根目录、11 个皮肤注入、页面就绪、系统/进程首轮采集、Rust IPC 与冒烟通过。未改正式配置，19033 端口已释放，10:23:40 启动的验收实例 PID 11024 仍监听 8778。
- 原生更新器 `desk-updater --example check` 回读：`currentVersion=1.1.13`、`latestVersion=1.1.13`、`available=false`、`error=null`、`assetSize=4116230`，下载与校验地址均指向 v1.1.13 正式资产。本次交付范围为提交、推送与 GitHub Release；本机已安装部署目录未切换，验收实例继续运行。

## 8. v1.1.14：CHRONOS HUD 与六项实时天气

### 界面增量

- `skin/clock-panel.js` 将原来的三栏时钟重做为 CHRONOS HUD：左栏以分段刻度、发光读数和日期轴突出本地时间；中栏放大实时温度、天气状态与体感，保留今日及未来五天高低温；右栏把月历并入同一遥测外框。宽屏基准宽度保持 786px，并适配 1440px 宽视口和减少动态效果模式。
- 天气细节改为 **3×2 六格**：湿度、风速、阵风、降水概率、气压、紫外线指数。每个指标有独立色调和单位，保留加载、无数据及采集异常状态，不用占位数值冒充实时天气。
- 暗色与亮色主题分别校正主读数、辅助标签、相邻月日期和次要说明的对比度；保留真实数据刷新、跨天更新和无障碍读屏标签。

### 验证记录

- `node --check` 遍历全部 11 个随包皮肤及隔离预览脚本通过；`git diff --check`、`cargo fmt --check`、`cargo clippy --offline --workspace --all-targets -- -D warnings` 通过。
- 隔离预览回归退出码 0，核对六项天气指标、三栏 HUD、暗/亮主题、窄高度与减少动态效果；实机 CDP 在全新启动的 WebView 中确认新样式已加载、真实 open-meteo 天气填充六格，底部三栏与周围卡片无越界或重叠。
- 发布脚本实跑 `cargo test --workspace`：`desk-app` 9 passed / 1 ignored，`desk-bridge` 73 passed，`desk-core` 6 passed，其余目标无失败用例；`cargo build --release --locked` 生成 v1.1.14 宿主与更新器。

### v1.1.14 发布物与验收

- 源码提交 `67fbc97893705c93d4f2e4f575b39d03d196cf25`（`feat: redesign chronos HUD and expose weather metrics`），已推送至 `origin/main`；标签 `v1.1.14` 指向该提交。发布说明见 `release-notes/v1.1.14.md`。
- `_dist\v1.1.14\AgentOpsDesk-win-x64.zip`：4,118,969 字节，SHA-256 `b645228bc0b68026f7787fb291d1f2e0f4b1f131c08641afbee1da65822fe97e`，与同名 `.sha256`、GitHub 资产摘要及重新下载的资产一致。包内 17 个文件：两 Rust EXE、页面、11 个皮肤和 3 个企微辅助脚本；日历与时钟两个更新皮肤的包内哈希与工作树一致，未包含日志、本机配置、会话或备份。
- [GitHub Release v1.1.14](https://github.com/zhangteng0208/AgentOpsDesk/releases/tag/v1.1.14) 已发布并标记为 latest，非草稿、非预发布，发布时间 `2026-12-25T03:54:30Z`；ZIP 与 `.sha256` 两个资产均为 `uploaded`。
- 包内 `AgentOpsDesk.exe`：8,929,792 字节，SHA-256 `4d82dff040b1b7a06e57695f44c27cb97407519766a2cb1ee7a516a908da0a53`；`AgentOpsDesk.Updater.exe`：421,376 字节，SHA-256 `cbae310d069a09844ba85aae602117671ac7da39d25a6e0088833d21c6e16387`。
- 重新下载的 ZIP 解压至 `_dist\verify-v1.1.14\extracted`，以 `--smoke --root ... --config _dist\verify-v1.1.14\smoke-config.json --port 19034` 隔离启动：退出码 0，墙钟约 6.47 秒；日志确认自动识别自身根目录、11 个皮肤注入、页面就绪、系统/进程首轮采集、Rust IPC 与冒烟通过。未改正式配置，19034 端口已释放，正式实例 PID 18668 仍独占 `127.0.0.1:8778`。
- 原生更新器 `desk-updater --example check` 回读：`currentVersion=1.1.14`、`latestVersion=1.1.14`、`available=false`、`error=null`、`assetSize=4118969`，下载与校验地址均指向 v1.1.14 正式资产。本次交付范围为提交、推送与 GitHub Release；本机已安装部署目录未切换，正式实例继续运行。

## 9. v1.1.15：GIT PULSE 单色仪表与托盘下载进度

### 界面与交互增量

- `skin/git-panel.js` 以黑白 SpaceX 仪表语言重绘 GIT PULSE：Hero 显示总提交、今日、近 7 日、单日峰值与仓库数轨道表盘；自动轮播快讯轨展示仓库、短 SHA、提交说明、作者、增删行与文件数；FLOW 用单色柱、面积线、扫描游标和日期标注呈现提交流量；RHYTHM 以星期 × 2 小时明度热图呈现节律；REPOS 以等宽单色能量条展示仓库贡献排行。全部数字沿用真实 Git 数据，保留暗色/亮色主题与减少动态效果分支。
- `rust/crates/desk-app/src/tray.rs` 新增下载百分比安全计算与进度文案，支持版本、百分比、已下载/总大小与 MB 展示；`rust/crates/desk-app/src/host.rs` 让通知栏更新项原地刷新文本与启用状态，下载阶段禁用重复触发，并在检查、无更新、失败与启动失败路径恢复可检查入口。

### 验证记录

- `git diff --check` 无空白问题；源码格式检查与 Clippy 已通过。发布脚本实跑 `cargo test --workspace`：`desk-app` 10 passed / 1 ignored，`desk-bridge` 73 passed，`desk-core` 6 passed，其余目标无失败用例；`cargo build --release --locked` 生成 v1.1.15 宿主与更新器。

### v1.1.15 发布物与验收

- Git Pulse 重设计已先行提交为 `5c4ac8a`；本次版本提交 `86299f8338a357d9939d580d6dabd2c7a85c0866`（`feat: show update download progress in tray and release v1.1.15`）包含托盘进度、变更日志、发布说明及版本号提升，已推送至 `origin/main`；远端标签 `v1.1.15` 指向该提交。发布说明见 `release-notes/v1.1.15.md`。
- `_dist\v1.1.15\AgentOpsDesk-win-x64.zip`：4,123,259 字节，SHA-256 `a0dcb7dcdd5d6c389a4a9fd6b724886113155e6c61664f7417cadb293ea36e95`，与同名 `.sha256`、GitHub 资产摘要及重新下载的资产一致。包内 17 个文件：两 Rust EXE、页面、11 个皮肤和 3 个企微辅助脚本；15 个页面/皮肤/脚本逐文件与工作树哈希一致，未包含日志、本机配置、会话或备份。
- [GitHub Release v1.1.15](https://github.com/zhangteng0208/AgentOpsDesk/releases/tag/v1.1.15) 已发布并标记为 latest，非草稿、非预发布，发布时间 `2026-12-25T07:02:33Z`；ZIP 与 `.sha256` 两个资产均为 `uploaded`。
- 包内 `AgentOpsDesk.exe`：8,934,912 字节，SHA-256 `f365897320425cc7064160edd5c6b346b90c7e16477f16c409fb32b51c651990`；`AgentOpsDesk.Updater.exe`：421,376 字节，SHA-256 `8962712c7c5922c49a13c98b46c4ca3b4f029c39585e81da3a86313f5e2d5e5b`。
- 重新下载的 ZIP 解压至 `_dist\verify-v1.1.15\extracted`，以 `--smoke --root ... --config _dist\verify-v1.1.15\smoke-config.json --port 19035` 隔离启动：退出码 0，墙钟约 5.92 秒；日志确认自动识别自身根目录、`git-panel.js`（58,527 字节）等 11 个皮肤注入、页面就绪、系统/进程首轮采集、Rust IPC 与冒烟通过。未改正式配置，19035 端口已释放；本机已安装目录未被发布脚本切换，PID 20124 继续监听 `127.0.0.1:8778`，页面根路径返回 HTTP 200（109,914 字节）。
- 重建原生更新器 `desk-updater --example check` 回读：`currentVersion=1.1.15`、`latestVersion=1.1.15`、`available=false`、`error=null`、`assetSize=4123259`，下载与校验地址均指向 v1.1.15 正式资产。

## 10. v1.1.16：更新接管时宿主的确定性退出

### 问题与修复

- 下载完成后，校验和解压准备线程报告进度到 100%，宿主调用更新器后只设置 `ControlFlow::Exit`；Tao 仍可能继续派发已经排队的代理事件，后台采集持续运行时退出被拖住，更新器约 20 秒后等待超时。此时界面已关闭，用户却看不到更新器接管。
- `rust/crates/desk-app/src/host.rs` 新增 `request_exit`：原子记录退出状态、停止业务事件派发、设置 `ControlFlow::Exit`，并在 Windows 上显式调用 `PostQuitMessage`。窗口关闭、托盘退出、更新器启动成功与隔离冒烟统一使用该路径；退出开始后回调直接返回，不再执行采集、弹窗或看门狗。

### 验证记录

- `git diff --check`、`cargo fmt --all -- --check` 通过；`cargo clippy --offline --workspace --all-targets -- -D warnings` 通过。
- `cargo test --offline --workspace --quiet` 通过：`desk-app` 10 passed / 1 ignored、`desk-bridge` 73 passed、`desk-core` 6 passed，共 89 passed、0 failed。
- 隔离原生宿主关闭回归：向真实桌面层宿主窗口发送 `WM_CLOSE`，日志 `15:26:38.939` 收到关闭请求、`15:26:38.965` 退出 `code=0`，耗时约 26ms。

### v1.1.16 发布物与验收

- 版本提交 `3467ae5f19cb26cd15bac113f1ae4b01e3abf7c3`（`fix: exit host promptly when launching updater and release v1.1.16`）包含退出修复、变更日志、发布说明与版本号提升，已推送至 `origin/main`；本地及远端标签 `v1.1.16` 指向该提交。发布说明见 `release-notes/v1.1.16.md`。
- `_dist\v1.1.16\AgentOpsDesk-win-x64.zip`：4,123,912 字节，SHA-256 `683c04cfce7b6b5f84d31d6d9bfb0c4fe99d8121d7fd2f03d095f6ebc4539e2c`，与同名 `.sha256`、GitHub 资产摘要及重新下载的资产一致。包内 17 个文件：两 Rust EXE、页面、11 个皮肤和 3 个企微辅助脚本；15 个页面/皮肤/脚本逐文件与工作树哈希一致，未包含日志、本机配置、会话或备份。
- [GitHub Release v1.1.16](https://github.com/zhangteng0208/AgentOpsDesk/releases/tag/v1.1.16) 已发布并标记为 latest，非草稿、非预发布，发布时间 `2026-12-25T07:33:42Z`；ZIP 与 `.sha256` 两个资产均为 `uploaded`。
- 包内 `AgentOpsDesk.exe`：8,939,520 字节，SHA-256 `5a69f2194cf753d384255c0acd32605c6eb70a7393595238eb12556c7aef4ee6`；`AgentOpsDesk.Updater.exe`：421,376 字节，SHA-256 `7a18288487725541799597c7a1e172174fe629e71136d99930ca62effba74d79`。
- 重新下载的 ZIP 解压至 `_dist\verify-v1.1.16\extracted`，以 `--smoke --root ... --config _dist\verify-v1.1.16\smoke-config.json --port 19036` 隔离启动：退出码 0，墙钟约 3.76 秒；日志确认自身根目录、11 个皮肤注入、页面就绪、系统/进程首轮采集、Rust IPC 与冒烟通过。未改正式配置，19036 端口已释放。
- 原生更新器 `desk-updater --example check` 回读：`currentVersion=1.1.16`、`latestVersion=1.1.16`、`available=false`、`error=null`、`assetSize=4123912`，下载与校验地址均指向 v1.1.16 正式资产。
- 本机 `D:\AgentOpsDesk\AgentOpsDesk.exe` 与 `AgentOpsDesk.Updater.exe` 已切换为发布包内对应文件并回读哈希；旧宿主备份在 `%TEMP%\AgentOpsDesk-v1.1.15-exe-rollback.exe`。宿主 `15:34:57` 启动为 PID `15504`，监听 `127.0.0.1:8778`、页面 HTTP 200（109,914 字节），进程响应正常。

## 11. v1.1.17：单色环形进程遥测与 Git 未提交提示

### 界面增量

- `skin/sysproc-panel.js` 将进程榜的 CPU 横条全部替换为环形遥测：每枚小环以真实 CPU 占比绘制白色主弧与银灰余量轨，序号位于环心，榜首带绕轨菱形卫星与追踪发丝。页脚占用条同步改为圆形仪表，随宿主每次采样更新；保留 9 个进程、原始 CPU/内存读数、380×258 尺寸及空态/错误态，颜色限定主题中的中性色变量。
- 动效保持克制：采样时弧段展开，行间有低对比扫描线，页脚与表头有短促追踪线；`prefers-reduced-motion` 下停用全部 CSS 动画与 rAF，直接显示终值。深色、浅色、空态、错误态与减少动态模式均有隔离预览。
- 工作区原有的 Git 未提交改动作为独立功能提交保留：`skin/git-panel.js` 在 GIT PULSE 仓库榜为存在未提交改动的仓库显示 `rN` 徽标，`rust/crates/desk-app/src/git.rs` 通过 `git status --porcelain=v1 --untracked-files=all` 统计已暂存、未暂存、重命名与未跟踪文件，并保留失败降级。

### 验证记录

- `node --check skin/sysproc-panel.js`、`node --check skin/git-panel.js`、`git diff --check`、`cargo fmt --all -- --check` 全部通过；`cargo clippy --offline --workspace --all-targets -- -D warnings` 通过。
- `cargo test --offline --workspace --quiet` 通过：`desk-app` 11 passed / 1 ignored（含新增 Git 工作树计数测试）、`desk-bridge` 73 passed、`desk-core` 6 passed；共 90 passed、0 failed、1 ignored。
- 隔离无头预览确认深/浅、空态、错误态与减少动态模式的几何与可读性；减少动态时无运行中的动画。实际桌面 WebView 临时经只读 CDP 复核：进程榜 380×258、9 行完整、无文本溢出或裁切；两次真实采样的 TOP1 弧值从 99.5 变为 70.4、页脚弧偏移从 61.83 变为 76.38，表头与榜首仪表均为真实数据。该诊断实例已停用，正式实例以普通参数重新启动。

### v1.1.17 发布物与验收

- Git Pulse 未提交提示先提交为 `076998deb8d0851ef4c9ce47db0e1069b7710db4`（`feat: show uncommitted files in Git Pulse`）；版本提交 `7e377c3982e2e1f66d5e7a61a22055dd7171f0b8`（`feat: ship orbital process gauges in v1.1.17`）包含环形仪表、声明式动画、变更日志、发布说明、版本号提升与发布依赖更新。两次提交均已推送至 `origin/main`；本地及远端标签 `v1.1.17` 解引用至版本提交。发布说明见 `release-notes/v1.1.17.md`。
- `_dist\v1.1.17\AgentOpsDesk-win-x64.zip`：4,124,386 字节，SHA-256 `1bc65dfd5fd63d0b909f711abdce06d50ac6affd40f26c815513ff6a20f3ae84`，与同名 `.sha256`、GitHub 资产摘要及重新下载的资产一致。包内 17 个文件：两 Rust EXE、页面、11 个皮肤和 3 个企微辅助脚本；15 个页面/皮肤/脚本逐文件与工作树哈希一致，未包含日志、本机配置、会话或备份。
- [GitHub Release v1.1.17](https://github.com/zhangteng0208/AgentOpsDesk/releases/tag/v1.1.17) 已发布并标记为 latest，非草稿、非预发布，发布时间 `2026-12-25T08:40:47Z`；ZIP 与 `.sha256` 两个资产均为 `uploaded`。发布说明正文包含环形进程遥测与 Git 未提交提示两节。
- 包内 `AgentOpsDesk.exe`：8,936,960 字节，SHA-256 `62688832b632dd8977daaab50da2fd4404e95ba4300b22f46c715205c9f05d19`；`AgentOpsDesk.Updater.exe`：421,376 字节，SHA-256 `0a12e9bcfd72002ef63b1d6f592b20c66d6745adf4cb9699f310135587e8fff5`。
- 重新下载的 ZIP 解压至 `_dist\verify-v1.1.17\extracted`，以 `--smoke --root ... --config _dist\verify-v1.1.17\smoke-config.json --port 19038` 隔离启动：退出码 0，墙钟 8.75 秒；日志确认 11 个皮肤注入（含 `sysproc-panel.js` 25,043 字节、`git-panel.js` 59,153 字节）、页面就绪、系统/进程首轮采集、Rust IPC 与冒烟通过，宿主退出 code=0。19038 端口已释放，未改正式配置。
- 重建原生更新器 `cargo run --offline -p desk-updater --example check` 回读：`currentVersion=1.1.17`、`latestVersion=1.1.17`、`available=false`、`error=null`、`assetSize=4124386`，下载与校验地址均指向 v1.1.17 正式资产，release notes 与本版一致。
- 本次交付范围为提交、推送与 GitHub Release；发布脚本未切换本机安装的二进制。正式实例 PID `19032` 以无调试参数运行并保持监听 `127.0.0.1:8778`；工作区皮肤已由该实例载入，安装根目录 EXE 保持原版本。文档与版本元数据提交后工作区干净。

## 12. v1.1.18：修复更新停在 100% 与滞留宿主恢复

### 根因与修复

- 用户反馈托盘停在「正在下载更新 v1.1.17 · 100%」。更新日志显示更新器已启动，但等待旧版主程序退出 20 秒后以「更新器异常终止：等待旧版主程序退出超时」、退出码 90 结束。旧宿主只设置退出标志并发出退出请求，仍可能继续处理排队事件，导致安装目录的 EXE 锁未释放。
- `rust/crates/desk-app/src/host.rs` 的 `UpdateStaged` 成功分支在更新器进程已启动后直接以 `std::process::exit(0)` 终止宿主，确保自身释放 EXE 锁；更新器已通过脱离作业启动，可继续更新。日志仍在退出前逐行刷新。
- `rust/crates/desk-updater/src/main.rs` 保留 20 秒优雅等待，并区分「已经退出」「仍在运行」「打开进程失败」；旧宿主已退出或 PID 已失效时直接继续。若 20 秒后仍存活，则记录警告、请求结束该滞留宿主并等待确认回收，再处理校验通过的更新。失败路径仍使用既有回滚和日志。

### 验证记录

- `cargo fmt --all -- --check`、`git diff --check`、`cargo clippy --offline --workspace --all-targets -- -D warnings` 全部通过。
- `cargo test --offline --workspace --quiet`：`desk-app` 11 passed / 1 ignored、`desk-bridge` 73 passed、`desk-core` 6 passed、`desk-updater` 1 passed，共 91 passed、0 failed、1 ignored。新增 Windows 用例启动故意不退出且不响应正常关闭的进程，验证 50ms 等待超时、结束请求成功、进程可被等待回收。
- 独立隔离目录集成验证：以不响应正常关闭的替身旧宿主、有效测试载荷和旧目标文件运行真实 release 更新器；等待 20 秒后记录「旧版主程序 20 秒内未退出，结束滞留宿主」，继续完成文件替换、旧文件备份、启动新版替身、3 秒存活确认并退出 code=0。总耗时 23.09 秒，旧宿主已结束，目标文件与新皮肤替换正确，备份内容与原文件一致。夹具位于忽略的 `_preview/updater-recovery/`，不进入发布包。

### v1.1.18 发布物与本机验收

- 版本提交 `9d12e50b91158c7204ff5e25da42afea57471294`（`fix: complete update handoff when tray stays at 100%`），含宿主退出修复、更新器超时恢复、Windows 回归用例、版本元数据、更新日志与发布说明；已推送至 `origin/main`，标签 `v1.1.18` 已推送。发布说明见 [`release-notes/v1.1.18.md`](../../release-notes/v1.1.18.md)。
- [GitHub Release v1.1.18](https://github.com/zhangteng0208/AgentOpsDesk/releases/tag/v1.1.18) 已发布并标记为 latest，非草稿、非预发布，发布时间 `2026-12-25T09:04:48Z`，ZIP 与 `.sha256` 两个资产均为 `uploaded`。
- ZIP 为 4,125,562 字节，SHA-256 `a633ca8baa41de5f666d87e87e39531c09870698ccc27a7bb0a6250f6a902cc8`，与 sidecar、GitHub 资产摘要及重新下载文件一致。重新下载并解压至 `_dist/verify-v1.1.18/extracted`，共 17 个文件，全部与发布暂存载荷哈希一致：两个 EXE、页面、11 个皮肤与 3 个企微脚本；没有本机配置、会话、日志或备份。
- 包内 `AgentOpsDesk.exe`：8,936,448 字节，SHA-256 `49c597f031cf3fedcd88f0e719d3486bae441e2208809fbc129154491ed5892f`；`AgentOpsDesk.Updater.exe`：425,472 字节，SHA-256 `c55206ce9fca558cd128106887f45f9ed605607abd96e3943dea7652d563a6fb`。
- 重新下载包以 `--smoke --root _dist/verify-v1.1.18/extracted --config _dist/verify-v1.1.18/smoke-config.json` 隔离启动：退出码 0，墙钟 12.67 秒，端口 19039；日志确认 11 个皮肤注入、页面就绪、首轮系统/进程采集完成、Rust IPC 就绪、宿主退出 code=0，临时端口已释放。隔离配置只用于验收，未改正式配置。
- 原生更新器 `cargo run --offline -p desk-updater --example check` 回读：`currentVersion=1.1.18`、`latestVersion=1.1.18`、`available=false`、`error=null`、`assetSize=4125562`；下载、校验与发布说明均指向 v1.1.18。
- 本机测试前已无 AgentOpsDesk 进程。将旧安装根目录两个 EXE 备份到 `%TEMP%\AgentOpsDesk-stuck-before-v1.1.18-20261225-170519.exe` 与 `%TEMP%\AgentOpsDesk.Updater-stuck-before-v1.1.18-20261225-170519.exe` 后，安装以上已验哈希的 v1.1.18 二进制。普通启动 PID `22204`，启动时间 17:05:19，健康且 `Responding=True`；`127.0.0.1:8778` 归属该 PID，日志确认皮肤注入、页面就绪、系统/进程/天气/Git/用量首轮采集成功。此次已实际替换本机旧宿主，修复后续重启闭环；本次未在正式实例上重新触发一次远端下载。
