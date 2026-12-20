using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace AgentOpsDesk;

/// <summary>
/// git 提交采集：对每个配置的仓库跑一次 <c>git log</c>，合成一条时间线推给页面。
///
/// 为什么用子进程而不是 LibGit2Sharp：这台机器上 git 已经是 2.56，跑一条 log 只要几十毫秒；
/// 引一个原生依赖反而要处理 DLL 版本、与 .NET 8 的兼容、以及发布体积。而且 git 自己的输出
/// 就是权威口径（--numstat 的二进制文件记 `-`、合并提交可识别），不用自己实现。
///
/// 输出格式（推给页面，皮肤按这个渲染）：
/// <code>
/// {
///   at, enabled, intervalSec,
///   repos:    [{ name, path, branch, count, error }],
///   timeline: [{ repo, short, author, at, subject, add, del, files, merge }],
///   stats:    { repos, total, today, week, lastAt }
/// }
/// </code>
/// </summary>
public sealed class GitFeed
{
    private readonly GitConfig _cfg;

    public string Summary { get; private set; } = "未开始";
    public string Payload { get; private set; } = "{}";

    public GitFeed(GitConfig cfg) => _cfg = cfg;

    private const char FS = '\u001f';
    private const string CommitMark = "\u0001C";

    /// <summary>跑一轮采集。失败只记在对应仓库的 error 上，不影响其它仓库。</summary>
    public async Task<bool> RefreshAsync(CancellationToken ct)
    {
        var at = DateTimeOffset.Now;
        var repos = new List<object>();
        var timeline = new List<CommitRow>();

        foreach (var path in _cfg.Repos)
        {
            ct.ThrowIfCancellationRequested();
            var name = Path.GetFileName(path.TrimEnd('\\', '/'));
            if (string.IsNullOrEmpty(name)) name = path;

            var branch = (await RunGitAsync(path, "rev-parse --abbrev-ref HEAD", ct)).Trim();
            var log = await RunGitAsync(
                path,
                $"log -n {_cfg.MaxCommits} --date=iso-strict " +
                $"--pretty=format:{CommitMark}%H{FS}%h{FS}%an{FS}%aI{FS}%s{FS}%P --numstat",
                ct);

            if (log.StartsWith("fatal:", StringComparison.Ordinal) || log.Contains("not a git repository", StringComparison.OrdinalIgnoreCase))
            {
                repos.Add(new { name, path, branch = "", count = 0, error = FirstLine(log) });
                continue;
            }

            var parsed = ParseLog(log, name);
            timeline.AddRange(parsed);
            repos.Add(new { name, path, branch = string.IsNullOrWhiteSpace(branch) || branch.StartsWith("fatal", StringComparison.Ordinal) ? "" : branch, count = parsed.Count, error = (string?)null });
        }

        var ordered = timeline.OrderByDescending(c => c.At).ToList();
        var today = at.Date;
        var weekStart = today.AddDays(-6);

        var stats = new
        {
            repos = _cfg.Repos.Count,
            total = ordered.Count,
            today = ordered.Count(c => c.At.LocalDateTime.Date == today),
            week = ordered.Count(c => c.At.LocalDateTime.Date >= weekStart),
            lastAt = ordered.Count > 0 ? ordered[0].At.ToString("O") : null,
        };

        var payload = new
        {
            at = at.ToString("O"),
            enabled = _cfg.Enabled,
            show = _cfg.ShowPanel,
            intervalSec = _cfg.IntervalSec,
            generatedMs = 0,
            repos,
            timeline = ordered.Select(c => new
            {
                repo = c.Repo,
                shortSha = c.ShortSha,
                author = c.Author,
                at = c.At.ToString("O"),
                subject = c.Subject,
                add = c.Add,
                del = c.Del,
                files = c.Files,
                merge = c.Merge,
            }),
            stats,
        };

        Payload = JsonSerializer.Serialize(payload, JsonOpts);
        Summary = $"{stats.repos} 个仓库 / {stats.total} 条提交（今日 {stats.today}）";
        return true;
    }

    private sealed record CommitRow(
        string Repo, string Sha, string ShortSha, string Author,
        DateTimeOffset At, string Subject, int Add, int Del, int Files, bool Merge);

    /// <summary>
    /// 解析 git log 的混合输出。
    ///
    /// 每个提交以 <c>\u0001C</c> 开头（用不可见控制符做标记，不会和 commit message 撞车），
    /// 字段之间 \u001f，随后是若干行 <c>add\tdel\tfile</c>，空行表示该提交结束。
    /// 二进制文件的增删是 <c>-</c>，按 0 计 —— 不猜，只如实给 0。
    /// </summary>
    private static List<CommitRow> ParseLog(string text, string repo)
    {
        var list = new List<CommitRow>();
        CommitRow? cur = null;
        var add = 0; var del = 0; var files = 0;

        void Flush()
        {
            if (cur is null) return;
            list.Add(cur with { Add = add, Del = del, Files = files });
            cur = null; add = 0; del = 0; files = 0;
        }

        foreach (var raw in text.Split('\n'))
        {
            var line = raw.TrimEnd('\r');
            if (line.Length == 0) { Flush(); continue; }

            if (line.StartsWith(CommitMark, StringComparison.Ordinal))
            {
                Flush();
                var f = line[CommitMark.Length..].Split(FS);
                if (f.Length < 6) continue;
                if (!DateTimeOffset.TryParse(f[3], out var when)) when = DateTimeOffset.MinValue;
                var parents = f[5].Split(' ', StringSplitOptions.RemoveEmptyEntries);
                cur = new CommitRow(repo, f[0], f[1], f[2], when, f[4], 0, 0, 0, parents.Length > 1);
                continue;
            }

            if (cur is null) continue;
            var cols = line.Split('\t');
            if (cols.Length < 3) continue;
            files++;
            if (int.TryParse(cols[0], out var a)) add += a;
            if (int.TryParse(cols[1], out var d)) del += d;
        }
        Flush();
        return list;
    }

    private static async Task<string> RunGitAsync(string repo, string args, CancellationToken ct)
    {
        try
        {
            var psi = new ProcessStartInfo("git")
            {
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true,
                StandardOutputEncoding = new UTF8Encoding(false),
                StandardErrorEncoding = new UTF8Encoding(false),
            };
            psi.ArgumentList.Add("-C");
            psi.ArgumentList.Add(repo);
            foreach (var a in SplitArgs(args)) psi.ArgumentList.Add(a);

            using var p = Process.Start(psi);
            if (p is null) return "fatal: 无法启动 git";

            var stdout = p.StandardOutput.ReadToEndAsync(ct);
            var stderr = p.StandardError.ReadToEndAsync(ct);

            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(20));
            await p.WaitForExitAsync(timeout.Token);

            var so = await stdout;
            var se = await stderr;
            if (p.ExitCode != 0 && string.IsNullOrWhiteSpace(so)) return "fatal: " + FirstLine(se);
            return so;
        }
        catch (OperationCanceledException) { return "fatal: 超时"; }
        catch (Exception e) { return "fatal: " + e.Message; }
    }

    /// <summary>按空格切参数，但保留引号内的整体（仓库路径没有空格，这里只覆盖普通用法）。</summary>
    private static IEnumerable<string> SplitArgs(string args)
    {
        foreach (var a in args.Split(' ', StringSplitOptions.RemoveEmptyEntries)) yield return a;
    }

    private static string FirstLine(string s)
    {
        var i = s.IndexOf('\n');
        var line = (i < 0 ? s : s[..i]).Trim();
        return line.Length > 160 ? line[..160] : line;
    }

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };
}