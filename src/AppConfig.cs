using System.IO;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace AgentOpsDesk;

/// <summary>
/// 程序目录下的 config.json。首次运行会自动写出一份带默认值的配置。
/// </summary>
public sealed class AppConfig
{
    /// <summary>桥接服务端口，被占用时会自动往后找。</summary>
    public int Port { get; set; } = 8778;

    /// <summary>默认数据源：dsh / codex / claude / all，空字符串表示自动挑。</summary>
    public string Source { get; set; } = "";

    /// <summary>
    /// 铺在哪块屏。取值：
    ///   primary —— 主屏（默认）
    ///   all     —— 所有显示器铺成一块整壁纸
    ///   1 / 2 … —— 第 N 块屏，编号同「屏幕 1 / 屏幕 2」（主屏永远是 1 号）
    /// </summary>
    public string Monitor { get; set; } = "primary";

    /// <summary>true=嵌进桌面层（壁纸级）；false=普通窗口便于调试。</summary>
    public bool DesktopLayer { get; set; } = true;

    /// <summary>
    /// 鼠标能不能点大屏（默认能）。
    ///
    /// 这个开关背后是桌面窗口层级的事实：桌面图标层（SHELLDLL_DefView 里的 SysListView32）
    /// 铺满整个虚拟桌面，并且在 z 序上压在壁纸层 WorkerW 之上 —— 实测 WindowFromPoint 在
    /// 桌面空白处一律返回 SysListView32，挂在壁纸层的窗口一个点击都收不到。
    ///   true  —— 挂在 Progman 下、并置于图标层之上。鼠标完全正常，
    ///            代价是它会盖住所在那块屏的桌面图标（另一块屏不受影响）。
    ///   false —— 挂在壁纸层 WorkerW 下。桌面图标照旧可见可用，
    ///            但点击会被图标层截走，大屏上的按钮和下拉框不会有反应。
    /// </summary>
    public bool Interactive { get; set; } = true;

    /// <summary>桌面层窗口不抢焦点（点击它不会把焦点从当前应用抢走）。</summary>
    /// <summary>
    /// 点了大屏之后，要不要把输入焦点也从别的窗口抢过来（默认要）。
    ///
    /// 默认必须是 false，这一条是实测出来的，不是口味问题：
    /// 打开时若给窗口加上 WS_EX_NOACTIVATE，窗口永远拿不到焦点，
    /// 而 WebView2 的原生下拉弹层（&lt;select&gt;）需要窗口处于激活状态才会弹出 ——
    /// 表现就是「按钮点了有反应，但下拉框怎么点都没动静」。
    /// 实测：NoActivate=true 时点数据源下拉框，系统里不出现任何弹层窗口；
    ///       NoActivate=false 时同一个点击弹出 Chrome_WidgetWin_1，
    ///       内容是 DSH / Codex / Claude Code / 全部合并 四项。
    /// 代价：点一下大屏，当前前台窗口会失去焦点（和普通桌面小工具一样）。
    /// </summary>
    public bool NoActivate { get; set; } = false;

    /// <summary>
    /// 夜间主题的配色，取值见 <see cref="Palettes"/>：
    /// gold（默认）/ ice / violet / spacex（SpaceX 飞行黑）/ ignition（SpaceX 尾焰橙）/ green（原版荧光绿）。
    /// 只覆盖 CSS 变量，不动 app\index.html，所以上游页面更新时配色不会丢。
    /// </summary>
    public string Palette { get; set; } = "gold";

    /// <summary>
    /// 大屏标题上的品牌名（原页面写的是 AGENT OPS）。启动画面上也用这个名字。
    /// 运行期注入替换，不改 app\index.html。
    /// </summary>
    public string Title { get; set; } = "AgentOps";

    /// <summary>标题里「 / 」后面那半截。留空则只显示品牌名。</summary>
    public string Subtitle { get; set; } = "调度中心";

    /// <summary>会话在多少分钟内算「活跃」，透传给桥接服务。</summary>
    public int ActiveMin { get; set; } = 45;

