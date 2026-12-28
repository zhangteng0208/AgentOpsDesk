/* ============================================================================
 * AI 用量面板（Open Design 套餐额度）
 *
 * 这是一个「皮肤」文件，和上游页面（app\index.html）完全分开：
 * 宿主 AgentOpsDesk.exe 在每个新文档创建时把它注入页面，上游更新时直接覆盖
 * app\ 目录也不会丢掉它。改这里不用重新编译程序，重启大屏即可生效。
 *
 * 宿主与这个文件之间只有一条约定：
 *   宿主把查询结果写到 window.__AO_USAGE__，然后派发一个 ao-usage 事件。
 *   数据结构：
 *     { ok:true,  at:"2026-10-21T10:30:00+08:00", cmd:"…", ms:900,
 *       data:{ provider:"open-design", plan:{…}, codingPlan:{…}, account:{…} } }
 *     { ok:false, at:"…", cmd:"…", ms:900, err:"…", tail:"…" }
 *   data 就是宿主按 config.json 的 UsageCmd 跑出来那条命令的原样输出。
 *
 * 字段口径（来源见数据源脚本顶部注释，别自己发挥）：
 *   - codingPlan.percent 是**剩余**比例（remainingCredits / limitCredits），
 *     与「已用」口径相反，接错会把告警色画反。
 *   - codingPlan.resetAt 是 7 天额度窗口的刷新时刻，不是订阅到期时间。
 *   - plan.periodEnd 才是订阅周期结束（billing/snapshot 的 currentPeriodEnd）。
 *   - 皮肤只认形状、不认厂商：换数据源改宿主那边的 UsageCmd，这里按 provider 分支；
 *     不认识的形状就明说「不认识」，绝不硬套成一张看着像额度的图。
 * ==========================================================================*/
