using System.IO;
using System.Text;
using System.Text.Json;

namespace AgentOpsDesk;

/// <summary>
/// 程序目录下的 <c>git-repos.json</c> —— 要在大屏上循环播放的 git 仓库清单。
///
/// 单独一个文件，不塞进 config.json：仓库列表会从托盘频繁增删，
/// 混进主配置会让每次点「添加仓库」都重写一遍整个 AppConfig（还会带上配色等无关字段），
/// 出问题时也难看出是谁改的。
/// </summary>
public sealed class GitConfig
{
    /// <summary>关掉后托盘菜单仍在，但不再跑 git 命令、皮肤收到 enabled=false。</summary>
    public bool Enabled { get; set; } = true;

    /// <summary>
    /// 大屏上要不要挂「GIT 提交」这一整块（托盘 → Git 仓库 → 显示 GIT 提交模块）。
    ///
    /// 和 <see cref="Enabled"/> 分工不同，别合并：
    ///   ShowPanel=false —— 纯显示开关。卡片不挂，采集照旧跑，托盘里的仓库列表 / 立即刷新照旧可用；
    ///                      关掉的只是看板上那一块，数据链路不动。
    ///   Enabled=false   —— 连 git 子进程都不跑，皮肤收到 enabled=false 后写「已关闭」。
    /// 之所以单独一个字段：用户多数时候只是想让看板清静，并不想丢掉「刚才谁提交了什么」这份数据；
    /// 一关采集再开还得等下一轮轮询，切换起来很难受。
    /// </summary>
    public bool ShowPanel { get; set; } = true;

    /// <summary>轮询间隔（秒）。git log 是子进程，别调太小；60 秒足够体现「最近在做什么」。</summary>
    public int IntervalSec { get; set; } = 60;

    /// <summary>每个仓库最多取多少条提交。</summary>
    public int MaxCommits { get; set; } = 80;

    /// <summary>仓库文件夹的绝对路径。</summary>
    public List<string> Repos { get; set; } = new();

    public static string ConfigFile => Path.Combine(AppContext.BaseDirectory, "git-repos.json");

    private static readonly JsonSerializerOptions Opts = new()
    {
        WriteIndented = true,
        Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    public static GitConfig Load()
    {
        try
        {
            if (File.Exists(ConfigFile))
            {
                var c = JsonSerializer.Deserialize<GitConfig>(File.ReadAllText(ConfigFile, Encoding.UTF8), Opts);
                if (c is not null)
                {
                    c.Repos = c.Repos?.Where(p => !string.IsNullOrWhiteSpace(p)).Distinct(StringComparer.OrdinalIgnoreCase).ToList() ?? new();
                    c.IntervalSec = Math.Clamp(c.IntervalSec, 20, 3600);
                    c.MaxCommits = Math.Clamp(c.MaxCommits, 10, 500);
                    return c;
                }
            }
        }
        catch (Exception e)
        {
            Log.Warn("读取 git-repos.json 失败，改用默认值：" + e.Message);
        }

        var fresh = new GitConfig();
        fresh.Save();
        return fresh;
    }

    public void Save()
    {
        try
        {
            File.WriteAllText(ConfigFile, JsonSerializer.Serialize(this, Opts), new UTF8Encoding(false));
        }
        catch (Exception e)
        {
            Log.Warn("写入 git-repos.json 失败：" + e.Message);
        }
    }

    /// <summary>加一个仓库；重复或不是 git 仓库都会拒绝，并返回原因。</summary>
    public (bool ok, string why) Add(string path)
    {
        var full = Path.GetFullPath(path).TrimEnd('\\', '/');
        if (!Directory.Exists(full)) return (false, "目录不存在");
        // .git 可能是目录（普通仓库）也可能是文件（worktree / submodule）
        if (!Directory.Exists(Path.Combine(full, ".git")) && !File.Exists(Path.Combine(full, ".git")))
            return (false, "不是 git 仓库（找不到 .git）");
        if (Repos.Contains(full, StringComparer.OrdinalIgnoreCase)) return (false, "已经在列表里");
        Repos.Add(full);
        Save();
        return (true, "已添加");
    }

    public void Remove(string path)
    {
        if (Repos.RemoveAll(p => string.Equals(p, path, StringComparison.OrdinalIgnoreCase)) > 0) Save();
    }
}