    /// <summary>程序内定位到 dashboard 源码目录（相对程序根目录）。</summary>
    public string AppDir { get; set; } = "app";

    /// <summary>便携 node 相对路径。</summary>
    public string NodePath { get; set; } = @"node\node.exe";

    /// <summary>
    /// 皮肤目录（相对程序根目录）。放自写的页面增强脚本（比如左侧「AI 用量」面板），
    /// 与上游 app 目录分开 —— 上游更新时直接覆盖 app\ 不会影响这里的个性化。
    /// </summary>
    public string SkinDir { get; set; } = "skin";

    /// <summary>
    /// 左侧「AI 用量」面板的数据命令，输出必须是 JSON（默认查套餐额度）。
    /// 留空则不出这个面板。命令以 cmd /c 方式执行，所以要用 Windows 上能跑的命令行。
    /// </summary>
    public string UsageCmd { get; set; } = "";

    /// <summary>用量查询间隔（分钟）。套餐额度是快照型数据，5 分钟足够。</summary>
    public int UsageMin { get; set; } = 5;

    /// <summary>
    /// 「本机监控」卡片的采样间隔（秒），0 = 不出这张卡片。
    /// CPU / 内存 / 网络每 SysSec 秒采一次；盘符占用每 15 秒采一次（要问一次卷，比前三项贵）。
    /// 全部走系统自带 API：不引 NuGet 包、不起子进程、不要管理员权限。
    /// </summary>
    public int SysSec { get; set; } = 2;

    /// <summary>
    /// CLOCK 看板上的天气：省份 + 城市（托盘 → 天气城市 里选）。
    /// 留空就不出天气块，看板宽度也退回原来的一列。
    /// </summary>
    public string WeatherProvince { get; set; } = "";

    public string WeatherCity { get; set; } = "";

    /// <summary>城市经纬度缓存：第一次解析成功后写回，之后每次取天气不再查地理编码。</summary>
    public double? WeatherLat { get; set; }

    public double? WeatherLon { get; set; }

    /// <summary>天气刷新间隔（分钟）。天气是慢变量，10 分钟足够；0 = 关闭。</summary>
    public int WeatherMin { get; set; } = 10;

    [JsonIgnore]
    public string RootDir { get; set; } = AppContext.BaseDirectory;

    [JsonIgnore]
    public string AppDirFull => Path.GetFullPath(Path.Combine(RootDir, AppDir));

    [JsonIgnore]
    public string NodePathFull => Path.GetFullPath(Path.Combine(RootDir, NodePath));

    [JsonIgnore]
    public string SkinDirFull => Path.GetFullPath(Path.Combine(RootDir, SkinDir));

    public static string ConfigFile => Path.Combine(AppContext.BaseDirectory, "config.json");

    private static readonly JsonSerializerOptions Opts = new()
    {
        WriteIndented = true,
        ReadCommentHandling = JsonCommentHandling.Skip,
        AllowTrailingCommas = true,
        Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    public static AppConfig Load()
    {
        try
        {
            if (File.Exists(ConfigFile))
            {
                var json = File.ReadAllText(ConfigFile);
                var cfg = JsonSerializer.Deserialize<AppConfig>(json, Opts);
                if (cfg is not null)
                {
                    Log.Info($"已读取配置 {ConfigFile}");
                    return cfg;
                }
            }

            var fresh = new AppConfig();
            File.WriteAllText(ConfigFile, JsonSerializer.Serialize(fresh, Opts));
            Log.Info($"未找到配置，已写出默认配置 {ConfigFile}");
            return fresh;
        }
        catch (Exception e)
        {
            Log.Error("读取配置失败，改用默认值", e);
            return new AppConfig();
        }
    }

    /// <summary>回写配置（托盘里改完设置就立刻落盘，下次开机自启直接生效）。</summary>
    public void Save()
    {
        try
        {
            File.WriteAllText(ConfigFile, JsonSerializer.Serialize(this, Opts));
            Log.Info("配置已保存：" + ConfigFile);
        }
        catch (Exception e)
        {
            Log.Error("保存配置失败", e);
        }
    }
}