(function () {
  'use strict';
  if (window.__AO_USAGE_PANEL__) return;
  window.__AO_USAGE_PANEL__ = true;

  /* 颜色全部走页面自己的 CSS 变量；层叠、辉光只用这些变量的透明度混色，六套主题自动适配。 */
  var CSS = [
    /* ── 外壳：切角玻璃 + 细描边 + 右上角遥测光晕 ─────────────────────── */
    ".ao-usage{position:absolute;z-index:2;left:auto;right:14px;top:170px;width:232px;box-sizing:border-box;",
    "display:block;padding:0;pointer-events:none;background:none;border:0;color:var(--ink);",
    "font-family:var(--font);text-shadow:none;",
    "transition:opacity .4s ease,width .2s ease,top .25s ease}",
    ".ao-usage.stale{opacity:.55;filter:saturate(.55)}",
    ".ao-usage .uw{position:relative;padding:1px;filter:drop-shadow(0 12px 20px rgba(0,0,0,.5))",
    "drop-shadow(0 0 14px color-mix(in srgb,var(--accent) 10%,transparent));",
    "background:linear-gradient(135deg,color-mix(in srgb,var(--accent) 72%,var(--hair)) 0%,var(--hair) 22%,",
    "var(--hair2) 50%,color-mix(in srgb,var(--accent) 48%,var(--hair)) 100%);",
    "clip-path:polygon(0 0,calc(100% - 15px) 0,100% 15px,100% 100%,15px 100%,0 calc(100% - 15px));",
    "animation:aoUIn .5s cubic-bezier(.2,.8,.2,1) both}",
    ".ao-usage .uw-in{position:relative;isolation:isolate;overflow:hidden;padding:10px 11px 8px;container:aoquota / inline-size;",
    "background:radial-gradient(110% 78% at 100% 0%,color-mix(in srgb,var(--accent) 16%,transparent) 0%,transparent 58%),",
    "linear-gradient(152deg,color-mix(in srgb,var(--panel) 95%,transparent) 0%,color-mix(in srgb,var(--band) 92%,transparent) 100%);",
    "clip-path:polygon(0 0,calc(100% - 14px) 0,100% 14px,100% 100%,14px 100%,0 calc(100% - 14px))}",
    // 微型网格只露在右上方，像遥测扫描垫层；不遮挡任何数字
    ".ao-usage .uw-in::before{content:'';position:absolute;z-index:-1;inset:0;pointer-events:none;opacity:.6;",
    "background-image:linear-gradient(color-mix(in srgb,var(--accent) 10%,transparent) 1px,transparent 1px),",
    "linear-gradient(90deg,color-mix(in srgb,var(--accent) 8%,transparent) 1px,transparent 1px);background-size:14px 14px;",
    "-webkit-mask-image:radial-gradient(92% 70% at 96% 0%,#000 0%,transparent 68%);mask-image:radial-gradient(92% 70% at 96% 0%,#000 0%,transparent 68%)}",
    ".ao-usage .uw-in::after{content:'';position:absolute;z-index:2;right:0;top:0;width:52px;height:1px;pointer-events:none;",
    "background:linear-gradient(90deg,transparent,var(--accent));opacity:.85;",
    "box-shadow:0 0 8px color-mix(in srgb,var(--accent) 60%,transparent)}",
    /* ── 头部 ─────────────────────────────────────────────────────── */
    ".ao-usage .uh{position:relative;z-index:1;display:flex;justify-content:space-between;align-items:center;gap:6px;min-width:0;",
    "padding-bottom:7px;margin-bottom:9px;border-bottom:1px solid color-mix(in srgb,var(--hair) 86%,transparent)}",
    ".ao-usage .ulead{display:flex;align-items:center;gap:6px;min-width:0}",
    ".ao-usage .usig{position:relative;flex:none;width:12px;height:12px;margin:0 1px;display:grid;place-items:center;",
    "transform:rotate(45deg);border:1px solid color-mix(in srgb,var(--accent) 70%,transparent);border-radius:1px;",
    "background:linear-gradient(135deg,color-mix(in srgb,var(--accent) 24%,transparent),transparent);",
    "box-shadow:0 0 7px color-mix(in srgb,var(--accent) 38%,transparent),inset 0 0 4px color-mix(in srgb,var(--accent) 28%,transparent)}",
    ".ao-usage .usig::after{content:'';width:4px;height:4px;background:var(--accent);",
    "box-shadow:0 0 6px color-mix(in srgb,var(--accent) 85%,transparent)}",
    ".ao-usage .ut{display:flex;align-items:baseline;font-size:9.5px;font-weight:800;letter-spacing:.085em;white-space:nowrap;min-width:0;",
    "overflow:hidden;text-overflow:ellipsis;color:var(--ink)}",
    ".ao-usage .ut i{font-style:normal;font-family:var(--cjk);font-weight:500;color:var(--mute);font-size:8px;",
    "letter-spacing:.06em;margin-left:5px}",
    ".ao-usage .ua{font-family:var(--font);font-size:7.5px;color:var(--mute);font-variant-numeric:tabular-nums;white-space:nowrap;",
    "flex:none;max-width:52%;overflow:hidden;text-overflow:ellipsis;letter-spacing:-.01em}",
    ".ao-usage .ua .utime{color:var(--c-text)}",
    /* ── 额度主体：环形仪表 + 右侧信息瓦片 ──────────────────────────── */
    ".ao-usage .ubody{position:relative;z-index:1;display:block;min-width:0}",
    ".ao-usage .uhero{display:grid;grid-template-columns:112px minmax(0,1fr);column-gap:9px;align-items:center;min-width:0}",
    ".ao-usage .ugauge{position:relative;width:112px;height:112px;display:grid;place-items:center;flex:none}",
    ".ao-usage .ugauge svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible;transform:rotate(-90deg)}",
    ".ao-usage .utrack{fill:none;stroke:color-mix(in srgb,var(--hair) 84%,var(--band));stroke-width:7.5}",
    ".ao-usage .uticks{fill:none;stroke:color-mix(in srgb,var(--accent) 42%,transparent);stroke-width:2.4;stroke-dasharray:.5 1.1;",
    "transform-origin:60px 60px;animation:aoUOrbit 30s linear infinite}",
    ".ao-usage .uarc{fill:none;stroke:url(#aoUGrad);stroke-width:7.5;stroke-linecap:round;",
    "filter:drop-shadow(0 0 3px color-mix(in srgb,var(--accent) 52%,transparent));",
    "animation:aoUArcIn .9s cubic-bezier(.16,1,.3,1) both}",
    ".ao-usage .ustop1{stop-color:var(--ink2)}.ao-usage .ustop2{stop-color:var(--accent)}.ao-usage .ustop3{stop-color:var(--c-hi)}",
    ".ao-usage .ugauge.hot .uarc{stroke:var(--c-hot);filter:drop-shadow(0 0 4px color-mix(in srgb,var(--c-hot) 58%,transparent))}",
    ".ao-usage .ugauge.hot .uticks{stroke:color-mix(in srgb,var(--c-hot) 56%,transparent)}",
    ".ao-usage .ugauge.zero .uarc{opacity:0}",
    ".ao-usage .ugauge .uc{position:relative;z-index:1;display:flex;flex-direction:column;align-items:center;justify-content:center;line-height:1;min-width:0}",
    ".ao-usage .ugauge .uval{font-family:var(--font);font-size:25px;font-weight:700;letter-spacing:-.075em;white-space:nowrap;",
    "color:var(--ink);font-variant-numeric:tabular-nums;text-shadow:0 0 12px color-mix(in srgb,var(--accent) 38%,transparent)}",
    ".ao-usage .ugauge .uval small{font-size:10px;font-weight:600;letter-spacing:0;color:var(--accent);margin-left:2px}",
    ".ao-usage .ugauge.hot .uval{color:var(--c-hot)}.ao-usage .ugauge.hot .uval small{color:var(--c-hot)}",
    ".ao-usage .ugauge .usub{font-family:var(--cjk);font-size:8px;font-weight:500;letter-spacing:.06em;color:var(--mute);margin-top:6px;white-space:nowrap}",
    ".ao-usage .ustack{display:grid;align-content:center;gap:6px;min-width:0}",
    ".ao-usage .utile{position:relative;overflow:hidden;min-width:0;padding:7px 8px 7px 9px;border:1px solid color-mix(in srgb,var(--hair) 88%,transparent);",
    "background:linear-gradient(135deg,color-mix(in srgb,var(--band) 84%,transparent),color-mix(in srgb,var(--panel) 46%,transparent))}",
    ".ao-usage .utile::before{content:'';position:absolute;left:0;top:0;bottom:0;width:2px;",
    "background:linear-gradient(180deg,var(--accent),color-mix(in srgb,var(--accent) 8%,transparent));opacity:.8}",
    ".ao-usage .utile::after{content:'';position:absolute;right:-10px;top:-10px;width:28px;height:28px;transform:rotate(45deg);",
    "border:1px solid color-mix(in srgb,var(--accent) 14%,transparent);pointer-events:none}",
    ".ao-usage .uk{display:flex;align-items:center;gap:4px;font-family:var(--cjk);font-size:8px;line-height:1;color:var(--mute);",
    "letter-spacing:.07em;white-space:nowrap}",
    ".ao-usage .uk .uic{width:10px;height:10px;fill:none;stroke:var(--ink2);stroke-width:1.2;stroke-linecap:round;stroke-linejoin:round;flex:none;opacity:.9}",
    ".ao-usage .uwallet .uamount{display:block;margin-top:5px;font-family:var(--font);font-size:19px;line-height:1.3;font-weight:700;",
    "letter-spacing:-.04em;color:var(--ink);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
    ".ao-usage .urefresh .urt{display:flex;align-items:baseline;margin-top:5px;line-height:1;min-height:24px;color:var(--accent);",
    "white-space:nowrap;font-variant-numeric:tabular-nums}",
    ".ao-usage .urefresh .urt b{font-family:var(--font);font-size:19px;line-height:24px;font-weight:700;letter-spacing:-.04em;",
    "text-shadow:0 0 10px color-mix(in srgb,var(--accent) 40%,transparent)}",
    ".ao-usage .urefresh .urt i{font-style:normal;font-size:9px;font-weight:600;color:var(--ink2);margin:0 4px 0 1px;letter-spacing:.01em}",
    ".ao-usage .urefresh .urt i:last-child,.ao-usage .urefresh .urt .urtxt{margin-right:0}",
    ".ao-usage .urefresh .urt .urtxt{font-family:var(--cjk);font-size:10px;font-weight:500;letter-spacing:.06em;color:var(--ink2)}",
    ".ao-usage .urefresh .udate{margin-top:5px;font-family:var(--font);font-size:7.5px;line-height:1;letter-spacing:.02em;",
    "color:var(--mute);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}",
    ".ao-usage .urefresh .udate::before{content:'↳ ';color:var(--ink2);opacity:.75}",
    /* ── 分段余量轨：真实剩余比例 + 一道扫光 + 游标 ──────────────────── */
    ".ao-usage .ufuel{position:relative;margin-top:10px;min-width:0}",
    ".ao-usage .ufhead{display:flex;justify-content:space-between;align-items:baseline;gap:6px;margin-bottom:7px;min-width:0}",
    ".ao-usage .uflabel{display:flex;align-items:center;gap:5px;min-width:0;font-family:var(--cjk);font-size:9px;font-weight:500;color:var(--ink2);",
    "letter-spacing:.03em;white-space:nowrap}",
    ".ao-usage .uflabel .us{flex:none;font-size:7px;line-height:1;padding:2px 4px;border:1px solid color-mix(in srgb,var(--accent) 36%,transparent);",
    "color:var(--ink2);background:color-mix(in srgb,var(--accent) 10%,transparent);letter-spacing:.08em}",
    ".ao-usage .ufuel.hot .uflabel .us{color:var(--c-hot);border-color:color-mix(in srgb,var(--c-hot) 48%,transparent);background:color-mix(in srgb,var(--c-hot) 10%,transparent)}",
    ".ao-usage .ufunds{flex:0 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums;color:var(--mute);font-size:8px;letter-spacing:.01em}",
    ".ao-usage .ufunds b{font-family:var(--font);font-size:12px;font-weight:700;letter-spacing:-.03em;color:var(--ink)}",
    ".ao-usage .ufuel.hot .ufunds b{color:var(--c-hot)}",
    ".ao-usage .utrackline{position:relative;margin:2px 2px 0;min-width:0}",
    ".ao-usage .usegs{display:flex;align-items:stretch;gap:2px;height:12px;min-width:0}",
    ".ao-usage .useg{position:relative;display:block;flex:1 1 0;min-width:0;height:100%;overflow:hidden;transform:skewX(-17deg);",
    "background:color-mix(in srgb,var(--hair) 48%,transparent);border:1px solid color-mix(in srgb,var(--hair) 76%,transparent)}",
    ".ao-usage .useg i{display:block;height:100%;width:0;",
    "background:linear-gradient(180deg,var(--accent) 0%,var(--ink2) 100%);",
    "box-shadow:0 0 6px color-mix(in srgb,var(--accent) 50%,transparent)}",
    ".ao-usage .ufuel.hot .useg{border-color:color-mix(in srgb,var(--c-hot) 26%,var(--hair))}",
    ".ao-usage .ufuel.hot .useg i{background:linear-gradient(180deg,var(--c-hot) 0%,var(--c-line) 100%);",
    "box-shadow:0 0 7px color-mix(in srgb,var(--c-hot) 55%,transparent)}",
    ".ao-usage .usweepmask{position:absolute;left:0;top:0;bottom:0;overflow:hidden;pointer-events:none}",
    ".ao-usage .uglint{position:absolute;left:0;top:0;bottom:0;width:42%;",
    "background:linear-gradient(100deg,transparent 0%,color-mix(in srgb,var(--c-hi) 72%,transparent) 50%,transparent 100%);",
    "mix-blend-mode:screen;opacity:.72;transform:translateX(-160%) skewX(-17deg);animation:aoUScan 4.6s cubic-bezier(.4,0,.2,1) infinite}",
    ".ao-usage .upin{position:absolute;top:-3px;bottom:-3px;width:1px;background:var(--accent);",
    "box-shadow:0 0 5px color-mix(in srgb,var(--accent) 82%,transparent)}",
    ".ao-usage .upin::after{content:'';position:absolute;left:-2px;top:-2px;width:5px;height:5px;transform:rotate(45deg);",
    "background:var(--c-hi);box-shadow:0 0 6px color-mix(in srgb,var(--accent) 85%,transparent)}",
    ".ao-usage .ufuel.hot .upin{background:var(--c-hot);box-shadow:0 0 5px color-mix(in srgb,var(--c-hot) 82%,transparent)}",
    ".ao-usage .uscale{display:flex;justify-content:space-between;margin-top:3px;padding:0 2px;font-family:var(--font);font-size:6.5px;line-height:1;",
    "letter-spacing:.04em;color:var(--mute);opacity:.68;font-variant-numeric:tabular-nums}",
    /* ── 套餐条 / 告警 ─────────────────────────────────────────────── */
    ".ao-usage .uplan{display:flex;align-items:center;gap:6px;margin-top:8px;padding-top:6px;min-width:0;",
    "border-top:1px dashed color-mix(in srgb,var(--hair) 70%,transparent);font-size:7.5px;line-height:1.25;color:var(--mute);white-space:nowrap}",
    ".ao-usage .uplan .upk{flex:none;padding:1px 4px;border:1px solid color-mix(in srgb,var(--accent) 40%,transparent);font-family:var(--font);",
    "font-size:6.5px;font-weight:700;letter-spacing:.1em;color:var(--accent)}",
    ".ao-usage .uplan .upv{min-width:0;overflow:hidden;text-overflow:ellipsis;font-family:var(--cjk);letter-spacing:.04em}",
    ".ao-usage .ualert{margin-top:7px}",
    /* ── 页脚 ─────────────────────────────────────────────────────── */
    ".ao-usage .uf{position:relative;z-index:1;display:flex;justify-content:space-between;align-items:center;gap:8px;",
    "margin-top:8px;padding-top:6px;min-width:0;border-top:1px solid color-mix(in srgb,var(--hair) 84%,transparent);",
    "font-size:8px;line-height:1.25;color:var(--mute);letter-spacing:.025em;font-variant-numeric:tabular-nums}",
    ".ao-usage .uf>span,.ao-usage .usync{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}",
    ".ao-usage .usync{display:flex;align-items:center;gap:5px;flex:none}",
    ".ao-usage .usync .udot{flex:none;width:4px;height:4px;border-radius:50%;background:var(--accent);",
    "box-shadow:0 0 6px color-mix(in srgb,var(--accent) 86%,transparent);animation:aoUPulse 2.8s ease-in-out infinite}",
    ".ao-usage .uf .uplanfoot{color:var(--mute);text-align:right;overflow:hidden;text-overflow:ellipsis}",
    /* ── 通用消息 / DSH 本机用量 / 多窗口的紧凑行 ────────────────────── */
    ".ao-usage .msg{font-size:9px;color:var(--mute);font-family:var(--cjk);line-height:1.55;white-space:normal;overflow-wrap:anywhere}",
    ".ao-usage .msg.rs{color:var(--ink2)}",
    ".ao-usage .msg.fix{color:var(--accent)}",
    ".ao-usage .g{margin-bottom:8px}",
    ".ao-usage .g:last-of-type{margin-bottom:6px}",
    ".ao-usage .gh{display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin-bottom:5px}",
    ".ao-usage .gh b{font-size:8.5px;font-weight:800;letter-spacing:.12em;white-space:nowrap;min-width:0;overflow:hidden;text-overflow:ellipsis}",
    ".ao-usage .gh em{font-style:normal;font-size:8px;color:var(--mute);letter-spacing:.06em;font-variant-numeric:tabular-nums;white-space:nowrap;min-width:0;overflow:hidden;text-overflow:ellipsis}",
    ".ao-usage .p{display:grid;grid-template-columns:34px minmax(0,1fr) 36px;column-gap:6px;row-gap:3px;align-items:center;font-size:9px}",
    ".ao-usage .p+.p{margin-top:3px}",
    ".ao-usage .lab{color:var(--mute);letter-spacing:.06em;font-family:var(--cjk);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
    ".ao-usage .bar{position:relative;height:7px;border:1px solid var(--hair);overflow:hidden;background:",
    "linear-gradient(var(--hair) 0 0) 25% 0/1px 100% no-repeat,linear-gradient(var(--hair) 0 0) 50% 0/1px 100% no-repeat,",
    "linear-gradient(var(--hair) 0 0) 75% 0/1px 100% no-repeat,var(--band)}",
    ".ao-usage .bar span{position:absolute;left:0;top:0;bottom:0;min-width:2px;background:linear-gradient(90deg,var(--ink2),var(--accent))}",
    ".ao-usage .bar.hot span{background:linear-gradient(90deg,var(--c-line),var(--c-hot))}",
    ".ao-usage .bar::after{content:'';position:absolute;inset:0;pointer-events:none;",
    "background:repeating-linear-gradient(to right,transparent 0 3px,var(--bg) 3px 4px);opacity:.45}",
    ".ao-usage .pc{text-align:right;font-variant-numeric:tabular-nums;font-weight:500;white-space:nowrap}.ao-usage .pc.hot{color:var(--c-hot)}",
    ".ao-usage .ex{grid-column:2 / 4;display:flex;justify-content:space-between;gap:8px;font-size:8px;color:var(--mute);",
    "font-variant-numeric:tabular-nums;margin-top:1px;white-space:nowrap}",
    ".ao-usage .ex .rt{color:var(--ink2);flex:none}.ao-usage .ex span{min-width:0;overflow:hidden;text-overflow:ellipsis;flex:0 1 auto}",
    ".ao-usage .kv{display:flex;justify-content:space-between;align-items:baseline;gap:8px;font-size:9px;padding:1.5px 0;font-variant-numeric:tabular-nums;min-width:0}",
    ".ao-usage .kv em{font-style:normal;color:var(--mute);font-family:var(--cjk);letter-spacing:.04em;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
    ".ao-usage .kv b{font-weight:500;color:var(--ink);white-space:nowrap;flex:none}",
    ".ao-usage .ualts{margin-top:9px;padding-top:8px;border-top:1px dashed color-mix(in srgb,var(--hair) 70%,transparent)}",
    /* ── 亮色主题仍保持可读；网格背景降到极低 ───────────────────────── */
    ":root[data-theme='light'] .ao-usage .uamount,:root[data-theme='light'] .ao-usage .ugauge .uval{text-shadow:none}",
    /* ── 列宽 ≥ 258px 时放大仪表与金额，把额外空间用起来 ──────────── */
    "@container aoquota (min-width:245px){",
    ".ao-usage .uh{padding-bottom:8px;margin-bottom:10px}",
    ".ao-usage .ut{font-size:10px}.ao-usage .ua{font-size:8px}",
    ".ao-usage .uhero{grid-template-columns:124px minmax(0,1fr);column-gap:13px}",
    ".ao-usage .ugauge{width:124px;height:124px}.ao-usage .ugauge .uval{font-size:28px}.ao-usage .ugauge .uval small{font-size:11px}",
    ".ao-usage .ugauge .usub{font-size:8.5px;margin-top:7px}",
    ".ao-usage .utile{padding:9px 10px 9px 11px}.ao-usage .uk{font-size:8.5px}.ao-usage .uk .uic{width:11px;height:11px}",
    ".ao-usage .uwallet .uamount{font-size:22px;margin-top:6px}.ao-usage .urefresh .urt b{font-size:22px;line-height:28px}",
    ".ao-usage .urefresh .urt{min-height:28px;margin-top:6px}.ao-usage .urefresh .udate{font-size:8px}",
    ".ao-usage .ufuel{margin-top:11px}.ao-usage .uflabel{font-size:9.5px}.ao-usage .ufunds b{font-size:13px}",
    ".ao-usage .usegs{height:13px;gap:3px}.ao-usage .uf{margin-top:9px}",
    "}",
    /* ── 动效：只让仪表刻度缓转、余量轨扫光、在线点呼吸；入场短促 ──────── */
    "@keyframes aoUIn{from{opacity:0;transform:translateY(8px) scale(.985)}to{opacity:1;transform:none}}",
    "@keyframes aoUOrbit{to{transform:rotate(360deg)}}",
    "@keyframes aoUArcIn{from{stroke-dashoffset:var(--ucirc)}to{stroke-dashoffset:var(--uoff)}}",
    "@keyframes aoUScan{0%{transform:translateX(-160%) skewX(-17deg)}55%,100%{transform:translateX(340%) skewX(-17deg)}}",
    "@keyframes aoUPulse{0%,100%{opacity:.5;box-shadow:0 0 3px color-mix(in srgb,var(--accent) 50%,transparent)}50%{opacity:1;box-shadow:0 0 8px color-mix(in srgb,var(--accent) 92%,transparent)}}",
    "@media (prefers-reduced-motion:reduce){.ao-usage,.ao-usage *{animation:none !important;transition:none !important}",
    ".ao-usage .uw{opacity:1;transform:none}.ao-usage .uglint{display:none}}",
    "@media (max-width:1500px){.ao-usage{right:10px}}",
    "@media (max-width:1150px){.ao-usage{display:none}}"
  ].join("");

  var STALE_MS = 15 * 60 * 1000;   // 数据超过这么久没更新，面板整体压暗

  var box = null, body = null, foot = null, atEl = null, titleEl = null;
  var live = [];       // 需要每隔几秒刷新的节点（重置倒计时）
  var lastAt = "";

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  /* ---------------- 格式化 ---------------- */

  function pad2(n) { return n < 10 ? "0" + n : String(n); }

  function pct(v) {
    return (typeof v === "number" && isFinite(v)) ? v.toFixed(1) + "%" : "—";
  }

  function when(iso) {
    var d = new Date(iso);
    if (isNaN(d)) return "—";
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
  }

  function ago(iso) {
    var d = new Date(iso);
    if (isNaN(d)) return "";
    var s = Math.max(0, (Date.now() - d.getTime()) / 1000);
    if (s < 90) return Math.round(s) + " 秒前";
    if (s < 5400) return Math.round(s / 60) + " 分钟前";
    if (s < 172800) return Math.round(s / 3600) + " 小时前";
    return Math.round(s / 86400) + " 天前";
  }

  /** 距离窗口刷新还有多久：1h30m / 3d5h / 已刷新 */
  function remain(iso) {
    var d = new Date(iso);
    if (isNaN(d)) return "";
    var s = Math.floor((d.getTime() - Date.now()) / 1000);
    if (s <= 0) return "已刷新";
    if (s < 3600) return Math.max(1, Math.round(s / 60)) + "m";
    if (s < 86400) {
      var h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
      return h + "h" + (m ? m + "m" : "");
    }
    var dd = Math.floor(s / 86400), hh = Math.floor((s % 86400) / 3600);
    return dd + "d" + (hh ? hh + "h" : "");
  }

  function remainText(iso) {
    var t = remain(iso);
    if (!t) return "";
    return t === "已刷新" ? t : t + " 后刷新";
  }

  /* ---------------- 渲染 ---------------- */

  /**
   * 从命令输出里挑出人能读的那句原因。
   *
   * 宿主给的是**输出末尾 200 字**（截断过、可能只是半个 JSON），所以先按 message 字段捞，
   * 捞不到再尝试整体解析；都不行才原样返回 —— 绝不把"原因"换成一句编好的话。
   */
  function reason(tail) {
    if (!tail) return "";
    var t = String(tail).trim();
    var m = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(t);
    if (m) {
      try { return JSON.parse('"' + m[1] + '"'); } catch (e) { return m[1]; }
    }
    if (/^\{[\s\S]*\}$/.test(t)) {
      try {
        var j = JSON.parse(t);
        return (j.error && j.error.message) || j.message || "";
      } catch (e) { /* 半截 JSON 解析不了，落到下面原样返回 */ }
    }
    return t;
  }

  /**
   * 失败时给一条可执行的修复命令。
   *
   * 不在这里记任何厂商的命令：数据源自己会在报错里写 "please run `xxx`" 或
   * "请运行 `xxx`"，把反引号里那句捞出来就是最准的修复方式；捞不到就不给，
   * 免得像以前那样在皮肤里留一条早就作废的硬编码命令。
   */
  function fixHint(d) {
    var s = [d && d.err, d && d.tail].filter(Boolean).join(" ");
    var m = /(?:please run|请运行|请执行|run)\s*`([^`\n]{2,120})`/i.exec(s);
    if (m) return "修复：" + m[1].trim();
    m = /`([^`\n]{2,120})`/.exec(s);          // 报错里只带了反引号命令，也认
    if (m) return "修复：" + m[1].trim();
    return "";
  }

  /** 金额：控制台给的是字符串，统一成 $12.34 */
  function money(v) {
    if (v === null || v === undefined || !isFinite(v)) return "—";
    var n2 = Number(v);
    var abs = Math.abs(n2);
    if (abs === 0) return "$0.00";
    return "$" + (abs >= 0.01 ? n2.toFixed(2) : n2.toFixed(4));
  }

  /** 只显示月-日，订阅周期够用了 */
  function whenShort(iso) {
    var t = Date.parse(iso);
    if (!isFinite(t)) return "—";
    var d2 = new Date(t);
    return pad2(d2.getMonth() + 1) + "-" + pad2(d2.getDate());
  }

  /** 倒计时到分钟；大数字和单位分开给环形仪表旁的信息瓦片用 */
  function whenShortTime(iso) {
    var t = Date.parse(iso);
    if (!isFinite(t)) return "";
    var d = new Date(t);
    return pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  function remainTokens(iso) {
    var d = new Date(iso);
    if (isNaN(d)) return null;
    var s = Math.floor((d.getTime() - Date.now()) / 1000);
    if (s <= 0) return { refreshed: true, tokens: [] };
    var day = Math.floor(s / 86400), hr = Math.floor((s % 86400) / 3600), min = Math.floor((s % 3600) / 60);
    var tokens = [];
    if (day > 0) {
      tokens.push({ v: String(day), u: "d" });
      if (hr > 0) tokens.push({ v: String(hr), u: "h" });
    } else if (hr > 0) {
      tokens.push({ v: String(hr), u: "h" });
      if (min > 0) tokens.push({ v: String(min), u: "m" });
    } else {
      tokens.push({ v: String(Math.max(1, Math.round(s / 60))), u: "m" });
    }
    return { refreshed: false, tokens: tokens };
  }

  function paintHeroRemain(node, iso) {
    node.textContent = "";
    var x = remainTokens(iso);
    if (!x) { node.appendChild(el("span", "urtxt", iso ? String(iso) : "—")); return; }
    if (x.refreshed) { node.appendChild(el("span", "urtxt", "已刷新")); return; }
    x.tokens.forEach(function (t) {
      node.appendChild(el("b", null, t.v));
      node.appendChild(el("i", null, t.u));
    });
  }

  /* ---------------- Open Design 遥测卡组件 ---------------- */

  var SVG_NS = "http://www.w3.org/2000/svg";
  function svgNode(tag, attrs) {
    var n = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (var k in attrs) {
        if (Object.prototype.hasOwnProperty.call(attrs, k)) n.setAttribute(k, String(attrs[k]));
      }
    }
    return n;
  }

  function uiIcon(kind) {
    var s = svgNode("svg", { viewBox: "0 0 16 16", "aria-hidden": "true", focusable: "false", "class": "uic" });
    if (kind === "wallet") {
      s.appendChild(svgNode("path", { d: "M2.2 5.2h10.2a1.2 1.2 0 0 1 1.2 1.2v6.1a1.2 1.2 0 0 1-1.2 1.2H3.4a1.2 1.2 0 0 1-1.2-1.2V4.4a1.2 1.2 0 0 1 1.2-1.2h9.2v2H2.2z" }));
      s.appendChild(svgNode("path", { d: "M10.4 8.2h3.3v2.3h-3.3a1.15 1.15 0 0 1 0-2.3z" }));
    } else {
      s.appendChild(svgNode("circle", { cx: 8, cy: 8, r: 6 }));
      s.appendChild(svgNode("path", { d: "M8 4.6V8l2.3 1.4" }));
    }
    return s;
  }

  /** 环形仪表：弧长 = 真实剩余比例；外圈细刻度只做遥测氛围 */
  function makeGauge(left, label, low) {
    var g = el("div", "ugauge" + (low ? " hot" : "") + (left <= 0 ? " zero" : ""));
    g.setAttribute("role", "img");
    g.setAttribute("aria-label", (label || "额度") + "剩余 " + pct(left));

    var svg = svgNode("svg", { viewBox: "0 0 120 120", "aria-hidden": "true", focusable: "false" });
    var defs = svgNode("defs");
    var grad = svgNode("linearGradient", { id: "aoUGrad", x1: "0%", y1: "0%", x2: "100%", y2: "100%" });
    grad.appendChild(svgNode("stop", { offset: "0%", "class": "ustop1" }));
    grad.appendChild(svgNode("stop", { offset: "55%", "class": "ustop2" }));
    grad.appendChild(svgNode("stop", { offset: "100%", "class": "ustop3" }));
    defs.appendChild(grad);
    svg.appendChild(defs);

    svg.appendChild(svgNode("circle", { cx: 60, cy: 60, r: 48, "class": "utrack" }));
    svg.appendChild(svgNode("circle", { cx: 60, cy: 60, r: 55.5, "class": "uticks", pathLength: 100 }));
    var C = 2 * Math.PI * 48;
    var off = C * (1 - left / 100);
    var arc = svgNode("circle", { cx: 60, cy: 60, r: 48, "class": "uarc" });
    arc.style.strokeDasharray = C + " " + C;
    arc.style.strokeDashoffset = String(off);
    arc.style.setProperty("--ucirc", String(C));
    arc.style.setProperty("--uoff", String(off));
    svg.appendChild(arc);

    var c = el("div", "uc");
    var v = el("span", "uval");
    v.appendChild(document.createTextNode(left.toFixed(1)));
    v.appendChild(el("small", null, "%"));
    c.appendChild(v);
    c.appendChild(el("span", "usub", (label || "额度") + "剩余"));
    g.appendChild(svg);
    g.appendChild(c);
    return g;
  }

  function walletTile(raw) {
    if (!raw.wallet || typeof raw.wallet.balanceUsd !== "number" || !isFinite(raw.wallet.balanceUsd)) return null;
    var tile = el("div", "utile uwallet");
    var k = el("div", "uk");
    k.appendChild(uiIcon("wallet"));
    k.appendChild(document.createTextNode("钱包余额"));
    tile.appendChild(k);
    tile.appendChild(el("strong", "uamount", money(raw.wallet.balanceUsd)));
    return tile;
  }

  /** 主窗口：左环 + 右列（钱包 / 刷新倒计时）；所有数字仍来自原始窗口对象 */
  function quotaHero(w, raw) {
    var label = w.label || "额度";
    var left = Math.max(0, Math.min(100, w.percent));
    var low = left <= 15;
    var hero = el("div", "uhero");
    hero.appendChild(makeGauge(left, label, low));

    var stack = el("div", "ustack");
    var wallet = walletTile(raw);
    if (wallet) stack.appendChild(wallet);

    var rtile = el("div", "utile urefresh");
    var rk = el("div", "uk");
    rk.appendChild(uiIcon("clock"));
    rk.appendChild(document.createTextNode("刷新倒计时"));
    rtile.appendChild(rk);
    var rt = el("div", "urt");
    rtile.appendChild(rt);
    var iso = w.resetAt;
    if (iso) {
      var t = Date.parse(iso);
      if (isFinite(t)) {
        paintHeroRemain(rt, iso);
        live.push({ node: rt, iso: iso, hero: true });
        var date = whenShortTime(iso);
        if (date) rtile.appendChild(el("div", "udate", date));
      } else {
        rt.appendChild(el("span", "urtxt", String(iso)));
      }
    } else {
      rt.appendChild(el("span", "urtxt", "—"));
    }
    stack.appendChild(rtile);
    hero.appendChild(stack);
    return hero;
  }

  /**
   * 分段余量轨。每段同时计算自己的覆盖率：最后一格可以只亮一部分，所以像素长度仍然等于剩余比例。
   * 扫光被裁在相同宽度的遮罩里，未点亮的轨道不会被误认为有额度。
   */
  function quotaFuel(w, left, low) {
    var label = w.label || "额度";
    var fuel = el("div", "ufuel" + (low ? " hot" : ""));
    var head = el("div", "ufhead");
    var fl = el("div", "uflabel");
    fl.appendChild(el("span", null, label + "剩余"));
    fl.appendChild(el("span", "us", low ? "偏低" : (left <= 35 ? "留意" : "充足")));
    head.appendChild(fl);
    if (typeof w.remainingUsd === "number" && isFinite(w.remainingUsd)) {
      var funds = el("div", "ufunds");
      funds.appendChild(el("b", null, money(w.remainingUsd)));
      funds.appendChild(document.createTextNode(typeof w.limitUsd === "number" && isFinite(w.limitUsd) ? " / " + money(w.limitUsd) : " 可用"));
      head.appendChild(funds);
    }
    fuel.appendChild(head);

    var line = el("div", "utrackline");
    var segs = el("div", "usegs");
    segs.setAttribute("role", "progressbar");
    segs.setAttribute("aria-label", label + "剩余额度");
    segs.setAttribute("aria-valuemin", "0");
    segs.setAttribute("aria-valuemax", "100");
    segs.setAttribute("aria-valuenow", left.toFixed(1));
    segs.setAttribute("aria-valuetext", pct(left));
    var SEGMENTS = 28, step = 100 / SEGMENTS;
    for (var i = 0; i < SEGMENTS; i++) {
      var seg = el("span", "useg");
      var part = el("i");
      var f = (left - i * step) / step;
      f = Math.max(0, Math.min(1, f));
      if (f > 0) part.style.width = (f * 100).toFixed(2) + "%";
      seg.appendChild(part);
      segs.appendChild(seg);
    }
    line.appendChild(segs);
    var mask = el("span", "usweepmask");
    mask.style.width = left + "%";
    mask.appendChild(el("i", "uglint"));
    line.appendChild(mask);
    var pin = el("span", "upin");
    pin.style.left = "clamp(1px," + left + "%,calc(100% - 2px))";
    line.appendChild(pin);
    fuel.appendChild(line);

    var scale = el("div", "uscale");
    scale.setAttribute("aria-hidden", "true");
    ["0", "25", "50", "75", "100"].forEach(function (x) { scale.appendChild(el("span", null, x)); });
    fuel.appendChild(scale);
    return fuel;
  }

  function kv(k, v) {
    var row = el("div", "kv");
    row.appendChild(el("em", null, k));
    row.appendChild(el("b", null, v));
    return row;
  }

  /**
   * 本机 DSH 用量面板。
   *
   * 数据形状：今日的工具调用 / 消息 / 会话数 + 工具榜 + 工作区分布，全部来自本机
   * 会话日志，不联网。这里没有「额度」这个概念，所以一根进度条都不画——把调用次数
   * 画成百分比会让人误读成剩余额度。工具榜用条形只是因为那是相对量，条长 = 占榜首比例。
   */
  function renderDSH(raw, d) {
    if (titleEl) {
      titleEl.textContent = "";
      titleEl.appendChild(document.createTextNode("AI USAGE"));
      titleEl.appendChild(el("i", null, "今日用量"));
    }
    box.setAttribute("aria-label", "AI USAGE 今日用量");
    var tot = raw.totals || {};
    var stale = false;

    var g1 = el("div", "g");
    var gh = el("div", "gh");
    gh.appendChild(el("b", null, "今日"));
    gh.appendChild(el("em", null, raw.day ? String(raw.day).slice(5) + " · 本机日志" : "本机日志"));
    g1.appendChild(gh);
    g1.appendChild(kv("工具调用", String(tot.calls != null ? tot.calls : 0)));
    g1.appendChild(kv("消息", String(tot.msgs != null ? tot.msgs : 0)));
    var extra = "会话 " + (tot.sessions != null ? tot.sessions : 0);
    if (tot.turns) extra += " · 轮次 " + tot.turns;
    if (tot.failed) extra += " · 失败 " + tot.failed;
    g1.appendChild(el("div", "msg rs", extra));
    body.appendChild(g1);

    var g2 = el("div", "g");
    var top = Array.isArray(raw.top) ? raw.top.filter(function (x) { return x && x[0]; }) : [];
    if (top.length) {
      var max = Math.max.apply(null, top.map(function (x) { return Number(x[1]) || 0; })) || 1;
      for (var i = 0; i < top.length && i < 4; i++) {
        var name = String(top[i][0]);
        var n = Number(top[i][1]) || 0;
        var row = el("div", "p");
        row.appendChild(el("span", "lab", name.length > 7 ? name.slice(0, 7) : name));
        var bar = el("div", "bar");
        var fill = el("span");
        fill.style.width = Math.round((n / max) * 100) + "%";
        bar.appendChild(fill);
        row.appendChild(bar);
        row.appendChild(el("span", "pc", String(n)));
        g2.appendChild(row);
      }
    } else {
      g2.appendChild(el("div", "msg", "今天还没有工具调用"));
      stale = true;
    }
    body.appendChild(g2);

    foot.textContent = "";
    var ws = raw.workspaces && raw.workspaces[0];
    foot.appendChild(el("span", null, ws ? String(ws.name) + (raw.workspaces.length > 1 ? " 等 " + raw.workspaces.length + " 个" : "") : "—"));
    var line2 = [];
    if (d && d.at) line2.push("更新 " + when(d.at));
    if (d && d.ms) line2.push(d.ms + "ms");
    foot.appendChild(el("span", null, line2.join(" · ")));

    box.classList.toggle("stale", stale);
    tickAll();
    place();
  }

  /**
   * 一根额度行：标签 + 进度条（按**剩余**百分比画）+ 百分比 + 重置倒计时/剩余金额。
   * 按剩余画是跟着控制台口径——同一个数字在两个界面不该有相反的观感。
   */
  function quotaRow(label, percent, resetAt, remainUsd, limitUsd) {
    var left = Math.max(0, Math.min(100, percent));
    var low = left <= 15;                         // 剩余不多：换告警色
    var row = el("div", "p");
    row.appendChild(el("span", "lab", label));
    var bar = el("div", "bar" + (low ? " hot" : ""));
    var fill = el("span");
    fill.style.width = left + "%";
    bar.appendChild(fill);
    row.appendChild(bar);
    row.appendChild(el("span", "pc" + (low ? " hot" : ""), pct(left)));
    var ex = el("div", "ex");
    var note = el("span");
    if (typeof remainUsd === "number" && isFinite(remainUsd)) {
      note.textContent = money(remainUsd) + (typeof limitUsd === "number" && isFinite(limitUsd) ? " / " + money(limitUsd) : " 余");
    }
    var rt = el("span", "rt");
    ex.appendChild(note);
    ex.appendChild(rt);
    row.appendChild(ex);
    if (resetAt) {
      var t = Date.parse(resetAt);
      if (isFinite(t)) { rt.textContent = remainText(resetAt); live.push({ node: rt, iso: resetAt }); }
      else rt.textContent = String(resetAt);
    }
    return row;
  }

  /**
   * Open Design 面板。
   *
   * 数据形状：一个订阅 + 一个 Coding Plan 额度池 + 一组账号级美元数字。所以这里
   * 只画一根进度条（唯一带百分比的额度），其余用数字行——没有百分比却硬画一根
   * 空条，比不画更容易误读成「额度空了」。百分比口径是**剩余**，不是已用。
   */
  function renderOD(raw, d) {
    if (titleEl) {
      titleEl.textContent = "";
      titleEl.appendChild(document.createTextNode("OPEN DESIGN"));
      titleEl.appendChild(el("i", null, "额度"));
    }
    box.setAttribute("aria-label", "OPEN DESIGN 额度");
    var stale = false;
    var p = raw.plan || {};
    var cp = raw.codingPlan;
    var wins = cp && Array.isArray(cp.windows)
      ? cp.windows.filter(function (w) { return w && typeof w.percent === "number" && isFinite(w.percent); })
      : [];
    if (!wins.length && cp && typeof cp.percent === "number" && isFinite(cp.percent)) {
      wins = [{ label: cp.label || "额度", percent: cp.percent, resetAt: cp.resetAt || cp.resetText }];
    }
    wins = wins.slice().sort(function (a, b) { return a.percent - b.percent; });

    if (wins.length) {
      // 最紧的窗口做主仪表；其他周期保留为紧凑行，不给同一件事画两个主仪表。
      var w0 = wins[0];
      var left = Math.max(0, Math.min(100, w0.percent));
      var low = left <= 15;
      body.appendChild(quotaHero(w0, raw));
      body.appendChild(quotaFuel(w0, left, low));
      if (wins.length > 1) {
        var alts = el("div", "ualts");
        for (var i = 1; i < wins.length; i++) {
          var wa = wins[i];
          alts.appendChild(quotaRow(wa.label || "窗口", wa.percent, wa.resetAt, wa.remainingUsd, wa.limitUsd));
        }
        body.appendChild(alts);
      }
    } else {
      // 只有钱包时仍把真实余额摆在主位，不画空环或空进度条。
      var only = el("div", "ustack");
      var wt = walletTile(raw);
      if (wt) only.appendChild(wt);
      body.appendChild(el("div", "msg", "没有 Coding Plan 额度数据"));
      if (wt) body.appendChild(only);
      stale = true;
    }

    // 套餐铭牌：tier / 计费周期 / 周期结束日仍在卡内，但不再抢占主视觉。
    var bits = [];
    if (p.tier) bits.push(String(p.tier).toUpperCase());
    if (p.interval === "monthly") bits.push("月付");
    else if (p.interval) bits.push(String(p.interval));
    if (p.periodEnd) bits.push("至 " + whenShort(p.periodEnd));
    if (bits.length) {
      var pl = el("div", "uplan");
      pl.appendChild(el("span", "upk", "PLAN"));
      pl.appendChild(el("span", "upv", bits.join(" · ")));
      body.appendChild(pl);
    }

    if (p.cancelAtPeriodEnd) body.appendChild(el("div", "msg rs ualert", "已取消续订，到期转按量"));
    if (p.status && p.status !== "active") body.appendChild(el("div", "msg rs ualert", "订阅状态：" + p.status));
    if (cp && typeof cp.ageMin === "number" && cp.ageMin > 45) {
      body.appendChild(el("div", "msg rs ualert", "数据 " + (cp.ageMin >= 60 ? Math.round(cp.ageMin / 60) + " 小时" : cp.ageMin + " 分") + "前"));
      stale = true;
    }
    if (raw.note) body.appendChild(el("div", "msg rs ualert", String(raw.note)));

    // 页脚：在线点 + 最近一次刷新时刻；右侧保留账号名/耗时，不新造指标。
    foot.textContent = "";
    var sync = el("span", "usync");
    var dot = el("i", "udot");
    dot.setAttribute("aria-hidden", "true");
    sync.appendChild(dot);
    sync.appendChild(el("span", "utext", d && d.at ? "更新 " + when(d.at) : "等待更新"));
    foot.appendChild(sync);
    var side = [];
    if (raw.account && raw.account.name) side.push(String(raw.account.name));
    if (d && d.ms) side.push(d.ms + "ms");
    if (side.length) foot.appendChild(el("span", "uplanfoot", side.join(" · ")));

    box.classList.toggle("stale", stale);
    tickAll();
    place();
  }

  function render() {
    if (!box || !body) return;
    var d = window.__AO_USAGE__;
    lastAt = d && d.at ? d.at : "";
    body.textContent = "";
    live = [];

    if (!d) {
      // 没配数据源：卡片照挂，但说清是「没接」而不是「正在读」——后者看着像卡死。
      // 接一条命令就自动变成正常额度图，不用改代码。
      if (window.__AO_USAGE_NOSRC__) {
        body.appendChild(el("div", "msg", "未接数据源"));
        body.appendChild(el("div", "msg rs", "config.json 的 UsageCmd 为空：填一条输出额度 JSON 的命令即可"));
        foot.textContent = "UsageCmd 未配置";
        tickAll();
        return;
      }
      body.appendChild(el("div", "msg", "正在读取套餐用量…"));
      foot.textContent = "";
      return;
    }

    var raw = d.data || {};
    if (!d.ok) {
      body.appendChild(el("div", "msg", "查询失败：" + (d.err || "未知错误")));
      // 命令失败时原因常混在输出末尾（截断过、可能只是半个 JSON），
      // 所以挑出能读的那句、必要时再给一条可执行的修复命令。
      var why = reason(d.tail);
      if (why) body.appendChild(el("div", "msg rs", why));
      var fix = fixHint(d);
      if (fix) body.appendChild(el("div", "msg fix", fix));
      foot.textContent = d.cmd || "";
      tickAll();
      return;
    }

    // 目前只有一种形状：订阅 + 一个额度池 + 账号级数字
    if (raw && raw.provider === "open-design") { renderOD(raw, d); return; }
    if (raw && raw.provider === "dsh-local") { renderDSH(raw, d); return; }

    // 不认识的形状：说实话，别硬画。多半是 UsageCmd 换了数据源、这块皮肤还没跟上。
    body.appendChild(el("div", "msg",
      "不认识的数据形状：" + (raw && raw.provider ? String(raw.provider) : "没写 provider")));
    foot.textContent = d.cmd || "";
    tickAll();
    place();
  }

  /** 只更新会随时间变的东西（时间戳、倒计时、过期变暗），不重建 DOM，避免条形重播动画 */
  function tickAll() {
    var d = window.__AO_USAGE__;
    if (!d || !box) return;
    if (atEl) {
      // 这里只放到「时刻 · 新鲜度」：收窄到跟时间看板同宽后，三段一起放不下，
      // 查询耗时挪到页脚第二行（那里本来就有一行档案，拼在一起反而更顺）。
      atEl.textContent = "";
      if (d.at) {
        atEl.appendChild(el("span", "utime", when(d.at)));
        atEl.appendChild(document.createTextNode(" · "));
        atEl.appendChild(el("span", "uago", ago(d.at)));
      } else {
        atEl.textContent = "—";
      }
    }
    var old = d.at ? (Date.now() - Date.parse(d.at)) > STALE_MS : true;
    box.classList.toggle("stale", !!old);
    live.forEach(function (n) {
      if (n.hero) paintHeroRemain(n.node, n.iso);
      else n.node.textContent = remainText(n.iso);
    });
  }

  /* ---------------- 挂载 ---------------- */

  /**
   * 固定在右上角控件区下方：宽度、右缘都跟控件区对齐，与左侧 GIT 齐顶成两列。
   *
   * 所以不能各写各的偏移量 —— 时钟每次重排（窗口尺寸、控件区里数据源名字变长导致宽度变化）
   * 都会派发 ao-clock，这里跟着重排。CLOCK 已移至舞台底部居中，
   * 右上面板不再跟它向下移动，而是直接以 .ctls 为锚点。
   */
  function place() {
    if (!box || !box.parentElement) return;
    var stage = box.parentElement;
    var sr = stage.getBoundingClientRect();
    var host = document.querySelector(".stage .ctls") || document.querySelector(".ctls");
    if (!host) return;
    var r = host.getBoundingClientRect();
    if (!r.height || !r.width) return;
    // 舞台可能被 01-ui-scale 整体 transform 缩放：gBCR 是视口像素，inline 的 top/right 要用舞台 CSS 像素。
    var k = stage.offsetWidth ? sr.width / stage.offsetWidth : 1;
    if (!(k > 0)) k = 1;
    box.style.left = "auto";                       // 只让 right 生效，避免 left/right 同时约束
    box.style.top = Math.round((r.bottom - sr.top) / k) + 10 + "px";
    box.style.right = Math.round((sr.right - r.right) / k) + "px";
    // 宽度跟「列宽」走：__AO_CLOCK_COLW__ 由 clock-panel 按控件区实测写入。
    box.style.width = Math.max(232, Math.round(window.__AO_CLOCK_COLW__ || r.width)) + "px";
  }

  function mount() {
    var stage = document.querySelector(".stage");
    if (!stage) return false;
    if (document.getElementById("aoUsage")) return true;

    var st = document.getElementById("ao-usage-css");
    if (!st) {
      st = el("style");
      st.id = "ao-usage-css";
      st.textContent = CSS;
      (document.head || document.documentElement).appendChild(st);
    }

    box = el("div", "ao-usage");
    box.id = "aoUsage";
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", "AI 用量");

    var uw = el("div", "uw");
    var inner = el("div", "uw-in");
    var uh = el("div", "uh");
    var ulead = el("div", "ulead");
    var sig = el("span", "usig");
    sig.setAttribute("aria-hidden", "true");
    ulead.appendChild(sig);
    var ut = el("span", "ut");
    titleEl = ut;
    ut.appendChild(document.createTextNode("AI USAGE"));
    ut.appendChild(el("i", null, "用量 · 套餐"));
    ulead.appendChild(ut);
    atEl = el("span", "ua", "—");
    uh.appendChild(ulead);
    uh.appendChild(atEl);
    inner.appendChild(uh);

    body = el("div", "ubody");
    foot = el("div", "uf");
    inner.appendChild(body);
    inner.appendChild(foot);

    uw.appendChild(inner);
    box.appendChild(uw);
    stage.appendChild(box);

    place();
    window.addEventListener("resize", place);
    window.addEventListener("ao-clock", place);   // 时间看板重排时跟着重排（宽度/右缘要一致）
    render();
    return true;
  }

  function boot() {
    if (!mount()) return;
    window.addEventListener("ao-usage", render);
    // 兜底轮询：宿主推数据时如果事件没被接到（或页面刚加载完），这里也能补上
    setInterval(function () {
      var d = window.__AO_USAGE__;
      if (d && d.at !== lastAt) render();
      else tickAll();
    }, 5000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
