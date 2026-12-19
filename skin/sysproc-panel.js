/* 活动进程面板 —— 贴在本机监控（.ao-sys）正下方
 *
 * 数据：宿主每 3 秒注入 window.__AO_PROC__ = {ok,at,ms,data:{ok,count,cores,totalMB,usedMB,top:[...]}}
 * 定位：与本机监控同父（.stage），left/top 都相对 stage 内容区，所以左缘和 SYS 那条金边严丝合缝
 *
 * 版式取舍（为什么占用条是「行背景」而不是独立一列）：
 *   排行列表的视觉主体应该是「量」，不是「标签」。条铺满整行当背景，
 *   数字叠在右端最亮处——一眼扫下去先看到谁占得多，再看到具体多少。
 *   独立一列会把 380px 切成碎片，条只有 88px，9% 就剩 8px，等于白画。
 *
 * 动效克制：只动 transform / opacity（不动 width / height / background-position，
 * 那三个每帧都会重排或重绘）。prefers-reduced-motion 下全部停掉。
 */
(function () {
  "use strict";
  if (window.__aoProc) { return; }
  window.__aoProc = 1;

  var GAP = 12;          // 与本机监控的下间距
  var RH = 18;           // 行高
  var MIN_H = 150;
  var MAX_H = 232;
  var STALE_MS = 15000;

  var box = null, rs = null, cnt = null, lg = null, beat = null, tbFill = null, ftTxt = null, ftCnt = null;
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

  /* 条的刻度上限：取当前最高值往上收一个「整齐数」，9.7 → 10、32.1 → 40、46 → 50。
     台阶用 1/1.5/2/3/4/5/6/8/10，比只用 1/2/5 更细，32 不会一步跳到 50 白扔掉三分之一宽度。
     传进来的最大值为 0 时退回 10，避免除零。 */
  /* 雷电线：在 100x14 的视口里走一条锯齿主脊，再随机挑两个点往外分叉。
     形状每次采样重画（行本来每 3 秒重建一次），所以永远不重复，也不需要逐帧改路径。 */
  function boltD(seed) {
    var d = "", x = 0, y = 7, k = 0;
    d = "M0," + y.toFixed(1);
    while (x < 100) {
      x += 7 + ((seed + k * 37) % 9);
      y = 2.5 + ((seed * (k + 3) * 13) % 90) / 10;
      d += "L" + Math.min(100, x).toFixed(1) + "," + y.toFixed(1);
      k++;
    }
    return d + "L100," + (3 + (seed % 70) / 10).toFixed(1);
  }

  var STEPS = [1, 1.5, 2, 3, 4, 5, 6, 8, 10];
  function niceCeil(v) {
    if (!(v > 0)) { return 10; }
    var p = Math.pow(10, Math.floor(Math.log10(v) + 1e-9));
    for (var i = 0; i < STEPS.length; i++) {
      var c = STEPS[i] * p;
      if (c >= v * 1.0001) { return c; }
    }
    return 10 * p;
  }

  function stageRect() {
    var st = document.getElementById("stage") || document.querySelector(".stage");
    return st ? st.getBoundingClientRect() : null;
  }

  /* ---------------- 骨架 ---------------- */

  var CSS = [
    ".ao-proc{position:absolute;z-index:2;box-sizing:border-box;display:flex;flex-direction:column;",
    "padding:9px 10px 8px 8px;overflow:hidden;font-family:var(--mono);",
    "background:color-mix(in srgb,var(--panel) 90%,transparent);",
    "border:1px solid var(--hair);border-left:2px solid var(--accent);",
    "transition:opacity .4s ease}",

    /* 标题 */
    ".ao-proc .sh{display:flex;align-items:baseline;gap:7px;height:20px;flex:none;",
    "border-bottom:1px solid var(--hair2)}",
    ".ao-proc .sh>b{font:700 10.5px/1 var(--mono);letter-spacing:.14em;color:var(--ink)}",
    ".ao-proc .sh>i{font:400 9.5px/1 var(--sans);font-style:normal;letter-spacing:.06em;color:var(--mute)}",
    ".ao-proc .sh>.mt{margin-left:auto;display:flex;align-items:center;gap:5px;",
    "font:400 9px/1 var(--mono);color:var(--mute);font-variant-numeric:tabular-nums}",
    ".ao-proc .sh>.mt>.lg{color:var(--c-dim);letter-spacing:.02em;flex:none}",

    /* 采样脉冲：每收到一帧数据闪一次，让「活着」这件事可见 */
    ".ao-proc .beat{width:4px;height:4px;border-radius:50%;background:var(--c-line);opacity:.4;flex:none}",
    ".ao-proc .beat.on{animation:procBeat .6s ease-out}",
    "@keyframes procBeat{0%{opacity:1;transform:scale(2.4)}70%{opacity:.75;transform:scale(1.3)}",
    "100%{opacity:.4;transform:scale(1)}}",

    /* 表头 */
    ".ao-proc .hd{display:grid;grid-template-columns:15px minmax(0,1fr) 42px 48px;gap:6px;",
    "height:14px;flex:none;align-items:end;padding-bottom:3px;",
    "font:400 8.5px/1 var(--mono);letter-spacing:.08em;color:var(--c-dim)}",
    ".ao-proc .hd>.r{text-align:right}",

    /* 列表 */
    ".ao-proc .rs{flex:1 1 auto;min-height:0;overflow:hidden;position:relative}",
    ".ao-proc .in{position:relative;height:18px;box-sizing:border-box;display:grid;",
    "grid-template-columns:15px minmax(0,1fr) 42px 48px;gap:6px;align-items:center;padding-right:2px}",

    /* 占用条：整行背景，右端最亮且带 2px 前沿线；用 width 而不是 scaleX，否则前沿线会被按比例压没 */
    ".ao-proc .in>i.bg{position:absolute;left:0;top:2px;bottom:2px;width:0;box-sizing:border-box;",
    "border-right:2px solid color-mix(in srgb,var(--accent) 92%,transparent);border-radius:1px;pointer-events:none;overflow:hidden;",
    "background:linear-gradient(90deg,color-mix(in srgb,var(--accent) 18%,transparent),color-mix(in srgb,var(--accent) 30%,transparent) 68%,color-mix(in srgb,var(--accent) 52%,transparent));",
    "box-shadow:0 0 10px color-mix(in srgb,var(--accent) 26%,transparent);",
    "transition:width .55s cubic-bezier(.22,.8,.3,1)}",
    ".ao-proc .in.hot>i.bg{border-right-color:color-mix(in srgb,var(--c-hot) 95%,transparent);",
    "background:linear-gradient(90deg,color-mix(in srgb,var(--c-hot) 26%,transparent),",
    "color-mix(in srgb,var(--c-hot) 46%,transparent) 68%,color-mix(in srgb,var(--c-hot) 74%,transparent));",
    "box-shadow:0 0 10px color-mix(in srgb,var(--c-hot) 30%,transparent)}",

    /* 雷电：条内画折线。外发光用「粗+暗」的第三条描边伪造，不用 filter:drop-shadow —— 8 行 × 3 条
       阴影滤镜在 WebView2 上会掉帧。亮芯用 stroke-dashoffset 跑，只重绘描边不重排。 */
    ".ao-proc .in>i.bg>.lt{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:visible}",
    ".ao-proc .in>i.bg>.lt path{fill:none;vector-effect:non-scaling-stroke;",
    "stroke-linecap:round;stroke-linejoin:round}",
    ".ao-proc .in>i.bg>.lt path.g{stroke:color-mix(in srgb,var(--accent) 26%,transparent);stroke-width:3.4}",
    ".ao-proc .in>i.bg>.lt path.c{stroke:color-mix(in srgb,var(--accent) 88%,transparent);stroke-width:1.05;",
    "stroke-dasharray:9 19;animation:ltRun 1.6s linear infinite,ltFlash 2.7s steps(1) infinite}",
    ".ao-proc .in>i.bg>.lt path.b{stroke:color-mix(in srgb,var(--accent) 50%,transparent);stroke-width:0.85;",
    "stroke-dasharray:3 26;animation:ltRun 2.3s linear infinite}",
    "@keyframes ltRun{from{stroke-dashoffset:0}to{stroke-dashoffset:-56}}",
    "@keyframes ltFlash{0%,46%{opacity:.92}48%{opacity:.35}50%{opacity:1}52%{opacity:.55}54%,100%{opacity:.92}}",
    /* 榜首慢扫：5.5 秒一次，只在前三分之一时间真的在动。
       用真实元素而不是 i.bg 的 ::after —— 后者会把 .in 撑到 48px（grid + abspos 伪元素的老毛病）。 */
    ".ao-proc .in>i.flow{position:absolute;left:0;top:2px;bottom:2px;width:100%;",
    "pointer-events:none;border-radius:1px;overflow:hidden;",
    "background:linear-gradient(90deg,transparent,color-mix(in srgb,var(--accent) 40%,transparent),transparent);",
    "transform:translateX(-100%);animation:procFlow 5.5s ease-in-out infinite}",
    "@keyframes procFlow{0%,52%{transform:translateX(-100%)}100%{transform:translateX(100%)}}",

    /* 行内容 */
    ".ao-proc .in>.rk{position:relative;z-index:1;text-align:right;",
    "font:400 8.5px/1 var(--mono);color:var(--c-dim)}",
    ".ao-proc .in>.nm{position:relative;z-index:1;white-space:nowrap;overflow:hidden;",
    "text-overflow:ellipsis;font:400 10.5px/1 var(--mono);color:var(--ink2)}",
    ".ao-proc .in>.cp{position:relative;z-index:1;text-align:right;",
    "font:700 12px/1 var(--mono);color:var(--c-hi);font-variant-numeric:tabular-nums}",
    ".ao-proc .in.hot>.cp{color:var(--c-hot)}",
    ".ao-proc .in>.mm{position:relative;z-index:1;text-align:right;",
    "font:400 9.5px/1 var(--mono);color:var(--mute);font-variant-numeric:tabular-nums}",

    /* 数值跳变时闪一下（只有变化量够大才加，否则整列一直在闪） */
    ".ao-proc .in>.cp.bump{animation:procBump .45s ease-out}",
    "@keyframes procBump{0%{color:var(--ink);transform:translateY(-1px)}100%{transform:none}}",

    /* 新上榜 */
    ".ao-proc .in.live{animation:procIn .34s ease-out}",
    "@keyframes procIn{0%{opacity:0;transform:translateX(-6px)}100%{opacity:1;transform:none}}",

    /* 页脚 */
    ".ao-proc .ft{flex:none;height:18px;display:flex;align-items:center;gap:6px;margin-top:2px;",
    "border-top:1px solid var(--hair2);font:400 9px/1 var(--mono);color:var(--mute)}",
    ".ao-proc .ft>b{font-weight:400;color:var(--ink2);font-variant-numeric:tabular-nums}",
    ".ao-proc .ft>.tb{flex:0 0 52px;height:3px;border-radius:2px;position:relative;",
    "overflow:hidden;background:var(--hair2)}",
    ".ao-proc .ft>.tb>i{position:absolute;left:0;top:0;bottom:0;width:0;",
    "background:linear-gradient(90deg,var(--bar),var(--accent));",
    "box-shadow:0 0 5px color-mix(in srgb,var(--accent) 40%,transparent);",
    "transition:width .55s cubic-bezier(.22,.8,.3,1)}",
    ".ao-proc .ft>.sp{margin-left:auto}",

    /* 无数据 / 陈旧 */
    ".ao-proc .err{position:absolute;inset:20px 0 0;display:flex;align-items:center;",
    "justify-content:center;font:400 9.5px/1 var(--mono);letter-spacing:.1em;color:var(--mute)}",
    ".ao-proc.stale{opacity:.8}",

    "@media (prefers-reduced-motion:reduce){",
    ".ao-proc{transition:none}",
    ".ao-proc .in>i.bg,.ao-proc .ft>.tb>i{transition:none}",
    ".ao-proc .in>i.flow{display:none}",
    ".ao-proc .in>i.bg>.lt path{animation:none !important}",
    ".ao-proc .beat.on,.ao-proc .in.live,.ao-proc .in>.cp.bump{animation:none !important}",
    "}"
  ].join("");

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

    var sh = el("div", "sh");
    sh.appendChild(el("b", null, "PROCESSES"));
    sh.appendChild(el("i", null, "活动进程"));
    var mt = el("div", "mt");
    lg = el("span", "lg", "");
    lg.title = "占用条的刻度上限，随榜首动态收整";
    mt.appendChild(lg);
    beat = el("span", "beat");
    mt.appendChild(beat);
    cnt = el("span", null, "—");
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
    ftCnt = el("b", null, "—");
    ft.appendChild(ftCnt);
    var tb = el("span", "tb");
    tbFill = el("i");
    tb.appendChild(tbFill);
    ft.appendChild(tb);
    ftTxt = el("span", null, "");
    ft.appendChild(ftTxt);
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

    // 分母不再是固定的 100，而是「当前最高占用往上收一位」。这样榜首永远接近满格，
    // 后面几行才有肉眼可分的长度差；窗口里那 5% 的空隙是刻意留的，免得满格被误读成 100%。
    var peak = 0;
    for (var z = 0; z < shown; z++) { if (+list[z].cpu > peak) { peak = +list[z].cpu; } }
    var scaleMax = niceCeil(peak);

    for (var i = 0; i < shown; i++) {
      var it = list[i];
      var pid = it.pid | 0;
      var cpu = +it.cpu || 0;
      var row = el("div", "in");
      row.style.height = RH + "px";   // 兜底：CSS 的 height 被别处覆盖过，内联优先级最高

      // 别用 "top"：index.html:39 的全局 .top 带 padding:14px 48px 34px 16px，会把行撑成 48px
      if (i === 0) { row.className += " lead"; }
      if (cpu >= 25) { row.className += " hot"; }
      if (!(pid in lastCpu)) { row.className += " live"; }

      // 条：相对刻度（cpu 是「单核百分比」，分母是本次榜首收整后的值）
      var w = Math.max(0, Math.min(1, cpu / scaleMax));
      if (cpu > 0) { w = Math.max(w, 0.006); }
      var bg = el("i", "bg");
      bg.style.width = (w * 100).toFixed(2) + "%";
      // 雷电：一条粗而暗的做外发光，一条细亮芯沿线跑，再加一条分叉。非缩放描边保证短条也是 1px 细线
      var svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("class", "lt");
      svg.setAttribute("viewBox", "0 0 100 14");
      svg.setAttribute("preserveAspectRatio", "none");
      var seed = (i + 1) * 17 + (Date.now() % 97 | 0);
      var mainD = boltD(seed);
      var glow = document.createElementNS("http://www.w3.org/2000/svg", "path");
      glow.setAttribute("class", "g");
      glow.setAttribute("d", mainD);
      var core = document.createElementNS("http://www.w3.org/2000/svg", "path");
      core.setAttribute("class", "c");
      core.setAttribute("d", mainD);
      core.style.animationDelay = (-(i * 0.23)).toFixed(2) + "s";
      var br = document.createElementNS("http://www.w3.org/2000/svg", "path");
      br.setAttribute("class", "b");
      br.setAttribute("d", boltD(seed + 41));
      br.style.animationDelay = (-(i * 0.31) - 0.4).toFixed(2) + "s";
      svg.appendChild(glow); svg.appendChild(core); svg.appendChild(br);
      bg.appendChild(svg);
      row.appendChild(bg);
      if (i === 0) { row.appendChild(el("i", "flow")); }

      row.appendChild(el("span", "rk", i < 9 ? "0" + (i + 1) : String(i + 1)));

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
    if (lg) { lg.textContent = "0–" + fmtCpu(scaleMax) + "%"; }

    var sumCpu = d.sumCpu;
    var sumPct = Math.max(0, Math.min(1, sumCpu / 100));
    if (tbFill) { tbFill.style.width = (sumPct * 100).toFixed(2) + "%"; }
    if (ftTxt) {
      ftTxt.textContent = sumCpu.toFixed(1) + "% · " +
        d.usedGB.toFixed(1) + "G/" + d.totalGB.toFixed(1) + "G";
    }
    if (ftCnt) {
      ftCnt.textContent = d.procs + " 进程 · " + (d.cores || "—") + " 核";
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
        " scale=0-" + fmtCpu(scaleMax) + "%" +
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