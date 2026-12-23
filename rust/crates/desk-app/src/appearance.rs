//! 宿主注入：配色、品牌与皮肤。只覆盖 CSS 变量，不修改上游看板源码。

#[derive(Clone, Copy, Debug)]
pub struct Palette {
    pub key: &'static str,
    pub label: &'static str,
    vars: &'static str,
}

pub const PALETTES: &[Palette] = &[
    Palette {
        key: "gold",
        label: "金色 · 琥珀 CRT",
        vars: "--bg:#060503;--panel:#100d07;--band:#0b0905;--ink:#f7ebc8;--ink2:#d9b45f;--mute:#a08447;--hair:#33280f;--hair2:#1e1708;--accent:#ffd27d;--bar:#d9b45f;--chip-fg:#120c02;--scan:rgba(255,210,125,.022);--c-line:#dcaa3c;--c-hi:#fff5e0;--c-hot:#ffb63d;--c-text:#eccf9a;--c-dim:#a3854a;--v-read:#dcaa3c",
    },
    Palette {
        key: "ice",
        label: "冰蓝",
        vars: "--bg:#030507;--panel:#060e12;--band:#040a0c;--ink:#c6eefb;--ink2:#5fc4d6;--mute:#4c93a1;--hair:#143036;--hair2:#0c1e22;--accent:#7de3ff;--bar:#5fc4d6;--chip-fg:#021017;--scan:rgba(125,227,255,.022);--c-line:#38c8e8;--c-hi:#e8fbff;--c-hot:#3dd8ff;--c-text:#a6dcf0;--c-dim:#4e94ab;--v-read:#38c8e8",
    },
    Palette {
        key: "violet",
        label: "紫罗兰",
        vars: "--bg:#050307;--panel:#0d0612;--band:#09040c;--ink:#f2dcff;--ink2:#c78ae6;--mute:#a97cc4;--hair:#2c1436;--hair2:#1c0b22;--accent:#dca0ff;--bar:#c78ae6;--chip-fg:#100218;--scan:rgba(220,160,255,.022);--c-line:#c882f0;--c-hi:#f8ecff;--c-hot:#c860ff;--c-text:#e8c8f8;--c-dim:#a172bd;--v-read:#c882f0",
    },
    Palette {
        key: "spacex",
        label: "SpaceX · 飞行黑",
        vars: "--bg:#000000;--panel:#0a0a0a;--band:#050505;--ink:#ffffff;--ink2:#f0f0fa;--mute:#8b8b94;--hair:#3a3a3f;--hair2:#1c1c20;--accent:#ffffff;--bar:#e6e6ec;--chip-fg:#000000;--scan:rgba(255,255,255,.022);--c-line:#d8d8e0;--c-hi:#ffffff;--c-hot:#ffffff;--c-text:#c6c6cf;--c-dim:#7a7a7c;--v-read:#9d9d9f;--v-build:#f5f5f9;--v-check:#7a7a7c;--v-review:#c5c5c8",
    },
    Palette {
        key: "ignition",
        label: "SpaceX · 点火（尾焰橙）",
        vars: "--bg:#000000;--panel:#0a0908;--band:#050505;--ink:#fff6ee;--ink2:#e8d3bf;--mute:#948c85;--hair:#3a3430;--hair2:#1c1815;--accent:#ff8a4d;--bar:#ffcf9a;--chip-fg:#0a0a0a;--scan:rgba(255,138,77,.022);--c-line:#ffcf9a;--c-hi:#fff4e8;--c-hot:#ff6b4a;--c-text:#f0dccb;--c-dim:#8f8781;--v-read:#ffcf9a;--v-build:#fff4e8;--v-check:#a8a09a;--v-review:#ff6b4a",
    },
    Palette {
        key: "green",
        label: "原版荧光绿",
        vars: "",
    },
];

