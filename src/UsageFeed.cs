using System.Diagnostics;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace AgentOpsDesk;

/// <summary>
/// 「AI 用量」面板的数据源：跑配置里的 <c>UsageCmd</c> 那条命令，
/// 把结果整段交给页面去画。宿主不认识任何具体厂商的输出格式。
///
/// 这里刻意**不在 C# 侧给套餐字段建模**：Open Design 有订阅 + 额度池 + 账号级数字三坨，
/// 将来接别的源字段形状又会不同 —— 交给皮肤按自己的数据形状渲染更不容易走样。
/// 宿主只负责三件事：
///   1. 把命令跑起来（超时/退出码/编码都处理好）；
///   2. 确认它吐出来的是一段合法 JSON，否则拒绝推给页面；
///   3. 在外面包一层「何时查的 / 花了多久 / 错在哪」的元信息，面板据此显示新鲜度。
/// </summary>
internal sealed class UsageFeed
{
    private static readonly JsonSerializerOptions Opts = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    private readonly string _cmd;
    private readonly int _timeoutMs;
    private string _payload = "";

    /// <summary>最近一次要推给页面的 JSON（含元信息）。第一次查询前是空串。</summary>
    public string Payload => _payload;

    /// <summary>给日志看的一句话摘要。</summary>
    public string Summary { get; private set; } = "尚未查询";

    public UsageFeed(string cmd, int timeoutSeconds = 60)
    {
        _cmd = (cmd ?? "").Trim();
        _timeoutMs = Math.Clamp(timeoutSeconds, 5, 600) * 1000;
    }

    public async Task<bool> RefreshAsync(CancellationToken ct)
    {
        var at = DateTimeOffset.Now.ToString("yyyy-MM-dd'T'HH:mm:sszzz");
        var sw = Stopwatch.StartNew();
        try
        {
            if (_cmd.Length == 0) { Fail(at, sw, "配置里的 UsageCmd 是空的", null); return false; }

            // 走 cmd /c：命令可能是 .cmd/.bat shim，直接 CreateProcess 起不了，
            // 而 UseShellExecute=true 又拿不到输出。
            var psi = new ProcessStartInfo("cmd.exe", "/c " + _cmd)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                // 命令是 node 程序，输出是 UTF-8；不指定的话按 OEM 代码页解，中文会乱
                StandardOutputEncoding = new UTF8Encoding(false),
                StandardErrorEncoding = new UTF8Encoding(false),
            };

            using var p = Process.Start(psi) ?? throw new InvalidOperationException("无法启动 cmd.exe");
            var outTask = p.StandardOutput.ReadToEndAsync();
            var errTask = p.StandardError.ReadToEndAsync();

            using (var cts = CancellationTokenSource.CreateLinkedTokenSource(ct))
            {
                cts.CancelAfter(_timeoutMs);
                try
                {
                    await p.WaitForExitAsync(cts.Token);
                }
                catch (OperationCanceledException) when (!ct.IsCancellationRequested)
                {
                    try { p.Kill(true); } catch { }
                    Fail(at, sw, $"查询超时（超过 {_timeoutMs / 1000} 秒）", null);
                    return false;
                }
            }

            var stdout = (await outTask).Trim();
            var stderr = (await errTask).Trim();
            sw.Stop();

            if (p.ExitCode != 0)
            {
                var why = stderr.Length > 0 ? stderr : stdout;
                Fail(at, sw, $"命令退出码 {p.ExitCode}", Tail(why));
                return false;
            }

            using var doc = JsonDocument.Parse(stdout);   // 不是合法 JSON 就在这里抛出
            _payload = Wrap(at, sw.ElapsedMilliseconds, doc.RootElement, null, null);
            Summary = Summarize(doc.RootElement);
            return true;
        }
        catch (JsonException e)
        {
            sw.Stop();
            Fail(at, sw, "命令输出不是合法 JSON：" + e.Message, null);
            return false;
        }
        catch (Exception e)
        {
            sw.Stop();
            Fail(at, sw, e.Message, null);
            return false;
        }
    }

    private void Fail(string at, Stopwatch sw, string err, string? tail)
    {
        _payload = Wrap(at, sw.ElapsedMilliseconds, null, err, tail);
        Summary = "失败：" + err;
    }

    /// <summary>把元信息和原始 JSON 拼成给页面的载荷；原始 JSON 是解析过的 JsonElement，会被原样嵌入。</summary>
    private string Wrap(string at, long ms, JsonElement? data, string? err, string? tail)
    {
        var o = new Dictionary<string, object?>
        {
            ["ok"] = err is null,
            ["at"] = at,
            ["ms"] = ms,
            // 面板页脚显示「这次查的是什么」：换数据源时一眼能看出跑的还是旧命令
            ["cmd"] = _cmd,
        };
        if (data.HasValue) o["data"] = data.Value;
        if (err is not null) o["err"] = err;
        if (tail is not null) o["tail"] = tail;
        return JsonSerializer.Serialize(o, Opts);
    }

    /// <summary>日志摘要：一眼看出订阅档位、余额、coding 额度、今日消耗。用的是数据本身，不另算。</summary>
    private static string Summarize(JsonElement root)
    {
        try
        {
            // 当前唯一的数据形状：订阅 + 额度池 + 账号级数字，没有 items[]
            if (root.TryGetProperty("provider", out var prov) && prov.GetString() == "open-design")
            {
                var b = root.TryGetProperty("balance", out var bl) ? bl : default;
                var c = root.TryGetProperty("consumption", out var cs) ? cs : default;
                var p = root.TryGetProperty("plan", out var pl) ? pl : default;
                var cp = root.TryGetProperty("codingPlan", out var cpv) && cpv.ValueKind == JsonValueKind.Object ? cpv : default;

                string Usd(JsonElement host, string name) =>
                    host.ValueKind == JsonValueKind.Object && host.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number
                        ? "$" + v.GetDouble().ToString("0.00") : "$—";

                var od = new List<string>();
                var tier = p.ValueKind == JsonValueKind.Object ? Str(p, "tier") : null;
                if (tier is not null) od.Add(tier);
                od.Add("余额 " + Usd(b, "totalUsd"));
                if (cp.ValueKind == JsonValueKind.Object && cp.TryGetProperty("percent", out var pv) && pv.ValueKind == JsonValueKind.Number)
                    od.Add("coding " + pv.GetDouble().ToString("0.#") + "%");
                od.Add("今日 " + Usd(c, "todayUsd"));
                return string.Join("，", od);
            }

            // 认不出的形状：把 provider 原样记下来，换数据源时日志里能直接看到差在哪
            var name = root.TryGetProperty("provider", out var pn) && pn.ValueKind == JsonValueKind.String
                ? pn.GetString() : "未写 provider";
            return "不认识的数据形状：" + name;
        }
        catch
        {
            return "（摘要解析失败）";
        }
    }

    private static string? Str(JsonElement e, string name)
        => e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    private static string Tail(string s)
    {
        s = s.Replace('\r', ' ').Replace('\n', ' ').Trim();
        return s.Length <= 200 ? s : "…" + s[^200..];
    }
}
