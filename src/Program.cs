using System.IO;
using System.Threading;
using System.Windows;

namespace AgentOpsDesk;

internal static class Program
{
    /// <summary>用 Local\ 前缀：每个登录会话各算一份，不会跨用户互相顶掉。</summary>
    private const string MutexName = @"Local\AgentOpsDesk.SingleInstance";

    [STAThread]
    private static int Main(string[] args)
    {
        Log.Init();
        var ver = typeof(Program).Assembly.GetName().Version?.ToString() ?? "?";
        Log.Info($"===== 启动 Agent Ops Desk v{ver}  pid={Environment.ProcessId} =====");
        Log.Info($"程序目录 {AppContext.BaseDirectory}");

        var mutex = AcquireMutex(TimeSpan.FromSeconds(8));
        if (mutex is null)
        {
            Log.Warn("已经有一个 Agent Ops Desk 在运行，本次启动直接退出");
            return 2;
        }

        AppDomain.CurrentDomain.UnhandledException += (_, e) =>
            Log.Error("未处理的异常", e.ExceptionObject as Exception ?? new Exception(e.ExceptionObject?.ToString()));

        var app = new Application { ShutdownMode = ShutdownMode.OnMainWindowClose };
        app.DispatcherUnhandledException += (_, e) =>
        {
            // 桌面层程序崩了就没人管了，UI 线程的异常一律吞下并记账
            Log.Error("UI 线程未处理异常", e.Exception);
            e.Handled = true;
        };

        try
        {
            var cfg = AppConfig.Load();
            var win = new MainWindow(cfg);
            app.Run(win);
            return 0;
        }
        catch (Exception e)
        {
            Log.Error("致命错误，程序退出", e);
            return 1;
        }
        finally
        {
            try { mutex.ReleaseMutex(); } catch { }
            try { mutex.Dispose(); } catch { }
        }
    }

    /// <summary>
    /// 抢单实例锁，失败时重试一小会儿。
    /// 需要重试的原因：宿主（Explorer）重启会把本程序的窗口连坐销毁，
    /// 这时旧实例会先拉起一份新实例再退出，新实例启动瞬间旧实例可能还没退干净。
    /// </summary>
    private static Mutex? AcquireMutex(TimeSpan timeout)
    {
        var deadline = DateTime.UtcNow + timeout;
        while (true)
        {
            var m = new Mutex(false, MutexName);
            try
            {
                if (m.WaitOne(0)) return m;
            }
            catch (AbandonedMutexException)
            {
                // 上一个持有者没正常释放（比如被强杀），锁已经归我们了
                return m;
            }

            if (DateTime.UtcNow >= deadline) { m.Dispose(); return null; }
            Thread.Sleep(250);
        }
    }
}