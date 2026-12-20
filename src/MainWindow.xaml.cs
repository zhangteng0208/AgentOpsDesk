using System.Diagnostics;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;

namespace AgentOpsDesk;

public partial class MainWindow : Window
{
    private readonly AppConfig _cfg;
    private readonly BridgeProcess _bridge = new();
    private readonly DispatcherTimer _watchdog = new() { Interval = TimeSpan.FromSeconds(4) };
    private readonly DispatcherTimer _usage = new();
    private readonly CancellationTokenSource _cts = new();
    private readonly int _msgTaskbarCreated = DesktopLayer.RegisterWindowMessage("TaskbarCreated");

    private UsageFeed? _feed;
    private bool _panelChecked;
    private readonly DispatcherTimer _sys = new();
    private SysMonitor? _mon;
    private readonly DispatcherTimer _git = new();
    private GitConfig _gitCfg = new();
    private GitFeed? _gitFeed;
    private int _gitBusy;
    private int _sysLogged;

    private readonly DispatcherTimer _proc = new();
    private ProcFeed? _procFeed;
    private int _procBusy;
    private int _procLogged;

    private readonly DispatcherTimer _weather = new();
    private WeatherFeed? _weatherFeed;
    private int _weatherBusy;
    private int _weatherLogged;

    private readonly UpdateService _updateSvc = new();
    private readonly DispatcherTimer _updateTimer = new() { Interval = TimeSpan.FromHours(6) };
    private CancellationTokenSource? _updateOperationCts;
    private UpdateInfo? _latestUpdate;
    private DownloadedUpdate? _downloadedUpdate;
    private UpdateUiState _updateState = UpdateUiState.Idle;
    private string? _updateNotifiedVersion;
    private bool _exitingForUpdate;

    private TrayIcon? _tray;
    private List<MonitorSlot> _monitors = new();
    private IntPtr _hwnd = IntPtr.Zero;
    private IntPtr _host = IntPtr.Zero;
    private bool _closing;
    private bool _hidden;
    private int _bridgeRestarts;
    private int _reattachAttempts;

    public MainWindow(AppConfig cfg)
    {
        _cfg = cfg;
        InitializeComponent();
        Loaded += OnLoaded;
        _watchdog.Tick += OnWatchdogTick;
        _usage.Tick += (_, _) => _ = RefreshUsageAsync();
        _git.Tick += (_, _) => _ = RefreshGitAsync();
        _updateTimer.Tick += (_, _) => _ = CheckForUpdatesAsync(false);
    }

    private (int x, int y, int w, int h) TargetBox => DesktopLayer.Bounds(_cfg.Monitor, _monitors);

    /// <summary>重新枚举显示器，并把结果同步到托盘菜单。</summary>
    private void RefreshMonitors()
    {
        _monitors = DesktopLayer.ListMonitors();
        foreach (var m in _monitors)
            Log.Info($"显示器 {m.Index}：{m.Label}  区域=({m.X},{m.Y}) {m.W}×{m.H}  主屏={m.Primary}");
        _tray?.SetMonitorMenu(_monitors, _cfg.Monitor);
    }

    /// <summary>托盘里换了贴附的屏幕：改配置、立即落盘、马上重新铺。</summary>
    private void PickMonitor(string key)
    {
        if (string.Equals(_cfg.Monitor, key, StringComparison.OrdinalIgnoreCase)) return;
        _cfg.Monitor = key;
        _cfg.Save();
        RefreshMonitors();
        Log.Info($"已切换到显示器「{key}」，重新铺满");
        ApplyDesktopMode();
    }

    /* ---------------- 窗口生命周期 ---------------- */

    protected override void OnSourceInitialized(EventArgs e)
    {
        base.OnSourceInitialized(e);
        _hwnd = new WindowInteropHelper(this).Handle;
        HwndSource.FromHwnd(_hwnd)?.AddHook(WndProc);

        RefreshMonitors();

        // 启动画面也用配置里的名字
        SplashTitle.Text = string.IsNullOrWhiteSpace(_cfg.Title) ? "Agent Ops" : _cfg.Title;

        // 不进任务栏、不进 Alt+Tab；桌面层窗口不该抢走你当前应用的焦点
        DesktopLayer.MakeToolWindow(_hwnd, _cfg.NoActivate);
        DesktopLayer.Resize(_hwnd, TargetBox);

        Log.Info($"主窗口创建完成 hwnd=0x{_hwnd.ToInt64():X} 目标屏={_cfg.Monitor} 桌面层={_cfg.DesktopLayer} 不抢焦点={_cfg.NoActivate}");
    }

    private async void OnLoaded(object sender, RoutedEventArgs e)
    {
        SetupTray();
        RefreshMonitors();
        await BootAsync();
        await OpenCityDialogIfRequestedAsync();
    }

    /// <summary>
    /// 调试入口：设了 AO_SHOW_CITY_DIALOG=1 就在启动后自动弹出「天气城市」窗口。
    /// 托盘右键菜单得靠人点，自动截图验收时够不着，留这个口子给无头验证用。
    /// </summary>
    private async Task OpenCityDialogIfRequestedAsync()
    {
        if (Environment.GetEnvironmentVariable("AO_SHOW_CITY_DIALOG") != "1") return;
        await Task.Delay(2500);
        PickWeatherCity();
    }

    private async Task BootAsync()
    {
        try
        {
            SetStatus("正在启动数据桥服务…");
            var port = await _bridge.EnsureRunningAsync(_cfg, _cts.Token);
            _bridge.Exited += OnBridgeExited;

            SetStatus("正在准备内嵌浏览器…");
            await InitWebAsync();

            // ?theme=dark：页面不持久化主题，初始值只由 prefers-color-scheme 决定（跟着系统走，
            // 系统是浅色时启动就变成「纸面」）。用页面自带的这个入口把启动状态钉在夜间，
            // 页面右上角的按钮之后仍然可以切到纸面。
            var url = _bridge.BaseUrl + "?theme=dark" +
                      (string.IsNullOrWhiteSpace(_cfg.Source) ? "" : "&source=" + Uri.EscapeDataString(_cfg.Source));
            SetStatus("正在加载大屏 " + url);
            Log.Info("开始加载 " + url);
            Web.CoreWebView2.Navigate(url);
        }
        catch (Exception ex)
        {
            Log.Error("启动失败", ex);
            SetStatus("启动失败：" + ex.Message + "（托盘右键 → 查看日志）");
        }
    }

    private async Task InitWebAsync()
    {
        var userData = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "AgentOpsDesk", "WebView2");
        Directory.CreateDirectory(userData);

        // 桌面层窗口长期处于「被别的窗口盖住」的状态，Chromium 默认会把这种页面的
        // 定时器降频、甚至冻结渲染 —— 大屏就不动了。这几个开关必须关掉。
        var args = string.Join(' ',
            "--no-first-run",
            "--disable-features=msWebOOUI,msPdfOOUI",
            "--disable-background-timer-throttling",
            "--disable-backgrounding-occluded-windows",
            "--disable-renderer-backgrounding",
            "--autoplay-policy=no-user-gesture-required");

        var env = await CoreWebView2Environment.CreateAsync(null, userData, new CoreWebView2EnvironmentOptions(args));
        await Web.EnsureCoreWebView2Async(env);

        var s = Web.CoreWebView2.Settings;
        s.AreDefaultContextMenusEnabled = false;
        s.IsStatusBarEnabled = false;
        s.AreBrowserAcceleratorKeysEnabled = false;
        s.IsZoomControlEnabled = false;
        s.IsPasswordAutosaveEnabled = false;
        s.IsGeneralAutofillEnabled = false;

