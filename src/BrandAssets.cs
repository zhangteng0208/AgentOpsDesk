using System.IO;
using Drawing = System.Drawing;
using WinForms = System.Windows.Forms;

namespace AgentOpsDesk;

/// <summary>
/// 托盘专用的品牌图像入口。
/// 只有通知区域的 NotifyIcon 使用标志；软件窗口、启动画面、标题栏与主界面不显示它。
/// 图像编译进程序集，不在运行时依赖当前目录，也不从网络加载。
/// </summary>
internal static class BrandAssets
{
    private const string TrayResource = "AgentOpsDesk.Assets.Tray.ico";

    /// <summary>按系统托盘的小图标尺寸读取 ICO；调用者负责 Dispose。</summary>
    public static Drawing.Icon LoadTrayIcon()
    {
        using var stream = Open(TrayResource);
        using var loaded = new Drawing.Icon(stream, WinForms.SystemInformation.SmallIconSize);
        return (Drawing.Icon)loaded.Clone();
    }

    private static Stream Open(string name)
    {
        return typeof(BrandAssets).Assembly.GetManifestResourceStream(name)
            ?? throw new InvalidOperationException("缺少内嵌品牌资源：" + name);
    }

}
