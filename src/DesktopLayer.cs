using System.Linq;
using System.Runtime.InteropServices;
using System.Text;

namespace AgentOpsDesk;

/// <summary>一块显示器。<see cref="Index"/> 从 1 开始，和界面上的「屏幕 1 / 屏幕 2」对应。</summary>
public sealed record MonitorSlot(int Index, int X, int Y, int W, int H, bool Primary, string Label);

/// <summary>
/// 把窗口「嵌进桌面」——即 Windows 壁纸所在的那一层（WorkerW）。
///
/// 原理：桌面其实是一棵窗口树。Progman 下面挂着 WorkerW，
/// 其中一个 WorkerW 里是 SHELLDLL_DefView（也就是放桌面图标的那层），
/// 真正的「壁纸层」是它后面紧挨着的下一个 WorkerW。
/// 把自己的窗口 SetParent 到那个 WorkerW，窗口就成了桌面的一部分：
///   · 永远在，Win+D / 最小化所有窗口都能看到它
///   · 被所有普通窗口盖住，不会挡住你干活
///   · 不进任务栏、不进 Alt+Tab
///   · 桌面图标仍然在它上面
/// 装壁纸的第三方软件（Wallpaper Engine 之类）用的是同一套办法。
/// </summary>
internal static class DesktopLayer
{
    /* ---------- 常量 ---------- */
    private const int GWL_STYLE = -16;
    private const int GWL_EXSTYLE = -20;
    private const int WS_CHILD = 0x40000000;
    private const int WS_POPUP = unchecked((int)0x80000000);
    private const int WS_EX_TOOLWINDOW = 0x00000080;
    private const int WS_EX_APPWINDOW = 0x00040000;
    private const int WS_EX_NOACTIVATE = 0x08000000;

    private static readonly IntPtr HWND_BOTTOM = new(1);
    private static readonly IntPtr HWND_TOP = new(0);
    private const int GW_CHILD = 5;
    private const uint SWP_NOSIZE = 0x0001;
    private const uint SWP_NOMOVE = 0x0002;
    private const uint SWP_NOOWNERZORDER = 0x0200;
    private const uint SWP_NOACTIVATE = 0x0010;
    private const uint SWP_SHOWWINDOW = 0x0040;
    private const uint SWP_FRAMECHANGED = 0x0020;

    private const uint SMTO_NORMAL = 0x0000;
    /// <summary>给 Progman 发的私有消息，让它把壁纸层 WorkerW 建出来（0x052C）。</summary>
    private const uint WM_SPAWN_WORKER = 0x052C;

    private const int SM_CXSCREEN = 0, SM_CYSCREEN = 1;
    private const int SM_XVIRTUALSCREEN = 76, SM_YVIRTUALSCREEN = 77;
    private const int SM_CXVIRTUALSCREEN = 78, SM_CYVIRTUALSCREEN = 79;

