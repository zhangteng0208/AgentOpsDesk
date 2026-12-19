using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;

namespace AgentOpsDesk.Updater;

internal sealed record Options(
    int ParentPid,
    string Source,
    string Target,
    string Restart,
    string LogPath,
    string BackupRoot,
    string Version,
    string? Cleanup)
{
    public static Options Parse(string[] args)
    {
        var values = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i + 1 < args.Length; i += 2)
        {
            if (!args[i].StartsWith("--", StringComparison.Ordinal)) continue;
            values[args[i]] = args[i + 1];
        }
        string Need(string key) => values.TryGetValue(key, out var v) && !string.IsNullOrWhiteSpace(v)
            ? v : throw new ArgumentException("缺少参数 " + key);
        var pid = int.TryParse(Need("--pid"), out var parsed) ? parsed : throw new ArgumentException("--pid 格式错误");
        var target = Path.GetFullPath(Need("--target")).TrimEnd(Path.DirectorySeparatorChar);
        var log = Path.GetFullPath(Need("--log"));
        var backup = values.TryGetValue("--backup", out var customBackup) && !string.IsNullOrWhiteSpace(customBackup)
            ? customBackup
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "AgentOpsDesk", "backups");
        values.TryGetValue("--cleanup", out var cleanup);
        return new Options(pid, Path.GetFullPath(Need("--source")).TrimEnd(Path.DirectorySeparatorChar),
            target, Path.GetFullPath(Need("--restart")), log, Path.GetFullPath(backup),
            values.TryGetValue("--version", out var version) ? version : "unknown", cleanup);
    }
}

internal sealed class UpdateLog
{
    private readonly string _path;
    private readonly object _gate = new();

    public UpdateLog(string path)
    {
        _path = path;
        try { Directory.CreateDirectory(Path.GetDirectoryName(path)!); } catch { }
    }

    public void Info(string message) => Write("INFO", message);
    public void Warn(string message) => Write("WARN", message);
    public void Error(string message, Exception? e = null) =>
        Write("ERROR", message + (e is null ? "" : $" :: {e.GetType().Name}: {e.Message}"));

    private void Write(string level, string message)
    {
        try
        {
            lock (_gate)
                File.AppendAllText(_path, $"{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff} [{level}] {message}{Environment.NewLine}",
                    new UTF8Encoding(false));
        }
        catch { /* 更新器不能因日志写失败而中断 */ }
    }
}

internal sealed class AppliedFile
{
    public required string RelativePath { get; init; }
    public required string TargetPath { get; init; }
    public required bool ExistedBefore { get; init; }
    public string? BackupPath { get; init; }
}

internal sealed class UpdateApplier
{
    private const int RetryCount = 30;
    private static readonly TimeSpan RetryDelay = TimeSpan.FromMilliseconds(400);
    private readonly Options _opts;
    private readonly UpdateLog _log;
    private readonly List<AppliedFile> _applied = new();
    private string _backupDir = "";

    public UpdateApplier(Options opts, UpdateLog log)
    {
        _opts = opts;
        _log = log;
    }