        Web.CoreWebView2.NavigationCompleted += OnNavigationCompleted;
        Web.CoreWebView2.ProcessFailed += (_, ev) => Log.Error($"内嵌浏览器进程异常：{ev.ProcessFailedKind}");

        // 配色走「注入 CSS 变量覆盖」，不动 app\index.html（见 Palettes.cs）。
        // 注册在文档创建阶段：页面首次绘制前变量就换好了，不会先闪一下原版绿色。
        var palette = Palettes.Get(_cfg.Palette);
        await Web.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(Palettes.Script(palette));
        // 标题（品牌名）同理：注入替换，不动 app\index.html
        await Web.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(Branding.Script(_cfg.Title, _cfg.Subtitle));

        // git 配置必须在皮肤注入之前读出来：下面要告诉 git-panel.js「这一块显不显示」。
        // 开关和仓库清单存在同一个 git-repos.json 里，所以只能先读一次配置，后面复用这一份。
        try
        {
            _gitCfg = GitConfig.Load();
        }
        catch (Exception e)
        {
            Log.Warn("读取 git-repos.json 失败，先按默认值走：" + e.Message);
            _gitCfg = new GitConfig();
        }

        // GIT 提交模块的显示开关。写在皮肤之前注入，皮肤起来就知道挂不挂，
        // 否则首帧会先闪出卡片再消失。页面运行期改开关走 __AO_GIT_SET_SHOW__，不用 reload。
        await Web.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(
            "window.__AO_GIT_SHOW__=" + (_gitCfg.ShowPanel ? "true" : "false") + ";");

        // 没配 UsageCmd（没有数据源）时，用量卡片整块不挂：留着只会一直停在
        // 「正在读取套餐用量…」，看着像卡死。和 GIT 开关一样在皮肤之前注入。
        await Web.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(
            "window.__AO_USAGE_DISABLED__=" +
            (string.IsNullOrWhiteSpace(_cfg.UsageCmd) ? "true" : "false") + ";");

        // 托盘是在 BootAsync 之前建的，那时 _gitCfg 还是默认值（仓库为空、勾选默认开）。
        // 配置读进来之后立刻重刷一次，菜单里的仓库清单和「显示 GIT 提交模块」的勾选才对得上。
        SyncGitMenu();

        // 皮肤目录：所有页面补丁都放这里（自己建 DOM、自己画、自己挪位置），宿主只负责按序注入。
        // 放在皮肤目录而不是 app\，是为了让上游页面更新时不会把这些补丁冲掉；
        // 按文件名排序注入，需要先后依赖时用 01-、02- 这样的前缀。
        var skins = Array.Empty<string>();
        if (Directory.Exists(_cfg.SkinDirFull))
        {
            skins = Directory.GetFiles(_cfg.SkinDirFull, "*.js");
            Array.Sort(skins, StringComparer.Ordinal);
        }
        if (skins.Length == 0)
        {
            Log.Info("皮肤目录里没有脚本，跳过注入：" + _cfg.SkinDirFull);
        }
        foreach (var f in skins)
        {
            var js = await File.ReadAllTextAsync(f);
            await Web.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(js);
            Log.Info($"皮肤已注入：{Path.GetFileName(f)}（{js.Length} 字节）");
        }

        // 数据源：跑 config.json 里的 UsageCmd（输出额度 JSON，形状由数据源决定）
        if (string.IsNullOrWhiteSpace(_cfg.UsageCmd))
        {
            Log.Info("配置里 UsageCmd 为空，不启动用量查询");
        }
        else
        {
            _feed = new UsageFeed(_cfg.UsageCmd);
            _usage.Interval = TimeSpan.FromMinutes(Math.Clamp(_cfg.UsageMin, 1, 1440));
            Log.Info($"用量查询已就绪：每 {_usage.Interval.TotalMinutes:0} 分钟跑一次 `{_cfg.UsageCmd}`");
        }

        if (_cfg.SysSec <= 0)
        {
            Log.Info("配置里 SysSec 为 0，不启动本机监控采样");
        }
        else
        {
            _mon = new SysMonitor(_cfg.SysSec);
            _sys.Interval = TimeSpan.FromSeconds(Math.Clamp(_cfg.SysSec, 1, 60));
            _sys.Tick += (_, _) => _ = RefreshSysAsync();
            Log.Info($"本机监控已就绪：每 {_sys.Interval.TotalSeconds:0} 秒采一次（CPU / 内存 / 网络；盘符每 15 秒）");
        }

        // ---- 活动进程采集 ----
        try
        {
            _procFeed = new ProcFeed();
            _proc.Interval = TimeSpan.FromSeconds(3);
            _proc.Tick += (_, _) => _ = RefreshProcAsync();
            Log.Info($"进程采集已就绪：每 {_proc.Interval.TotalSeconds:0} 秒一次（{Environment.ProcessorCount} 核）");
        }
        catch (Exception e)
        {
            Log.Warn("进程采集初始化失败：" + e.Message);
        }

        // ---- git 提交采集 ----
        try
        {
            // 配置在上面注入皮肤之前就读好了（显示开关要用），这里只挂定时器。
            _gitFeed = new GitFeed(_gitCfg);
            _git.Interval = TimeSpan.FromSeconds(Math.Clamp(_gitCfg.IntervalSec, 20, 3600));
            if (_gitCfg.Enabled && _gitCfg.Repos.Count > 0)
            {
                _git.Start();
                Log.Info($"Git 采集已就绪：{_gitCfg.Repos.Count} 个仓库，每 {_git.Interval.TotalSeconds:0} 秒一次");
            }
            else
            {
                Log.Info("Git 采集待命：还没添加仓库（托盘 → Git 仓库 → 添加仓库）");
            }
            Log.Info(_gitCfg.ShowPanel
                ? "GIT 提交模块：大屏显示"
                : "GIT 提交模块：大屏不显示（采集照旧跑，托盘 → Git 仓库 可切回来）");
        }
        catch (Exception e)
        {
            Log.Warn("Git 采集初始化失败：" + e.Message);
        }

        // ---- 天气（CLOCK 看板右半）----
        try
        {
            _weatherFeed = new WeatherFeed(_cfg);
            if (_cfg.WeatherMin <= 0)
            {
                Log.Info("配置里 WeatherMin 为 0，不启动天气采集（仍可托盘手动刷新）");
            }
            else
            {
                _weather.Interval = TimeSpan.FromMinutes(Math.Clamp(_cfg.WeatherMin, 1, 720));
                _weather.Tick += (_, _) => _ = RefreshWeatherAsync();
                var where = string.IsNullOrWhiteSpace(_cfg.WeatherCity)
                    ? "还没选城市（托盘 → 天气城市）"
                    : _cfg.WeatherProvince + _cfg.WeatherCity;
                Log.Info($"天气已就绪：{where}，每 {_weather.Interval.TotalMinutes:0} 分钟刷新");
            }
        }
        catch (Exception e)
        {
            Log.Warn("天气初始化失败：" + e.Message);
        }

