using System.IO;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace AgentOpsDesk;

/// <summary>
/// 「本机监控」卡片的数据源：CPU / 内存 / 网络 / 各盘符占用。
///
/// 刻意全部走系统自带 API —— 不引 NuGet 包、不起子进程、不要管理员权限：
///   CPU    GetSystemTimes 两次采样的差值。内核时间**包含**空闲时间，
///          所以忙 = (内核 + 用户) − 空闲，占用率 = 忙 / 总。
///   内存   GlobalMemoryStatusEx，拿物理内存总量与可用量。
///   网络   NetworkInterface.GetIPStatistics() 的累计字节数，两次采样差 / 间隔 = 速率。
///          只统计 Up 且非回环 / 非隧道的网卡，多网卡求和。
///   磁盘   DriveInfo。只收固定盘与可移动盘（网络盘探测很慢，不碰）；
///          光驱、未插卡的读卡器 IsReady=false，天然被挡掉。
///
/// 盘符查询要问一次卷，比前三项贵得多，所以每 <c>diskEvery</c> 次采样才查一遍。
/// 采样纯同步且很快（微秒级），由宿主的 DispatcherTimer 按 SysSec 秒驱动。
/// </summary>
internal sealed class SysMonitor
{
    /* ---------------- Win32 ---------------- */

