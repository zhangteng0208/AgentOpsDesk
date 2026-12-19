using System.Globalization;
using System.Net.Http;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentOpsDesk;

/// <summary>
/// 天气采集：open-meteo（免费、免 key、中国城市按经纬度取数）。
///
/// 两段式：
///   ① 城市名 → 经纬度（geocoding），结果回写 config.json 缓存，之后不再重复解析；
///   ② 经纬度 → 实时天气 + 今日高低温 + 未来数日的高低温、天气码与降水。
///
/// 宿主与皮肤的约定和别的卡片一致：写 window.__AO_WEATHER__，再派发 ao-weather 事件。
/// 取数失败也照推 —— 面板要显示失败原因，而不是停在上一轮的数据上装作没事。
/// </summary>
internal sealed class WeatherFeed
{
    private static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(15) };

    private static readonly JsonSerializerOptions JsonOut = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    private readonly AppConfig _cfg;

    public WeatherFeed(AppConfig cfg) => _cfg = cfg;

    /// <summary>推给页面的 JSON 字符串。</summary>
    public string Payload { get; private set; } = "{}";

    /// <summary>写日志用的一行摘要。</summary>
    public string Summary { get; private set; } = "未设置城市";

    public bool HasCity => !string.IsNullOrWhiteSpace(_cfg.WeatherCity);

    /// <summary>
    /// 采一轮。返回 true 表示拿到的是有效天气；false 时 Payload 里带错误说明。
    /// </summary>
    public async Task<bool> RefreshAsync(CancellationToken ct)
    {
        if (!HasCity)
        {
            Payload = Pack(new()
            {
                ["ok"] = false,
                ["needCity"] = true,
                ["city"] = "",
                ["err"] = "还没选城市：托盘 → 天气城市",
                ["at"] = DateTimeOffset.Now.ToString("O"),
            });
            Summary = "未设置城市（托盘 → 天气城市）";
            return false;
        }

        try
        {
            if (_cfg.WeatherLat is null || _cfg.WeatherLon is null)
            {
                var (ok, why) = await ResolveAsync(ct);
                if (!ok)
                {
                    Payload = Pack(new()
                    {
                        ["ok"] = false,
                        ["city"] = _cfg.WeatherCity,
                        ["prov"] = _cfg.WeatherProvince,
                        ["err"] = why,
                        ["at"] = DateTimeOffset.Now.ToString("O"),
                    });
                    Summary = $"城市解析失败：{why}";
                    return false;
                }
            }

            var lat = _cfg.WeatherLat!.Value;
            var lon = _cfg.WeatherLon!.Value;
            var url = "https://api.open-meteo.com/v1/forecast" +
                      "?latitude=" + lat.ToString("0.####", CultureInfo.InvariantCulture) +
                      "&longitude=" + lon.ToString("0.####", CultureInfo.InvariantCulture) +
                      "&current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,weather_code,cloud_cover,pressure_msl,wind_speed_10m,wind_direction_10m,wind_gusts_10m" +
                      "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,uv_index_max,wind_speed_10m_max" +
                      "&timezone=auto&forecast_days=7";

            var body = await Http.GetStringAsync(url, ct);
            var root = JsonNode.Parse(body) as JsonObject;
            var cur = root?["current"] as JsonObject;
            var day = root?["daily"] as JsonObject;
            if (cur is null)
                throw new InvalidOperationException("返回里没有 current 段");

            var code = (int)Num(cur, "weather_code");
            var isDay = Num(cur, "is_day") >= 1;
            var (txt, sym) = Describe(code, isDay);
            var t = Num(cur, "temperature_2m");
            var feels = Num(cur, "apparent_temperature");
            var hum = Num(cur, "relative_humidity_2m");
            var wind = Num(cur, "wind_speed_10m");
            var tmax = First(day?["temperature_2m_max"] as JsonArray);
            var tmin = First(day?["temperature_2m_min"] as JsonArray);
            var precip = First(day?["precipitation_probability_max"] as JsonArray);
            var days = new List<Dictionary<string, object?>>();
            var dayCodes = day?["weather_code"] as JsonArray;
            var dayDates = day?["time"] as JsonArray;
            var dayMax = day?["temperature_2m_max"] as JsonArray;
            var dayMin = day?["temperature_2m_min"] as JsonArray;
            var dayProb = day?["precipitation_probability_max"] as JsonArray;
            var dayRain = day?["precipitation_sum"] as JsonArray;
            var dayUv = day?["uv_index_max"] as JsonArray;
            var dayWind = day?["wind_speed_10m_max"] as JsonArray;
            if (dayDates is not null)
            {
                for (var i = 0; i < dayDates.Count; i++)
                {
                    var dc = (int)Math.Round(At(dayCodes, i));
                    days.Add(new()
                    {
                        ["date"] = TextAt(dayDates, i),
                        ["code"] = dc,
                        ["txt"] = Describe(dc, true).txt,
                        ["tmax"] = Math.Round(At(dayMax, i)),
                        ["tmin"] = Math.Round(At(dayMin, i)),
                        ["precip"] = Math.Round(At(dayProb, i)),
                        ["rain"] = Math.Round(At(dayRain, i), 1),
                        ["uv"] = Math.Round(At(dayUv, i), 1),
                        ["wind"] = Math.Round(At(dayWind, i), 1),
                    });
                }
            }
            var windDir = Num(cur, "wind_direction_10m");

            Payload = Pack(new()
            {
                ["ok"] = true,
                ["prov"] = _cfg.WeatherProvince,
                ["city"] = _cfg.WeatherCity,
                ["lat"] = Math.Round(lat, 3),
                ["lon"] = Math.Round(lon, 3),
                ["t"] = Math.Round(t, 1),
                ["feels"] = Math.Round(feels, 1),
                ["hum"] = Math.Round(hum),
                ["wind"] = Math.Round(wind, 1),
                ["windDir"] = (int)Math.Round(windDir) % 360,
                ["windDirTxt"] = Direction(windDir),
                ["gust"] = Math.Round(Num(cur, "wind_gusts_10m"), 1),
                ["rain"] = Math.Round(Num(cur, "precipitation"), 1),
                ["cloud"] = Math.Round(Num(cur, "cloud_cover")),
                ["pressure"] = Math.Round(Num(cur, "pressure_msl")),
                ["code"] = code,
                ["txt"] = txt,
                ["sym"] = sym,
                ["day"] = isDay ? 1 : 0,
                ["tmax"] = Math.Round(tmax, 0),
                ["tmin"] = Math.Round(tmin, 0),
                ["precip"] = Math.Round(precip, 0),
                ["uv"] = Math.Round(At(dayUv, 0), 1),
                ["days"] = days,
                ["at"] = DateTimeOffset.Now.ToString("O"),
                ["src"] = "open-meteo",
            });
            Summary = $"{_cfg.WeatherProvince}{_cfg.WeatherCity} {txt} {t:0.#}°C（体感 {feels:0.#}° 湿 {hum:0}% 风 {wind:0.#}km/h 高{tmax:0}/低{tmin:0}°）";
            return true;
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception e)
        {
            Payload = Pack(new()
            {
                ["ok"] = false,
                ["city"] = _cfg.WeatherCity,
                ["prov"] = _cfg.WeatherProvince,
                ["err"] = e.Message,
                ["at"] = DateTimeOffset.Now.ToString("O"),
            });
            Summary = "取天气失败：" + e.Message;
            return false;
        }
    }

    /// <summary>城市名 → 经纬度，写回配置。</summary>
    public async Task<(bool ok, string why)> ResolveAsync(CancellationToken ct)
    {
        var city = (_cfg.WeatherCity ?? "").Trim();
        if (city.Length == 0) return (false, "城市为空");

        try
        {
            var url = "https://geocoding-api.open-meteo.com/v1/search?name=" + Uri.EscapeDataString(city) +
                      "&count=5&language=zh&format=json&countryCode=CN";
            var body = await Http.GetStringAsync(url, ct);
            var root = JsonNode.Parse(body) as JsonObject;
            var arr = root?["results"] as JsonArray;

            // 优先拿中国的记录，并且省名要对得上：同名城市跨省很常见，
            // 只看 country_code 会挑到别省的同一个名字，把用户设的城市顶掉。
            JsonObject? pick = null, cn = null, any = null;
            var prov = (_cfg.WeatherProvince ?? "").Trim();
            if (arr is not null)
            {
                foreach (var n in arr)
                {
                    if (n is not JsonObject o) continue;
                    any ??= o;
                    var cc = o["country_code"]?.GetValue<string>() ?? "";
                    if (!cc.Equals("CN", StringComparison.OrdinalIgnoreCase)) continue;
                    cn ??= o;
                    if (pick is null && prov.Length > 0 && AdminMatches(o["admin1"]?.GetValue<string>(), prov))
                        pick = o;
                }
            }
            pick ??= cn ?? any;

            if (pick is null) return (false, $"地理编码没找到「{city}」");

            _cfg.WeatherLat = pick["latitude"]!.GetValue<double>();
            _cfg.WeatherLon = pick["longitude"]!.GetValue<double>();
            var admin = pick["admin1"]?.GetValue<string>() ?? "";
            if (!string.IsNullOrWhiteSpace(admin) && string.IsNullOrWhiteSpace(_cfg.WeatherProvince))
                _cfg.WeatherProvince = admin;
            // 用户填的城市名不再被 open-meteo 的官方名覆盖：
            // 官方名常带「市」或写成别的写法，一覆盖托盘菜单和 CLOCK 就显示成用户没设过的城市。
            var official = pick["name"]?.GetValue<string>();
            if (!string.IsNullOrWhiteSpace(official) && !official.Equals(city, StringComparison.Ordinal))
                Log.Info($"天气城市官方名：{official}（保留用户设置：{city}）");
            _cfg.Save();
            Log.Info($"天气城市已解析：{_cfg.WeatherProvince}{_cfg.WeatherCity} → {_cfg.WeatherLat:0.###},{_cfg.WeatherLon:0.###}");
            return (true, "ok");
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception e)
        {
            return (false, "解析城市失败：" + e.Message);
        }
    }

    /// <summary>
    /// admin1 是「辽宁省」「内蒙古自治区」「北京市」这类全称，和托盘里选的省名互相比对。
    /// 只做去后缀的包含/前缀比对，够应付「辽宁」↔「辽宁省」这种差异。
    /// </summary>
    private static bool AdminMatches(string? admin, string prov)
    {
        if (string.IsNullOrWhiteSpace(admin) || string.IsNullOrWhiteSpace(prov)) return false;
        if (admin.Contains(prov) || prov.Contains(admin)) return true;
        static string Bare(string s) => s
            .Replace("省", "").Replace("市", "").Replace("自治区", "").Replace("特别行政区", "")
            .Replace("壮族", "").Replace("回族", "").Replace("维吾尔", "");
        var a = Bare(admin);
        var p = Bare(prov);
        return a.Length > 1 && p.Length > 1 && a.StartsWith(p, StringComparison.Ordinal);
    }

    private static double Num(JsonObject o, string key)
    {
        var n = o[key];
        if (n is null) return 0;
        try { return n.GetValue<double>(); }
        catch { return 0; }
    }

    private static double First(JsonArray? a)
    {
        if (a is null || a.Count == 0) return 0;
        try { return a[0]!.GetValue<double>(); }
        catch { return 0; }
    }

    private static double At(JsonArray? a, int i)
    {
        if (a is null || i < 0 || i >= a.Count) return 0;
        try { return a[i]!.GetValue<double>(); }
        catch { return 0; }
    }

    private static string TextAt(JsonArray? a, int i)
    {
        if (a is null || i < 0 || i >= a.Count) return "";
        try { return a[i]?.GetValue<string>() ?? ""; }
        catch { return ""; }
    }

    /// <summary>风向角（气象向上风向）→ 八方位中文，供紧凑的实况指标使用。</summary>
    private static string Direction(double degrees)
    {
        string[] names = ["北风", "东北风", "东风", "东南风", "南风", "西南风", "西风", "西北风"];
        var normalized = ((degrees % 360) + 360) % 360;
        return names[(int)Math.Round(normalized / 45.0) % names.Length];
    }

    private static string Pack(Dictionary<string, object?> d) =>
        JsonSerializer.Serialize(d, JsonOut);

    /// <summary>WMO 天气码 → 中文描述 + 单色符号（不用 emoji，彩色图标和这块单色 HUD 不搭）。</summary>
    private static (string txt, string sym) Describe(int code, bool isDay) => code switch
    {
        0 => ("晴", isDay ? "☀" : "☾"),
        1 => ("晴间少云", isDay ? "☀" : "☾"),
        2 => ("多云", "☁"),
        3 => ("阴", "☁"),
        45 or 48 => ("雾", "≡"),
        51 => ("轻微毛毛雨", "☂"),
        53 => ("毛毛雨", "☂"),
        55 => ("浓密毛毛雨", "☂"),
        56 or 57 => ("冻毛毛雨", "☂"),
        61 => ("小雨", "☂"),
        63 => ("中雨", "☂"),
        65 => ("大雨", "☂"),
        66 or 67 => ("冻雨", "☂"),
        71 => ("小雪", "❄"),
        73 => ("中雪", "❄"),
        75 => ("大雪", "❄"),
        77 => ("雪粒", "❄"),
        80 => ("阵雨", "☂"),
        81 => ("强阵雨", "☂"),
        82 => ("暴雨", "☂"),
        85 => ("阵雪", "❄"),
        86 => ("强阵雪", "❄"),
        95 => ("雷阵雨", "⚡"),
        96 => ("雷阵雨伴冰雹", "⚡"),
        99 => ("强雷暴伴冰雹", "⚡"),
        _ => ("未知", "·"),
    };
}