        Log.Info("WebView2 初始化完成，用户数据目录 " + userData);
        Log.Info($"夜间配色已就绪：{palette.Label}（只覆盖夜间主题，纸面主题不受影响）");
        Log.Info($"标题已就绪：{_cfg.Title}{(string.IsNullOrWhiteSpace(_cfg.Subtitle) ? "" : " / " + _cfg.Subtitle)}");
    }

    private async void OnNavigationCompleted(object? sender, CoreWebView2NavigationCompletedEventArgs e)
    {
        if (!e.IsSuccess)
        {
            Log.Error($"大屏加载失败：{e.WebErrorStatus}");
            if (e.WebErrorStatus is CoreWebView2WebErrorStatus.CannotConnect
                or CoreWebView2WebErrorStatus.ConnectionAborted
                or CoreWebView2WebErrorStatus.ServerUnreachable)
            {
                SetStatus("桥接服务暂时不可达，2 秒后重试…");
                await Task.Delay(2000);
                if (!_closing && Web.CoreWebView2 is not null)
                {
                    try { Web.CoreWebView2.Reload(); } catch { }
                }
            }
            else
            {
                SetStatus("大屏加载失败：" + e.WebErrorStatus);
            }
            return;
        }

        Splash.Visibility = Visibility.Collapsed;
        Log.Info("大屏加载完成");

        // 兜底再注入一次：文档创建脚本已经换好变量了，这一步保证画布也按新配色重绘
        await ApplyOverridesAsync();

        // 左侧用量面板：先补一次数据（页面刚加载完时皮肤是空的），再按配置的间隔定时刷新
        _ = RefreshUsageAsync();
        if (_feed is not null) _usage.Start();

        // 本机监控：同样先补一次（重载后皮肤是空的），再按 SysSec 秒定时采
        _ = RefreshSysAsync();
        if (_mon is not null) _sys.Start();

        // 活动进程：3 秒一拍，首帧自己补 220ms 基线间隔
        if (_procFeed is not null) { _ = RefreshProcAsync(); _proc.Start(); }

        // git：先补一次（重载后皮肤是空的），采集本身由 _git 定时器驱动
        if (_gitCfg.Enabled && _gitCfg.Repos.Count > 0) _ = RefreshGitAsync();

        // 天气：同样先补一次，CLOCK 上的天气块立刻有数；之后按 WeatherMin 分钟刷
        if (_weatherFeed is not null) _ = RefreshWeatherAsync();
        if (_cfg.WeatherMin > 0 && _weatherFeed is not null) _weather.Start();

        // 等窗口真正可见、布局落定之后再嵌进桌面，否则容易嵌出个零尺寸的窗口
        await Task.Delay(500);
        if (_closing) return;
        ApplyDesktopMode();
        _watchdog.Start();
    }

    /* ---------------- 桌面层 ---------------- */

    private void ApplyDesktopMode()
    {
        if (!DesktopLayer.IsAlive(_hwnd)) return;
        var box = TargetBox;
        Log.Info($"目标屏幕「{_cfg.Monitor}」→ 区域 ({box.x},{box.y}) {box.w}×{box.h}");
        DesktopLayer.Resize(_hwnd, box);

        if (!_cfg.DesktopLayer)
        {
            DesktopLayer.Detach(_hwnd, box);
            return;
        }

        _host = _cfg.Interactive ? DesktopLayer.FindIconTopHost() : DesktopLayer.FindWallpaperHost();
        if (DesktopLayer.Attach(_hwnd, _host, box))
        {
            _reattachAttempts = 0;
            return;
        }

        // 嵌不进去（系统版本差异 / Explorer 状态异常）时退一步：压到 z 序最底，
        // 效果接近「贴着桌面」，同时看门狗还会继续尝试真正嵌进去。
        DesktopLayer.SendToBottom(_hwnd, box);
    }

    private void OnWatchdogTick(object? sender, EventArgs e)
    {
        if (_closing) return;

        // 窗口被连坐销毁了 —— 只能是宿主（Explorer）重启导致的。自己重开一份。
        if (!DesktopLayer.IsAlive(_hwnd))
        {
            Log.Warn("主窗口已不存在（多半是 Explorer 重启），拉起新实例后退出当前进程");
            SelfRelaunch();
            return;
        }

        if (!_cfg.DesktopLayer) return;

        if (!DesktopLayer.IsAttachedTo(_hwnd, _host))
        {
            if (++_reattachAttempts <= 3 || _reattachAttempts % 20 == 0)
                Log.Warn($"桌面层归属丢失（第 {_reattachAttempts} 次），重新嵌入");
            ApplyDesktopMode();
            return;
        }

        // 交互模式下窗口必须一直待在 Progman 子窗口的最上面。Explorer 有时会把图标层再提上来，
        // 那会让点击又被图标层截走 —— 悄悄重提一次即可，不必重新挂。
        if (_cfg.Interactive && !DesktopLayer.IsTopmostChild(_hwnd, _host))
        {
            Log.Warn("大屏被桌面图标层压住了，重新提到最上面");
            DesktopLayer.RaiseToTop(_hwnd);
        }
    }

    /// <summary>本进程已经失去窗口，让系统上再出现一份全新的自己，然后退出。</summary>
    private void SelfRelaunch()
    {
        _closing = true;
        try
        {
            var exe = Environment.ProcessPath;
            if (!string.IsNullOrEmpty(exe))
            {
                Process.Start(new ProcessStartInfo(exe)
                {
                    WorkingDirectory = AppContext.BaseDirectory,
                    UseShellExecute = true,
                });
                Log.Info("已拉起新实例：" + exe);
            }
        }
        catch (Exception e)
        {
            Log.Error("拉起新实例失败", e);
        }
        Application.Current.Shutdown(3);
    }

    /* ---------------- 桥接服务看护 ---------------- */

    private void OnBridgeExited()
    {
        // 这个事件来自后台线程，碰 UI 之前先切回来
        Dispatcher.BeginInvoke(new Action(async () =>
        {
            if (_closing) return;
            if (!_bridge.Owned)
            {
                Log.Info("桥接服务是复用的（不是本程序拉起），它退了本程序不做处理");
                return;
            }
            if (++_bridgeRestarts > 5)
            {
                Log.Error("桥接服务反复退出，已放弃自动重启");
                SetStatus("数据桥服务反复退出，请查看日志");
                return;
            }

            Log.Warn($"桥接服务意外退出，2 秒后尝试第 {_bridgeRestarts} 次拉起");
            await Task.Delay(2000);
            if (_closing) return;

            try
            {
                await _bridge.EnsureRunningAsync(_cfg, _cts.Token);
                Log.Info("桥接服务已恢复");
                Web.CoreWebView2?.Reload();
            }
            catch (Exception e)
            {
                Log.Error("重新拉起桥接服务失败", e);
            }
        }));
    }

    /* ---------------- 消息钩子 ---------------- */

    private IntPtr WndProc(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam, ref bool handled)
    {
        if (msg == _msgTaskbarCreated)
        {
            // Explorer 重启后托盘区是新的，得重新登记，否则图标就消失了
            Log.Info("收到 TaskbarCreated，重新登记托盘图标");
            _tray?.Refresh();
        }
        else if (msg == DesktopLayer.WM_DISPLAYCHANGE)
        {
            Log.Info("显示器配置发生变化，重新铺满并重贴桌面");
            Dispatcher.BeginInvoke(new Action(() =>
            {
                RefreshMonitors();
                DesktopLayer.Resize(_hwnd, TargetBox);
                if (_cfg.DesktopLayer) ApplyDesktopMode();
            }));
        }
        return IntPtr.Zero;
    }

    /* ---------------- 托盘 ---------------- */

    /// <summary>托盘里显示的标题：用配置里的品牌名，留空则退回程序原名。</summary>
    private string TrayTitle => string.IsNullOrWhiteSpace(_cfg.Title)
        ? "Agent Ops 调度大屏"
        : _cfg.Title + " · 调度大屏";

    private void SetupTray()
    {
        _tray = new TrayIcon
        {
            AppTitle = TrayTitle,
            OnReload = () =>
            {
                Log.Info("托盘：重新加载页面");
                Web.CoreWebView2?.Reload();
            },
            OnReattach = () =>
            {
                Log.Info("托盘：重新贴回桌面");
                ApplyDesktopMode();
            },
            OnToggleVisible = () =>
            {
                _hidden = !_hidden;
                DesktopLayer.SetVisible(_hwnd, !_hidden);
                Log.Info("托盘：" + (_hidden ? "已隐藏" : "已显示"));
            },
            OnOpenFolder = () => OpenWithShell(AppContext.BaseDirectory),
            OnPickMonitor = PickMonitor,
            OnToggleInteractive = ToggleInteractive,
            OnPickPalette = PickPalette,
            OnAddGitRepo = AddGitRepo,
            OnRemoveGitRepo = RemoveGitRepo,
            OnGitRefresh = () => _ = RefreshGitAsync(),
            OnToggleGitPanel = ToggleGitPanel,
            OnOpenGitRepo = p => OpenWithShell(p),
            OnPickWeather = PickWeatherCity,
            OnWeatherRefresh = () => _ = RefreshWeatherAsync(),
            OnClearWeather = ClearWeather,
            OnUpdate = () => _ = HandleTrayUpdateAsync(),
            OnOpenRelease = OpenLatestRelease,
            OnOpenLog = () => OpenWithShell(Log.Path),
            OnExit = () =>
            {
                Log.Info("托盘：退出");
                Close();
            },
        };
        _tray.Show();
        SyncGitMenu();
        _tray.SetWeatherMenu(_cfg.WeatherProvince, _cfg.WeatherCity);
        _tray.SetInteractiveChecked(_cfg.Interactive);
        _tray.SetPaletteMenu(Palettes.Get(_cfg.Palette).Key);
        _tray.SetUpdateStatus("检查更新", $"当前版本 v{_updateSvc.CurrentVersion} · 点击从 GitHub 检查正式版更新");
        _updateTimer.Start();
        _ = AutoCheckForUpdatesAsync();
    }

    /// <summary>
    /// 交互模式决定大屏挂在图标层之上还是之下，这是本程序最核心的一处取舍，
    /// 所以做成托盘里随手可切，而不是只留在配置里。
    /// </summary>
    private void ToggleInteractive()
    {
        _cfg.Interactive = !_cfg.Interactive;
        // 可交互 = 要能点下拉框；而下拉弹层要求窗口能拿到焦点，
        // 所以打开交互时顺带把「不抢焦点」关掉，否则按钮能点、下拉框照样点不出来。
        if (_cfg.Interactive && _cfg.NoActivate)
        {
            _cfg.NoActivate = false;
            DesktopLayer.MakeToolWindow(_hwnd, false);
            Log.Info("为了让下拉框能弹出，已关闭「不抢焦点」");
        }
        _cfg.Save();
        _tray?.SetInteractiveChecked(_cfg.Interactive);
        Log.Info(_cfg.Interactive
            ? "切换为「鼠标可交互」：挂在图标层之上，按钮和下拉框可点，本屏桌面图标会被盖住"
            : "切换为「桌面图标优先」：挂在壁纸层，桌面图标恢复可见可用，但大屏点不动");
        ApplyDesktopMode();
    }

    /// <summary>
    /// 托盘：换夜间配色。只覆盖 CSS 变量，注入后画面立刻重绘，不用重新加载页面。
    /// </summary>
    /// <summary>托盘：选一个文件夹加进 git 列表。</summary>
    private void AddGitRepo()
    {
        using var dlg = new System.Windows.Forms.FolderBrowserDialog
        {
            Description = "选择一个 git 仓库文件夹（里面要有 .git）",
            UseDescriptionForTitle = true,
            ShowNewFolderButton = false,
        };
        if (dlg.ShowDialog() != System.Windows.Forms.DialogResult.OK) return;

        var (ok, why) = _gitCfg.Add(dlg.SelectedPath);
        Log.Info($"托盘：添加 git 仓库「{dlg.SelectedPath}」→ {why}");
        if (ok)
        {
            if (_gitCfg.Repos.Count == 1) _git.Start();
            SyncGitMenu();
            _ = RefreshGitAsync();
        }
        else
        {
            System.Windows.MessageBox.Show(why, "添加 git 仓库", MessageBoxButton.OK, MessageBoxImage.Information);
        }
    }

    /// <summary>托盘：移除一个仓库。</summary>
    private void RemoveGitRepo(string path)
    {
        _gitCfg.Remove(path);
        Log.Info($"托盘：移除 git 仓库「{path}」");
        SyncGitMenu();
        _ = RefreshGitAsync();
    }

    /// <summary>把当前仓库列表刷到托盘菜单上；状态一栏暂时留空，等采集结果回来再补。</summary>
    private void SyncGitMenu()
    {
        var rows = _gitCfg.Repos
            .Select(p =>
            {
                var name = System.IO.Path.GetFileName(p.TrimEnd('\\', '/'));
                return (Path: p, Label: string.IsNullOrEmpty(name) ? p : name, State: "");
            })
            .ToList();
        // 勾选状态跟着配置现算：菜单每次都是重建的，所以改了开关只要再调一次这个方法。
        _tray?.SetGitMenu(rows, _gitCfg.ShowPanel);
    }

    /// <summary>
    /// 托盘：GIT 提交模块在大屏上显示 / 不显示。
    ///
    /// 只动「显示」这一层，采集链路完全不动 —— git log 照旧按间隔跑，托盘里的仓库列表、
    /// 立即刷新照样可用；切回来时卡片立刻有数据，不用等下一轮轮询。
    /// 页面不重新加载：皮肤（git-panel.js）自己挂 / 卸卡片，CLOCK 也顺手收回那一列的宽度。
    /// </summary>
    private void ToggleGitPanel()
    {
        _gitCfg.ShowPanel = !_gitCfg.ShowPanel;
        _gitCfg.Save();
        SyncGitMenu();
        Log.Info(_gitCfg.ShowPanel
            ? "托盘：大屏显示 GIT 提交模块"
            : "托盘：大屏收起 GIT 提交模块（采集继续，仓库列表仍可用）");
        _ = ApplyGitPanelAsync();
    }

    /// <summary>把显示开关推给页面。页面里没有皮肤时回 "no-skin"，只留日志不报错。</summary>
    private async Task ApplyGitPanelAsync()
    {
        if (Web.CoreWebView2 is null) return;
        var on = _gitCfg.ShowPanel ? "true" : "false";
        try
        {
            var r = await Web.CoreWebView2.ExecuteScriptAsync(
                "window.__AO_GIT_SHOW__=" + on + ";" +
                "(window.__AO_GIT_SET_SHOW__?String(window.__AO_GIT_SET_SHOW__(" + on + ")):'no-skin')");
            Log.Info($"GIT 提交模块显示={(_gitCfg.ShowPanel ? "开" : "关")}：{(r ?? "").Trim('"')}");
        }
        catch (Exception e)
        {
            Log.Warn("切换 GIT 提交模块显示失败：" + e.Message);
        }
    }

    /// <summary>
    /// 托盘：选天气城市。
    ///
    /// 城市有几百个，全塞进托盘菜单会拖成一根长条，所以走一个两格对话框：
    /// 省份下拉 + 城市下拉（可编辑）。表里没有的县市直接打字也认 ——
    /// 经纬度不由这张表决定，交给 open-meteo 的地理编码现查，查完回写配置缓存。
    /// </summary>
    private void PickWeatherCity()
    {
        var ink = new SolidColorBrush(Color.FromRgb(0x1B, 0x24, 0x30));
        var mute = new SolidColorBrush(Color.FromRgb(0x66, 0x70, 0x7E));

        var win = new Window
        {
            Title = "天气城市",
            Width = 360,
            SizeToContent = SizeToContent.Height,
            WindowStartupLocation = WindowStartupLocation.CenterScreen,
            ResizeMode = ResizeMode.NoResize,
            ShowInTaskbar = false,
            Topmost = true,
        };

        var root = new StackPanel { Margin = new Thickness(18, 16, 18, 14) };
        win.Content = root;

        root.Children.Add(new TextBlock
        {
            Text = "CLOCK 上显示哪个城市的天气",
            Foreground = ink,
            FontSize = 13,
            FontWeight = FontWeights.SemiBold,
        });
        root.Children.Add(new TextBlock
        {
            Text = "城市可以直接输入，表里没有的县市也认",
            Foreground = mute,
            FontSize = 11,
            Margin = new Thickness(0, 4, 0, 12),
        });

        root.Children.Add(new TextBlock { Text = "省份 / 直辖市", Foreground = mute, FontSize = 11, Margin = new Thickness(0, 0, 0, 4) });
        var provBox = new ComboBox { FontSize = 13, Padding = new Thickness(6, 4, 6, 4) };
        foreach (var p in WeatherCatalog.Provinces) provBox.Items.Add(p);
        root.Children.Add(provBox);

        root.Children.Add(new TextBlock { Text = "城市", Foreground = mute, FontSize = 11, Margin = new Thickness(0, 12, 0, 4) });
        var cityBox = new ComboBox
        {
            FontSize = 13,
            Padding = new Thickness(6, 4, 6, 4),
            IsEditable = true,
            IsTextSearchEnabled = true,
        };
        root.Children.Add(cityBox);

        void FillCities(string? province, string? keepCity)
        {
            var list = WeatherCatalog.Cities(province);
            cityBox.Items.Clear();
            foreach (var c in list) cityBox.Items.Add(c);
            if (!string.IsNullOrWhiteSpace(keepCity) && list.Contains(keepCity)) cityBox.Text = keepCity;
            else if (list.Count > 0) cityBox.SelectedIndex = 0;
        }

        var prov0 = string.IsNullOrWhiteSpace(_cfg.WeatherProvince)
            ? WeatherCatalog.ProvinceOf(_cfg.WeatherCity)
            : _cfg.WeatherProvince;
        if (!string.IsNullOrWhiteSpace(prov0) && provBox.Items.Contains(prov0)) provBox.SelectedItem = prov0;
        else provBox.SelectedIndex = 0;
        FillCities(provBox.SelectedItem as string, _cfg.WeatherCity);

        provBox.SelectionChanged += (_, _) =>
        {
            if (!cityBox.IsDropDownOpen) FillCities(provBox.SelectedItem as string, null);
        };

        var row = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            HorizontalAlignment = HorizontalAlignment.Right,
            Margin = new Thickness(0, 16, 0, 0),
        };
        var cancel = new Button { Content = "取消", Width = 78, Padding = new Thickness(0, 5, 0, 5), Margin = new Thickness(0, 0, 8, 0) };
        var ok = new Button { Content = "确定", Width = 78, Padding = new Thickness(0, 5, 0, 5), IsDefault = true };
        cancel.Click += (_, _) => win.DialogResult = false;
        ok.Click += (_, _) => win.DialogResult = true;
        row.Children.Add(cancel);
        row.Children.Add(ok);
        root.Children.Add(row);

        if (win.ShowDialog() != true) return;

        var city = (cityBox.Text ?? "").Trim();
        if (city.Length == 0)
        {
            System.Windows.MessageBox.Show("先选一个城市。", "天气城市", MessageBoxButton.OK, MessageBoxImage.Information);
            return;
        }

        var province = (provBox.SelectedItem as string) ?? WeatherCatalog.ProvinceOf(city);
        _cfg.WeatherCity = city;
        _cfg.WeatherProvince = province;
        _cfg.WeatherLat = null;      // 城市换了，坐标作废，下一轮重新解析
        _cfg.WeatherLon = null;
        _cfg.Save();
        _tray?.SetWeatherMenu(_cfg.WeatherProvince, _cfg.WeatherCity);
        Log.Info($"托盘：天气城市改为「{province} · {city}」，经纬度待解析");
        _ = RefreshWeatherAsync();
    }

    /// <summary>托盘：清掉天气城市，CLOCK 上的天气块随之收起。</summary>
    private void ClearWeather()
    {
        _cfg.WeatherCity = "";
        _cfg.WeatherProvince = "";
        _cfg.WeatherLat = null;
        _cfg.WeatherLon = null;
        _cfg.Save();
        _tray?.SetWeatherMenu("", "");
        Log.Info("托盘：已清除天气城市");
        _ = RefreshWeatherAsync();
    }


    private void PickPalette(string key)
    {
        var p = Palettes.Get(key);
        if (string.Equals(p.Key, Palettes.Get(_cfg.Palette).Key, StringComparison.Ordinal)) return;

        _cfg.Palette = p.Key;
        _cfg.Save();
        _tray?.SetPaletteMenu(p.Key);
        Log.Info($"托盘：夜间配色改为「{p.Label}」");
        _ = ApplyOverridesAsync();
    }

    /// <summary>
    /// 把「配色 + 品牌标题」两处外观覆盖注入页面。幂等，随时可调；
    /// 页面重新加载时由文档创建脚本自动生效。
    /// 两个注入脚本都会把页面实测结果回传，所以日志里能直接看到有没有生效。
    /// </summary>
    private async Task ApplyOverridesAsync()
    {
        if (Web.CoreWebView2 is null) return;
        var p = Palettes.Get(_cfg.Palette);
        try
        {
            var a = await Web.CoreWebView2.ExecuteScriptAsync(Palettes.Script(p));
            var b = await Web.CoreWebView2.ExecuteScriptAsync(Branding.Script(_cfg.Title, _cfg.Subtitle));
            Log.Info($"外观覆盖：配色「{p.Label}」{(a ?? "").Trim('"')}｜标题 {(b ?? "").Trim('"')}");
        }
        catch (Exception e)
        {
            Log.Warn("注入外观覆盖失败：" + e.Message);
        }
    }

    /// <summary>
    /// 布局自检脚本：让页面把自己的实测尺寸报回来。
    ///
    /// 这类窗口挂在桌面层，没有可见的调试台；靠截图数像素既分不清「条形」和「金色文字」，
    /// 也容易被 DPI 和父窗口坐标带偏。所以让页面自己量、宿主写进日志，一眼就能看出
    /// 面板有没有宽度塌掉、条形有没有按百分比撑开、右下角两个块有没有叠在一起。
    /// </summary>
    private const string PanelProbe =
        "(function(){var parts=[];var b=document.getElementById('aoUsage');" +
        "if(!b){parts.push('用量面板不存在');}else{" +
        "var out=[];b.querySelectorAll('.bar').forEach(function(x){var f=x.firstElementChild;" +
        "out.push((f?f.offsetWidth:-1)+'/'+x.offsetWidth);});" +
        "var r=b.getBoundingClientRect(),u=b.querySelector('.uf');" +
        "parts.push('面板 '+Math.round(r.width)+'x'+Math.round(r.height)+' @('+Math.round(r.left)+','+Math.round(r.top)+')');" +
        "parts.push('进度条(填充/容器)='+out.join(' '));" +
        "if(u){parts.push('页脚(需/容)='+u.scrollWidth+'/'+u.clientWidth+(u.scrollWidth>u.clientWidth?'（溢出）':''));}}" +
        "var k=document.getElementById('aoClock');" +
        "if(k){var kr=k.getBoundingClientRect(),cl=document.querySelector('.ctls');" +
        "parts.push('时间看板 '+Math.round(kr.width)+'x'+Math.round(kr.height)+' @('+Math.round(kr.left)+','+Math.round(kr.top)+')');" +
        "if(cl&&cl.getBoundingClientRect().height>0){var q=cl.getBoundingClientRect();" +
        "parts.push('控件底/看板顶='+Math.round(q.bottom)+'/'+Math.round(kr.top)+'（空 '+Math.round(kr.top-q.bottom)+'px）');}}" +
        "var h=document.querySelector('.hud'),n=document.getElementById('note');" +
        "if(h&&n){var hr=h.getBoundingClientRect(),nr=n.getBoundingClientRect();" +
        "parts.push('右下两个块(hud底/note顶)='+Math.round(hr.bottom)+'/'+Math.round(nr.top)+" +
        "(hr.bottom>nr.top?'（重叠 '+Math.round(hr.bottom-nr.top)+'px）':'（间隙 '+Math.round(nr.top-hr.bottom)+'px）'));" +
        "if(k){parts.push('看板底/hud顶='+Math.round(kr.bottom)+'/'+Math.round(hr.top)+" +
        "(kr.bottom>hr.top?'（撞上）':'（空 '+Math.round(hr.top-kr.bottom)+'px）'));}}" +
        "var y=document.getElementById('aoSys');" +
        "if(y){var yr=y.getBoundingClientRect();" +
        "parts.push('本机监控 '+Math.round(yr.width)+'x'+Math.round(yr.height)+' @('+Math.round(yr.left)+','+Math.round(yr.top)+')');" +
        "var tp=document.querySelector('.stage .top');" +
        "if(tp&&tp.getBoundingClientRect().height>0){var tr=tp.getBoundingClientRect();" +
        "parts.push('指标轨底/监控顶='+Math.round(tr.bottom)+'/'+Math.round(yr.top)+'（空 '+Math.round(yr.top-tr.bottom)+'px）');" +
        "parts.push('左缘(轨/监控)='+Math.round(tr.left)+'/'+Math.round(yr.left)+" +
        "(Math.abs(tr.left-yr.left)<=1?'（对齐）':'（没对齐）'));}" +
        "var bz=y.querySelectorAll('.sr');var sd=(window.__AO_SYS__||{}).disks||[];var ra=[];" +
        "for(var q0=0;q0<bz.length;q0++){var bx=bz[q0];var bb=bx.querySelector('.bar');var bf=bb?bx.querySelector('.bar>i'):null;" +
        "if(!bb||!bf){ra.push(q0+' 无条形');continue;}" +
        "var got=100*bf.offsetWidth/(bb.offsetWidth||1);var dd=sd[q0]||{};var wk=dd.pct;" +
        "ra.push((dd.name||'?')+' '+(wk==null?got.toFixed(1)+'/—':got.toFixed(1)+'/'+wk.toFixed(1)+(Math.abs(got-wk)<=2?'y':'x'+(got-wk).toFixed(1))));}" +
        "parts.push('盘行(填充/占用率 '+bz.length+' 行) '+ra.join(' | '));" +