    [StructLayout(LayoutKind.Sequential)]
    private struct FILETIME
    {
        public uint Low;
        public uint High;
        public readonly ulong Total => ((ulong)High << 32) | Low;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MEMORYSTATUSEX
    {
        public uint Length;
        public uint MemoryLoad;
        public ulong TotalPhys;
        public ulong AvailPhys;
        public ulong TotalPageFile;
        public ulong AvailPageFile;
        public ulong TotalVirtual;
        public ulong AvailVirtual;
        public ulong AvailExtendedVirtual;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetSystemTimes(out FILETIME idle, out FILETIME kernel, out FILETIME user);

    [DllImport("kernel32.dll", SetLastError = true, EntryPoint = "GlobalMemoryStatusEx")]
    private static extern bool GlobalMemoryStatusExNative(ref MEMORYSTATUSEX buffer);

    /// <summary>NtQuerySystemInformation(class 8) 返回的每处理器结构：5 个 LARGE_INTEGER + 1 个 ULONG，对齐后 48 字节。</summary>
    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessorPerf
    {
        public long IdleTime;
        public long KernelTime;      // 含 IdleTime
        public long UserTime;
        public long DpcTime;
        public long InterruptTime;
        public uint InterruptCount;
    }

    [DllImport("ntdll.dll")]
    private static extern int NtQuerySystemInformation(int infoClass, IntPtr info, int length, out int returnLength);

    private const int SystemProcessorPerformanceInformation = 8;

    private static readonly JsonSerializerOptions Opts = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    /* ---------------- 状态 ---------------- */

    private sealed record Disk(string Name, string Label, ulong Total, ulong Free, string Type, string Format)
    {
        public double Pct => Total > 0 ? 100.0 * (Total - Free) / Total : 0;
    }

    private readonly int _seconds;
    private readonly int _diskEvery;
    private int _tick;

    private ulong _lastIdle, _lastBusy;
    private ulong _lastRx, _lastTx;
    private long _netAtMs;
    private double _rxRate, _txRate;
    private double _linkBps;
    private double _cpuPct = -1;          // -1 = 还差一次采样，算不出来
    private double[]? _cores;             // 每逻辑核占用率；null = 还没拿到
    private long[]? _lastCoreBusy;
    private long[]? _lastCoreTotal;
    private double _coreAllPct = -1;      // 逐核合计出来的全机占用率，用来跟 GetSystemTimes 对账
    private ulong _memTotal, _memAvail;
    private List<Disk> _disks = new();
    private string _ifaces = "";

    /// <summary>最近一次采样的 JSON。皮肤直接渲染它，宿主不解释字段。</summary>
    public string Payload { get; private set; } = "";

    /// <summary>给日志看的一句话摘要。</summary>
    public string Summary { get; private set; } = "尚未采样";

    public SysMonitor(int seconds, int diskEverySeconds = 15)
    {
        _seconds = Math.Clamp(seconds, 1, 60);
        _diskEvery = Math.Max(1, (int)Math.Round(diskEverySeconds / (double)_seconds));
    }

    /* ---------------- 采样 ---------------- */

    public string Sample()
    {
        SampleCpu();
        SampleCores();
        SampleMem();
        SampleNet();
        if (_tick++ % _diskEvery == 0 || _disks.Count == 0) SampleDisks();

        var used = _memTotal > _memAvail ? _memTotal - _memAvail : 0;
        var memPct = _memTotal > 0 ? Math.Round(100.0 * used / _memTotal, 1) : (double?)null;

        var o = new Dictionary<string, object?>
        {
            ["at"] = DateTimeOffset.Now.ToString("yyyy-MM-dd'T'HH:mm:sszzz"),
            ["sec"] = _seconds,
            ["host"] = Environment.MachineName,
            ["os"] = OsName(),
            ["uptime"] = Environment.TickCount64 / 1000,
            ["cpu"] = new Dictionary<string, object?>
            {
                ["pct"] = _cpuPct < 0 ? null : Math.Round(_cpuPct, 1),
                ["name"] = CpuName(),
                ["threads"] = Environment.ProcessorCount,
                ["cores"] = _cores,
            },
            ["mem"] = new Dictionary<string, object?>
            {
                ["used"] = used,
                ["total"] = _memTotal,
                ["pct"] = memPct,
            },
            ["net"] = new Dictionary<string, object?>
            {
                ["rx"] = Math.Round(_rxRate),
                ["tx"] = Math.Round(_txRate),
                ["iface"] = _ifaces,
                ["link"] = Math.Round(_linkBps),
            },
            ["disks"] = _disks.Select(d => new Dictionary<string, object?>
            {
                ["name"] = d.Name,
                ["label"] = d.Label,
                ["total"] = d.Total,
                ["free"] = d.Free,
                ["pct"] = Math.Round(d.Pct, 1),
                ["type"] = d.Type,
                ["format"] = d.Format,
            }).ToList(),
        };

        Payload = JsonSerializer.Serialize(o, Opts);

        var cpu = _cpuPct < 0 ? "—" : _cpuPct.ToString("0.0") + "%";
        var coreNote = "";
        if (_cores is { Length: > 0 } cc)
        {
            var mx = -1; var mv = -1.0; var sum = 0.0; var cn = 0;
            for (var i = 0; i < cc.Length; i++) { sum += cc[i]; cn++; if (cc[i] > mv) { mv = cc[i]; mx = i; } }
            coreNote = $"，{cc.Length} 逻辑核 均 {(cn > 0 ? sum / cn : 0):0.0}%、最忙 #{mx} {mv:0.0}%";
            if (_coreAllPct >= 0 && _cpuPct >= 0)
                coreNote += $"，核对账 {_coreAllPct:0.0}% vs 全机 {_cpuPct:0.0}%（Δ{Math.Abs(_coreAllPct - _cpuPct):0.0}）";
        }
        Summary = $"CPU {cpu}{coreNote}、内存 {(memPct is null ? "—" : memPct.Value.ToString("0.0") + "%")}"
                + $"、网络 ↓{Rate(_rxRate)} ↑{Rate(_txRate)}、{_disks.Count} 个盘";
        return Payload;
    }

    private void SampleCpu()
    {
        if (!GetSystemTimes(out var idle, out var kernel, out var user)) return;
        var i = idle.Total;
        var busy = kernel.Total + user.Total - i;
        if (_lastBusy != 0 || _lastIdle != 0)
        {
            var di = i - _lastIdle;
            var db = busy - _lastBusy;
            var total = di + db;
            if (total > 0) _cpuPct = Math.Clamp(100.0 * db / total, 0, 100);
        }
        _lastIdle = i;
        _lastBusy = busy;
    }

    /// <summary>
    /// 逐核占用率。GetSystemTimes 只有全机总量，每核得走 NtQuerySystemInformation 的
    /// SystemProcessorPerformanceInformation（class 8）。它按**逻辑处理器**返回 —— 开了超线程的
    /// 6 物理核会报 12 个，所以卡片上写的是「12 逻辑核」而不是「12 核」，不冒充物理核。
    /// 同样不需要管理员权限；第一次采样只能存基线、拿不到百分比，返回 null，皮肤会按「还没有数据」处理。
    /// </summary>
    private double[]? SampleCores()
    {
        var want = Math.Clamp(Environment.ProcessorCount, 1, 64);
        var stride = Marshal.SizeOf<ProcessorPerf>();
        var buf = Marshal.AllocHGlobal(stride * want);
        try
        {
            if (NtQuerySystemInformation(SystemProcessorPerformanceInformation, buf, stride * want, out var got) != 0)
                return _cores;

            var count = Math.Clamp(got / stride, 0, want);
            if (count <= 0) return _cores;

            var busy = new long[count];
            var total = new long[count];
            for (var i = 0; i < count; i++)
            {
                var p = Marshal.PtrToStructure<ProcessorPerf>(IntPtr.Add(buf, i * stride));
                total[i] = p.KernelTime + p.UserTime;        // KernelTime 已含 IdleTime
                busy[i] = total[i] - p.IdleTime;
            }

            if (_lastCoreTotal is { Length: > 0 } prev && prev.Length == count && _lastCoreBusy is { } prevBusy)
            {
                var res = new double[count];
                long sumDt = 0, sumDb = 0;
                for (var i = 0; i < count; i++)
                {
                    var dt = total[i] - prev[i];
                    var db = busy[i] - prevBusy[i];
                    sumDt += dt;
                    sumDb += db;
                    res[i] = dt <= 0 ? 0 : Math.Round(Math.Clamp(100.0 * db / dt, 0, 100), 1);
                }
                _cores = res;
                // 两条完全不同的 API 算同一个全机占用率：步长/字段错位这类问题会让两边对不上
                _coreAllPct = sumDt > 0 ? Math.Round(Math.Clamp(100.0 * sumDb / sumDt, 0, 100), 1) : -1;
            }
            _lastCoreBusy = busy;
            _lastCoreTotal = total;
            return _cores;
        }
        catch (Exception e)
        {
            Log.Warn("逐核采样失败：" + e.Message);
            return _cores;
        }
        finally
        {
            Marshal.FreeHGlobal(buf);
        }
    }

    private void SampleMem()
    {
        var m = new MEMORYSTATUSEX { Length = (uint)Marshal.SizeOf<MEMORYSTATUSEX>() };
        if (!GlobalMemoryStatusExNative(ref m)) return;
        _memTotal = m.TotalPhys;
        _memAvail = m.AvailPhys;
    }

    private void SampleNet()
    {
        ulong rx = 0, tx = 0;
        var names = new List<string>();
        double link = 0;
        foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
        {
            if (ni.OperationalStatus != OperationalStatus.Up) continue;
            if (ni.NetworkInterfaceType is NetworkInterfaceType.Loopback or NetworkInterfaceType.Tunnel) continue;
            try
            {
                var s = ni.GetIPStatistics();
                rx += (ulong)s.BytesReceived;
                tx += (ulong)s.BytesSent;
                names.Add(ni.Name);

                // 链路速率（bps → B/s）。虚拟网卡会报离谱的值，超过 100 Gbps 的一律不认。
                var sp = ni.Speed;
                if (sp > 0 && sp <= 100_000_000_000) link = Math.Max(link, sp / 8.0);
            }
            catch { /* 某些虚拟网卡取统计会抛，跳过就好 */ }
        }

        var now = Environment.TickCount64;
        if (_netAtMs > 0 && now > _netAtMs)
        {
            var sec = (now - _netAtMs) / 1000.0;
            // 网卡重连会让计数器归零，所以差值只取正的
            _rxRate = (rx >= _lastRx ? rx - _lastRx : 0) / sec;
            _txRate = (tx >= _lastTx ? tx - _lastTx : 0) / sec;
        }
        _lastRx = rx;
        _lastTx = tx;
        _netAtMs = now;
        _ifaces = string.Join(" / ", names);
        _linkBps = link;
    }

    private void SampleDisks()
    {
        var list = new List<Disk>();
        try
        {
            foreach (var d in DriveInfo.GetDrives())
            {
                try
                {
                    if (!d.IsReady) continue;
                    if (d.DriveType is not (DriveType.Fixed or DriveType.Removable)) continue;
                    var total = (ulong)d.TotalSize;
                    if (total == 0) continue;
                    var free = (ulong)Math.Max(0, d.AvailableFreeSpace);
                    list.Add(new Disk(d.Name.TrimEnd('\\'), d.VolumeLabel ?? "", total, free,
                                      d.DriveType.ToString(), d.DriveFormat ?? ""));
                }
                catch { /* 单个盘读不到就跳过，不能让整块卡片没数据 */ }
            }
        }
        catch (Exception e)
        {
            Log.Warn("枚举磁盘失败：" + e.Message);
        }
        _disks = list;
    }

    /* ---------------- 机器信息 ---------------- */

    private static string CpuName()
    {
        try
        {
            using var k = Microsoft.Win32.Registry.LocalMachine
                .OpenSubKey(@"HARDWARE\DESCRIPTION\System\CentralProcessor\0");
            var s = k?.GetValue("ProcessorNameString") as string;
            return string.IsNullOrWhiteSpace(s) ? "CPU" : s.Trim();
        }
        catch
        {
            return "CPU";
        }
    }

    private static string OsName()
    {
        var v = Environment.OSVersion.Version;
        var name = v.Build >= 22000 ? "Windows 11" : (v.Major >= 10 ? "Windows 10" : "Windows " + v.Major);
        return $"{name} · {v.Build}";
    }

    private static string Rate(double bytesPerSec)
    {
        if (bytesPerSec >= 1048576) return (bytesPerSec / 1048576).ToString("0.0") + " MB/s";
        if (bytesPerSec >= 1024) return (bytesPerSec / 1024).ToString("0") + " KB/s";
        return Math.Round(bytesPerSec) + " B/s";
    }
}