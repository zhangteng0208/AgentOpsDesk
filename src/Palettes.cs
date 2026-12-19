using System.Linq;
using System.Text.Json;

namespace AgentOpsDesk;

/// <summary>
/// 夜间主题的配色方案。
///
/// 实现方式是「只覆盖 CSS 变量」，不去改 app\index.html：
///   · 页面的颜色全部来自 :root 上的变量，连画布也是 getComputedStyle 读 --c-* 之后再上色；
///   · 页面自己导出了 onTheme()，调一次它就会重读变量并标记整屏重绘。
/// 所以「注入一张 !important 的覆盖样式表 + 调一次 onTheme()」就能整体换色。
/// 这样上游页面更新时直接覆盖 app\ 也不会把配色弄丢。
/// （前提是页面继续用变量；哪天它改成硬编码颜色，这里就会失效，那就只能改 index.html 了。）
///
/// 覆盖块只命中夜间主题（:root[data-theme="dark"] 以及系统深色下的默认态），
/// 所以「纸面」浅色主题保持原样不受影响。
/// </summary>
internal static class Palettes
{
    /// <summary>一套配色。<see cref="Vars"/> 为空 = 不覆盖，用页面原版。</summary>
    internal sealed record Palette(string Key, string Label, string Vars);

    private static readonly Palette Gold = new("gold", "金色 · 琥珀 CRT",
        "--bg:#060503;--panel:#100d07;--band:#0b0905;--ink:#f7ebc8;--ink2:#d9b45f;" +
        "--mute:#a08447;--hair:#33280f;--hair2:#1e1708;--accent:#ffd27d;--bar:#d9b45f;" +
        "--chip-fg:#120c02;--scan:rgba(255,210,125,.022);--c-line:#dcaa3c;--c-hi:#fff5e0;" +
        "--c-hot:#ffb63d;--c-text:#eccf9a;--c-dim:#a3854a;--v-read:#dcaa3c");

    private static readonly Palette Ice = new("ice", "冰蓝",
        "--bg:#030507;--panel:#060e12;--band:#040a0c;--ink:#c6eefb;--ink2:#5fc4d6;" +
        "--mute:#4c93a1;--hair:#143036;--hair2:#0c1e22;--accent:#7de3ff;--bar:#5fc4d6;" +
        "--chip-fg:#021017;--scan:rgba(125,227,255,.022);--c-line:#38c8e8;--c-hi:#e8fbff;" +
        "--c-hot:#3dd8ff;--c-text:#a6dcf0;--c-dim:#4e94ab;--v-read:#38c8e8");

    private static readonly Palette Violet = new("violet", "紫罗兰",
        "--bg:#050307;--panel:#0d0612;--band:#09040c;--ink:#f2dcff;--ink2:#c78ae6;" +
        "--mute:#a97cc4;--hair:#2c1436;--hair2:#1c0b22;--accent:#dca0ff;--bar:#c78ae6;" +
        "--chip-fg:#100218;--scan:rgba(220,160,255,.022);--c-line:#c882f0;--c-hi:#f8ecff;" +
        "--c-hot:#c860ff;--c-text:#e8c8f8;--c-dim:#a172bd;--v-read:#c882f0");

    /// <summary>
    /// SpaceX · 飞行黑。取自 DESIGN-spacex.md 的品牌原值：
    /// canvas-night #000000 / canvas-night-soft #0a0a0a / on-primary #ffffff /
    /// on-primary-mute #f0f0fa / hairline-on-dark #3a3a3f。
    /// 品牌没有强调色，所以 accent 用纯白 —— 强调靠「亮度的极高对比」而不是色相。
    ///
    /// 粒子四相是一组<b>等比亮度阶梯</b>（不是随手挑四档灰）：
    /// 撤掉色相后，辨识粒子靠的是相邻两档的亮度差是否「等距」，所以取公比 1.587
    /// （5.0 → 20.0 分四步，公比 = 4^(1/3)），每跳一级对比度乘 1.58：
    /// check 4.90 → read 7.76 → review 12.19 → build 19.31（对纯黑）。
    /// 旧值 5.08/10.66/14.82/21 的步长是 2.10x / 1.39x / 1.42x，
    /// 后两档挤在一起看不出「复核比读取更亮多少」，等于把四相压成了三相。
    /// 推导脚本：tools\phase-ladder.ps1
    /// </summary>
    private static readonly Palette SpaceX = new("spacex", "SpaceX · 飞行黑",
        "--bg:#000000;--panel:#0a0a0a;--band:#050505;--ink:#ffffff;--ink2:#f0f0fa;" +
        "--mute:#8b8b94;--hair:#3a3a3f;--hair2:#1c1c20;--accent:#ffffff;--bar:#e6e6ec;" +
        "--chip-fg:#000000;--scan:rgba(255,255,255,.022);--c-line:#d8d8e0;--c-hi:#ffffff;" +
        "--c-hot:#ffffff;--c-text:#c6c6cf;--c-dim:#7a7a7c;--v-read:#9d9d9f;" +
        "--v-build:#f5f5f9;--v-check:#7a7a7c;--v-review:#c5c5c8");

