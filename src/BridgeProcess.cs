using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Net.Sockets;
using System.Text;

namespace AgentOpsDesk;

/// <summary>
/// 看管 dsh-bridge.mjs 这个 Node 服务：
///   · 端口上已经有一个"像样"的桥接服务 → 直接复用，退出时不去动它
///   · 端口空着 → 用随包的便携 node 拉起来，退出时由本程序回收
///   · 端口被别的程序占着 → 顺延往后找
/// </summary>
internal sealed class BridgeProcess : IDisposable
{
    private static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(4) };
    private readonly StringBuilder _tail = new();
    private Process? _proc;
    private volatile bool _disposed;

    public int Port { get; private set; }
    /// <summary>true = 是本程序拉起来的，退出时需要回收。</summary>
    public bool Owned { get; private set; }
    public string BaseUrl => $"http://127.0.0.1:{Port}/";

    /// <summary>桥接服务自己退出时触发（用于自动重启）。</summary>
    public event Action? Exited;

    public string Tail
    {
        get { lock (_tail) return _tail.ToString(); }
    }

    /// <summary>确认服务可用并返回端口号。</summary>
    public async Task<int> EnsureRunningAsync(AppConfig cfg, CancellationToken ct)
    {
        var want = cfg.Port;
        for (var p = want; p < want + 12; p++)
        {
            ct.ThrowIfCancellationRequested();

            if (await LooksLikeBridgeAsync(p, ct))
            {
                Port = p;
                Owned = false;
                Log.Info($"端口 {p} 上已有可用的桥接服务，直接复用（它不受本程序管理）");
                return p;
            }

            if (!IsPortOpen(p))
            {
                if (await SpawnAsync(cfg, p, ct))
                {
                    Port = p;
                    Owned = true;
                    return p;
                }
                Log.Warn($"在端口 {p} 上启动桥接服务失败，继续试下一个端口");
            }
            else
            {
                Log.Warn($"端口 {p} 被别的程序占用，换一个");
            }
        }

        throw new InvalidOperationException($"端口 {want}–{want + 11} 全都不可用，启动失败");
    }

    private async Task<bool> SpawnAsync(AppConfig cfg, int port, CancellationToken ct)
    {
        var node = cfg.NodePathFull;
        var appDir = cfg.AppDirFull;

        if (!File.Exists(node))
        {
            Log.Error($"找不到便携 node：{node}");
            return false;
        }
        if (!File.Exists(Path.Combine(appDir, "dsh-bridge.mjs")))
        {
            Log.Error($"找不到 dsh-bridge.mjs：{appDir}");
            return false;
        }

        var psi = new ProcessStartInfo
        {
            FileName = node,
            Arguments = "dsh-bridge.mjs",
            WorkingDirectory = appDir,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        psi.Environment["PORT"] = port.ToString();
        psi.Environment["ACTIVE_MIN"] = cfg.ActiveMin.ToString();
        if (!string.IsNullOrWhiteSpace(cfg.Source)) psi.Environment["SOURCE"] = cfg.Source;
        // 桌面程序自己开窗，别让桥接服务再去拉起浏览器
        psi.Environment.Remove("OPEN");

        var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
        proc.OutputDataReceived += (_, e) => Sink(e.Data);
        proc.ErrorDataReceived += (_, e) => Sink(e.Data);

        try
        {
            if (!proc.Start()) return false;
        }
        catch (Exception e)
        {
            Log.Error("启动桥接服务进程失败", e);
            return false;
        }

        _proc = proc;
        proc.BeginOutputReadLine();
        proc.BeginErrorReadLine();
        proc.Exited += (_, __) =>
        {
            if (_disposed) return;
            int code = -1;
            try { code = proc.ExitCode; } catch { }
            Log.Warn($"桥接服务进程退出（pid={proc.Id}，退出码 {code}）");
            Exited?.Invoke();
        };

        Log.Info($"已用便携 node 拉起桥接服务：{node} dsh-bridge.mjs (cwd={appDir}, PORT={port}, pid={proc.Id})");
        return await WaitReadyAsync(port, ct);
    }

    private void Sink(string? line)
    {
        if (string.IsNullOrWhiteSpace(line)) return;
        lock (_tail)
        {
            _tail.AppendLine(line);
            if (_tail.Length > 8000) _tail.Remove(0, _tail.Length - 6000);
        }
        Log.Info("[bridge] " + line);
    }

    private async Task<bool> WaitReadyAsync(int port, CancellationToken ct)
    {
        var deadline = DateTime.UtcNow.AddSeconds(45);
        while (DateTime.UtcNow < deadline)
        {
            ct.ThrowIfCancellationRequested();
            if (await LooksLikeBridgeAsync(port, ct)) return true;
            if (_proc is { HasExited: true })
            {
                Log.Error("桥接服务刚起来就退出了，它自己的输出：\n" + Tail.Trim());
                return false;
            }
            try { await Task.Delay(400, ct); } catch (OperationCanceledException) { return false; }
        }
        Log.Error("等待桥接服务就绪超时（45 秒）");
        return false;
    }

    /// <summary>端口上是不是我们的桥接服务（而不是别的程序碰巧占了端口）。</summary>
    private static async Task<bool> LooksLikeBridgeAsync(int port, CancellationToken ct)
    {
        try
        {
            using var res = await Http.GetAsync($"http://127.0.0.1:{port}/api/sources", ct);
            if ((int)res.StatusCode != 200) return false;
            var body = await res.Content.ReadAsStringAsync(ct);
            return body.Contains("\"sources\"", StringComparison.Ordinal)
                && body.Contains("\"available\"", StringComparison.Ordinal);
        }
        catch { return false; }
    }

    private static bool IsPortOpen(int port)
    {
        try
        {
            using var c = new TcpClient();
            var task = c.ConnectAsync("127.0.0.1", port);
            return task.Wait(300) && c.Connected;
        }
        catch { return false; }
    }

    public void Dispose()
    {
        _disposed = true;
        var p = _proc;
        _proc = null;
        if (p is null) return;

        if (!Owned)
        {
            Log.Info("桥接服务不是本程序拉起的，保持原样不关闭");
            return;
        }

        try
        {
            if (!p.HasExited)
            {
                Log.Info($"回收桥接服务进程树 pid={p.Id}");
                p.Kill(entireProcessTree: true);
                p.WaitForExit(4000);
            }
        }
        catch (Exception e)
        {
            Log.Error("回收桥接服务进程失败", e);
        }
        finally
        {
            try { p.Dispose(); } catch { }
        }
    }
}