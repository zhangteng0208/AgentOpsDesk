use crate::git;
use chrono::{Local, SecondsFormat};
use desk_core::AppConfig;
use serde_json::{Value, json};
use std::{
    io::Read,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub struct FeedOutput {
    pub payload: String,
    pub summary: String,
}

fn stamp() -> String {
    Local::now().to_rfc3339_opts(SecondsFormat::Secs, false)
}

fn capture(
    program: &str,
    args: &[&str],
    timeout: Duration,
) -> std::io::Result<(bool, Option<i32>, String, String)> {
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // GUI-subsystem hosts have no console for a console helper to inherit;
        // suppressing the new console prevents periodic cmd flashes.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command.spawn()?;
    let take = |pipe: Option<Box<dyn Read + Send>>| {
        thread::spawn(move || {
            let mut bytes = Vec::new();
            if let Some(mut p) = pipe {
                let _ = p.read_to_end(&mut bytes);
            }
            String::from_utf8_lossy(&bytes).into_owned()
        })
    };
    let out = take(
        child
            .stdout
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
    );
    let err = take(
        child
            .stderr
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
    );
    let start = Instant::now();
    let status = loop {
        if let Some(st) = child.try_wait()? {
            break Some(st);
        }
        if start.elapsed() >= timeout {
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        thread::sleep(Duration::from_millis(15));
    };
    Ok((
        status.is_some(),
        status.and_then(|s| s.code()),
        out.join().unwrap_or_default(),
        err.join().unwrap_or_default(),
    ))
}

fn usage_tail(s: &str) -> String {
    let flat = s.replace(['\r', '\n'], " ").trim().to_string();
    if flat.chars().count() <= 200 {
        flat
    } else {
        format!(
            "…{}",
            flat.chars()
                .rev()
                .take(200)
                .collect::<String>()
                .chars()
                .rev()
                .collect::<String>()
        )
    }
}

/// Query Open Design directly using the same local credential contract as
/// tools/od-usage.mjs. No JavaScript runtime or shell is involved.
pub fn od_usage(root: &std::path::Path) -> Result<Value, String> {
    #[derive(Default, serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Cred {
        #[serde(default)]
        api_key: String,
        #[serde(default)]
        cookie: String,
        #[serde(default)]
        workspace_id: String,
        #[serde(default)]
        time_zone: String,
    }
    let file: Cred = std::fs::read_to_string(root.join("od-session.json"))
        .ok()
        .and_then(|s| serde_json::from_str(s.trim_start_matches('\u{feff}')).ok())
        .unwrap_or_default();
    let env = |key: &str| std::env::var(key).unwrap_or_default();
    let api_key = if env("OD_API_KEY").is_empty() {
        file.api_key
    } else {
        env("OD_API_KEY")
    };
    let cookie = if env("OD_SESSION_COOKIE").is_empty() {
        file.cookie
    } else {
        env("OD_SESSION_COOKIE")
    };
    let workspace = if env("OD_WORKSPACE_ID").is_empty() {
        file.workspace_id
    } else {
        env("OD_WORKSPACE_ID")
    };
    let zone = if file.time_zone.is_empty() {
        "Asia/Shanghai".to_string()
    } else {
        file.time_zone
    };
    const API: &str = "https://amr-api.open-design.ai/api/v1";
    const CREDITS_PER_USD: f64 = 10_000.0;
    let get = |url: &str, use_cookie: bool| -> Result<Value, String> {
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(15))
            .build();
        let mut request = agent.get(url).set("accept", "application/json");
        if use_cookie {
            request = request.set("cookie", &cookie);
        } else {
            request = request.set("authorization", &format!("Bearer {api_key}"));
        }
        match request.call() {
            Ok(response) => response
                .into_string()
                .map_err(|e| e.to_string())
                .and_then(|s| {
                    serde_json::from_str(&s).map_err(|e| format!("返回的不是 JSON：{e}"))
                }),
            Err(ureq::Error::Status(code, _)) => {
                let hint = if code == 401 || code == 403 {
                    "（凭据失效或权限不足：控制台会话会过期，请重新获取）"
                } else {
                    ""
                };
                Err(format!("GET {url} → HTTP {code}{hint}"))
            }
            Err(e) => Err(format!("GET {url} → {e}")),
        }
    };
    let num = |v: &Value| -> Option<f64> {
        match v {
            Value::Number(n) => n.as_f64(),
            Value::String(s) => s.trim().parse().ok(),
            Value::Bool(b) => Some(if *b { 100.0 } else { 0.0 }),
            _ => None,
        }
    };
    fn first_window(v: &Value) -> Option<Vec<Value>> {
        match v {
            Value::Object(m) => {
                if let Some(a) = m.get("windows").and_then(Value::as_array) {
                    return Some(a.clone());
                }
                m.values().find_map(first_window)
            }
            Value::Array(a) => a.iter().find_map(first_window),
            _ => None,
        }
    }
    let label = |sec: f64| -> String {
        let s = if sec > 0.0 { sec.round() as u64 } else { 0 };
        if s == 0 {
            "窗口".into()
        } else if s % 86400 == 0 {
            format!("{} 天", s / 86400)
        } else if s % 3600 == 0 {
            format!("{} 小时", s / 3600)
        } else {
            format!("{} 分", (s + 30) / 60)
        }
    };
    if !cookie.is_empty() && !workspace.is_empty() {
        let usage = get(
            &format!("{API}/workspaces/{workspace}/billing/coding-plan-usage"),
            true,
        )?;
        let raw = first_window(&usage).unwrap_or_default();
        let mut windows = Vec::new();
        for w in raw {
            let Some(limit) = w.get("limitCredits").and_then(num) else {
                continue;
            };
            let Some(remaining) = w.get("remainingCredits").and_then(num) else {
                continue;
            };
            if !limit.is_finite() || limit <= 0.0 || !remaining.is_finite() {
                continue;
            }
            let used = w
                .get("usedCredits")
                .and_then(num)
                .unwrap_or(limit - remaining);
            let dur = w.get("durationSeconds").and_then(num).unwrap_or(0.0);
            let reset = w
                .get("resetsAt")
                .or_else(|| w.get("resetAt"))
                .and_then(Value::as_str)
                .unwrap_or("");
            windows.push(json!({
                "label": label(dur),
                "percent": ((remaining / limit) * 100.0).clamp(0.0, 100.0),
                "resetAt": reset,
                "remainingUsd": remaining / CREDITS_PER_USD,
                "limitUsd": limit / CREDITS_PER_USD,
                "usedUsd": if used.is_finite() { json!(used / CREDITS_PER_USD) } else { Value::Null },
            }));
        }
        if windows.is_empty() {
            return Err("接口里没找到可用的额度窗口（字段缺失，按契约丢弃而不是补 0）".into());
        }
        let worst = windows
            .iter()
            .min_by(|a, b| {
                a["percent"]
                    .as_f64()
                    .partial_cmp(&b["percent"].as_f64())
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .cloned()
            .unwrap();
        let summary = get(
            &format!("{API}/billing/summary?timeZone={}", pct_encode(&zone)),
            true,
        )
        .ok();
        let mut plan = json!({});
        let mut wallet = Value::Null;
        let mut account = json!({});
        if let Some(summary) = summary {
            let s = summary
                .get("data")
                .filter(|v| v.is_object())
                .unwrap_or(&summary);
            if let Some(name) = s
                .pointer("/workspace/name")
                .or_else(|| s.pointer("/workspace/slug"))
                .and_then(Value::as_str)
            {
                account["name"] = json!(name);
            }
            let balance = s
                .get("balanceUsd")
                .and_then(num)
                .or_else(|| s.pointer("/wallet/balanceUsd").and_then(num))
                .or_else(|| s.pointer("/wallet/balance").and_then(num));
            if let Some(v) = balance {
                wallet = json!({"balanceUsd": v, "creditsPerUsd": CREDITS_PER_USD});
            }
            if let Some(v) = s
                .pointer("/plan/tier")
                .or_else(|| s.pointer("/plan/name"))
                .or_else(|| s.pointer("/plan/slug"))
                .and_then(Value::as_str)
            {
                plan["tier"] = json!(v);
            }
            if let Some(v) = s.pointer("/plan/interval").and_then(Value::as_str) {
                plan["interval"] = json!(v);
            }
            if let Some(v) = s
                .pointer("/plan/periodEnd")
                .or_else(|| s.pointer("/plan/currentPeriodEnd"))
                .or_else(|| s.get("periodEnd"))
                .filter(|v| !v.is_null())
            {
                plan["periodEnd"] = v.clone();
            }
            if let Some(v) = s.pointer("/plan/status").and_then(Value::as_str) {
                plan["status"] = json!(v);
            }
            if let Some(v) = s.get("creditsPerUsd").and_then(num) {
                let mut obj = wallet.as_object().cloned().unwrap_or_default();
                obj.insert("creditsPerUsd".into(), json!(v));
                wallet = Value::Object(obj);
            }
        }
        return Ok(json!({"provider":"open-design","plan":plan,"codingPlan":{
            "percent":worst["percent"],"resetAt":worst["resetAt"],"label":worst["label"],"windows":windows
        },"wallet":wallet,"account":account}));
    }
    if !api_key.is_empty() {
        let bal = get(&format!("{API}/wallet/balance"), false)?;
        let d = bal.get("data").filter(|v| v.is_object()).unwrap_or(&bal);
        let usd = d
            .get("balanceUsd")
            .and_then(num)
            .or_else(|| d.get("balance").and_then(num))
            .ok_or_else(|| "钱包接口里没有 balanceUsd".to_string())?;
        return Ok(
            json!({"provider":"open-design","plan":{"status":"wallet-only"},"codingPlan":null,
            "wallet":{"balanceUsd":usd,"creditsPerUsd":CREDITS_PER_USD},
            "account":{},"note":"API Key 读不到 Coding Plan 窗口；要窗口进度请在 od-session.json 里配控制台会话 cookie + workspaceId"}),
        );
    }
    Err("没有凭据：请在 od-session.json 里写 apiKey，或 cookie + workspaceId".into())
}

pub fn usage(cmd: &str, root: &std::path::Path) -> FeedOutput {
    let cmd = cmd.trim();
    let at = stamp();
    let start = Instant::now();
    let wrap = |data: Option<Value>, err: Option<&str>, tail: Option<&str>, ms: u128| {
        let mut o = json!({"ok":err.is_none(),"at":at,"ms":ms,"cmd":cmd});
        if let Some(d) = data {
            o["data"] = d;
        }
        if let Some(e) = err {
            o["err"] = Value::String(e.into());
        }
        if let Some(t) = tail {
            o["tail"] = Value::String(t.into());
        }
        o.to_string()
    };
    if cmd.is_empty() {
        return FeedOutput {
            payload: wrap(None, Some("配置里的 UsageCmd 是空的"), None, 0),
            summary: "失败：配置里的 UsageCmd 是空的".into(),
        };
    }
    // The shipped usage source is now native. Keep a custom command escape
    // hatch for existing installations that configured another provider.
    if cmd.to_ascii_lowercase().contains("od-usage") {
        let ms = start.elapsed().as_millis();
        return match od_usage(root) {
            Ok(data) => {
                let summary = {
                    let usd = |host: &Value, key: &str| {
                        host.get(key)
                            .and_then(Value::as_f64)
                            .map(|v| format!("${v:.2}"))
                            .unwrap_or_else(|| "$—".into())
                    };
                    let mut parts = Vec::new();
                    if let Some(t) = data.pointer("/plan/tier").and_then(Value::as_str) {
                        parts.push(t.to_string());
                    }
                    parts.push(format!("余额 {}", usd(&data["wallet"], "balanceUsd")));
                    if let Some(v) = data.pointer("/codingPlan/percent").and_then(Value::as_f64) {
                        parts.push(format!("coding {}%", v));
                    }
                    parts.push(format!("今日 {}", usd(&data["consumption"], "todayUsd")));
                    parts.join("，")
                };
                FeedOutput {
                    payload: wrap(Some(data), None, None, ms),
                    summary,
                }
            }
            Err(e) => FeedOutput {
                payload: wrap(None, Some(&e), None, ms),
                summary: format!("失败：{e}"),
            },
        };
    }
    match capture("cmd.exe", &["/d", "/s", "/c", cmd], Duration::from_secs(60)) {
        Err(e) => FeedOutput {
            payload: wrap(
                None,
                Some(&e.to_string()),
                None,
                start.elapsed().as_millis(),
            ),
            summary: format!("失败：{e}"),
        },
        Ok((false, _, _, _)) => FeedOutput {
            payload: wrap(
                None,
                Some("查询超时（超过 60 秒）"),
                None,
                start.elapsed().as_millis(),
            ),
            summary: "失败：查询超时（超过 60 秒）".into(),
        },
        Ok((true, code, out, err)) => {
            let ms = start.elapsed().as_millis();
            let out = out.trim();
            let err = err.trim();
            if code != Some(0) {
                let why = format!("命令退出码 {}", code.unwrap_or(-1));
                let tail = usage_tail(if err.is_empty() { out } else { err });
                return FeedOutput {
                    payload: wrap(None, Some(&why), Some(&tail), ms),
                    summary: format!("失败：{why}"),
                };
            }
            match serde_json::from_str::<Value>(out) {
                Err(e) => {
                    let why = format!("命令输出不是合法 JSON：{e}");
                    FeedOutput {
                        payload: wrap(None, Some(&why), None, ms),
                        summary: format!("失败：{why}"),
                    }
                }
                Ok(data) => {
                    let summary = if data.get("provider").and_then(Value::as_str)
                        == Some("open-design")
                    {
                        let usd = |host: &Value, key: &str| {
                            host.get(key)
                                .and_then(Value::as_f64)
                                .map(|v| format!("${v:.2}"))
                                .unwrap_or_else(|| "$—".into())
                        };
                        let mut parts = Vec::new();
                        if let Some(t) = data.pointer("/plan/tier").and_then(Value::as_str) {
                            parts.push(t.to_string());
                        }
                        parts.push(format!("余额 {}", usd(&data["balance"], "totalUsd")));
                        if let Some(v) = data.pointer("/codingPlan/percent").and_then(Value::as_f64)
                        {
                            parts.push(format!("coding {}%", v));
                        }
                        parts.push(format!("今日 {}", usd(&data["consumption"], "todayUsd")));
                        parts.join("，")
                    } else {
                        format!(
                            "不认识的数据形状：{}",
                            data.get("provider")
                                .and_then(Value::as_str)
                                .unwrap_or("未写 provider")
                        )
                    };
                    FeedOutput {
                        payload: wrap(Some(data), None, None, ms),
                        summary,
                    }
                }
            }
        }
    }
}

pub fn git_refresh(cfg: &git::GitConfig) -> FeedOutput {
    let (v, s) = git::refresh(cfg);
    FeedOutput {
        payload: v.to_string(),
        summary: s,
    }
}

fn get(url: &str) -> Result<String, String> {
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(15))
        .build();
    agent
        .get(url)
        .set("User-Agent", "AgentOpsDesk-Rust")
        .call()
        .map_err(|e| e.to_string())?
        .into_string()
        .map_err(|e| e.to_string())
}
fn round(v: f64, d: i32) -> f64 {
    let n = 10f64.powi(d);
    (v * n).round() / n
}
fn num(o: &Value, k: &str) -> f64 {
    o.get(k).and_then(Value::as_f64).unwrap_or(0.0)
}
fn arr_num(o: &Value, k: &str, i: usize) -> f64 {
    o.get(k)
        .and_then(Value::as_array)
        .and_then(|a| a.get(i))
        .and_then(Value::as_f64)
        .unwrap_or(0.0)
}
fn first(o: &Value, k: &str) -> f64 {
    arr_num(o, k, 0)
}

fn describe(code: i32, day: bool) -> (&'static str, &'static str) {
    match code {
        0 => ("晴", if day { "☀" } else { "☾" }),
        1 => ("晴间少云", if day { "☀" } else { "☾" }),
        2 => ("多云", "☁"),
        3 => ("阴", "☁"),
        45 | 48 => ("雾", "≡"),
        51 => ("轻微毛毛雨", "☂"),
        53 => ("毛毛雨", "☂"),
        55 => ("浓密毛毛雨", "☂"),
        56 | 57 => ("冻毛毛雨", "☂"),
        61 => ("小雨", "☂"),
        63 => ("中雨", "☂"),
        65 => ("大雨", "☂"),
        66 | 67 => ("冻雨", "☂"),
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
    }
}
fn direction(d: f64) -> &'static str {
    let n = ((d % 360.0) + 360.0) % 360.0;
    [
        "北风",
        "东北风",
        "东风",
        "东南风",
        "南风",
        "西南风",
        "西风",
        "西北风",
    ][((n / 45.0).round() as usize) % 8]
}
fn admin_matches(admin: &str, prov: &str) -> bool {
    if admin.contains(prov) || prov.contains(admin) {
        return true;
    }
    let bare = |s: &str| {
        ["省", "市", "自治区", "特别行政区", "壮族", "回族", "维吾尔"]
            .iter()
            .fold(s.to_string(), |a, x| a.replace(x, ""))
    };
    let (a, p) = (bare(admin), bare(prov));
    a.chars().count() > 1 && p.chars().count() > 1 && a.starts_with(&p)
}
fn pct_encode(s: &str) -> String {
    s.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
                char::from(b).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

pub fn weather(cfg: &AppConfig) -> (FeedOutput, Option<(f64, f64)>) {
    let at = stamp();
    let city = cfg.weather_city.trim();
    let pack = |o: Value| FeedOutput {
        payload: o.to_string(),
        summary: String::new(),
    };
    if city.is_empty() {
        let mut f = pack(
            json!({"ok":false,"needCity":true,"city":"","err":"还没选城市：托盘 → 天气城市","at":at}),
        );
        f.summary = "未设置城市（托盘 → 天气城市）".into();
        return (f, None);
    }
    let mut resolved = None;
    let (lat, lon) = match (cfg.weather_lat, cfg.weather_lon) {
        (Some(a), Some(b)) => (a, b),
        _ => {
            let url = format!(
                "https://geocoding-api.open-meteo.com/v1/search?name={}&count=5&language=zh&format=json&countryCode=CN",
                pct_encode(city)
            );
            let body = match get(&url) {
                Ok(v) => v,
                Err(e) => {
                    let mut f = pack(
                        json!({"ok":false,"city":city,"prov":cfg.weather_province,"err":format!("解析城市失败：{e}"),"at":at}),
                    );
                    f.summary = "城市解析失败".into();
                    return (f, None);
                }
            };
            let root: Value = match serde_json::from_str(&body) {
                Ok(v) => v,
                Err(e) => {
                    let mut f = pack(
                        json!({"ok":false,"city":city,"prov":cfg.weather_province,"err":format!("解析城市失败：{e}"),"at":at}),
                    );
                    f.summary = "城市解析失败".into();
                    return (f, None);
                }
            };
            let items = root
                .get("results")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if items.is_empty() {
                let mut f = pack(
                    json!({"ok":false,"city":city,"prov":cfg.weather_province,"err":format!("地理编码没找到「{city}」"),"at":at}),
                );
                f.summary = "城市解析失败".into();
                return (f, None);
            }
            let cn = items.iter().find(|v| {
                v.get("country_code")
                    .and_then(Value::as_str)
                    .is_some_and(|s| s.eq_ignore_ascii_case("CN"))
            });
            let prov = cfg.weather_province.trim();
            let pick = items
                .iter()
                .find(|v| {
                    cn.is_some()
                        && !prov.is_empty()
                        && v.get("admin1")
                            .and_then(Value::as_str)
                            .is_some_and(|a| admin_matches(a, prov))
                })
                .or(cn)
                .unwrap_or(&items[0]);
            let (a, b) = (num(pick, "latitude"), num(pick, "longitude"));
            resolved = Some((a, b));
            (a, b)
        }
    };
    let url = format!(
        "https://api.open-meteo.com/v1/forecast?latitude={lat:.4}&longitude={lon:.4}&current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,weather_code,cloud_cover,pressure_msl,wind_speed_10m,wind_direction_10m,wind_gusts_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,uv_index_max,wind_speed_10m_max&timezone=auto&forecast_days=7"
    );
    let body = match get(&url) {
        Ok(v) => v,
        Err(e) => {
            let mut f =
                pack(json!({"ok":false,"city":city,"prov":cfg.weather_province,"err":e,"at":at}));
            f.summary = "取天气失败".into();
            return (f, resolved);
        }
    };
    let root: Value = match serde_json::from_str(&body) {
        Ok(v) => v,
        Err(e) => {
            let mut f = pack(
                json!({"ok":false,"city":city,"prov":cfg.weather_province,"err":e.to_string(),"at":at}),
            );
            f.summary = "取天气失败".into();
            return (f, resolved);
        }
    };
    let cur = &root["current"];
    let day = &root["daily"];
    if !cur.is_object() {
        let mut f = pack(json!({"ok":false,"city":city,"err":"返回里没有 current 段","at":at}));
        f.summary = "取天气失败".into();
        return (f, resolved);
    }
    let code = num(cur, "weather_code") as i32;
    let is_day = num(cur, "is_day") >= 1.0;
    let (txt, sym) = describe(code, is_day);
    let t = num(cur, "temperature_2m");
    let feels = num(cur, "apparent_temperature");
    let hum = num(cur, "relative_humidity_2m");
    let wind = num(cur, "wind_speed_10m");
    let dir = num(cur, "wind_direction_10m");
    let mut days = Vec::new();
    if let Some(times) = day.get("time").and_then(Value::as_array) {
        for (i, date) in times.iter().enumerate() {
            let dc = arr_num(day, "weather_code", i).round() as i32;
            days.push(json!({"date":date,"code":dc,"txt":describe(dc,true).0,"tmax":round(arr_num(day,"temperature_2m_max",i),0),"tmin":round(arr_num(day,"temperature_2m_min",i),0),"precip":round(arr_num(day,"precipitation_probability_max",i),0),"rain":round(arr_num(day,"precipitation_sum",i),1),"uv":round(arr_num(day,"uv_index_max",i),1),"wind":round(arr_num(day,"wind_speed_10m_max",i),1)}));
        }
    }
    let tmax = first(day, "temperature_2m_max");
    let tmin = first(day, "temperature_2m_min");
    let precip = first(day, "precipitation_probability_max");
    let payload = json!({"ok":true,"prov":cfg.weather_province,"city":city,"lat":round(lat,3),"lon":round(lon,3),
        "t":round(t,1),"feels":round(feels,1),"hum":round(hum,0),"wind":round(wind,1),"windDir":(dir.round() as i32)%360,"windDirTxt":direction(dir),
        "gust":round(num(cur,"wind_gusts_10m"),1),"rain":round(num(cur,"precipitation"),1),"cloud":round(num(cur,"cloud_cover"),0),"pressure":round(num(cur,"pressure_msl"),0),
        "code":code,"txt":txt,"sym":sym,"day":if is_day{1}else{0},"tmax":round(tmax,0),"tmin":round(tmin,0),"precip":round(precip,0),
        "uv":round(arr_num(day,"uv_index_max",0),1),"days":days,"at":at,"src":"open-meteo"});
    (
        FeedOutput {
            payload: payload.to_string(),
            summary: format!(
                "{}{city} {txt} {:.1}°C（体感 {feels:.1}° 湿 {hum:.0}% 风 {wind:.1}km/h 高{tmax:.0}/低{tmin:.0}°）",
                cfg.weather_province, t
            ),
        },
        resolved,
    )
}

pub fn weather_empty() -> FeedOutput {
    FeedOutput {
        payload: "{}".into(),
        summary: "未设置城市".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires the local Open Design session and network"]
    fn live_open_design_usage_matches_credential_mode() {
        let value = od_usage(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .unwrap()
                .parent()
                .unwrap()
                .parent()
                .unwrap(),
        )
        .expect("native usage query");
        assert_eq!(value["provider"], "open-design");
        assert!(value["codingPlan"].is_object() || value["plan"]["status"] == "wallet-only");
        println!("{}", serde_json::to_string(&value).unwrap());
    }
}
