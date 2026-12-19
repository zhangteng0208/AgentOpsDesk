using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace AgentOpsDesk;

/// <summary>
/// 本机活动进程采样 —— 给「PROCESSES 活动进程」卡片供数，按占用动态排序。
///
/// 为什么不并进 SysMonitor：SysMonitor 那套全是 GetSystemTimes / GlobalMemoryStatusEx 之类的
/// 汇总系统调用，微秒级，所以敢在 UI 线程同步跑。进程枚举是 300+ 次 OpenProcess 读
/// TotalProcessorTime，单轮 200–700ms，重两个数量级，必须由调用方丢进 Task.Run，
/// 否则 2 秒节拍会把界面拖出可见的顿挫。
///
/// CPU 算法是任务管理器那一套：两次采样 TotalProcessorTime 差值 ÷ 墙钟时间 ÷ 核数。
/// 单核跑满 = 100%，N 核跑满 = 每核 100%（总额 N×100%），和资源监视器对得上。
/// 不用 PerformanceCounter("% Processor Time")：首次 Read 要走 1 秒预热，进程中途退出还会
/// 抛 InvalidOperationException，在 300 进程的循环里没法用。
/// </summary>
internal sealed class ProcFeed
{
    public sealed record Row(int Pid, string Name, double Cpu, double MemMB, double MemPct);

    /// <summary>上一次采样的基线。Start 用来识别 pid 复用 —— Windows 的 pid 会回收，
    /// 光靠 pid 做键会把新进程当成老进程，算出个负增量或者凭空的百分比。</summary>
    private sealed class Prev
    {
        public double CpuMs;
        public double At;
        public long Start;
    }

    private static readonly JsonSerializerOptions Opts = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };

    private readonly Dictionary<int, Prev> _prev = new();
    private readonly int _cores = Environment.ProcessorCount;
    private ulong _totalMem;

    /// <summary>采样条数上限。皮肤只画 9 行，但多给几条，让它在切换排序键时还有货可选。</summary>
    public int TopN { get; set; } = 28;

    public string Payload { get; private set; } = "{\"ok\":false,\"rows\":[]}";
    public string Summary { get; private set; } = "尚未采样";

    public ProcFeed()
    {
        try
        {
            var m = new MEMORYSTATUSEX { dwLength = (uint)Marshal.SizeOf<MEMORYSTATUSEX>() };
            if (GlobalMemoryStatusEx(ref m)) _totalMem = m.ullTotalPhys;
        }
        catch
        {
            _totalMem = 0;
        }
    }

    /// <summary>采一拍。首次调用会自己补一个 220ms 的基线间隔，否则第一帧全是 0% 没意义。</summary>
    public string Sample()
    {
        try
        {
            if (_prev.Count == 0)
            {
                Scan(Now(), diff: false);
                Thread.Sleep(220);
            }

            var rows = Scan(Now(), diff: true);

            var top = rows
                .OrderByDescending(r => r.Cpu)
                .ThenByDescending(r => r.MemMB)
                .Take(Math.Clamp(TopN, 4, 200))
                .ToList();

            var usedCpu = Math.Round(rows.Sum(r => r.Cpu), 1);
            var usedMemMb = Math.Round(rows.Sum(r => r.MemMB), 0);

            var payload = new Dictionary<string, object>
            {
                ["ok"] = true,
                ["at"] = DateTime.Now.ToString("HH:mm:ss"),
                ["cores"] = _cores,
                ["procs"] = rows.Count,
                ["totalMemGB"] = _totalMem > 0 ? Math.Round(_totalMem / 1073741824.0, 1) : 0,
                ["usedCpu"] = usedCpu,
                ["usedMemMB"] = usedMemMb,
                ["rows"] = top.Select(r => new Dictionary<string, object>
                {
                    ["pid"] = r.Pid,
                    ["name"] = r.Name,
                    ["cpu"] = r.Cpu,
                    ["mem"] = r.MemMB,
                    ["memPct"] = r.MemPct
                }).ToList()
            };

            Payload = JsonSerializer.Serialize(payload, Opts);
            Summary = $"进程 {rows.Count} · 合计 CPU {usedCpu:0.0}% · 首名 {top.FirstOrDefault()?.Name ?? "-"}";
            return Payload;
        }
        catch (Exception e)
        {
            Payload = JsonSerializer.Serialize(new Dictionary<string, object>
            {
                ["ok"] = false,
                ["error"] = e.Message,
                ["rows"] = Array.Empty<object>()
            }, Opts);
            Summary = "采样失败：" + e.Message;
            return Payload;
        }
    }

    /// <summary>扫一遍进程表。diff=false 只建基线（返回空），diff=true 才算百分比。</summary>
    private List<Row> Scan(double now, bool diff)
    {
        var rows = new List<Row>(512);
        var seen = new HashSet<int>();
        Process[] list;
        try
        {
            list = Process.GetProcesses();
        }
        catch
        {
            return rows;
        }

        foreach (var p in list)
        {
            try
            {
                int pid = p.Id;
                long start = 0;
                try { start = p.StartTime.Ticks; } catch { /* 受保护进程读不到，pid 复用检测就退化 */ }

                double cpuMs = 0;
                try { cpuMs = p.TotalProcessorTime.TotalMilliseconds; } catch { }

                double mem = 0;
                try { mem = p.WorkingSet64; } catch { }

                double pct = 0;
                if (diff && start != 0 && _prev.TryGetValue(pid, out var pv) && pv.Start == start)
                {
                    var dtMs = (now - pv.At) * 1000.0;
                    if (dtMs >= 1)
                    {
                        var delta = cpuMs - pv.CpuMs;
                        if (delta < 0) delta = 0;
                        pct = delta / (dtMs * _cores) * 100.0;
                        if (pct > 100) pct = 100;
                        if (pct < 0.05) pct = 0;      // 底噪抹掉，别满屏 0.0%
                    }
                }

                _prev[pid] = new Prev { CpuMs = cpuMs, At = now, Start = start };
                seen.Add(pid);

                if (!diff) continue;

                string name;
                try { name = p.ProcessName; } catch { name = ""; }
                if (name.Length == 0) continue;

                var memPct = _totalMem > 0 ? mem / _totalMem * 100.0 : 0;
                rows.Add(new Row(
                    pid,
                    name,
                    Math.Round(pct, 1),
                    Math.Round(mem / 1048576.0, 1),
                    Math.Round(memPct, 1)));
            }
            catch
            {
                // 单个进程读不到就跳过，别让整轮失败
            }
            finally
            {
                try { p.Dispose(); } catch { }
            }
        }

        // 退出进程的基线要清，否则字典只涨不落（一天几百次启停能攒到几万条）
        if (_prev.Count > seen.Count + 32)
        {
            var dead = new List<int>();
            foreach (var k in _prev.Keys)
            {
                if (!seen.Contains(k)) dead.Add(k);
            }
            foreach (var k in dead) _prev.Remove(k);
        }

        return rows;
    }

    private static double Now() => Stopwatch.GetTimestamp() / (double)Stopwatch.Frequency;

    [StructLayout(LayoutKind.Sequential)]
    private struct MEMORYSTATUSEX
    {
        public uint dwLength;
        public uint dwMemoryLoad;
        public ulong ullTotalPhys;
        public ulong ullAvailPhys;
        public ulong ullTotalPageFile;
        public ulong ullAvailPageFile;
        public ulong ullTotalVirtual;
        public ulong ullAvailVirtual;
        public ulong ullAvailExtendedVirtual;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GlobalMemoryStatusEx(ref MEMORYSTATUSEX buffer);
}