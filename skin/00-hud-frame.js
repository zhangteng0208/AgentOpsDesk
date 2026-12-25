/* HUD 切角面板外框（全局皮肤）
 *
 * 与 OPEN DESIGN 额度卡同一套视觉语言：对角切角 + 渐变描边 + 深色遥测底 + 右上微网格。
 * 这里只改外壳，不动任何卡片的数据、动效、定位和显示开关：
 *   SYS MONITOR / PROCESSES / MAIL / GIT / WORKFLOW·REVIEW STATE
 *
 * 注入顺序：文件名 00-hud-frame.js 排在其它皮肤之前加载；选择器带 .stage > 前缀，
 * 稳定压过各面板自己的旧直角边框，不依赖后面谁再追加 style。
 */
(function () {
  "use strict";
  if (window.__AO_HUD_FRAME__) return;
  window.__AO_HUD_FRAME__ = true;

  var CSS = [
    /* 与额度卡一致的切角：右上、左下各切 15px；内层缩 1px 形成双层描边 */
    ".stage>.ao-sys,.stage>.ao-proc,.stage>.ao-mail,.stage>.ao-git,.stage>#note{",
    "isolation:isolate;border:0!important;",
    "background:",
    "linear-gradient(90deg,transparent 0%,transparent 62%,color-mix(in srgb,var(--accent) 82%,transparent) 94%,transparent 100%) left top/100% 1px no-repeat,",
    "linear-gradient(135deg,color-mix(in srgb,var(--accent) 72%,var(--hair)) 0%,var(--hair) 22%,",
    "var(--hair2) 50%,color-mix(in srgb,var(--accent) 48%,var(--hair)) 100%);",
    "clip-path:polygon(0 0,calc(100% - 15px) 0,100% 15px,100% 100%,15px 100%,0 calc(100% - 15px));",
    /* backwards 而非 both：只负责入场淡入，结束后把 opacity 交还给各面板自己的 .stale 降亮逻辑 */
    "animation:aoHudIn .46s cubic-bezier(.2,.8,.2,1) backwards}",
    "@keyframes aoHudIn{from{opacity:0}to{opacity:1}}",

    /* 内层：深色渐变底 + 右上主题色晕染 */
    ".stage>.ao-sys::before,.stage>.ao-proc::before,.stage>.ao-mail::before,.stage>.ao-git::before,.stage>#note::before{",
    "content:'';position:absolute;z-index:-1;inset:1px;pointer-events:none;",
    "background:radial-gradient(120% 96% at 100% 0%,color-mix(in srgb,var(--accent) 15%,transparent) 0%,transparent 55%),",
    "linear-gradient(152deg,color-mix(in srgb,var(--panel) 96%,transparent) 0%,color-mix(in srgb,var(--band) 94%,transparent) 100%);",
    "clip-path:polygon(0 0,calc(100% - 14px) 0,100% 14px,100% 100%,14px 100%,0 calc(100% - 14px))}",

    /* 右上遥测网格：只在标题/角部隐约可见，不参与布局、不挡文字 */
    ".stage>.ao-sys::after,.stage>.ao-proc::after,.stage>.ao-mail::after,.stage>.ao-git::after,.stage>#note::after{",
    "content:'';position:absolute;z-index:-1;inset:1px;pointer-events:none;opacity:.62;",
    "background-image:linear-gradient(color-mix(in srgb,var(--accent) 11%,transparent) 1px,transparent 1px),",
    "linear-gradient(90deg,color-mix(in srgb,var(--accent) 9%,transparent) 1px,transparent 1px);",
    "background-size:14px 14px;",
    "-webkit-mask-image:radial-gradient(92% 76% at 97% 0%,#000 0%,transparent 68%);",
    "mask-image:radial-gradient(92% 76% at 97% 0%,#000 0%,transparent 68%)}",

    /* 内边距按「原边框 + 原 padding」折算，外壳加厚不挤占内容 */
    ".stage>.ao-sys{padding:10px 14px 10px 14px}",
    ".stage>.ao-proc{padding:10px 12px 10px 11px}",
    ".stage>.ao-mail{padding:10px 14px 10px 14px}",
    ".stage>.ao-git{padding:10px 12px 11px 12px}",

    /* 各卡标题统一：菱形信号标记 + 更清晰的标题分隔线 */
    ".stage>.ao-sys .sh>b::before,.stage>.ao-proc .sh>b::before,.stage>.ao-mail .sh>b::before,.stage>.ao-git .gh>b::before{",
    "content:'';display:inline-block;vertical-align:middle;position:relative;top:-1px;box-sizing:border-box;",
    "width:6px;height:6px;margin-right:6px;border:1px solid color-mix(in srgb,var(--accent) 72%,transparent);border-radius:1px;",
    "transform:rotate(45deg);background:linear-gradient(135deg,color-mix(in srgb,var(--accent) 26%,transparent),transparent);",
    "box-shadow:0 0 6px color-mix(in srgb,var(--accent) 42%,transparent)}",
    ".stage>.ao-sys .sh{box-shadow:0 1px 0 color-mix(in srgb,var(--hair) 88%,transparent)}",
    ".stage>.ao-mail .sh{box-shadow:0 1px 0 color-mix(in srgb,var(--hair) 86%,transparent)}",
    ".stage>.ao-git .gh{border-bottom-color:color-mix(in srgb,var(--hair) 88%,transparent)}",
    ".stage>.ao-proc .sh{border-bottom-color:color-mix(in srgb,var(--hair) 88%,transparent)}",

    /* WORKFLOW / REVIEW STATE：由宿主生成、无独立样式表，这里补成和右列一致的 HUD 卡片 */
    ".stage>#note{box-sizing:border-box;min-width:238px;padding:12px 16px 12px 16px;gap:5px;",
    "font-family:var(--font);color:var(--ink)}",
    ".stage>#note .nh{position:relative;color:var(--mute);letter-spacing:.13em}",
    ".stage>#note .nh::before{content:'';display:inline-block;vertical-align:middle;position:relative;top:-1px;box-sizing:border-box;",
    "width:6px;height:6px;margin-right:6px;border:1px solid color-mix(in srgb,var(--accent) 72%,transparent);border-radius:1px;",
    "transform:rotate(45deg);background:linear-gradient(135deg,color-mix(in srgb,var(--accent) 26%,transparent),transparent);",
    "box-shadow:0 0 6px color-mix(in srgb,var(--accent) 42%,transparent)}",
    ".stage>#note .wfs li{border-radius:1px}",
    ".stage>#note .wfs li.busy .wid{color:var(--accent)}",
    ".stage>#note .nh{border-bottom-color:color-mix(in srgb,var(--hair) 88%,transparent)}",
    "@media (max-width:640px){.stage>#note{min-width:0;max-width:calc(100% - 20px)}}",
    "@media (prefers-reduced-motion:reduce){.stage>.ao-sys,.stage>.ao-proc,.stage>.ao-mail,.stage>.ao-git,.stage>#note{animation:none}}"
  ].join("");

  function mount() {
    if (document.getElementById("aoHudFrameCss")) return true;
    // 宿主通过 AddScriptToExecuteOnDocumentCreated 在文档创建阶段执行本文件；
    // 此时 <head> 可能还没解析出来，不能直接 appendChild。等 DOM 就绪再挂样式。
    var host = document.head || document.getElementsByTagName("head")[0];
    if (!host) return false;
    var st = document.createElement("style");
    st.id = "aoHudFrameCss";
    st.textContent = CSS;
    host.appendChild(st);
    return true;
  }

  // 宿主在文档创建阶段执行全部皮肤；这时即使能摸到 <head>，稍后真正导航时也会整棵替换。
  // 与 sys-panel.js 一样，loading 阶段一律等 DOMContentLoaded 再挂，避免样式挂到过渡文档后丢失。
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount, { once: true });
  else mount();
})();
