using System.Drawing;
using WinForms = System.Windows.Forms;

namespace AgentOpsDesk;

/// <summary>
/// 托盘图标。
/// 桌面层窗口不进任务栏、也没有标题栏，必须留一个「出口」，
/// 否则用户没有任何办法重新加载或退出——这是桌面层方案的必需品，不是装饰。
/// </summary>
internal sealed class TrayIcon : IDisposable
{
    private WinForms.NotifyIcon? _ni;
    private Icon? _icon;

    public Action? OnReload { get; set; }
    public Action? OnReattach { get; set; }
    public Action? OnToggleVisible { get; set; }
    public Action? OnOpenLog { get; set; }
    public Action? OnOpenFolder { get; set; }
    public Action? OnExit { get; set; }
    public Action? OnUpdate { get; set; }
    public Action? OnOpenRelease { get; set; }

    /// <summary>用户选了某块屏：值是 "1" / "2" … 或 "all"。</summary>
    public Action<string>? OnPickMonitor { get; set; }

    /// <summary>切换「鼠标可交互 / 桌面图标优先」。</summary>
    public Action? OnToggleInteractive { get; set; }

    /// <summary>换夜间配色：值是配色 key（gold / ice / violet / green）。</summary>
    public Action<string>? OnPickPalette { get; set; }

    /// <summary>添加一个 git 仓库（弹目录选择框）。</summary>
    public Action? OnAddGitRepo { get; set; }

    /// <summary>移除某个仓库（参数是绝对路径）。</summary>
    public Action<string>? OnRemoveGitRepo { get; set; }

    /// <summary>立刻重新采集一次 git 提交。</summary>
    public Action? OnGitRefresh { get; set; }

    /// <summary>大屏上显示 / 不显示「GIT 提交」那块卡片（纯显示开关，采集不受影响）。</summary>
    public Action? OnToggleGitPanel { get; set; }

    /// <summary>点某个仓库：在资源管理器里打开。</summary>
    public Action<string>? OnOpenGitRepo { get; set; }

    /// <summary>选天气城市（弹省份 / 城市对话框）。</summary>
    public Action? OnPickWeather { get; set; }

    /// <summary>立刻重新取一次天气。</summary>
    public Action? OnWeatherRefresh { get; set; }

    /// <summary>清掉天气城市（CLOCK 上的天气块随之收起）。</summary>
    public Action? OnClearWeather { get; set; }

    /// <summary>托盘里显示的标题（菜单首行与悬停提示）。默认是程序原名。</summary>
    public string AppTitle { get; set; } = "Agent Ops 调度大屏";

    private WinForms.ToolStripMenuItem? _monitorMenu;
    private WinForms.ToolStripMenuItem? _interactiveItem;
    private WinForms.ToolStripMenuItem? _paletteMenu;
    private WinForms.ToolStripMenuItem? _gitMenu;
    private WinForms.ToolStripMenuItem? _weatherMenu;
    private WinForms.ToolStripMenuItem? _updateItem;
    private WinForms.ToolStripMenuItem? _releaseItem;

    public void Show()
    {
        if (_ni is not null) { Refresh(); return; }

        _icon = BrandAssets.LoadTrayIcon();
        var menu = new WinForms.ContextMenuStrip();

        var title = new WinForms.ToolStripMenuItem(AppTitle) { Enabled = false };
        menu.Items.Add(title);
        menu.Items.Add(new WinForms.ToolStripSeparator());
        menu.Items.Add(Item("重新加载页面", () => OnReload?.Invoke()));
        menu.Items.Add(Item("重新贴回桌面", () => OnReattach?.Invoke()));
        menu.Items.Add(Item("显示 / 隐藏", () => OnToggleVisible?.Invoke()));

        _interactiveItem = new WinForms.ToolStripMenuItem("鼠标可交互（会盖住本屏桌面图标）")
        {
            CheckOnClick = false,
        };
        _interactiveItem.Click += (_, __) =>
        {
            try { OnToggleInteractive?.Invoke(); }
            catch (Exception e) { Log.Error("切换交互模式失败", e); }
        };
        menu.Items.Add(_interactiveItem);

        _monitorMenu = new WinForms.ToolStripMenuItem("贴附屏幕");
        menu.Items.Add(_monitorMenu);

        _paletteMenu = new WinForms.ToolStripMenuItem("夜间配色");
        menu.Items.Add(_paletteMenu);

        _gitMenu = new WinForms.ToolStripMenuItem("Git 仓库");
        menu.Items.Add(_gitMenu);

        _weatherMenu = new WinForms.ToolStripMenuItem("天气城市");
        menu.Items.Add(_weatherMenu);

        menu.Items.Add(new WinForms.ToolStripSeparator());
        _updateItem = Item("检查更新", () => OnUpdate?.Invoke());
        menu.Items.Add(_updateItem);
        _releaseItem = Item("查看新版本发布说明", () => OnOpenRelease?.Invoke());
        _releaseItem.Visible = false;
        menu.Items.Add(_releaseItem);
        menu.Items.Add(new WinForms.ToolStripSeparator());
        menu.Items.Add(Item("打开程序目录", () => OnOpenFolder?.Invoke()));
        menu.Items.Add(Item("查看日志", () => OnOpenLog?.Invoke()));
        menu.Items.Add(new WinForms.ToolStripSeparator());
        menu.Items.Add(Item("退出", () => OnExit?.Invoke()));

        _ni = new WinForms.NotifyIcon
        {
            Icon = _icon,
            Text = AppTitle + "（常驻桌面）",
            Visible = true,
            ContextMenuStrip = menu,
        };
        _ni.DoubleClick += (_, __) => OnReattach?.Invoke();
        Log.Info("托盘图标已就绪");
    }