"if(y.dataset.ring){var sv=window.__AO_SYS__||{};var pc=(sv.cpu&&sv.cpu.pct!=null)?sv.cpu.pct.toFixed(1):'-';var pm=(sv.mem&&sv.mem.pct!=null)?sv.mem.pct.toFixed(1):'-';" +
        "parts.push('环形(画/数)='+y.dataset.ring+' / '+pc+'|'+pm+(y.dataset.ring===pc+'|'+pm?'（一致）':'（不一致）'));}" +
              "if(y.dataset.net){var nv=(window.__AO_SYS__||{}).net||{};var mi=y.dataset.net.split('|');" +
              "var bf=y.querySelector('.kln .trk>i');var bw=bf?parseFloat(bf.style.width||'0'):0;" +
              "var tot=(+mi[0])+(+mi[1]);var want=nv.link?Math.min(100,100*tot/nv.link):null;" +
              "parts.push('链路占用(画/数)='+bw.toFixed(2)+'% / '+(want==null?'—':want.toFixed(2))+'% ← '+mi[0]+'|'+mi[1]+'B/s（线性）'+(want!=null&&Math.abs(bw-want)<0.6?'（一致）':'（不一致 Δ'+(want==null?'—':(bw-want).toFixed(2))+'）'));}" +
"if(y.dataset.cores){var cv=((window.__AO_SYS__||{}).cpu||{}).cores||[];var mine=y.dataset.cores.split(',');" +
        "var ceq=(mine.length===cv.length);for(var qi=0;qi<cv.length&&ceq;qi++){if(mine[qi]!==(cv[qi]==null?'-':String(Math.round(cv[qi]))))ceq=false;}" +
        "var qmx=-1,qmv=-1;for(var qj=0;qj<cv.length;qj++){if(cv[qj]!=null&&cv[qj]>qmv){qmv=cv[qj];qmx=qj;}}" +
        "parts.push('CPU核(画/数)='+mine.length+'/'+cv.length+' 最忙#'+qmx+' '+qmv+'%'+(ceq?'（一致）':'（不一致）'));}" +
        "var sg=document.getElementById('stage');" +
        "if(sg&&yr.bottom>sg.getBoundingClientRect().bottom)parts.push('监控超出舞台 '+Math.round(yr.bottom-sg.getBoundingClientRect().bottom)+'px');" +
        "if(n&&nr&&yr.bottom>nr.top&&yr.right>nr.left)parts.push('监控与note重叠');}" +
        "return parts.join(' ｜ ');})()";

    /// <summary>
    /// 查一次套餐用量并推给页面。
    ///
    /// 宿主和皮肤之间只有一条约定：把结果写到 window.__AO_USAGE__，再派发一个 ao-usage 事件。
    /// 所以皮肤换掉、页面重载都不会影响这条链路（重载后由 OnNavigationCompleted 再推一次）。
    /// </summary>
    private async Task RefreshUsageAsync()
    {
        if (_feed is null || _closing) return;
        var ok = await _feed.RefreshAsync(_cts.Token);
        if (_closing || Web.CoreWebView2 is null) return;

        Log.Info((ok ? "用量已更新：" : "用量查询失败（面板显示失败原因）：") + _feed.Summary);

        if (_feed.Payload.Length == 0) return;   // 连失败载荷都没有就什么都不推，避免推出一句残缺的 JS
        try
        {
            await Web.CoreWebView2.ExecuteScriptAsync(
                "window.__AO_USAGE__=" + _feed.Payload + ";" +
                "try{window.dispatchEvent(new CustomEvent('ao-usage'));}catch(e){}");

            // 第一次成功推送后量一次面板尺寸（之后每 5 分钟推数据不再重复量，免得刷日志）
            if (ok && !_panelChecked)
            {
                _panelChecked = true;
                await Task.Delay(1500);   // 等生长动画（0.9s）走完再量，量到的是最终宽度
                var geo = await Web.CoreWebView2.ExecuteScriptAsync(PanelProbe);
                Log.Info("布局自检：" + (geo ?? "").Trim('"'));
            }
        }
        catch (Exception e)
        {
            Log.Warn("推送用量数据失败：" + e.Message);
        }
    }

    /// <summary>
    /// 采一次本机状态并推给页面。约定同用量面板：写 window.__AO_SYS__，再派发 ao-sys 事件。
    ///
    /// 采样是同步的（全是系统调用，微秒级），所以直接在 UI 线程里做完再推，不需要 thread pool。
    /// 间隔 2 秒，日志每 15 次记一行的摘要 —— 每 2 秒刷一行日志会把 app.log 淹掉。
    /// </summary>
    /// <summary>
    /// 采一轮 git 提交推给页面。约定同用量 / 本机监控：写 window.__AO_GIT__，再派发 ao-git。
    ///
    /// 用 _gitBusy 做互斥：git 是子进程，仓库多、磁盘慢时一轮可能超过轮询间隔，
    /// 叠起来会积一堆 git.exe。这里直接跳过这一拍，下一拍再来。
    /// </summary>
    private async Task RefreshGitAsync()
    {
        if (_gitFeed is null || _closing || Web.CoreWebView2 is null) return;
        if (Interlocked.Exchange(ref _gitBusy, 1) == 1) return;
        try
        {
            await _gitFeed.RefreshAsync(_cts.Token);
            await Web.CoreWebView2.ExecuteScriptAsync(
                "window.__AO_GIT__=" + _gitFeed.Payload + ";" +
                "try{window.dispatchEvent(new CustomEvent('ao-git'));}catch(e){}");
            Log.Info("Git 采集：" + _gitFeed.Summary);
        }
        catch (OperationCanceledException) { /* 退出时中断，正常 */ }
        catch (Exception e)
        {
            Log.Warn("推送 git 数据失败：" + e.Message);
        }
        finally
        {
            Interlocked.Exchange(ref _gitBusy, 0);
        }
    }

    /// <summary>
    /// 采一轮天气推给页面。约定同别的卡片：写 window.__AO_WEATHER__，再派发 ao-weather。
    ///
    /// 失败也照推（带上 err）—— CLOCK 上要显示「取不到 + 原因」，
    /// 而不是把上一轮的旧温度继续挂在那里。
    /// </summary>
    private async Task RefreshWeatherAsync()
    {
        if (_weatherFeed is null || _closing) return;
        if (Interlocked.Exchange(ref _weatherBusy, 1) == 1) return;
        try
        {
            var ok = await _weatherFeed.RefreshAsync(_cts.Token);
            if (_closing || Web.CoreWebView2 is null) return;

            _weatherLogged++;
            if (!ok || _weatherLogged == 1 || _weatherLogged % 6 == 0)
                Log.Info((ok ? "天气：" : "天气失败：") + _weatherFeed.Summary);

            if (_weatherFeed.Payload.Length <= 2) return;
            await Web.CoreWebView2.ExecuteScriptAsync(
                "window.__AO_WEATHER__=" + _weatherFeed.Payload + ";" +
                "try{window.dispatchEvent(new CustomEvent('ao-weather'));}catch(e){}");
        }
        catch (OperationCanceledException) { /* 退出时中断，正常 */ }
        catch (Exception e)
        {
            Log.Warn("推送天气数据失败：" + e.Message);
        }
        finally
        {
            Interlocked.Exchange(ref _weatherBusy, 0);
        }
    }


    private async Task RefreshSysAsync()
    {
        if (_mon is null || _closing || Web.CoreWebView2 is null) return;
        try
        {
            var json = _mon.Sample();
            await Web.CoreWebView2.ExecuteScriptAsync(
                "window.__AO_SYS__=" + json + ";" +
                "try{window.dispatchEvent(new CustomEvent('ao-sys'));}catch(e){}");

            _sysLogged++;
            if (_sysLogged == 1 || _sysLogged % 15 == 0) Log.Info("本机监控：" + _mon.Summary);
        }
        catch (Exception e)
        {
            Log.Warn("推送本机监控数据失败：" + e.Message);
        }
    }

    /// <summary>
    /// 采一轮进程表推给页面。约定同本机监控：写 window.__AO_PROC__，再派发 ao-proc。
    ///
    /// 采样本身 200–700ms（300+ 次 OpenProcess），必须 Task.Run 出去；_procBusy 互斥是为了
    /// 机器卡的时候别叠出几份并发采样 —— 跳过这一拍比排队更合适，下一拍数据本来就是最新的。
    /// </summary>
    private async Task RefreshProcAsync()
    {
        if (_procFeed is null || _closing || Web.CoreWebView2 is null) return;
        if (Interlocked.Exchange(ref _procBusy, 1) == 1) return;
        try
        {
            var json = await Task.Run(() => _procFeed.Sample(), _cts.Token);
            if (_closing || Web.CoreWebView2 is null) return;
            await Web.CoreWebView2.ExecuteScriptAsync(
                "window.__AO_PROC__=" + json + ";" +
                "try{window.dispatchEvent(new CustomEvent('ao-proc'));}catch(e){}");

            _procLogged++;
            if (_procLogged == 1 || _procLogged % 20 == 0) Log.Info("进程采集：" + _procFeed.Summary);
        }
        catch (OperationCanceledException) { /* 退出时中断，正常 */ }
        catch (Exception e)
        {
            Log.Warn("推送进程数据失败：" + e.Message);
        }
        finally
        {
            Interlocked.Exchange(ref _procBusy, 0);
        }
    }

    private static void OpenWithShell(string path)
    {
        try
        {
            Process.Start(new ProcessStartInfo(path) { UseShellExecute = true });
        }
        catch (Exception e)
        {
            Log.Error("打开失败：" + path, e);
        }
    }

    private void SetStatus(string text)
    {
        if (Dispatcher.CheckAccess()) SplashStatus.Text = text;
        else Dispatcher.BeginInvoke(new Action(() => SplashStatus.Text = text));
    }

    /* ---------------- GitHub Releases 更新 ---------------- */

    private enum UpdateUiState { Idle, Checking, UpToDate, Available, Downloading, Ready, Installing, Failed }

    private async Task AutoCheckForUpdatesAsync()
    {
        try
        {
            // 开场六秒后再检查，避免和 WebView / 数据桥初始化抢时间。
            await Task.Delay(TimeSpan.FromSeconds(6), _cts.Token);
            if (!_closing) await CheckForUpdatesAsync(false);
        }
        catch (OperationCanceledException) { }
    }

    private void SetUpdateUi(UpdateUiState state, string text, string? toolTip = null)
    {
        _updateState = state;
        _tray?.SetUpdateStatus(text, toolTip);
        Log.Info("软件更新：" + text + (string.IsNullOrWhiteSpace(toolTip) ? "" : " | " + toolTip));
    }

    private async Task HandleTrayUpdateAsync()
    {
        if (_closing) return;
        switch (_updateState)
        {
            case UpdateUiState.Checking:
            case UpdateUiState.Downloading:
            case UpdateUiState.Installing:
                _tray?.Notify("Agent Ops 软件更新", "更新操作正在进行，请稍候…");
                break;
            case UpdateUiState.Available:
            case UpdateUiState.Ready:
                await InstallLatestUpdateAsync();
                break;
            default:
                await CheckForUpdatesAsync(true);
                break;
        }
    }

    private async Task CheckForUpdatesAsync(bool interactive)
    {
        if (_closing || _updateState is UpdateUiState.Checking or UpdateUiState.Downloading or UpdateUiState.Installing) return;
        _updateOperationCts?.Dispose();
        _updateOperationCts = CancellationTokenSource.CreateLinkedTokenSource(_cts.Token);
        SetUpdateUi(UpdateUiState.Checking, "正在检查更新…", "正在连接 GitHub Releases 查询最新正式版");
        UpdateInfo info;
        try { info = await _updateSvc.CheckAsync(_updateOperationCts.Token); }
        catch (Exception e)
        {
            Log.Error("检查更新异常", e);
            info = new UpdateInfo(false, _updateSvc.CurrentVersion, Error: "检查更新异常：" + e.Message);
        }
        if (_closing) return;
        _tray?.SetReleaseAvailable(!string.IsNullOrWhiteSpace(info.ReleaseUrl) && !string.IsNullOrWhiteSpace(info.LatestVersion));
        if (!string.IsNullOrWhiteSpace(info.Error))
        {
            SetUpdateUi(UpdateUiState.Failed, "更新检查失败 · 点击重试", info.Error);
            if (interactive) _tray?.Notify("检查更新失败", info.Error, true);
            return;
        }
        if (info.Available)
        {
            _latestUpdate = info;
            var text = $"发现新版本 v{info.LatestVersion} · 点击更新";
            SetUpdateUi(UpdateUiState.Available, text,
                $"当前 v{_updatesVersionForDisplay()}，最新正式版 v{info.LatestVersion}。点击下载并自动校验、安装、重启。");
            if (_updateNotifiedVersion != info.LatestVersion)
            {
                _updateNotifiedVersion = info.LatestVersion;
                _tray?.Notify("发现新版本 v" + info.LatestVersion,
                    "右键托盘图标，点击“发现新版本”即可下载并更新。");
            }
        }
        else
        {
            _latestUpdate = info;
            var text = $"已是最新版本 v{_updateSvc.CurrentVersion}";
            SetUpdateUi(UpdateUiState.UpToDate, text, "当前已经是最新的 GitHub 正式版本");
            if (interactive) _tray?.Notify("Agent Ops 已是新版", $"当前 v{_updateSvc.CurrentVersion} 已是最新正式版");
        }
    }

    private string _updatesVersionForDisplay() => _latestUpdate?.CurrentVersion ?? _updateSvc.CurrentVersion;

    private void OpenLatestRelease()
    {
        var url = _latestUpdate?.ReleaseUrl;
        if (!string.IsNullOrWhiteSpace(url) && url.StartsWith("https://github.com/", StringComparison.OrdinalIgnoreCase))
            OpenWithShell(url);
    }

    private async Task InstallLatestUpdateAsync()
    {
        var info = _latestUpdate;
        if (info is null || !info.Available || string.IsNullOrWhiteSpace(info.LatestVersion)) return;
        if (_updateState == UpdateUiState.Available)
        {
            var size = info.AssetSize > 0 ? $"（{info.AssetSize / 1048576.0:F1} MB）" : "";
            var answer = System.Windows.MessageBox.Show(
                $"发现 Agent Ops 新版本 v{info.LatestVersion}，当前版本 v{info.CurrentVersion}。\n\n" +
                $"将从 GitHub Releases 下载安装包{size}，校验 SHA-256 后自动退出、安装并重新启动。\n" +
                "更新只替换程序文件，不删除你的配置、邮件凭据、日志和看板数据。\n\n是否现在更新？",
                "Agent Ops 软件更新", MessageBoxButton.YesNo, MessageBoxImage.Question);
            if (answer != MessageBoxResult.Yes) return;

            _updateOperationCts?.Dispose();
            _updateOperationCts = CancellationTokenSource.CreateLinkedTokenSource(_cts.Token);
            var token = _updateOperationCts.Token;
            SetUpdateUi(UpdateUiState.Downloading, $"正在下载新版 v{info.LatestVersion}…");
            var progress = new Progress<int>(p =>
            {
                if (_updateState == UpdateUiState.Downloading)
                    _tray?.SetUpdateStatus($"正在下载新版 v{info.LatestVersion} · {p}%", "下载、SHA-256 校验与安全解压");
            });
            try
            {
                var downloaded = await Task.Run(() => _updateSvc.DownloadAsync(info, progress, token), token);
                if (_closing) return;
                _downloadedUpdate = downloaded;
                SetUpdateUi(UpdateUiState.Ready, $"新版 v{info.LatestVersion} 已就绪 · 点击安装");
            }
            catch (OperationCanceledException)
            {
                if (!_closing) SetUpdateUi(UpdateUiState.Failed, "下载已取消 · 点击重试");
                return;
            }
            catch (Exception e)
            {
                Log.Error("下载更新失败", e);
                var message = e is UpdateException ? e.Message : "下载更新失败：" + e.Message;
                SetUpdateUi(UpdateUiState.Failed, "更新失败 · 点击重试", message);
                _tray?.Notify("Agent Ops 更新失败", message, true);
                return;
            }
        }
        var ready = _downloadedUpdate;
        if (ready is null || ready.Release.LatestVersion != info.LatestVersion) return;
        _updateState = UpdateUiState.Installing;
        try
        {
            var appDir = AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            var exe = Path.Combine(appDir, "AgentOpsDesk.exe");
            var logPath = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "AgentOpsDesk", "logs", "updater.log");
            Log.Info($"准备安装 v{info.LatestVersion}：程序目录={appDir}，更新日志={logPath}");
            var helper = _updateSvc.StartUpdater(ready, Environment.ProcessId, appDir, exe, logPath);
            Log.Info($"独立更新器已启动 pid={helper.Id}，主程序即将退出并自动重启");
            _exitingForUpdate = true;
            await Task.Delay(250);
            Close();
        }
        catch (Exception e)
        {
            Log.Error("启动更新安装失败", e);
            SetUpdateUi(UpdateUiState.Ready, $"新版 v{info.LatestVersion} 已就绪 · 点击重试安装", e.Message);
            _tray?.Notify("无法启动更新安装", e.Message, true);
        }
    }

    /* ---------------- 收尾 ---------------- */

    protected override void OnClosing(System.ComponentModel.CancelEventArgs e)
    {
        _closing = true;
        _watchdog.Stop();
        _usage.Stop();
        _sys.Stop();
        _proc.Stop();
        _git.Stop();
        _weather.Stop();
        _updateTimer.Stop();
        try { _updateOperationCts?.Cancel(); } catch { }
        _cts.Cancel();
        base.OnClosing(e);
    }

    protected override void OnClosed(EventArgs e)
    {
        try { _watchdog.Stop(); } catch { }
        try { _usage.Stop(); } catch { }
        try { _sys.Stop(); } catch { }
        try { _proc.Stop(); } catch { }
        try { _git.Stop(); } catch { }
        try { _weather.Stop(); } catch { }
        try { _updateTimer.Stop(); } catch { }
        try { _updateOperationCts?.Dispose(); } catch { }
        try { _updateSvc.Dispose(); } catch { }
        try { _tray?.Dispose(); } catch { }
        try { _bridge.Dispose(); } catch { }
        try { _cts.Dispose(); } catch { }
        Log.Info(_exitingForUpdate ? "程序已退出，等待独立更新器完成安装并重启" : "程序已退出");
        base.OnClosed(e);
    }
}
