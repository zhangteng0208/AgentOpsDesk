using System.IO;
using System.Text;

namespace AgentOpsDesk;

/// <summary>
/// 极简日志：写到 %LOCALAPPDATA%\AgentOpsDesk\logs\app.log。
/// 桌面层窗口没有控制台可看，出问题时这里是唯一线索。
/// </summary>
internal static class Log
{
    private static readonly object Gate = new();
    private static string _path = "";
    private const long MaxBytes = 2 * 1024 * 1024;

    public static string Dir { get; private set; } = "";
    public static string Path => _path;

    public static void Init()
    {
        Dir = System.IO.Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "AgentOpsDesk", "logs");
        System.IO.Directory.CreateDirectory(Dir);
        _path = System.IO.Path.Combine(Dir, "app.log");
        Roll();
    }

    private static void Roll()
    {
        try
        {
            if (File.Exists(_path) && new FileInfo(_path).Length > MaxBytes)
            {
                var old = System.IO.Path.Combine(Dir, "app.1.log");
                if (File.Exists(old)) File.Delete(old);
                File.Move(_path, old);
            }
        }
        catch { /* 日志轮转失败不该影响主流程 */ }
    }

    public static void Write(string level, string message)
    {
        var line = $"{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff} [{level}] {message}";
        try
        {
            lock (Gate)
            {
                if (_path.Length == 0) Init();
                Roll();
                File.AppendAllText(_path, line + Environment.NewLine, Encoding.UTF8);
            }
        }
        catch { /* 写不进去就算了，不要因为日志把程序搞崩 */ }
    }

    public static void Info(string m) => Write("INFO", m);
    public static void Warn(string m) => Write("WARN", m);
    public static void Error(string m) => Write("ERR ", m);
    public static void Error(string m, Exception e) => Write("ERR ", m + " :: " + e.GetType().Name + ": " + e.Message);
}