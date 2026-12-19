using System.Text.Json;

namespace AgentOpsDesk;

/// <summary>
/// 大屏标题的文字替换。
///
/// 页面标题是一段静态标记：
/// <c>&lt;h1&gt;AGENT OPS / &lt;span class="zh"&gt;调度中心&lt;/span&gt;&lt;/h1&gt;</c>
/// 这里同样**不直接改 app\index.html**，而是运行期换成配置里的文字，理由和配色一致：
/// 上游页面更新时直接覆盖 app\ 目录，个性化也不会被冲掉。
///
/// 只换文字，不再向软件界面注入任何图形标志。
/// 标题文字用当前配色的强调色（<c>var(--accent)</c>），所以默认「金色 · 琥珀 CRT」方案下就是金色；
/// 以后换配色，标题会跟着走，不会在画面上留一块不搭的孤色。
/// 想让标题**永远**是金色而不随配色变，把下面 css 里的 var(--accent) 换成固定色值即可。
/// </summary>
internal static class Branding
{
    /// <summary>默认品牌名。</summary>
    public const string DefaultTitle = "AgentOps";

    /// <summary>默认副标题（标题里「 / 」后面那半截）。</summary>
    public const string DefaultSubtitle = "调度中心";

    /// <summary>
    /// 注入用的脚本。幂等，文档创建阶段和运行期都能跑。
    /// 全程用 textContent 组装，所以配置里的文字带引号、尖括号都不会出事。
    /// 返回值是给宿主记日志用的自检信息（ExecuteScriptAsync 会把结果回传）。
    /// </summary>
    public static string Script(string title, string subtitle)
    {
        var t = JsonSerializer.Serialize(title ?? string.Empty);
        var s = JsonSerializer.Serialize(subtitle ?? string.Empty);
        return
            "(function(){try{" +
            "var T=" + t + ",S=" + s + ",ID='agentops-brand';" +
            "function put(){" +
            "var h1=document.querySelector('.title h1');if(!h1)return false;" +
            "var sig=T+'\\u0001'+S+'\\u0001v3';" +
            "if(h1.getAttribute('data-ao')!==sig){" +
            "h1.textContent='';" +
            "h1.classList.remove('ao-lockup');" +
            "var top=h1.closest('.top');if(top)top.classList.remove('ao-has-logo');" +
            "var b=document.createElement('span');b.className='ao-brand';b.textContent=T;h1.appendChild(b);" +
            "if(S){h1.appendChild(document.createTextNode(' / '));" +
            "var z=document.createElement('span');z.className='zh';z.textContent=S;h1.appendChild(z);}" +
            "h1.setAttribute('data-ao',sig);}" +
            "var st=document.getElementById(ID);" +
            "if(!st){st=document.createElement('style');st.id=ID;" +
            "(document.head||document.documentElement).appendChild(st);}" +
            "var css='.ao-brand{color:var(--accent)!important;font-family:var(--cjk);letter-spacing:.06em}';" +
            "if(st.textContent!==css)st.textContent=css;" +
            "return true;}" +
            "put();" +
            "if(document.readyState==='loading')" +
            "document.addEventListener('DOMContentLoaded',put,{once:true});" +
            "var h=document.querySelector('.title h1');" +
            "return h?('title='+h.textContent):'(no-h1-yet)';" +
            "}catch(e){return 'err:'+e;}})();";
    }
}