    public int Run()
    {
        _log.Info($"===== 更新器 v{_opts.Version} 启动 pid={Environment.ProcessId} =====");
        _log.Info($"载荷 {_opts.Source}");
        _log.Info($"安装 {_opts.Target}");
        if (!Directory.Exists(_opts.Source)) throw new DirectoryNotFoundException("更新载荷目录不存在：" + _opts.Source);
        if (!Directory.Exists(_opts.Target)) throw new DirectoryNotFoundException("程序目录不存在：" + _opts.Target);
        if (IsSameOrInside(_opts.Source, _opts.Target))
            throw new InvalidOperationException("更新载荷不能位于被替换的程序目录内");
        if (!File.Exists(Path.Combine(_opts.Source, "AgentOpsDesk.exe")) ||
            !File.Exists(Path.Combine(_opts.Source, "AgentOpsDesk.Updater.exe")))
            throw new InvalidDataException("更新载荷缺少主程序或安装器");

        if (!WaitForParent()) throw new TimeoutException("等待旧版主程序退出超时");
        _log.Info("旧版主程序已退出，开始更新");

        _backupDir = Path.Combine(_opts.BackupRoot, $"v{_opts.Version}-{DateTime.Now:yyyyMMdd-HHmmssfff}");
        var relativePaths = Directory.EnumerateFiles(_opts.Source, "*", SearchOption.AllDirectories)
            .Select(p => Path.GetRelativePath(_opts.Source, p))
            .OrderBy(Priority)
            .ThenBy(p => p, StringComparer.OrdinalIgnoreCase)
            .ToList();
        _log.Info($"载荷共 {relativePaths.Count} 个文件，备份目录 {_backupDir}");

        int changed = 0, skipped = 0;
        try
        {
            foreach (var rel in relativePaths)
            {
                var source = SafeCombine(_opts.Source, rel);
                var target = SafeCombine(_opts.Target, rel);
                if (File.Exists(target) && FilesEqual(source, target))
                {
                    skipped++;
                    continue;
                }

                var existed = File.Exists(target);
                string? backup = null;
                if (existed)
                {
                    backup = SafeCombine(_backupDir, rel);
                    Directory.CreateDirectory(Path.GetDirectoryName(backup)!);
                    File.Copy(target, backup, true);
                }

                ReplaceFile(source, target);
                _applied.Add(new AppliedFile
                {
                    RelativePath = rel,
                    TargetPath = target,
                    ExistedBefore = existed,
                    BackupPath = backup,
                });
                changed++;
                _log.Info($"{(existed ? "替换" : "新增")} {rel}");
            }
            _log.Info($"文件阶段完成：替换或新增 {changed} 个，未变化跳过 {skipped} 个");
        }
        catch (Exception e)
        {
            _log.Error("复制文件失败", e);
            var restored = Rollback();
            _log.Error($"已回滚 {_applied.Count} 个文件，回滚{(restored ? "成功" : "不完整")}");
            return 10;
        }

        Process? launched = null;
        try
        {
            _log.Info("启动新版主程序：" + _opts.Restart);
            launched = Process.Start(new ProcessStartInfo(_opts.Restart)
            {
                WorkingDirectory = _opts.Target,
                UseShellExecute = true,
            });
            if (launched is null) throw new InvalidOperationException("Process.Start 返回空");
        }
        catch (Exception e)
        {
            _log.Error("新版主程序启动失败", e);
            return FailAndRollback();
        }

        // 自包含单文件版解压与 WPF 初始化期间进程会一直存活；短时间即退出说明新版本启动失败。
        Thread.Sleep(3000);
        if (launched.HasExited)
        {
            _log.Error($"新版主程序启动后立即退出，退出码 {launched.ExitCode}");
            return FailAndRollback();
        }

        _log.Info($"更新成功，新版主程序 pid={launched.Id} 正在运行");
        if (!string.IsNullOrWhiteSpace(_opts.Cleanup))
        {
            try
            {
                if (!IsSameOrInside(_opts.Target, _opts.Cleanup)) Directory.Delete(_opts.Cleanup!, true);
            }
            catch (Exception e) { _log.Warn("清理更新缓存失败（可忽略）：" + e.Message); }
        }
        return 0;
    }

    private int FailAndRollback()
    {
        var ok = Rollback();
        if (!ok) _log.Error("自动回滚未能完整恢复旧版文件");
        try
        {
            if (File.Exists(_opts.Restart))
            {
                var old = Process.Start(new ProcessStartInfo(_opts.Restart)
                {
                    WorkingDirectory = _opts.Target,
                    UseShellExecute = true,
                });
                _log.Info($"旧版主程序已重新启动 pid={old?.Id}");
            }
        }
        catch (Exception e) { _log.Error("重启旧版主程序失败", e); }
        return 11;
    }

    private bool Rollback()
    {
        var ok = true;
        for (var i = _applied.Count - 1; i >= 0; i--)
        {
            var item = _applied[i];
            try
            {
                if (item.ExistedBefore && item.BackupPath is not null && File.Exists(item.BackupPath))
                {
                    ReplaceFile(item.BackupPath, item.TargetPath);
                    _log.Info("回滚 " + item.RelativePath);
                }
                else if (!item.ExistedBefore && File.Exists(item.TargetPath))
                {
                    File.Delete(item.TargetPath);
                    _log.Info("撤销新增 " + item.RelativePath);
                }
            }
            catch (Exception e)
            {
                ok = false;
                _log.Error("回滚失败：" + item.RelativePath, e);
            }
        }
        return ok;
    }