    /// <summary>
    /// 重建「Git 仓库」子菜单。
    ///
    /// 每次打开托盘前都会重刷一遍，因为仓库列表可能刚被增删过 —— 与其在各处手动同步，
    /// 不如让菜单永远从当前配置现算。仓库多时用「移除」二级菜单，避免主菜单被撑长。
    ///
    /// <paramref name="panelVisible"/> 是大屏上「GIT 提交」卡片的显示开关：
    /// 这是纯显示开关，和「采集」分开 —— 不想看见卡片时不必把采集也关掉，
    /// 关掉之后托盘里的仓库列表、立即刷新照旧能用。勾选状态由传进来的值现算，
    /// 所以布局切完只要再调一次本方法即可，不用另存一个菜单项引用。
    /// </summary>
    /// <param name="repos">当前配置里的仓库清单（标签 + 状态）。</param>
    /// <param name="panelVisible">大屏上是否显示「GIT 提交」卡片，决定此项勾选状态。</param>
    public void SetGitMenu(IReadOnlyList<(string Path, string Label, string State)> repos, bool panelVisible = true)
    {
        if (_gitMenu is null) return;
        _gitMenu.DropDownItems.Clear();

        _gitMenu.DropDownItems.Add(Item("添加仓库…", () => OnAddGitRepo?.Invoke()));
        var refresh = Item("立即刷新", () => OnGitRefresh?.Invoke());
        _gitMenu.DropDownItems.Add(refresh);

        var panel = new WinForms.ToolStripMenuItem("显示 GIT 提交模块")
        {
            Checked = panelVisible,
            CheckOnClick = false,
            ToolTipText = panelVisible
                ? "大屏上正在显示这一块；点一下收起（采集继续跑）"
                : "大屏上已收起；点一下重新显示",
        };
        panel.Click += (_, __) =>
        {
            try { OnToggleGitPanel?.Invoke(); }
            catch (Exception e) { Log.Error("切换 GIT 提交模块显示失败", e); }
        };
        _gitMenu.DropDownItems.Add(panel);

        _gitMenu.DropDownItems.Add(new WinForms.ToolStripSeparator());

        if (repos.Count == 0)
        {
            _gitMenu.DropDownItems.Add(new WinForms.ToolStripMenuItem("（还没有添加仓库）") { Enabled = false });
            return;
        }

        foreach (var r in repos)
        {
            var open = new WinForms.ToolStripMenuItem(r.Label + (string.IsNullOrEmpty(r.State) ? "" : "  ·  " + r.State));
            open.ToolTipText = r.Path;
            open.Click += (_, __) =>
            {
                try { OnOpenGitRepo?.Invoke(r.Path); }
                catch (Exception e) { Log.Error("打开 git 仓库失败", e); }
            };
            _gitMenu.DropDownItems.Add(open);
        }

        var remove = new WinForms.ToolStripMenuItem("移除仓库");
        foreach (var r in repos)
        {
            var it = new WinForms.ToolStripMenuItem(r.Label) { ToolTipText = r.Path };
            it.Click += (_, __) =>
            {
                try { OnRemoveGitRepo?.Invoke(r.Path); }
                catch (Exception e) { Log.Error("移除 git 仓库失败", e); }
            };
            remove.DropDownItems.Add(it);
        }
        _gitMenu.DropDownItems.Add(new WinForms.ToolStripSeparator());
        _gitMenu.DropDownItems.Add(remove);
    }

    /// <summary>同步「鼠标可交互」的勾选状态。</summary>
    public void SetInteractiveChecked(bool on)
    {
        if (_interactiveItem is not null) _interactiveItem.Checked = on;
    }