pub fn palette(key: &str) -> Palette {
    let key = key.trim().to_ascii_lowercase();
    PALETTES
        .iter()
        .copied()
        .find(|p| p.key == key)
        .unwrap_or(PALETTES[0])
}

fn palette_css(p: Palette) -> String {
    if p.vars.is_empty() {
        return String::new();
    }
    let declarations: String = p
        .vars
        .split(';')
        .filter(|s| !s.trim().is_empty())
        .map(|s| format!("{} !important", s.trim()))
        .collect::<Vec<_>>()
        .join(";")
        + ";";
    format!(
        ":root[data-theme=\"dark\"]{{{declarations}}}\n@media (prefers-color-scheme:dark){{:root:not([data-theme=\"light\"]){{{declarations}}}}}"
    )
}

/// 幂等：文档创建前先写入变量，运行时再调用通过 data-theme 扰动让页面重读。
pub fn palette_script(p: Palette) -> String {
    let css = serde_json::to_string(&palette_css(p)).unwrap_or_else(|_| "\"\"".into());
    [
        "(function(){try{var CSS=", &css, ",ID='agentops-palette';",
        "function put(){var host=document.head||document.documentElement;if(!host)return false;",
        "var el=document.getElementById(ID);if(!el){el=document.createElement('style');el.id=ID;host.appendChild(el);}",
        "if(el.textContent!==CSS)el.textContent=CSS;return true;}",
        "function bump(){var r=document.documentElement;if(!r)return false;var cur=r.getAttribute('data-theme');",
        "r.setAttribute('data-theme',cur==='dark'?'light':'dark');",
        "if(cur===null)r.removeAttribute('data-theme');else r.setAttribute('data-theme',cur);return true;}",
        "put();if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',function(){put();bump();},{once:true});else bump();",
        "var cs=getComputedStyle(document.documentElement);return (document.getElementById(ID)?'style+':'style-')",
        "+' --c-line='+cs.getPropertyValue('--c-line').trim()+' --bg='+cs.getPropertyValue('--bg').trim()",
        "+' theme='+(document.documentElement.getAttribute('data-theme')||'(follow-system)');}catch(e){return 'err:'+e;}})();",
    ].concat()
}

pub fn branding_script(title: &str, subtitle: &str) -> String {
    let t = serde_json::to_string(title).unwrap_or_else(|_| "\"\"".into());
    let s = serde_json::to_string(subtitle).unwrap_or_else(|_| "\"\"".into());
    [
        "(function(){var T=", &t, ",S=", &s, ";function put(){var host=document.querySelector('.title h1');if(!host)return false;",
        "var sig=T+'\\u0001'+S+'\\u0001v3';if(host.dataset.ao!==sig){host.textContent='';var a=document.createElement('span');",
        "a.className='ao-brand';a.textContent=T;host.appendChild(a);if(S){host.appendChild(document.createTextNode(' / '));",
        "var b=document.createElement('span');b.className='zh';b.textContent=S;host.appendChild(b);}host.dataset.ao=sig;}",
        "document.querySelectorAll('.ao-lockup,.ao-has-logo').forEach(function(x){x.classList.remove('ao-lockup','ao-has-logo');});",
        "var st=document.getElementById('agentops-brand');if(!st){st=document.createElement('style');st.id='agentops-brand';(document.head||document.documentElement).appendChild(st);}",
        "st.textContent='.ao-brand{color:var(--accent)!important;font-family:var(--cjk);letter-spacing:.06em}';return true;}",
        "put();if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',put,{once:true});",
        "return (document.querySelector('.title h1')||{}).textContent||'';})();",
    ].concat()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn palettes_are_complete_and_fallback_is_gold() {
        assert_eq!(PALETTES.len(), 6);
        assert_eq!(palette("unknown").key, "gold");
        assert!(palette_script(palette("gold")).contains("--c-line:#dcaa3c !important"));
        assert!(palette_script(palette("green")).contains("var CSS=\"\""));
        assert!(branding_script("标题", "副标题").contains("\\u0001"));
    }
}