    private bool WaitForParent()
    {
        if (_opts.ParentPid <= 0) return true;
        var deadline = DateTime.UtcNow.AddSeconds(90);
        while (DateTime.UtcNow < deadline)
        {
            try
            {
                using var p = Process.GetProcessById(_opts.ParentPid);
                if (p.HasExited) break;
                if (!string.Equals(p.ProcessName, "AgentOpsDesk", StringComparison.OrdinalIgnoreCase))
                    break; // PID 已被系统复用，旧进程不在了
                p.WaitForExit(500);
            }
            catch (ArgumentException) { break; } // 进程已经不存在
            catch (InvalidOperationException) { break; }
        }
        try
        {
            using var p = Process.GetProcessById(_opts.ParentPid);
            if (!p.HasExited && string.Equals(p.ProcessName, "AgentOpsDesk", StringComparison.OrdinalIgnoreCase))
                return false;
        }
        catch (ArgumentException) { }
        Thread.Sleep(500);
        return true;
    }

    private static int Priority(string rel)
    {
        if (string.Equals(rel, "AgentOpsDesk.exe", StringComparison.OrdinalIgnoreCase)) return 3;
        if (string.Equals(rel, "AgentOpsDesk.Updater.exe", StringComparison.OrdinalIgnoreCase)) return 2;
        return 0;
    }

    private static string SafeCombine(string root, string relative)
    {
        var fullRoot = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        var full = Path.GetFullPath(Path.Combine(root, relative));
        if (!full.StartsWith(fullRoot, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("路径越界：" + relative);
        return full;
    }

    private static bool IsSameOrInside(string path, string root)
    {
        var candidate = Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar);
        var parent = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar);
        return string.Equals(candidate, parent, StringComparison.OrdinalIgnoreCase) ||
               candidate.StartsWith(parent + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    }

    private static bool FilesEqual(string a, string b)
    {
        try
        {
            if (new FileInfo(a).Length != new FileInfo(b).Length) return false;
            using var sa = new FileStream(a, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 128 * 1024,
                FileOptions.SequentialScan);
            using var sb = new FileStream(b, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 128 * 1024,
                FileOptions.SequentialScan);
            var ba = new byte[128 * 1024];
            var bb = new byte[128 * 1024];
            while (true)
            {
                var ra = sa.ReadAtLeast(ba, ba.Length, false);
                var rb = sb.ReadAtLeast(bb, bb.Length, false);
                if (ra != rb) return false;
                if (ra == 0) return true;
                if (!ba.AsSpan(0, ra).SequenceEqual(bb.AsSpan(0, rb))) return false;
            }
        }
        catch { return false; }
    }

    private static void ReplaceFile(string source, string target)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        Exception? last = null;
        for (var attempt = 0; attempt < RetryCount; attempt++)
        {
            var temp = target + ".updating-" + Guid.NewGuid().ToString("N");
            try
            {
                File.Copy(source, temp, true);
                if (File.Exists(target))
                {
                    var attrs = File.GetAttributes(target);
                    if ((attrs & FileAttributes.ReadOnly) != 0)
                        File.SetAttributes(target, attrs & ~FileAttributes.ReadOnly);
                }
                File.Move(temp, target, true);
                return;
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                last = e;
                try { if (File.Exists(temp)) File.Delete(temp); } catch { }
                Thread.Sleep(RetryDelay);
            }
            finally
            {
                try { if (File.Exists(temp)) File.Delete(temp); } catch { }
            }
        }
        throw new IOException($"文件被占用或不可写：{target}", last);
    }
}

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        Options? opts = null;
        UpdateLog? log = null;
        try
        {
            opts = Options.Parse(args);
            log = new UpdateLog(opts.LogPath);
            return new UpdateApplier(opts, log).Run();
        }
        catch (Exception e)
        {
            if (log is not null) log.Error("更新器异常终止", e);
            else
            {
                try
                {
                    var fallback = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                        "AgentOpsDesk", "logs", "update-fatal.log");
                    Directory.CreateDirectory(Path.GetDirectoryName(fallback)!);
                    File.AppendAllText(fallback, $"{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff} [ERROR] {e}{Environment.NewLine}");
                }
                catch { }
            }
            return 90;
        }
    }
}