    /// <summary>重建「贴附屏幕」子菜单，并勾选当前生效的那块屏。</summary>
    public void SetMonitorMenu(IReadOnlyList<MonitorSlot> monitors, string current)
    {
        if (_monitorMenu is null) return;
        _monitorMenu.DropDownItems.Clear();

        foreach (var m in monitors)
        {
            var key = m.Index.ToString();
            var item = new WinForms.ToolStripMenuItem(m.Label)
            {
                Checked = string.Equals(current, key, StringComparison.OrdinalIgnoreCase),
            };
            item.Click += (_, __) => Pick(key);
            _monitorMenu.DropDownItems.Add(item);
        }

        _monitorMenu.DropDownItems.Add(new WinForms.ToolStripSeparator());
        var all = new WinForms.ToolStripMenuItem("铺满所有显示器（整块壁纸）")
        {
            Checked = string.Equals(current, "all", StringComparison.OrdinalIgnoreCase),
        };
        all.Click += (_, __) => Pick("all");
        _monitorMenu.DropDownItems.Add(all);
    }

    /// <summary>重建「夜间配色」子菜单，并勾选当前方案。</summary>
    public void SetPaletteMenu(string current)
    {
        if (_paletteMenu is null) return;
        _paletteMenu.DropDownItems.Clear();

        _paletteMenu.DropDownItems.Add(new WinForms.ToolStripMenuItem("只影响夜间主题") { Enabled = false });
        _paletteMenu.DropDownItems.Add(new WinForms.ToolStripSeparator());

        foreach (var p in Palettes.All)
        {
            var item = new WinForms.ToolStripMenuItem(p.Label)
            {
                Checked = string.Equals(current, p.Key, StringComparison.OrdinalIgnoreCase),
                CheckOnClick = false,
            };
            var key = p.Key;
            item.Click += (_, __) =>
            {
                try { OnPickPalette?.Invoke(key); }
                catch (Exception e) { Log.Error($"切换配色「{key}」失败", e); }
            };
        _paletteMenu.DropDownItems.Add(item);
        }
    }

    /// <summary>
    /// 重建「天气城市」子菜单。
    ///
    /// 城市有几百个，全部铺进菜单会把托盘撑成一列长条，所以这里只放「当前 / 去选 / 刷新 / 清除」，
    /// 真正挑省份城市走一个对话框（省份下拉 + 城市下拉，都可输入）。
    /// </summary>
    public void SetWeatherMenu(string province, string city)
    {
        if (_weatherMenu is null) return;
        _weatherMenu.DropDownItems.Clear();

        var cur = string.IsNullOrWhiteSpace(city)
            ? "（还没选城市）"
            : (string.IsNullOrWhiteSpace(province) ? city : province + " · " + city);
        _weatherMenu.DropDownItems.Add(new WinForms.ToolStripMenuItem("当前：" + cur) { Enabled = false });
        _weatherMenu.DropDownItems.Add(new WinForms.ToolStripSeparator());
        _weatherMenu.DropDownItems.Add(Item("选择省份城市…", () => OnPickWeather?.Invoke()));
        _weatherMenu.DropDownItems.Add(Item("立即刷新天气", () => OnWeatherRefresh?.Invoke()));

        if (!string.IsNullOrWhiteSpace(city))
        {
            _weatherMenu.DropDownItems.Add(new WinForms.ToolStripSeparator());
            _weatherMenu.DropDownItems.Add(Item("清除天气城市", () => OnClearWeather?.Invoke()));
        }
    }

    private void Pick(string key)
    {
        try { OnPickMonitor?.Invoke(key); }
        catch (Exception e) { Log.Error($"切换贴附屏幕「{key}」失败", e); }
    }

    /// <summary>Explorer 重启后托盘区会被重建，需要重新登记一次。</summary>
    public void Refresh()
    {
        if (_ni is null) return;
        _ni.Visible = false;
        _ni.Visible = true;
    }

    /// <summary>更新检查/下载/安装状态直接显示在托盘菜单上；详细错误放悬停提示。</summary>
    public void SetUpdateStatus(string text, string? toolTip = null)
    {
        if (_updateItem is null) return;
        _updateItem.Text = text;
        _updateItem.ToolTipText = string.IsNullOrWhiteSpace(toolTip) ? text : toolTip;
    }

    public void SetReleaseAvailable(bool available)
    {
        if (_releaseItem is not null) _releaseItem.Visible = available;
    }

    public void Notify(string title, string message, bool warning = false)
    {
        if (_ni is null) return;
        try
        {
            _ni.BalloonTipTitle = title;
            _ni.BalloonTipText = message.Length > 220 ? message[..220] + "…" : message;
            _ni.BalloonTipIcon = warning ? WinForms.ToolTipIcon.Warning : WinForms.ToolTipIcon.Info;
            _ni.ShowBalloonTip(4500);
        }
        catch { }
    }

    private static WinForms.ToolStripMenuItem Item(string text, Action onClick)
    {
        var it = new WinForms.ToolStripMenuItem(text);
        it.Click += (_, __) =>
        {
            try { onClick(); }
            catch (Exception e) { Log.Error($"托盘菜单「{text}」执行失败", e); }
        };
        return it;
    }

    public void Dispose()
    {
        if (_ni is not null)
        {
            _ni.Visible = false;
            _ni.Dispose();
            _ni = null;
        }
        _icon?.Dispose();
        _icon = null;
    }
}