    /* ---------- 互操作 ---------- */
    internal delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    private delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdc, ref RECT rect, IntPtr data);

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct MONITORINFO
    {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public int dwFlags;
    }

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr FindWindow(string? lpClassName, string? lpWindowName);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr FindWindowEx(IntPtr hWndParent, IntPtr hWndChildAfter, string? lpszClass, string? lpszWindow);

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int X, Y; }

    [DllImport("user32.dll")]
    private static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);

    [DllImport("user32.dll")]
    private static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetParent(IntPtr hWndChild, IntPtr hWndNewParent);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr GetParent(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern int GetWindowLong(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int nIndex);

    [DllImport("user32.dll")]
    private static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc cb, IntPtr data);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO mi);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hWnd, StringBuilder buf, int max);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    internal static extern int RegisterWindowMessage(string lpString);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    private const int SW_HIDE = 0;
    private const int SW_SHOWNOACTIVATE = 4;

    /// <summary>显示器配置有变（分辨率 / 缩放 / 插拔屏）</summary>
    public const int WM_DISPLAYCHANGE = 0x007E;

    /* ---------- 屏幕范围 ---------- */

    /// <summary>
    /// 枚举所有显示器。编号规则固定为「主屏第一、其余从左到右」，这样编号不会随
    /// 系统枚举顺序变来变去，用户记住「屏幕 2」就一直是那一块。
    /// </summary>
    public static List<MonitorSlot> ListMonitors()
    {
        var raw = new List<(int x, int y, int w, int h, bool primary)>();
        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr hMon, IntPtr hdc, ref RECT r, IntPtr d) =>
        {
            var mi = new MONITORINFO { cbSize = Marshal.SizeOf<MONITORINFO>() };
            if (GetMonitorInfo(hMon, ref mi))
                raw.Add((mi.rcMonitor.Left, mi.rcMonitor.Top,
                         mi.rcMonitor.Right - mi.rcMonitor.Left,
                         mi.rcMonitor.Bottom - mi.rcMonitor.Top,
                         (mi.dwFlags & 1) != 0));
            return true;
        }, IntPtr.Zero);

        raw.Sort((a, b) =>
        {
            if (a.primary != b.primary) return a.primary ? -1 : 1;
            if (a.x != b.x) return a.x.CompareTo(b.x);
            return a.y.CompareTo(b.y);
        });

        var p = raw.FirstOrDefault(m => m.primary);
        var list = new List<MonitorSlot>();
        for (var i = 0; i < raw.Count; i++)
        {
            var m = raw[i];
            var where = DescribePosition(m.x, m.y, m.w, p);
            var label = $"屏幕 {i + 1}" + (m.primary ? "（主屏）" : "")
                      + $"  {m.w}×{m.h}" + (where.Length > 0 ? "  " + where : "");
            list.Add(new MonitorSlot(i + 1, m.x, m.y, m.w, m.h, m.primary, label));
        }
        return list;
    }

    private static string DescribePosition(int x, int y, int w, (int x, int y, int w, int h, bool primary) primary)
    {
        if (primary.w == 0) return "";
        var centerX = x + w / 2;
        if (centerX <= primary.x) return "在主屏左侧";
        if (x >= primary.x + primary.w) return "在主屏右侧";
        if (y + 1 < primary.y) return "在主屏上方";
        return "";
    }

    /// <summary>按配置算目标矩形（屏幕物理像素）。monitor 支持 primary / all / 1 / 2 …</summary>
    public static (int x, int y, int w, int h) Bounds(string monitor, List<MonitorSlot>? monitors = null)
    {
        var v = (monitor ?? "").Trim().ToLowerInvariant();

        if (v == "all")
        {
            return (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN),
                    GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN));
        }

        var list = monitors ?? ListMonitors();

        if (int.TryParse(v, out var n))
        {
            // 1 起算是正路；顺手容忍把第一块屏写成 0 的情况
            var slot = n == 0 ? list.FirstOrDefault() : (n >= 1 && n <= list.Count ? list[n - 1] : null);
            if (slot is not null) return (slot.X, slot.Y, slot.W, slot.H);
            Log.Warn($"配置的显示器「{monitor}」不存在（当前共 {list.Count} 块），改用主屏");
        }
        else if (v.Length > 0 && v != "primary")
        {
            Log.Warn($"显示器配置「{monitor}」认不出来（可选 primary / all / 1 … {list.Count}），改用主屏");
        }

        var primary = list.FirstOrDefault(m => m.Primary) ?? list.FirstOrDefault();
        if (primary is not null) return (primary.X, primary.Y, primary.W, primary.H);
        return (0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN));
    }

    /* ---------- 找壁纸层 ---------- */

    /// <summary>
    /// 找到「图标层之上」的宿主：Progman 本身。
    ///
    /// 为什么需要它：桌面图标层（SHELLDLL_DefView 里的 SysListView32）铺满整个虚拟桌面，
    /// 而且在 z 序上压着壁纸 WorkerW。实测 WindowFromPoint 在桌面空白处一律返回
    /// SysListView32 —— 挂在壁纸层的窗口一个点击都收不到。要「鼠标能点」，窗口就必须
    /// 成为 Progman 的子窗口并置顶（z 序排在 SHELLDLL_DefView 之前），
    /// 这也是 Rainmeter 的 OnDesktop 模式所用的办法。代价是会盖住本屏的桌面图标。
    /// </summary>
    public static IntPtr FindIconTopHost()
    {
        var progman = FindWindow("Progman", null);
        if (progman == IntPtr.Zero)
        {
            Log.Warn("找不到 Progman 窗口，无法嵌入桌面层");
            return IntPtr.Zero;
        }
        Log.Info($"交互宿主 = 0x{progman.ToInt64():X} Progman（将置于图标层之上，鼠标可点）");
        return progman;
    }

    /// <summary>
    /// 找到可以挂壁纸的那个窗口（WorkerW）。
    ///
    /// Windows 上这套结构有两代布局，必须都认：
    ///   老布局（Win10 / 早期 Win11）：桌面图标层嵌在某个**顶层** WorkerW 里，
    ///        真正铺壁纸的是它后面的下一个顶层 WorkerW。
    ///   新布局（Win11 24H2 起，本机 build 26300 实测就是）：SHELLDLL_DefView
    ///        和画壁纸的 WorkerW 都是 **Progman 的直接子窗口**，两者是兄弟，
    ///        「装着图标层的顶层 WorkerW」压根不存在 —— 只按老办法找必然扑空。
    /// 判据用「是否可见」：隐藏的同名 WorkerW 有一堆，挂上去没有任何效果。
    /// </summary>
    public static IntPtr FindWallpaperHost()
    {
        var progman = FindWindow("Progman", null);
        if (progman == IntPtr.Zero)
        {
            Log.Warn("找不到 Progman 窗口，无法嵌入桌面层");
            return IntPtr.Zero;
        }

        // 两条参数各发一次：不同 Windows 版本对哪一条有反应并不一致
        SendMessageTimeout(progman, WM_SPAWN_WORKER, IntPtr.Zero, IntPtr.Zero, SMTO_NORMAL, 1000, out _);
        SendMessageTimeout(progman, WM_SPAWN_WORKER, new IntPtr(0x0D), new IntPtr(0x01), SMTO_NORMAL, 1000, out _);

        // ① 新布局：在 Progman 的子窗口里找
        var defView = FindWindowEx(progman, IntPtr.Zero, "SHELLDLL_DefView", null);
        if (defView != IntPtr.Zero)
        {
            var host = FirstVisibleWorkerW(progman, defView);
            if (host == IntPtr.Zero) host = FirstVisibleWorkerW(progman, IntPtr.Zero);
            if (host == IntPtr.Zero) host = FindWindowEx(progman, defView, "WorkerW", null);
            if (host == IntPtr.Zero) host = FindWindowEx(progman, IntPtr.Zero, "WorkerW", null);
            if (host != IntPtr.Zero)
            {
                Log.Info($"壁纸宿主 = 0x{host.ToInt64():X} WorkerW（Progman 的子窗口，可见={IsWindowVisible(host)}）；" +
                         $"图标层 = 0x{defView.ToInt64():X}（新布局）");
                return host;
            }
            Log.Warn("Progman 下找到了 SHELLDLL_DefView，却没有可用的 WorkerW 兄弟");
        }

        // ② 老布局：图标层在顶层 WorkerW 里，壁纸层是它后面的下一个顶层 WorkerW
        IntPtr wallpaper = IntPtr.Zero;
        IntPtr iconLayer = IntPtr.Zero;
        EnumWindows((h, _) =>
        {
            if (FindWindowEx(h, IntPtr.Zero, "SHELLDLL_DefView", null) == IntPtr.Zero) return true;
            iconLayer = h;
            var next = FirstVisibleWorkerW(IntPtr.Zero, h);
            if (next == IntPtr.Zero) next = FindWindowEx(IntPtr.Zero, h, "WorkerW", null);
            if (next != IntPtr.Zero) wallpaper = next;
            return false;
        }, IntPtr.Zero);

        if (wallpaper != IntPtr.Zero)
        {
            Log.Info($"壁纸宿主 = 0x{wallpaper.ToInt64():X} WorkerW（顶层，可见={IsWindowVisible(wallpaper)}）；" +
                     $"图标层 = 0x{iconLayer.ToInt64():X}（老布局）");
            return wallpaper;
        }

        // ③ 兜底：Progman 自己，至少能盖住整个桌面
        Log.Warn("两代布局都没找到壁纸 WorkerW，退回 Progman 作为宿主");
        return progman;
    }

    /// <summary>从 <paramref name="after"/> 之后找第一个「可见」的 WorkerW 子窗口。隐藏的一律不要。</summary>
    private static IntPtr FirstVisibleWorkerW(IntPtr parent, IntPtr after)
    {
        var h = after;
        while ((h = FindWindowEx(parent, h, "WorkerW", null)) != IntPtr.Zero)
        {
            if (IsWindowVisible(h)) return h;
        }
        return IntPtr.Zero;
    }

    /* ---------- 嵌入 / 退出 ---------- */

    /// <summary>
    /// 把窗口挂到宿主下面。
    ///
    /// 关键点：WPF 的 WindowStyle=None 窗口带 WS_POPUP。而 GetParent 对 WS_POPUP
    /// 窗口返回的是「所有者」而不是父窗口 —— 不先把窗口改成真正的 WS_CHILD，
    /// 就会出现「SetParent 了但归属判断永远是 0x0」的假失败，z 序行为也不对。
    /// 所以这里先改样式再 SetParent，失败则原样还原。
    /// </summary>
    public static bool Attach(IntPtr hwnd, IntPtr host, (int x, int y, int w, int h) box)
    {
        if (hwnd == IntPtr.Zero || host == IntPtr.Zero) return false;

        var style = GetWindowLong(hwnd, GWL_STYLE);
        var asChild = (style & ~WS_POPUP) | WS_CHILD;
        SetWindowLong(hwnd, GWL_STYLE, asChild);

        var prev = SetParent(hwnd, host);
        var now = GetParent(hwnd);
        var ok = now == host;

        Log.Info($"嵌入桌面层：宿主=0x{host.ToInt64():X}（{ClassName(host)}，可见={IsWindowVisible(host)}）" +
                 $" 原父=0x{prev.ToInt64():X} 现父=0x{now.ToInt64():X}" +
                 $" style 0x{style:X8}→0x{asChild:X8} → {(ok ? "成功" : "失败")}");

        if (!ok)
        {
            // 还原，免得留下一个半残的窗口
            SetWindowLong(hwnd, GWL_STYLE, style);
            SetParent(hwnd, IntPtr.Zero);
            return false;
        }

        var (lx, ly) = ToLocal(hwnd, box.x, box.y);
        // HWND_TOP 这一步是必需的，不是顺手写的：挂到 Progman 下之后，只有让本窗口
        // 在 z 序里排到 SHELLDLL_DefView（桌面图标层）之前，鼠标点击才会落到大屏上。
        // 否则图标层依旧压在上面，把点击全部截走。
        SetWindowPos(hwnd, HWND_TOP, lx, ly, box.w, box.h,
                     SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_FRAMECHANGED);
        return true;
    }

    /// <summary>把窗口提到同级 z 序的最上面，不动父窗口和位置尺寸。</summary>
    public static void RaiseToTop(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return;
        SetWindowPos(hwnd, HWND_TOP, 0, 0, 0, 0,
                     SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOOWNERZORDER);
    }

    /// <summary>窗口是不是父窗口 z 序里的第一个（也就是最上面那个）。</summary>
    public static bool IsTopmostChild(IntPtr hwnd, IntPtr parent)
        => parent != IntPtr.Zero && GetWindow(parent, GW_CHILD) == hwnd;

    /// <summary>从桌面层摘出来，还原成普通顶层窗口（改回普通窗口/调试时用）。</summary>
    public static void Detach(IntPtr hwnd, (int x, int y, int w, int h) box)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return;
        var style = GetWindowLong(hwnd, GWL_STYLE);
        SetWindowLong(hwnd, GWL_STYLE, (style & ~WS_CHILD) | WS_POPUP);
        SetParent(hwnd, IntPtr.Zero);
        SetWindowPos(hwnd, IntPtr.Zero, box.x, box.y, box.w, box.h, SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_FRAMECHANGED);
        Log.Info("已从桌面层摘出");
    }

    /// <summary>退而求其次：不嵌桌面，直接压到 z 序最底，效果接近「贴着桌面」。</summary>
    public static void SendToBottom(IntPtr hwnd, (int x, int y, int w, int h) box)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return;
        SetParent(hwnd, IntPtr.Zero);
        SetWindowPos(hwnd, HWND_BOTTOM, box.x, box.y, box.w, box.h,
                     SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_FRAMECHANGED);
        Log.Warn("已退化为「压到最底层窗口」模式");
    }

    /// <summary>不进任务栏、不进 Alt+Tab；可选不抢焦点。</summary>
    public static void MakeToolWindow(IntPtr hwnd, bool noActivate)
    {
        if (hwnd == IntPtr.Zero) return;
        var ex = GetWindowLong(hwnd, GWL_EXSTYLE);
        ex |= WS_EX_TOOLWINDOW;
        ex &= ~WS_EX_APPWINDOW;
        if (noActivate) ex |= WS_EX_NOACTIVATE;
        else ex &= ~WS_EX_NOACTIVATE;
        SetWindowLong(hwnd, GWL_EXSTYLE, ex);
    }

    /// <summary>按目标「屏幕」矩形摆放窗口。窗口已经变成子窗口时，会自动换算成父窗口客户区坐标。</summary>
    public static void Resize(IntPtr hwnd, (int x, int y, int w, int h) box)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return;
        var (lx, ly) = ToLocal(hwnd, box.x, box.y);
        SetWindowPos(hwnd, IntPtr.Zero, lx, ly, box.w, box.h, SWP_NOACTIVATE | SWP_SHOWWINDOW);
    }

    /// <summary>
    /// 屏幕坐标 → 父窗口客户区坐标。
    /// 壁纸 WorkerW 铺的是整个虚拟桌面，原点常常不是 (0,0)（多屏时可能是负坐标），
    /// 直接拿屏幕坐标当子窗口坐标用，窗口就会跑到别的显示器上去。
    /// </summary>
    private static (int x, int y) ToLocal(IntPtr hwnd, int screenX, int screenY)
    {
        var parent = GetParent(hwnd);
        if (parent == IntPtr.Zero) return (screenX, screenY);

        var origin = new POINT { X = 0, Y = 0 };
        if (!ClientToScreen(parent, ref origin)) return (screenX, screenY);
        return (screenX - origin.X, screenY - origin.Y);
    }

    /// <summary>显示 / 隐藏。桌面层窗口是别人的子窗口，用 WPF 的 Visibility 不一定灵，直接走 ShowWindow。</summary>
    public static void SetVisible(IntPtr hwnd, bool visible)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return;
        ShowWindow(hwnd, visible ? SW_SHOWNOACTIVATE : SW_HIDE);
    }

    public static bool IsAttachedTo(IntPtr hwnd, IntPtr host)
        => hwnd != IntPtr.Zero && host != IntPtr.Zero && IsWindow(host) && GetParent(hwnd) == host;

    public static bool IsAlive(IntPtr hwnd) => hwnd != IntPtr.Zero && IsWindow(hwnd);

    public static string ClassName(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return "(null)";
        var sb = new StringBuilder(256);
        var n = GetClassName(hwnd, sb, sb.Capacity);
        return n > 0 ? sb.ToString(0, n) : "(?)";
    }
}