    /// <summary>
    /// SpaceX · 点火。同一套黑底与字体，只把「发射尾焰」那一点橙红借进来做强调：
    /// accent #ff8a4d（尾焰）、bar #ffcf9a（羽流高光）、c-hot #ff6b4a（推力）。
    /// 这是对原品牌的偏离 —— DESIGN-spacex.md 明确写了「不要引入品牌强调色」，
    /// 所以它作为可选变体存在，默认仍是「飞行黑」。
    /// </summary>
    private static readonly Palette Ignition = new("ignition", "SpaceX · 点火（尾焰橙）",
        "--bg:#000000;--panel:#0a0908;--band:#050505;--ink:#fff6ee;--ink2:#e8d3bf;" +
        "--mute:#948c85;--hair:#3a3430;--hair2:#1c1815;--accent:#ff8a4d;--bar:#ffcf9a;" +
        "--chip-fg:#0a0a0a;--scan:rgba(255,138,77,.022);--c-line:#ffcf9a;--c-hi:#fff4e8;" +
        "--c-hot:#ff6b4a;--c-text:#f0dccb;--c-dim:#8f8781;--v-read:#ffcf9a;" +
        "--v-build:#fff4e8;--v-check:#a8a09a;--v-review:#ff6b4a");

    /// <summary>原版 = 不注入任何覆盖，回到页面自带的荧光绿。</summary>
    private static readonly Palette Green = new("green", "原版荧光绿", "");

    /// <summary>全部方案。第一项即默认值。</summary>
    public static readonly IReadOnlyList<Palette> All = new[] { Gold, Ice, Violet, SpaceX, Ignition, Green };

    public static Palette Default => All[0];

    public static Palette Get(string? key)
    {
        var k = (key ?? string.Empty).Trim().ToLowerInvariant();
        foreach (var p in All) if (p.Key == k) return p;
        return Default;
    }

    /// <summary>给每条声明加上 !important —— 这样覆盖顺序不受样式表先后影响。</summary>
    private static string Important(string declarations) =>
        string.Join(";", declarations
            .Split(';', StringSplitOptions.RemoveEmptyEntries)
            .Select(d => d.Trim() + " !important")) + ";";

    private static string Css(Palette p)
    {
        if (p.Vars.Length == 0) return string.Empty;
        var d = Important(p.Vars);
        // 两个选择器对应页面里定义夜间配色的两处，缺一不可
        return ":root[data-theme=\"dark\"]{" + d + "}\n" +
               "@media (prefers-color-scheme:dark){:root:not([data-theme=\"light\"]){" + d + "}}";
    }

    /// <summary>
    /// 注入用的脚本。幂等：同一份脚本既能在文档创建阶段跑（页面脚本还没执行，
    /// 所以它第一次 readTheme() 读到的就是新配色，不会闪绿），也能在运行时再跑一次（立刻换色）。
    ///
    /// 两个坑都写在这里，别改坏：
    ///  1. 页面把整段脚本包在 IIFE 里（&lt;script&gt; 后面紧跟 (() =&gt; {），
    ///     所以 onTheme() / readTheme() 从外部拿不到，只能走它自己的 MutationObserver：
    ///     把 data-theme 改掉再改回去，观察者就会重读变量并标记整屏重绘。
    ///     两次修改在同一段同步代码里完成，中间不会发生渲染，因此不会闪一下另一个主题。
    ///  2. 文档创建阶段 documentElement 可能还是 null，put() 必须允许失败，
    ///     并挂到 DOMContentLoaded 上重试，否则会静默什么都不做。
    /// 返回值是给宿主记日志用的自检信息（ExecuteScriptAsync 会把结果回传）。
    /// </summary>
    public static string Script(Palette p)
    {
        var css = JsonSerializer.Serialize(Css(p));
        return
            "(function(){try{" +
            "var CSS=" + css + ",ID='agentops-palette';" +
            "function put(){var host=document.head||document.documentElement;if(!host)return false;" +
            "var el=document.getElementById(ID);" +
            "if(!el){el=document.createElement('style');el.id=ID;host.appendChild(el);}" +
            "if(el.textContent!==CSS)el.textContent=CSS;return true;}" +
            "function bump(){var r=document.documentElement;if(!r)return false;" +
            "var cur=r.getAttribute('data-theme');" +
            "r.setAttribute('data-theme',cur==='dark'?'light':'dark');" +
            "if(cur===null)r.removeAttribute('data-theme');else r.setAttribute('data-theme',cur);" +
            "return true;}" +
            "put();" +
            "if(document.readyState==='loading')" +
            "document.addEventListener('DOMContentLoaded',function(){put();bump();},{once:true});" +
            "else bump();" +
            "var cs=getComputedStyle(document.documentElement);" +
            "return (document.getElementById(ID)?'style+':'style-')" +
            "+' --c-line='+cs.getPropertyValue('--c-line').trim()" +
            "+' --bg='+cs.getPropertyValue('--bg').trim()" +
            "+' theme='+(document.documentElement.getAttribute('data-theme')||'(follow-system)');" +
            "}catch(e){return 'err:'+e;}})();";
    }
}