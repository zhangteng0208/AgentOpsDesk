/* 活动进程面板 · PROCESS PULSE —— 贴在本机监控（.ao-sys）正下方
 *
 * 数据：宿主每 3 秒注入 window.__AO_PROC__ = {ok,at,ms,data:{ok,count,cores,totalMB,usedMB,top:[...]}}
 * 定位：与本机监控同父（.stage），left/top 都相对 stage 内容区，所以左缘和 SYS 那条金边严丝合缝
 *
 * 版式：SpaceX 黑白遥测。每个进程序号是一枚环形轨道仪表——灰色刻度为底、
 * 白色弧段按相对 CPU 占用生长，读数单独保留。榜首带绕轨扫描菱标，高占用用
 * 加粗白弧、反白轮毂与菱形记号共同标记，不依赖颜色传达语义。
 *
 * 动效：采样时弧段扫入、刻度扫过、榜首卫星持续绕行；峰值只做一次数据脉冲。
 * prefers-reduced-motion 下全部停掉并直接呈现最终读数。
 */
(function () {
  "use strict";
  if (window.__aoProc) { return; }
  window.__aoProc = 1;

  var GAP = 12;          // 与本机监控的下间距
  var RH = 19;           // 行高
  var MIN_H = 150;
  var MAX_H = 258;
  var STALE_MS = 15000;
  var HOT_CPU = 50;      // 单核百分比；半数以上核心占用时加强弧段与轮毂

  var box = null, rs = null, cnt = null, lg = null, beat = null, tbArc = null, ftTxt = null, ftCnt = null, ftCores = null, ftMem = null;
  var probeN = 0;
  var lastAt = 0;
  var lastCpu = {};      // pid -> 上次的 cpu%，用来判断要不要闪一下

  /* ---------------- 小工具 ---------------- */

  function el(t, c, x) {
    var n = document.createElement(t);
    if (c) { n.className = c; }
    if (x != null) { n.textContent = x; }
    return n;
  }

  var SVG_NS = "http://www.w3.org/2000/svg";
  function svgEl(t, attrs) {
    var n = document.createElementNS(SVG_NS, t);
    if (attrs) { for (var k in attrs) { n.setAttribute(k, attrs[k]); } }
    return n;
  }

  // 28 单位视口内的一枚轨道表盘：虚线刻度是测量基准，实弧是当前占用。
  function ringSvg() {
    var svg = svgEl("svg", { viewBox: "0 0 28 28", "aria-hidden": "true", focusable: "false" });
    svg.appendChild(svgEl("circle", { class: "ghost", cx: "14", cy: "14", r: "10.5" }));
    svg.appendChild(svgEl("circle", { class: "arc", cx: "14", cy: "14", r: "10.5", pathLength: "100", transform: "rotate(-90 14 14)" }));
    return svg;
  }

  function fmtMem(mb) {
    if (!(mb > 0)) { return "—"; }
    if (mb >= 1024) { return (mb / 1024).toFixed(1) + "G"; }
    return Math.round(mb) + "M";
  }

  function fmtCpu(v) {
    if (!(v > 0)) { return "0"; }
    if (v < 1) { return v.toFixed(1); }
    if (v < 10) { return v.toFixed(1); }
    return String(Math.round(v));
  }

  function stageRect() {
    var st = document.getElementById("stage") || document.querySelector(".stage");
    return st ? st.getBoundingClientRect() : null;
  }

  /* ---------------- 骨架 ---------------- */

  var CSS = `
/* SpaceX 遥测色：纯黑、近黑、纯白、冷白、银灰和发丝线；局部覆盖主题变量，
   只影响本卡与它的切角外框，不污染其它面板。 */
.ao-proc{
  --pp-bg:#ffffff;--pp-soft:#f0f0fa;--pp-ink:#000000;--pp-cool:#1a1a1e;--pp-val:#3a3a42;
  --pp-mute:#5a5a5f;--pp-line:#e0e0e8;--pp-row:#ececf2;--pp-ghost:#a6a6b4;--pp-arc:#3a3a42;--pp-foot:#f0f0fa;
  --ink:#000000;--ink2:#26262b;--mute:#5a5a5f;--hair:#d2d2dc;--hair2:#ececf2;--accent:#000000;
  --bar:#000000;--panel:#ffffff;--band:#f0f0fa;--c-hi:#000000;--c-line:#000000;--c-text:#1a1a1e;--c-dim:#5a5a5f;--c-hot:#000000;
  position:absolute;z-index:2;box-sizing:border-box;display:flex;flex-direction:column;
  overflow:hidden;font-family:var(--mono);color:var(--pp-cool);transition:opacity .32s ease;
}
:root[data-theme="dark"] .ao-proc{
  --pp-bg:#0a0a0a;--pp-soft:#000000;--pp-ink:#ffffff;--pp-cool:#f0f0fa;--pp-val:#c6c6cf;
  --pp-mute:#8b8b94;--pp-line:#3a3a3f;--pp-row:#1c1c20;--pp-ghost:#5a5a5f;--pp-arc:#b8b8c4;--pp-foot:#0a0a0a;
  --ink:#ffffff;--ink2:#f0f0fa;--mute:#8b8b94;--hair:#3a3a3f;--hair2:#1c1c20;--accent:#ffffff;
  --bar:#f0f0fa;--panel:#0a0a0a;--band:#000000;--c-hi:#ffffff;--c-line:#d8d8e0;--c-text:#c6c6cf;--c-dim:#8b8b94;--c-hot:#ffffff;
}
@media (prefers-color-scheme:dark){
  :root:not([data-theme="light"]) .ao-proc{
    --pp-bg:#0a0a0a;--pp-soft:#000000;--pp-ink:#ffffff;--pp-cool:#f0f0fa;--pp-val:#c6c6cf;
    --pp-mute:#8b8b94;--pp-line:#3a3a3f;--pp-row:#1c1c20;--pp-ghost:#5a5a5f;--pp-arc:#b8b8c4;--pp-foot:#0a0a0a;
    --ink:#ffffff;--ink2:#f0f0fa;--mute:#8b8b94;--hair:#3a3a3f;--hair2:#1c1c20;--accent:#ffffff;
    --bar:#f0f0fa;--panel:#0a0a0a;--band:#000000;--c-hi:#ffffff;--c-line:#d8d8e0;--c-text:#c6c6cf;--c-dim:#8b8b94;--c-hot:#ffffff;
  }
}

/* 外框来自共享 HUD；在 SpaceX 本卡上只用白/黑发丝线，去掉霓虹灯辉。 */
.stage>.ao-proc .sh>b::before{width:5px;height:5px;border:1px solid var(--pp-ink);border-radius:0;
  background:transparent;box-shadow:none;transform:rotate(45deg);margin-right:7px}

/* 表头：全大写粗体铭牌 + 幽灵描边 LIVE 胶囊 + 单色时间轴 */
.ao-proc .sh{position:relative;display:flex;align-items:center;gap:7px;height:22px;flex:none;
  padding-bottom:1px;overflow:hidden;border-bottom:1px solid var(--pp-line)}
.ao-proc .sh>b{font:800 10.5px/1 var(--sans);letter-spacing:.13em;color:var(--pp-ink);white-space:nowrap;text-transform:uppercase}
.ao-proc .sh>i{font:500 9px/1 var(--sans);font-style:normal;letter-spacing:.08em;color:var(--pp-mute);white-space:nowrap}
.ao-proc .sh>.mt{margin-left:auto;display:flex;align-items:center;gap:6px;
  font:500 8px/1 var(--mono);color:var(--pp-mute);font-variant-numeric:tabular-nums}
.ao-proc .sh>.mt>.lg{color:var(--pp-mute);letter-spacing:.02em;flex:none}
.ao-proc .sh>.mt>.live{display:inline-flex;align-items:center;gap:4px;height:14px;padding:0 6px 0 5px;
  box-sizing:border-box;border:1px solid var(--pp-line);border-radius:999px;background:transparent;
  color:var(--pp-ink);font:700 6.8px/1 var(--mono);letter-spacing:.12em}
.ao-proc .sh>.mt>.ts{color:var(--pp-cool);min-width:43px;text-align:right;font-variant-numeric:tabular-nums;letter-spacing:.03em}
.ao-proc .sh::after{content:"";position:absolute;left:0;bottom:0;width:24%;height:1px;pointer-events:none;
  background:linear-gradient(90deg,transparent,var(--pp-ink) 40%,var(--pp-ink) 60%,transparent);
  animation:procTrace 4.8s cubic-bezier(.4,0,.2,1) infinite}
@keyframes procTrace{
  0%{transform:translateX(-115%);opacity:0}
  7%{opacity:.9}
  38%{transform:translateX(440%);opacity:.9}
  41%,100%{transform:translateX(440%);opacity:0}
}

/* 采样点：每收到一帧只跳一次，不常驻呼吸。 */
.ao-proc .beat{position:relative;display:inline-block;width:3px;height:3px;border-radius:50%;flex:none;
  background:var(--pp-ink);opacity:.72}
.ao-proc .beat.on{animation:procBeat .78s cubic-bezier(.2,.8,.2,1)}
@keyframes procBeat{
  0%{transform:scale(1);opacity:1}
  28%{transform:scale(2.5);opacity:1}
  100%{transform:scale(1);opacity:.72}
}

/* 列头与数据行共用一套网格：环形仪表占据第一列，读数严格右对齐。 */
.ao-proc .hd{display:grid;grid-template-columns:20px minmax(0,1fr) 48px 48px;gap:6px;align-items:end;
  height:15px;flex:none;padding:0 4px 4px 2px;box-sizing:border-box;
  font:600 6.8px/1 var(--mono);letter-spacing:.13em;color:var(--pp-mute);text-transform:uppercase}
.ao-proc .hd>span:first-child{text-align:center;letter-spacing:0}

/* 通道区：每帧一条冷白激光发丝从上至下扫过九条轨道。 */
.ao-proc .rs{flex:1 1 auto;min-height:0;overflow:hidden;position:relative}
.ao-proc .rs>.scan{position:absolute;z-index:3;left:0;right:0;top:0;height:1px;pointer-events:none;
  background:var(--pp-ink);transform:translateY(0);animation:procScan 1.08s cubic-bezier(.22,.7,.25,1) both}
@keyframes procScan{
  0%{transform:translateY(0);opacity:0}
  10%{opacity:.5}
  72%{opacity:.32}
  100%{transform:translateY(188px);opacity:0}
}

.ao-proc .in{position:relative;box-sizing:border-box;height:19px;display:grid;
  grid-template-columns:20px minmax(0,1fr) 48px 48px;gap:6px;align-items:center;
  padding:0 4px 0 2px;border-bottom:1px solid var(--pp-row)}

/* 环形遥测表：虚线刻度是统一量程，实弧从 12 点方向按真实占比顺时针展开。 */
.ao-proc svg{display:block;overflow:visible}
.ao-proc .orb{position:relative;z-index:1;width:20px;height:20px;display:flex;align-items:center;justify-content:center}
.ao-proc .orb>svg{position:absolute;inset:0;width:20px;height:20px;pointer-events:none}
.ao-proc .orb .ghost{fill:none;stroke:var(--pp-ghost);stroke-width:1.6}
.ao-proc .orb .arc{fill:none;stroke:var(--pp-arc);stroke-width:1.9;
  animation:procArc .76s cubic-bezier(.16,1,.3,1) backwards;animation-delay:var(--d,0ms)}
@keyframes procArc{from{stroke-dasharray:0 100}}

/* 高占用不是换彩色：加粗白弧、白色序号和数值旁的菱形信号；轮毂保持透明，弧段始终可辨。 */
.ao-proc .in.lead>.orb .arc,.ao-proc .in.hot>.orb .arc{stroke:var(--pp-ink);stroke-width:2.15}
.ao-proc .in.hot>.orb .arc{stroke-width:2.5}
.ao-proc .orb>.rk{position:relative;z-index:1;display:flex;align-items:center;justify-content:center;
  width:13px;height:13px;border-radius:50%;box-sizing:border-box;
  font:700 6.8px/1 var(--mono);letter-spacing:.01em;color:var(--pp-val);font-variant-numeric:tabular-nums}
.ao-proc .in.lead>.orb>.rk{color:var(--pp-ink);font-weight:800}
.ao-proc .in.hot>.orb>.rk{color:var(--pp-ink);font-weight:800}

/* 榜首的轨道卫星：沿外部刻度持续绕行，是扫描标记，不充当占用弧的终点。 */
.ao-proc .orb>.sat{position:absolute;inset:0;border-radius:50%;pointer-events:none;
  animation:procOrbit 3.6s linear infinite}
.ao-proc .orb>.sat::after{content:"";position:absolute;left:50%;top:-1px;width:3px;height:3px;margin-left:-1.5px;
  background:var(--pp-ink);transform:rotate(45deg)}
@keyframes procOrbit{to{transform:rotate(360deg)}}

.ao-proc .in>.nm{position:relative;z-index:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
  font:500 10.5px/1 var(--mono);letter-spacing:.01em;color:var(--pp-cool)}
.ao-proc .in.lead>.nm{font-weight:700;color:var(--pp-ink)}
.ao-proc .in.hot>.nm{color:var(--pp-ink)}
.ao-proc .in>.cp{position:relative;z-index:1;display:flex;align-items:center;justify-content:flex-end;gap:3px;
  text-align:right;font:700 12.5px/1 var(--mono);color:var(--pp-cool);
  font-variant-numeric:tabular-nums;letter-spacing:-.02em}
.ao-proc .in.lead>.cp,.ao-proc .in.hot>.cp{color:var(--pp-ink)}
.ao-proc .in.hot>.cp::after{content:"";display:block;width:3px;height:3px;flex:none;background:var(--pp-ink);transform:rotate(45deg)}
.ao-proc .in>.mm{position:relative;z-index:1;text-align:right;font:500 9.5px/1 var(--mono);
  color:var(--pp-mute);font-variant-numeric:tabular-nums;letter-spacing:.01em}

/* 数值跳变只做微小上抬，色彩仍限定在白/冷白/银灰。 */
.ao-proc .in>.cp.bump{animation:procBump .48s ease-out}
@keyframes procBump{
  0%{transform:translateY(-2px);color:var(--pp-ink)}
  100%{transform:none}
}
.ao-proc .in.live{animation:procIn .34s ease-out}
@keyframes procIn{from{opacity:0;transform:translateX(-5px)}to{opacity:1;transform:none}}

/* 页脚：四格遥测，CPU 容量占用改用圆形计；不再使用线性进度条。 */
.ao-proc .ft{flex:none;height:25px;display:flex;align-items:stretch;margin-top:2px;padding:0 5px;box-sizing:border-box;
  border-top:1px solid var(--pp-line);border-radius:0 0 1px 1px;background:var(--pp-foot);font-family:var(--mono)}
.ao-proc .ft .stat{display:flex;align-items:center;gap:4px;min-width:0;padding:0 7px;white-space:nowrap}
.ao-proc .ft .stat:first-child{padding-left:1px}
.ao-proc .ft .stat+.stat{border-left:1px solid var(--pp-line)}
.ao-proc .ft .kl{font:600 6.6px/1 var(--mono);letter-spacing:.13em;color:var(--pp-mute)}
.ao-proc .ft .kv{font:700 9.8px/1 var(--mono);letter-spacing:.005em;color:var(--pp-ink);font-variant-numeric:tabular-nums}
.ao-proc .ft .load{flex:1 1 auto;gap:5px}
.ao-proc .ft .load .kv{color:var(--pp-cool);letter-spacing:0}
.ao-proc .ft .tb{flex:0 0 14px;width:14px;height:14px;display:flex;align-items:center;justify-content:center;position:relative}
.ao-proc .ft .tb svg{width:14px;height:14px;flex:none}
.ao-proc .ft .tb .ghost{fill:none;stroke:var(--pp-ghost);stroke-width:2.2}
.ao-proc .ft .tb .arc{fill:none;stroke:var(--pp-ink);stroke-width:2.5;stroke-dasharray:100;stroke-dashoffset:100;
  transition:stroke-dashoffset .68s cubic-bezier(.16,1,.3,1)}
.ao-proc .ft .tb .hub{fill:var(--pp-ink)}

/* 空态、陈旧态、降级。 */
.ao-proc .err{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:12px;
  box-sizing:border-box;text-align:center;font:500 9px/1.5 var(--mono);letter-spacing:.09em;color:var(--pp-mute)}
.ao-proc.stale{opacity:.8}

@media (prefers-reduced-motion:reduce){
  .ao-proc{transition:none}
  .ao-proc .sh::after,.ao-proc .rs>.scan,.ao-proc .orb>.sat{display:none}
  .ao-proc .orb .arc{animation:none}
  .ao-proc .ft .tb .arc{transition:none}
  .ao-proc .beat.on,.ao-proc .in.live,.ao-proc .in>.cp.bump{animation:none !important}
}
`;

  function mount() {
    if (document.getElementById("aoProcCss")) { return; }
    var st = el("style");
    st.id = "aoProcCss";
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  function build() {
    box = el("div", "ao-proc");
    box.id = "aoProc";
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", "进程脉搏 · 活动进程的 CPU 与内存占用");

    var sh = el("div", "sh");
    sh.appendChild(el("b", null, "PROCESS PULSE"));
    sh.appendChild(el("i", null, "进程脉搏"));
    var mt = el("div", "mt");
    lg = el("span", "lg", "");
    lg.textContent = "0–100%";
    lg.title = "每枚环形表以单个核心的 100% 为满量程；数字仍显示原始 CPU 值";
    mt.appendChild(lg);
    var live = el("span", "live");
    live.title = "LIVE · 每 3 秒接收一帧进程采样";
    beat = el("i", "beat");
    live.appendChild(beat);
    live.appendChild(el("span", null, "LIVE"));
    mt.appendChild(live);
    cnt = el("span", "ts", "—");
    mt.appendChild(cnt);
    sh.appendChild(mt);
    box.appendChild(sh);

    var hd = el("div", "hd");
    hd.appendChild(el("span", null, "#"));
    hd.appendChild(el("span", null, "进程"));
    hd.appendChild(el("span", "r", "CPU%"));
    hd.appendChild(el("span", "r", "内存"));
    box.appendChild(hd);

    rs = el("div", "rs");
    box.appendChild(rs);

    var ft = el("div", "ft");
    var sProc = el("div", "stat");
    sProc.title = "进程总数";
    sProc.appendChild(el("span", "kl", "PROC"));
    ftCnt = el("b", "kv", "—");
    sProc.appendChild(ftCnt);
    ft.appendChild(sProc);

    var sCore = el("div", "stat");
    sCore.title = "逻辑处理器核心数";
    sCore.appendChild(el("span", "kl", "CORE"));
    ftCores = el("b", "kv", "—");
    sCore.appendChild(ftCores);
    ft.appendChild(sCore);

    var sLoad = el("div", "stat load");
    sLoad.title = "进程 CPU 合计；圆计按全部核心容量归一";
    sLoad.appendChild(el("span", "kl", "CPU"));
    ftTxt = el("b", "kv", "—");
    sLoad.appendChild(ftTxt);
    var tb = el("span", "tb");
    tb.setAttribute("aria-hidden", "true");
    var tbRing = ringSvg();
    tbRing.appendChild(svgEl("circle", { class: "hub", cx: "14", cy: "14", r: "2.2" }));
    tbArc = tbRing.querySelector(".arc");
    tb.appendChild(tbRing);
    sLoad.appendChild(tb);
    ft.appendChild(sLoad);

    var sMem = el("div", "stat");
    sMem.appendChild(el("span", "kl", "MEM"));
    ftMem = el("b", "kv", "—");
    sMem.appendChild(ftMem);
    ft.appendChild(sMem);
    box.appendChild(ft);

    // 挂在 stage 里，而不是 body —— 挂 body 时 left 是视口坐标，
    // 而 place() 算的是「相对 stage 内容区」，会整体左移 16px，跟 SYS 错开
    var st = document.getElementById("stage") || document.querySelector(".stage");
    (st || document.body).appendChild(box);
  }

  /* ---------------- 定位 ---------------- */

  function place() {
    if (!box) { return; }
    var sys = document.getElementById("aoSys") || document.querySelector(".ao-sys");
    if (!sys || !sys.getBoundingClientRect) { return; }
    var sr = stageRect();
    if (!sr) { return; }
    var r = sys.getBoundingClientRect();
    if (!r.height) { return; }

    var left = Math.round(r.left - sr.left);
    var top = Math.round(r.bottom - sr.top + GAP);
    var w = Math.max(300, Math.round(r.width));
    var avail = Math.round(sr.height - top - 10);
    // 右下角的 .hud（STABILITY CHECK）不许被压住 —— 但只在本列和它水平相交时才算，
    // 左列（x≈16..396）跟它（x≈1490+）根本不重叠，否则会被无谓压到 MIN_H
    var hud = document.querySelector(".hud");
    if (hud) {
      var hr = hud.getBoundingClientRect();
      if (hr.height && hr.left < r.right && hr.right > r.left) {
        avail = Math.min(avail, Math.round(hr.top - sr.top - top - 8));
      }
    }
    var h = Math.max(MIN_H, Math.min(MAX_H, avail));

    box.style.left = left + "px";
    box.style.top = top + "px";
    box.style.width = w + "px";
    box.style.height = h + "px";

    var g = left + "x" + h + "@(" + left + "," + top + ")";
    if (g !== lastGeo) {
      lastGeo = g;
      if (rs) { render(); }
    }
  }
  var lastGeo = "";

  /* ---------------- 渲染 ---------------- */

  var view = null;

  // 宿主的 Payload 是 {ok,at,cores,procs,totalMemGB,usedCpu,usedMemMB,rows:[{pid,name,cpu,mem,memPct}]}
  // —— 没有 {ok,at,ms,data} 那层包装，字段名也和旧的假设不同，这里统一归一化一次
  function normalize(p) {
    if (!p) { return null; }
    var d = p.data || p;
    var rows = d.rows || d.top || [];
    var totalGB = d.totalMemGB != null ? +d.totalMemGB
      : (d.totalMB != null ? +d.totalMB / 1024 : 0);
    var usedGB = d.usedMemMB != null ? +d.usedMemMB / 1024
      : (d.usedMB != null ? +d.usedMB / 1024 : 0);
    if (!usedGB && rows.length) {
      var sum = 0;
      for (var i = 0; i < rows.length; i++) { sum += +rows[i].mem || 0; }
      usedGB = sum / 1024;
    }
    return {
      ok: d.ok !== false,
      error: d.error || "",
      at: d.at || p.at || "—",
      cores: +d.cores || 0,
      procs: +d.procs || +d.count || rows.length,
      totalGB: totalGB,
      usedGB: usedGB,
      sumCpu: +d.usedCpu || +d.cpu || 0,
      rows: rows
    };
  }

  function render() {
    if (!box || !rs) { return; }
    var d = view;
    var list = (d && d.rows) ? d.rows : [];

    while (rs.firstChild) { rs.removeChild(rs.firstChild); }

    if (!list.length) {
      var e = el("div", "err");
      e.textContent = (d && !d.ok) ? ("采集失败 · " + (d.error || "未知")) : "等待第一帧数据…";
      rs.appendChild(e);
      return;
    }

    var n = Math.max(1, Math.floor(rs.clientHeight / RH));
    var shown = Math.min(n, list.length);

    // 新帧的激光发丝放在行间，仅此一帧扫过；不遮挡任何读数。
    var scan = el("i", "scan");
    scan.setAttribute("aria-hidden", "true");
    rs.appendChild(scan);

    for (var i = 0; i < shown; i++) {
      var it = list[i];
      var pid = it.pid | 0;
      var cpu = +it.cpu || 0;
      var row = el("div", "in");
      row.style.height = RH + "px";   // 兜底：CSS 的 height 被别处覆盖过，内联优先级最高

      // 别用 "top"：index.html:39 的全局 .top 带 padding:14px 48px 34px 16px，会把行撑成 48px
      if (i === 0) { row.className += " lead"; }
      if (cpu >= HOT_CPU) { row.className += " hot"; }
      if (!(pid in lastCpu)) { row.className += " live"; }

      // 轨道表：单核 100% 为满量程，超出满量程的多核进程封顶到整圈，
      // 但旁边始终打印原始读数与精确数值，环形只承担相对占用的视觉编码。
      var orbPct = Math.max(0, Math.min(100, cpu));
      var orb = el("span", "orb");
      orb.setAttribute("aria-hidden", "true");
      var orbRing = ringSvg();
      var arc = orbRing.querySelector(".arc");
      arc.style.strokeDasharray = orbPct.toFixed(2) + " 100";
      arc.style.setProperty("--d", (i * 42) + "ms");
      if (orbPct <= 0) { arc.style.opacity = "0"; }
      orb.appendChild(orbRing);
      if (i === 0) {
        orb.appendChild(el("i", "sat"));
      }
      orb.appendChild(el("span", "rk", i < 9 ? "0" + (i + 1) : String(i + 1)));
      row.appendChild(orb);

      var nm = el("span", "nm", it.name || "?");
      nm.title = (it.name || "?") + " · pid " + pid;
      row.appendChild(nm);

      var cp = el("span", "cp", fmtCpu(cpu));
      if ((pid in lastCpu) && Math.abs(cpu - lastCpu[pid]) >= 0.8) { cp.className += " bump"; }
      row.appendChild(cp);

      row.appendChild(el("span", "mm", fmtMem(+it.mem || 0)));

      rs.appendChild(row);
    }

    var seen = {};
    for (var j = 0; j < list.length; j++) { seen[list[j].pid] = +list[j].cpu || 0; }
    lastCpu = seen;

    if (cnt) { cnt.textContent = d.at || "—"; }
    var sumCpu = d.sumCpu;
    // usedCpu 是所有进程的单核百分比之和；多核机器的满载是 cores × 100。
    var capacity = d.cores > 0 ? d.cores * 100 : 0;
    var sumPct = capacity > 0 ? Math.max(0, Math.min(1, sumCpu / capacity)) : 0;
    if (tbArc) { tbArc.style.strokeDashoffset = (100 - sumPct * 100).toFixed(2); }
    if (ftTxt) { ftTxt.textContent = sumCpu.toFixed(1) + "%"; }
    if (ftCnt) { ftCnt.textContent = String(d.procs); }
    if (ftCores) { ftCores.textContent = d.cores > 0 ? String(d.cores) : "—"; }
    if (ftMem) {
      // 部分采样源不提供物理内存总量，此时只显示已用量，不拼一个误导性的分母。
      ftMem.textContent = d.totalGB > 0
        ? d.usedGB.toFixed(1) + "/" + d.totalGB.toFixed(1) + "G"
        : d.usedGB.toFixed(1) + "G";
      ftMem.title = "进程内存合计 " + d.usedGB.toFixed(1) + "G" +
        (d.totalGB > 0 ? " / 物理内存合计 " + d.totalGB.toFixed(1) + "G" : "") +
        (capacity > 0 ? " · CPU 圆计占 " + d.cores + " 核总容量 " + (sumPct * 100).toFixed(1) + "%" : "");
    }

    // 采样脉冲
    if (beat) {
      beat.classList.remove("on");
      void beat.offsetWidth;
      beat.classList.add("on");
    }

    lastAt = Date.now();
    box.classList.remove("stale");

    if (++probeN % 4 === 1) {
      var parts = [];
      for (var q = 0; q < Math.min(3, list.length); q++) {
        parts.push((list[q].name || "?") + " " + fmtCpu(+list[q].cpu || 0) + "%");
      }
      var msg = "proc=" + box.offsetWidth + "x" + box.offsetHeight +
        "@(" + box.offsetLeft + "," + box.offsetTop + ")" +
        " rows=" + shown + "/" + list.length +
        " top=" + parts.join(" > ") +
        " ring=0-100%" +
        " sumCpu=" + sumCpu.toFixed(1) +
        " mem=" + d.usedGB.toFixed(1) + "/" + d.totalGB.toFixed(1) + "G" +
        " stale=" + (box.classList.contains("stale") ? 1 : 0);
      try {
        fetch("/api/ui/probe?tag=proc&q=" + encodeURIComponent(msg), { cache: "no-store" });
      } catch (e2) { }
    }
  }

  function apply(p) {
    var v = normalize(p);
    if (!v) { return; }
    view = v;
    render();
  }

  /* ---------------- 事件 ---------------- */

  // 宿主派发的是不带 detail 的 CustomEvent（约定同 ao-git / ao-sys），
  // 数据本体在 window.__AO_PROC__ 上，所以这里必须回读全局，不能取 e.detail
  window.addEventListener("ao-proc", function () {
    if (window.__AO_PROC__) { apply(window.__AO_PROC__); }
  });

  window.addEventListener("resize", place);

  /* ---------------- 启动 ---------------- */

  var tries = 0;
  function boot() {
    mount();
    var sys = document.getElementById("aoSys") || document.querySelector(".ao-sys");
    if (!sys) {
      if (++tries <= 60) { setTimeout(boot, 250); }
      return;
    }
    build();
    place();
    place();
    setTimeout(place, 400);
    setTimeout(place, 1200);
    setTimeout(place, 3000);
    // 兜底轮询：窗口尺寸、缩放、副屏切换都靠它
    setInterval(function () {
      place();
      if (view && lastAt && Date.now() - lastAt > STALE_MS) {
        box.classList.add("stale");
        if (cnt) { cnt.textContent = "—"; }
      }
    }, 5000);

    if (window.__AO_PROC__) { apply(window.__AO_PROC__); }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
