/* 「本机监控」卡片（皮肤）：CPU / 内存 是环形进度盘 + 中心电子星云 + 粒子，网络 / 各盘符是条形。
 *
 * 三件事都不在页面里：
 *   数据 —— 宿主（src/SysMonitor.cs）每 SysSec 秒采一次，推 window.__AO_SYS__ 再派发 ao-sys；
 *          纯系统 API，不引包、不起子进程、不要管理员权限。
 *   位置 —— 运行期实测顶部指标轨（.stage .top）的矩形：左缘对齐、贴着它下面 GAP 像素、宽度跟它一致。
 *   画法 —— 每块盘一张 canvas：外层轨道 + 刻度 + 进度弧（环形进度），弧内裁成圆盘画星云，
 *          盘里是等离子云雾 + 从核心分叉的电弧 + 轨道电子，环上还有沿进度跑动的火花、高负载外溢的碎火。
 *
 * 占用率是唯一输入：进度弧角度、星云亮度、核心炽亮度、电弧数量与分叉、电子角速度、火花速度全跟着走。
 * 星云本体画在离屏画布上、4 fps 重画；每帧只叠加电弧与粒子（上限 28 fps）；窗口藏起来或数据过期时停帧。
 * 一块 7×24 挂着的桌面壁纸，可视化自己不能变成负载 —— 净开销实测在 README 里。
 *
 * 骨架只建一次、之后原地改数值：每 2 秒重建 DOM 会把星云与粒子的状态一起重置（画面会跳）。
 */
(function () {
  "use strict";
  if (window.__AO_SYS_PANEL__) return;
  window.__AO_SYS_PANEL__ = true;

  var GAP = 12;          // 与上方指标轨的间距
  var MIN_W = 380;       // 指标轨再窄也不低于这个宽度，否则两块盘放不下
  var STALE_N = 5;       // 超过 N 个采样间隔没新数据就当过期，整块变暗 + 停帧
  var FPS = 20;          // 电弧与粒子重绘上限；两块小盘保持连续，减少常驻重栅格化
  var CLOUD_HZ = 4;      // 星云本体重画频率
  var DIAL = 120;        // 每块盘的画布边长（CSS 像素）

  var box = null, body = null, headRight = null, foot = null, driveBox = null;
  var ui = {};
  var gauges = [];
  var P = null;
  var REDUCE = false;
  /**
   * 系统「减少动画效果」开着时，Chromium 会报 prefers-reduced-motion: reduce，
   * 循环就整段不启动 —— 星云、电弧、粒子全静止，只剩最后一帧。
   *
   * 这个桌面层大屏的全部价值就是那点动效（星云按核放电、电弧随占用率变密），
   * 所以这里显式忽略该偏好：它是用户自选的常驻仪表盘，不是需要无障碍降级的内容页。
   * 想恢复「尊重系统设置」把下面改成 false 即可。
   *
   * 2026-11-20：系统 SPI_GETCLIENTAREAANIMATION 从 1 变成 0（UserPreferencesMask
   * 的动画位被清），本次修复的起因。
   */
  var FORCE_MOTION = true;

  var CSS = [
    ".ao-sys{position:absolute;z-index:2;left:16px;top:330px;width:460px;box-sizing:border-box;",
    "display:grid;gap:6px;padding:9px 12px 8px;pointer-events:none;",
    "background:color-mix(in srgb,var(--panel) 86%,transparent);",
    "border:1px solid var(--hair);border-left:2px solid var(--accent);",
    "text-shadow:0 0 2px var(--bg),0 0 6px var(--bg);transition:opacity .4s ease}",
    ".ao-sys.stale{opacity:.55}",
    ".ao-sys .sh{display:flex;justify-content:space-between;align-items:baseline;gap:8px;min-width:0}",
    ".ao-sys .sh b{font-size:9px;font-weight:800;letter-spacing:.12em;white-space:nowrap}",
    ".ao-sys .sh b i{font-style:normal;font-family:var(--cjk);font-weight:500;color:var(--mute);",
    "letter-spacing:.06em;margin-left:6px}",
    ".ao-sys .sh span{font-size:8px;color:var(--mute);white-space:nowrap;font-variant-numeric:tabular-nums}",
    ".ao-sys .gw{display:grid;grid-template-columns:1fr 1fr;gap:8px;align-items:end}",
    ".ao-sys .gg{display:grid;gap:2px;justify-items:center;min-width:0}",
    ".ao-sys .gcv{position:relative;width:" + DIAL + "px;height:" + DIAL + "px}",
    ".ao-sys .gcv canvas{position:absolute;inset:0;width:100%;height:100%;display:block}",
    ".ao-sys .gl{display:flex;align-items:baseline;gap:6px;justify-content:center;white-space:nowrap}",
    ".ao-sys .gl b{font-size:8.5px;font-weight:800;letter-spacing:.10em;color:var(--mute)}",
    ".ao-sys .gl span{font-size:12.5px;font-weight:700;color:var(--ink);font-variant-numeric:tabular-nums}",
    ".ao-sys .gl.hot span{text-shadow:0 0 4px var(--ink)}",
    ".ao-sys .dt{display:grid;grid-template-columns:34px minmax(0,1fr);gap:6px;font-size:8px;line-height:1.45;",
    "align-items:start}",
    ".ao-sys .dt b{font-weight:800;letter-spacing:.08em;color:var(--mute);padding-top:1px}",
    ".ao-sys .dt .dv{color:var(--mute);font-family:var(--cjk);overflow-wrap:anywhere;",
    "font-variant-numeric:tabular-nums;display:grid;gap:3px}",
    ".ao-sys .sr{display:grid;grid-template-columns:30px minmax(0,1fr) 42px auto;gap:8px;align-items:center}",
    ".ao-sys .sr .rest{font-size:8px;color:var(--mute);font-family:var(--cjk);white-space:nowrap;text-align:right}",
    ".ao-sys .sr b{font-size:8.5px;font-weight:800;letter-spacing:.08em;color:var(--ink)}",
    ".ao-sys .sr .pv{font-size:8.5px;text-align:right;color:var(--ink);font-variant-numeric:tabular-nums;",
    "white-space:nowrap}",
    ".ao-sys .sd{font-size:8px;color:var(--mute);font-family:var(--cjk);line-height:1.4;margin:-3px 0 0 38px;",
    "overflow-wrap:anywhere}",
    ".ao-sys .bar{position:relative;height:6px;background:var(--hair2);border:1px solid var(--hair);overflow:hidden}",
    ".ao-sys .bar>i{position:absolute;left:0;top:0;bottom:0;width:0;background:var(--bar)}",
    ".ao-sys .bar.hot>i{background:var(--ink)}",
    ".ao-sys .bar::after{content:'';position:absolute;inset:0;pointer-events:none;",
    "background:repeating-linear-gradient(90deg,transparent 0 8px,var(--scan) 8px 9px)}",
    ".ao-sys .krow{display:flex;flex-direction:column;gap:2px;min-width:0;border-top:1px solid var(--hair);border-bottom:1px solid var(--hair);padding:14px 0;margin:5px 0}",   // 网络这块上下各一条分割线（与 CPU/内存、与 DISKS 各一条）
    ".ao-sys .kline{display:flex;align-items:flex-end;gap:0 12px;min-width:0}",
    ".ao-sys .kline .kv{flex:0 0 auto;min-width:0}",
    ".ao-sys .kv{display:grid;gap:1px;min-width:0}",
    ".ao-sys .kv i{font-style:normal;font-size:8px;letter-spacing:.10em;color:var(--mute);white-space:nowrap}",
    ".ao-sys .kv i em{font-style:normal;font-weight:800;color:var(--accent);margin-right:4px}",
    ".ao-sys .kv b{font-family:var(--font);font-size:20px;font-weight:800;line-height:1.05;color:var(--ink);font-variant-numeric:tabular-nums;white-space:nowrap}",
    ".ao-sys .kv.sm b{font-size:13px;color:var(--ink2)}",
    ".ao-sys .kv.sm i em{color:var(--bar)}",
    ".ao-sys .ksp{flex:0 0 112px;width:112px;margin-left:auto;align-self:center;overflow:hidden}",
    ".ao-sys .ksp canvas{position:static;display:block;width:112px;height:26px}",   // position:static 必须显式写：全局 canvas 规则把它做成了绝对定位，曲线会被挪到卡片左上角
    ".ao-sys .kln{grid-column:1 / -1;display:flex;align-items:center;gap:8px;white-space:nowrap;min-width:0}",
    ".ao-sys .kln>span{font-size:8px;letter-spacing:.08em;color:var(--mute)}",
    ".ao-sys .kln .trk{position:relative;flex:1;min-width:40px;height:5px;background:var(--hair2);border:1px solid var(--hair);overflow:hidden}",
    ".ao-sys .kln .trk>i{position:absolute;left:0;top:0;bottom:0;width:0;background:var(--c-hot);transition:width .25s linear}",
    ".ao-sys .kln.hot .trk>i{background:var(--ink)}",
    ".ao-sys .kln b{font-family:var(--font);font-size:10px;color:var(--ink);font-variant-numeric:tabular-nums}",
    ".ao-sys .kcap{grid-column:1 / -1;font-size:8px;line-height:1.5;color:var(--mute);font-family:var(--cjk);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
    ".ao-sys .nchip{margin-left:5px;padding:1px 4px;border:1px solid var(--accent);font-size:7.5px;letter-spacing:.10em;color:var(--accent);white-space:nowrap}",
    ".ao-sys .busbar{display:flex;gap:2px;align-items:stretch}",
    ".ao-sys .bseg{position:relative;flex:1 1 0;min-width:7px;height:14px;background:var(--hair2);border:1px solid var(--hair);overflow:hidden}",
    ".ao-sys .bseg>i{position:absolute;left:0;top:0;bottom:0;width:0;min-width:2px;background:var(--bar);transition:width .25s linear}",
    ".ao-sys .bseg.hot>i{background:var(--c-hot)}",
    ".ao-sys .bseg>u{position:absolute;right:3px;bottom:0;font-family:var(--font);font-size:7.5px;letter-spacing:.02em;color:var(--mute);text-decoration:none;white-space:nowrap;pointer-events:none}",
    ".ao-sys .bseg.hot>u{color:var(--c-hot)}",
    ".ao-sys .busleg{display:flex;gap:0 12px;white-space:nowrap;overflow:hidden;font-family:var(--cjk);font-size:8px;color:var(--mute)}",
    ".ao-sys .busleg .worst{color:var(--ink2);margin-left:auto}",
    ".ao-sys .sep{margin-top:0;border-top:none;padding-top:0;font-size:8px;",   // 原来这条线在这里；现在由 .krow 的下边线负责，避免变成双线
    "letter-spacing:.12em;color:var(--mute);white-space:nowrap}",
    ".ao-sys .sep i{font-style:normal;font-family:var(--cjk);letter-spacing:.06em;margin-left:6px}",
    ".ao-sys .df{border-top:1px solid var(--hair);padding-top:5px;font-size:8px;color:var(--mute);",
    "font-family:var(--cjk);line-height:1.5;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}",
    ".ao-sys .msg{font-size:9px;color:var(--mute);font-family:var(--cjk);line-height:1.5}",
    "@media (max-width:1150px){.ao-sys{display:none}}",
    "@media (max-width:460px){.ao-sys .gw{grid-template-columns:minmax(0,1fr)}}",
  ].join("");

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

  /* ---------------- 格式化 ---------------- */

  function bytes(b) {
    if (b == null) return "—";
    var g = b / 1073741824;
    if (g >= 1024) return (g / 1024).toFixed(2) + " TB";
    if (g >= 100) return g.toFixed(0) + " GB";
    if (g >= 10) return g.toFixed(1) + " GB";
    return g.toFixed(2) + " GB";
  }

  function rate(b) {
    if (b == null) return "—";
    if (b >= 1048576) return (b / 1048576).toFixed(1) + " MB/s";
    if (b >= 1024) return (b / 1024).toFixed(0) + " KB/s";
    return Math.round(b) + " B/s";
  }

  function pctText(p) { return p == null ? "—" : p.toFixed(1) + "%"; }

  function dur(sec) {
    if (sec == null) return "—";
    var d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);
    if (d > 0) return d + "天" + h + "h";
    if (h > 0) return h + "h" + m + "m";
    return m + "m";
  }

  function ago(iso) {
    if (!iso) return "";
    var t = Date.parse(iso);
    if (isNaN(t)) return "";
    var s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 2) return "刚刚";
    if (s < 60) return s + " 秒前";
    if (s < 3600) return Math.round(s / 60) + " 分前";
    return Math.round(s / 3600) + " 时前";
  }

  /* ---------------- 配色：跟着页面自己的 CSS 变量走 ---------------- */

  function toRgb(s) {
    s = (s || "").trim();
    var m = /^#([0-9a-f]{6})$/i.exec(s);
    if (m) return [parseInt(s.substr(1, 2), 16), parseInt(s.substr(3, 2), 16), parseInt(s.substr(5, 2), 16)];
    m = /^#([0-9a-f]{3})$/i.exec(s);
    if (m) return [parseInt(s[1] + s[1], 16), parseInt(s[2] + s[2], 16), parseInt(s[3] + s[3], 16)];
    m = /^rgba?\(([^)]+)\)$/i.exec(s);
    if (m) {
      var p = m[1].split(",");
      return [parseInt(p[0], 10) || 0, parseInt(p[1], 10) || 0, parseInt(p[2], 10) || 0];
    }
    return null;
  }

  function readPalette() {
    var cs = getComputedStyle(document.documentElement);
    function g(n, fb) { return toRgb(cs.getPropertyValue(n)) || fb; }
    P = {
      accent: g("--accent", [190, 150, 70]),
      bar: g("--bar", [170, 135, 60]),
      ink: g("--ink", [235, 230, 215]),
      bg: g("--bg", [5, 9, 7]),
    };
  }

  function rgba(c, a) { return "rgba(" + c[0] + "," + c[1] + "," + c[2] + "," + clamp(a, 0, 1).toFixed(3) + ")"; }

  function mix(a, b, t) {
    t = clamp(t, 0, 1);
    return [Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)];
  }

  /* ---------------- 环形进度盘（中心是电子星云） ---------------- */

  /** 中点位移：两点之间插出抖动折线，递归 depth 层 —— 雷电路径的标准做法。 */
  function jag(x1, y1, x2, y2, disp, depth, out) {
    if (depth <= 0) { out.push([x2, y2]); return; }
    var mx = (x1 + x2) / 2 + (Math.random() - 0.5) * disp;
    var my = (y1 + y2) / 2 + (Math.random() - 0.5) * disp;
    jag(x1, y1, mx, my, disp * 0.55, depth - 1, out);
    jag(mx, my, x2, y2, disp * 0.55, depth - 1, out);
  }

  function gauge(host, perCore) {
    var cvs = el("div", "gcv"), cv = document.createElement("canvas");
    cvs.appendChild(cv);
    host.appendChild(cvs);

    var ctx = cv.getContext("2d");
    var off = document.createElement("canvas"), octx = off.getContext("2d");
    var S = 0, R = 0, RW = 5, Rt = 0, Ri = 0;
    var t = 0, lastCloud = -1, flash = 0, drawnOnce = false;
    var load = 0, shown = 0, raw = null;
    var blobs = [], dust = [], bolts = [], inner = [], runners = [], esc = [];
    // 逐核小星云（只有 CPU 那块盘开）：位置固定、按核放电，不让它每帧乱跳
    var nodes = [], sc = [], loadCores = [], nodeCount = 0, hasData = false;

    function rnd(a, b) { return a + Math.random() * (b - a); }

    function seed() {
      blobs = []; dust = []; bolts = []; esc = [];
      for (var i = 0; i < 4; i++) {
        blobs.push({ x: rnd(-0.55, 0.55), y: rnd(-0.55, 0.55), r: rnd(0.34, 0.62), a: rnd(0.12, 0.24),
                     s: rnd(0.10, 0.36), p: rnd(0, 6.28), k: rnd(0, 1) });
      }
      for (var j = 0; j < 2; j++) {
        dust.push({ x: rnd(-0.6, 0.6), y: rnd(-0.6, 0.6), r: rnd(0.26, 0.5), s: rnd(0.08, 0.26), p: rnd(0, 6.28) });
      }
      inner = [];
      for (var s = 0; s < 16; s++) {                       // 盘内轨道电子
        inner.push({ a: rnd(0, 6.28), r: rnd(0.18, 0.86), w: rnd(0.5, 1.8) * (Math.random() < 0.5 ? -1 : 1),
                     vr: rnd(-0.05, 0.05), s: rnd(0.6, 1.5), l: rnd(0.35, 1) });
      }
      runners = [];
      for (var k = 0; k < 4; k++) {                        // 环上跑动的火花
        runners.push({ a: Math.random(), v: rnd(0.6, 1.5), l: rnd(0.5, 1) });
      }
      lastCloud = -1;
    }

    function resize() {
      var r = cvs.getBoundingClientRect();
      if (!r.width || !r.height) return false;
      // 大屏按 transform 缩放到 2560/3840 时提高 backing store，避免发虚。
      var dpr = window.__AO_PIXEL_RATIO__
        ? window.__AO_PIXEL_RATIO__()
        : Math.min(2, window.devicePixelRatio || 1);
      S = Math.max(24, Math.round(r.width));
      cv.width = off.width = Math.round(S * dpr);
      cv.height = off.height = Math.round(S * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      octx.setTransform(dpr, 0, 0, dpr, 0, 0);
      R = S / 2 - 2;
      RW = Math.max(4, Math.round(S * 0.042));
      Rt = R - RW / 2;
      Ri = Rt - RW / 2 - Math.max(3, S * 0.035);
      seed();
      nodes = []; sc = [];
      var cnt = Math.max(1, Math.min(32, nodeCount || 1));
      // 黄金角撒点：看着是随意分布，但抖动来自固定散列 —— 同一台机器上每次都在同一处。
      // 原来这里用的是 Math.random()：窗口一缩放、盘一重算，12 颗就整体换位置，挂着的壁纸不该这样。
      var hash = function (i, k) {
        var v = Math.sin(i * 12.9898 + k * 78.233) * 43758.5453;
        return (v - Math.floor(v)) * 2 - 1;
      };
      var nrad = Math.max(3.5, Ri * (cnt > 12 ? 0.080 : 0.100));
      for (var q = 0; q < cnt; q++) {
        var f = (q + 0.5) / cnt;
        var rr = Ri * (0.32 + 0.50 * Math.sqrt(f)) * (1 + 0.04 * hash(q, 1));
        var aa = q * 2.399963229728653 + 0.10 * hash(q, 2);
        nodes.push({ x: S / 2 + Math.cos(aa) * rr, y: S / 2 + Math.sin(aa) * rr,
                     r: nrad, ph: (hash(q, 3) + 1) * 3.14, bolt: null, age: 9 });
        sc.push(0);
      }
      // 斥力松弛：任意两颗中心距 ≥ 3 倍团块半径，且不被挤出盘外。
      // 实测黄金角本身最小间距就有 15.4px，这一步平时空转，是防参数改动后粘连的保险。
      var need = 3.0 * nrad;
      for (var it = 0; it < 24; it++) {
        for (var a1 = 0; a1 < nodes.length; a1++) {
          for (var a2 = a1 + 1; a2 < nodes.length; a2++) {
            var n1 = nodes[a1], n2 = nodes[a2];
            var ddx = n2.x - n1.x, ddy = n2.y - n1.y;
            var dd = Math.sqrt(ddx * ddx + ddy * ddy);
            if (dd < 0.01) { ddx = 0.01; ddy = 0; dd = 0.01; }
            if (dd < need) {
              var push = (need - dd) / 2 / dd;
              n1.x -= ddx * push; n1.y -= ddy * push;
              n2.x += ddx * push; n2.y += ddy * push;
            }
          }
        }
        for (var a3 = 0; a3 < nodes.length; a3++) {
          var n3 = nodes[a3];
          var ox = n3.x - S / 2, oy = n3.y - S / 2;
          var od = Math.sqrt(ox * ox + oy * oy);
          if (od < 0.01) { ox = 0.01; oy = 0; od = 0.01; }
          var loR = 0.26 * Ri, hiR = 0.84 * Ri;
          if (od > hiR) { n3.x = S / 2 + ox / od * hiR; n3.y = S / 2 + oy / od * hiR; }
          if (od < loR) { n3.x = S / 2 + ox / od * loR; n3.y = S / 2 + oy / od * loR; }
        }
      }
      drawnOnce = false;
      return true;
    }

    /* 星云本体（离屏，会被裁在盘内）：底色 + 等离子团 + 等离子丝 + 核心 + 尘埃 */
    function cloud() {
      octx.clearRect(0, 0, S, S);
      var cx = S / 2, cy = S / 2;

      var g0 = octx.createRadialGradient(cx, cy, 1, cx, cy, Ri * 1.15);
      g0.addColorStop(0, rgba(P.accent, 0.06 + 0.12 * shown));
      g0.addColorStop(1, rgba(P.bg, 0));
      octx.fillStyle = g0;
      octx.fillRect(0, 0, S, S);

      octx.globalCompositeOperation = "lighter";
      for (var i = 0; i < blobs.length; i++) {
        var b = blobs[i];
        var x = cx + (b.x + Math.sin(t * b.s + b.p) * 0.06) * Ri;
        var y = cy + (b.y + Math.cos(t * b.s * 0.8 + b.p) * 0.10) * Ri;
        var r = Math.max(2, b.r * Ri * (0.72 + 0.55 * shown));
        var c = mix(P.accent, P.ink, b.k * 0.55 + 0.40 * shown);
        var g = octx.createRadialGradient(x, y, 1, x, y, r);
        var dim = hasData ? 0.22 : 1;     // 有 12 个核星云时，背景等离子让位，别抢
        g.addColorStop(0, rgba(c, (0.11 + 0.22 * shown) * b.a * 1.8 * dim));
        g.addColorStop(0.5, rgba(c, (0.05 + 0.10 * shown) * b.a * 1.8 * dim));
        g.addColorStop(1, rgba(c, 0));
        octx.fillStyle = g;
        octx.beginPath(); octx.arc(x, y, r, 0, 6.2832); octx.fill();
      }

      octx.lineCap = "round";
      for (var kk = 0; kk < (hasData ? 0 : 2); kk++) {
        var ph = t * (0.5 + 0.9 * shown) * (kk ? -1 : 1) + kk * 2.1;
        octx.beginPath();
        for (var n = 0; n <= 16; n++) {
          var f = n / 16, ang = ph + f * 3.1;
          var rad = (0.22 + f * 0.62) * Ri * (0.85 + 0.35 * shown);
          var px = cx + Math.cos(ang) * rad, py = cy + Math.sin(ang) * rad;
          if (n) octx.lineTo(px, py); else octx.moveTo(px, py);
        }
        octx.strokeStyle = rgba(mix(P.accent, P.ink, 0.35 + 0.40 * shown), 0.05 + 0.11 * shown);
        octx.lineWidth = 1;
        octx.stroke();
      }

      if (hasData) {
        for (var ci = 0; ci < nodes.length; ci++) {
          var nd = nodes[ci], cl = clamp(sc[ci] / 100, 0, 1);
          var nx = nd.x + Math.sin(t * 0.7 + nd.ph) * 0.5;      // 只漂半像素：漂多了会吃掉彼此之间的间隙
          var ny = nd.y + Math.cos(t * 0.6 + nd.ph) * 0.5;
          var nr = Math.max(2, nd.r * (0.55 + 1.25 * cl));
          var ncol = mix(P.accent, P.ink, 0.10 + 0.75 * cl);
          // 先压一圈暗晕再发光：不加这圈，12 个团块的辉光会连成一片雾，数不出个数
          octx.globalCompositeOperation = "source-over";
          var gh = octx.createRadialGradient(nx, ny, nr * 0.30, nx, ny, nr * 1.32);
          gh.addColorStop(0, rgba(P.bg, 0.78));
          gh.addColorStop(1, rgba(P.bg, 0));
          octx.fillStyle = gh;
          octx.beginPath(); octx.arc(nx, ny, nr * 1.32, 0, 6.2832); octx.fill();
          octx.globalCompositeOperation = "lighter";
          var gn = octx.createRadialGradient(nx, ny, 0.5, nx, ny, nr);
          gn.addColorStop(0, rgba(ncol, 0.10 + 0.55 * cl));
          gn.addColorStop(0.45, rgba(ncol, 0.03 + 0.18 * cl));
          gn.addColorStop(1, rgba(ncol, 0));
          octx.fillStyle = gn;
          octx.beginPath(); octx.arc(nx, ny, nr, 0, 6.2832); octx.fill();
          // 一道极淡的环：不给它，12 颗的辉光边界不明，数不清个数
          octx.strokeStyle = rgba(P.accent, 0.08 + 0.24 * cl);
          octx.lineWidth = 1;
          octx.beginPath(); octx.arc(nx, ny, nr * 1.12, 0, 6.2832); octx.stroke();
          octx.fillStyle = rgba(ncol, 0.22 + 0.62 * cl);          // 核心里那颗亮点
          octx.beginPath(); octx.arc(nx, ny, Math.max(0.6, nd.r * (0.14 + 0.24 * cl)), 0, 6.2832); octx.fill();
        }
      }

      var cr = Math.max(2, Ri * (0.20 + 0.34 * shown) * (hasData ? 0.35 : 1));
      var cc = mix(P.bar, P.ink, 0.25 + 0.65 * shown);
      var gc = octx.createRadialGradient(cx, cy, 0.5, cx, cy, cr);
      gc.addColorStop(0, rgba(cc, 0.18 + 0.55 * shown));
      gc.addColorStop(0.4, rgba(cc, 0.06 + 0.22 * shown));
      gc.addColorStop(1, rgba(cc, 0));
      octx.fillStyle = gc;
      octx.beginPath(); octx.arc(cx, cy, cr, 0, 6.2832); octx.fill();

      octx.globalCompositeOperation = "source-over";
      for (var d = 0; d < (hasData ? 0 : dust.length); d++) {
        var o = dust[d];
        var dx = cx + (o.x + Math.sin(t * o.s + o.p) * 0.05) * Ri;
        var dy = cy + (o.y + Math.cos(t * o.s * 0.7 + o.p) * 0.09) * Ri;
        var dr = Math.max(2, o.r * Ri);
        var gd = octx.createRadialGradient(dx, dy, 1, dx, dy, dr);
        gd.addColorStop(0, rgba(P.bg, 0.55));
        gd.addColorStop(1, rgba(P.bg, 0));
        octx.fillStyle = gd;
        octx.beginPath(); octx.arc(dx, dy, dr, 0, 6.2832); octx.fill();
      }
    }

    /* 一道电弧：从核心附近向外分叉，长度随负载变长、随盘半径缩放 */
    function spawn() {
      var cx = S / 2, cy = S / 2;
      var a0 = Math.random() * 6.2832, r0 = rnd(0.05, 0.30) * Ri;
      var x0 = cx + Math.cos(a0) * r0, y0 = cy + Math.sin(a0) * r0;
      var ang = Math.random() * 6.2832;
      var len = Ri * rnd(0.45, 1.05) * (0.42 + 0.85 * shown);
      var pts = [];
      jag(x0, y0, x0 + Math.cos(ang) * len, y0 + Math.sin(ang) * len,
          Ri * (0.20 + 0.30 * shown), shown > 0.5 ? 4 : 3, pts);
      var b = { pts: pts, life: 2 + Math.random() * 5, age: 0, w: 0.5 + Math.random() * 0.8, forkPts: null };
      if (shown > 0.45 && Math.random() < shown && pts.length > 3) {
        var i = 2 + ((Math.random() * (pts.length - 3)) | 0), f = pts[i];
        var fang = ang + (Math.random() < 0.5 ? -1 : 1) * (0.7 + Math.random());
        var flen = len * (0.22 + 0.35 * Math.random());
        b.forkPts = [];
        jag(f[0], f[1], f[0] + Math.cos(fang) * flen, f[1] + Math.sin(fang) * flen, Ri * 0.18, 2, b.forkPts);
      }
      return b;
    }

    function stroke(pts, col, alpha, lw) {
      if (!pts || pts.length < 2) return;
      ctx.strokeStyle = rgba(col, alpha);
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (var i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.stroke();
    }

    /* 盘内：轨道电子 + 电弧。都在盘内裁切。 */
    function drawCore(dt) {
      var cx = S / 2, cy = S / 2;

      ctx.globalCompositeOperation = "lighter";
      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      var col = mix(P.bar, P.ink, 0.25 + 0.65 * shown);
      var want = shown < 0.05 ? 0 : Math.round((1 + shown * 8) * (hasData ? 0.45 : 1));
      while (bolts.length < want) bolts.push(spawn());
      if (bolts.length > want) bolts.length = want;
      for (var i = 0; i < bolts.length; i++) {
        var b = bolts[i];
        b.age += dt;
        var life = b.life / 18;
        if (b.age > life) { bolts[i] = spawn(); b = bolts[i]; life = b.life / 18; }
        var alpha = (0.22 + 0.70 * shown) * (1 - b.age / life);
        stroke(b.pts, col, alpha * 0.30, b.w * (2.6 + 2.4 * shown));
        stroke(b.pts, mix(col, P.ink, 0.5), alpha, b.w * (0.6 + 0.6 * shown));
        if (b.forkPts) stroke(b.forkPts, col, alpha * 0.55, b.w * 0.9);

        var end = b.pts[b.pts.length - 1];
        ctx.fillStyle = rgba(mix(P.accent, P.ink, 0.6), 0.35 * alpha + 0.08);
        ctx.beginPath(); ctx.arc(end[0], end[1], 0.7 + 1.4 * shown, 0, 6.2832); ctx.fill();
      }

      // 逐核放电：哪个核忙，哪颗小星云就往外甩电弧 —— 这就是「按核放电」的全部实现
      if (hasData) {
        for (var ni = 0; ni < nodes.length; ni++) {
          var nd2 = nodes[ni], cl2 = clamp(sc[ni] / 100, 0, 1);
          if (cl2 < 0.10) { nd2.bolt = null; continue; }
          nd2.age += dt;
          if (nd2.bolt === null || nd2.age > 0.18 + Math.random() * 0.42) {
            var outA = Math.atan2(nd2.y - S / 2, nd2.x - S / 2) + rnd(-1.15, 1.15);
            var blen = nd2.r * (0.9 + 3.4 * cl2);
            var bpts = [];
            jag(nd2.x, nd2.y, nd2.x + Math.cos(outA) * blen, nd2.y + Math.sin(outA) * blen,
                nd2.r * (0.5 + 0.9 * cl2), cl2 > 0.6 ? 3 : 2, bpts);
            nd2.bolt = bpts;
            nd2.age = 0;
          }
          var ca2 = 0.20 + 0.80 * cl2;
          stroke(nd2.bolt, mix(P.accent, P.ink, 0.30), ca2 * 0.40, 1 + 2.2 * cl2);
          stroke(nd2.bolt, mix(P.bar, P.ink, 0.45 + 0.50 * cl2), ca2, 0.6 + 1.0 * cl2);
          if (cl2 > 0.72 && Math.random() < 0.22) {
            ctx.fillStyle = rgba(mix(P.accent, P.ink, 0.7), 0.5 * cl2);
            ctx.beginPath();
            ctx.arc(nd2.x + rnd(-nd2.r, nd2.r), nd2.y + rnd(-nd2.r, nd2.r), 1, 0, 6.2832);
            ctx.fill();
          }
        }
      }

      // 轨道电子：负载越高，转得越快、越亮
      for (var s = 0; s < inner.length; s++) {
        var e = inner[s];
        e.a += e.w * dt * (0.35 + 2.4 * shown);
        e.r += e.vr * dt;
        if (e.r > 0.92) { e.r = 0.92; e.vr = -Math.abs(e.vr); }
        if (e.r < 0.12) { e.r = 0.12; e.vr = Math.abs(e.vr); }
        var x = cx + Math.cos(e.a) * e.r * Ri, y = cy + Math.sin(e.a) * e.r * Ri;
        ctx.fillStyle = rgba(mix(P.accent, P.ink, 0.45), (0.14 + 0.5 * shown) * e.l);
        ctx.beginPath(); ctx.arc(x, y, e.s * (0.55 + 0.75 * shown), 0, 6.2832); ctx.fill();
      }
      ctx.globalCompositeOperation = "source-over";
    }

    /* 环：轨道 + 刻度 + 进度弧 + 沿弧跑动的火花 + 高负载外溢碎火 */
    function drawRing(dt) {
      var cx = S / 2, cy = S / 2, a0 = -Math.PI / 2;

      ctx.lineCap = "butt";
      ctx.lineWidth = RW;
      ctx.strokeStyle = rgba(P.accent, 0.13);
      ctx.beginPath(); ctx.arc(cx, cy, Rt, 0, 6.2832); ctx.stroke();

      ctx.strokeStyle = rgba(P.accent, 0.16 + 0.12 * shown);
      ctx.lineWidth = 1;
      for (var i = 0; i < 20; i++) {
        var a = a0 + i * 6.2832 / 20, r1 = R - 2.5, r2 = S / 2 - 0.6;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
        ctx.lineTo(cx + Math.cos(a) * r2, cy + Math.sin(a) * r2);
        ctx.stroke();
      }

      // 进度弧：负载高时不仅更长，也更亮
      var span = 6.2832 * shown;
      var col = mix(P.bar, P.ink, shown >= 0.85 ? 0.55 : 0.12);
      ctx.lineCap = "round";
      ctx.strokeStyle = rgba(col, 0.26); ctx.lineWidth = RW + 3;
      ctx.beginPath(); ctx.arc(cx, cy, Rt, a0, a0 + span); ctx.stroke();
      ctx.strokeStyle = rgba(col, 0.95); ctx.lineWidth = RW;
      ctx.beginPath(); ctx.arc(cx, cy, Rt, a0, a0 + span); ctx.stroke();
      ctx.strokeStyle = rgba(mix(col, P.ink, 0.6), 0.5); ctx.lineWidth = Math.max(1, RW * 0.35);
      ctx.beginPath(); ctx.arc(cx, cy, Rt, a0, a0 + span); ctx.stroke();

      // 沿弧跑动的火花：负载越高越快、越多，带拖尾
      var wn = shown < 0.08 ? 1 : 1 + Math.round(shown * 3);
      var tail = 0.20 + 0.55 * shown;
      for (var k = 0; k < Math.min(wn, runners.length); k++) {
        var u = runners[k];
        u.a += u.v * dt * (0.35 + 2.6 * shown);
        if (u.a > 1) u.a -= 1;
        for (var n = 0; n < 7; n++) {
          var f = n / 7;
          var s0 = a0 + (u.a - tail * (1 - f)) * 6.2832;
          ctx.strokeStyle = rgba(mix(P.accent, P.ink, 0.7), (1 - f) * (0.10 + 0.55 * shown) * u.l);
          ctx.lineWidth = Math.max(1, RW * (0.55 + 0.45 * (1 - f)));
          ctx.beginPath();
          ctx.arc(cx, cy, Rt, s0, s0 + tail * 6.2832 / 7 + 0.02);
          ctx.stroke();
        }
      }

      // 外溢碎火：只在负载偏高时出现，像盘子边缘溅出的电火花
      var we = shown < 0.6 ? 0 : Math.round((shown - 0.6) * 8);
      while (esc.length < we) esc.push({ a: Math.random() * 6.2832, r: Rt, v: rnd(0.6, 1.6), l: rnd(0.4, 1) });
      if (esc.length > we) esc.length = we;
      for (var e = 0; e < esc.length; e++) {
        var q = esc[e];
        q.r += q.v * dt * 26;
        if (q.r > R + 5) { q.r = Rt; q.a = Math.random() * 6.2832; }
        var fade = 1 - (q.r - Rt) / (R + 5 - Rt);
        ctx.fillStyle = rgba(mix(P.accent, P.ink, 0.65), 0.5 * fade * q.l * shown);
        ctx.beginPath();
        ctx.arc(cx + Math.cos(q.a) * q.r, cy + Math.sin(q.a) * q.r, 0.8 + 0.9 * shown, 0, 6.2832);
        ctx.fill();
      }
    }

    function tick(dt, frozen) {
      if (!S) { if (!resize()) return; }
      load = raw == null ? 0 : clamp(raw / 100, 0, 1);
      if (hasData) {
        for (var k2 = 0; k2 < Math.min(nodes.length, loadCores.length); k2++) {
          var tgt = loadCores[k2] == null ? 0 : clamp(loadCores[k2], 0, 100);
          sc[k2] += (tgt - sc[k2]) * Math.min(1, dt * 2.6);
        }
      }
      if (frozen && drawnOnce) return;              // 数据过期：画面留在最后一帧
      if (frozen) { shown = load; } else { t += dt; shown += (load - shown) * Math.min(1, dt * 2.2); }

      if (lastCloud < 0 || t - lastCloud > 1 / CLOUD_HZ) { lastCloud = t; cloud(); }

      ctx.clearRect(0, 0, S, S);

      ctx.save();
      ctx.beginPath(); ctx.arc(S / 2, S / 2, Ri, 0, 6.2832); ctx.clip();
      ctx.drawImage(off, 0, 0, S, S);
      drawCore(frozen ? 0 : dt);

      if (flash > 0) flash = Math.max(0, flash - dt * 3.2);
      else if (shown > 0.55 && !frozen && Math.random() < shown * shown * 0.05) flash = 1;
      if (flash > 0) {
        var fg = ctx.createRadialGradient(S / 2, S / 2, 1, S / 2, S / 2, Ri);
        fg.addColorStop(0, rgba(mix(P.ink, P.bar, 0.2), 0.34 * flash * shown));
        fg.addColorStop(1, rgba(P.ink, 0));
        ctx.fillStyle = fg;
        ctx.fillRect(0, 0, S, S);
      }
      ctx.restore();

      drawRing(frozen ? 0 : dt);
      drawnOnce = true;
    }

    return {
      el: cvs,
      set: function (p) { raw = p; },
      setCores: function (arr, n) {
        loadCores = Array.isArray(arr) ? arr : [];
        hasData = perCore && loadCores.length > 0;
        if (perCore && n > 0 && n !== nodeCount) { nodeCount = n; if (S) resize(); }
      },
      tick: tick,
      idle: function () { raw = 0; bolts = []; esc = []; loadCores = []; hasData = false; for (var z = 0; z < sc.length; z++) sc[z] = 0; }
    };
  }

  /* ---------------- 骨架（只建一次） ---------------- */

  function mkBar() {
    var b = el("div", "bar"), f = el("i");
    b.appendChild(f);
    return { node: b, fill: f };
  }

  // 对数刻度：64 B/s → 0、64 MB/s → 100。提到模块级，因为迷你曲线的 canvas 也要用它。
  function netH(v) {
    return v <= 64 ? 0 : clamp(Math.log(v / 64) / Math.log(67108864 / 64) * 100, 0, 100);
  }
  // 迷你曲线：112×26 的 canvas，两条折线（下载 / 上传）共用对数刻度。
  // 按数据点重画（2 秒一次），不是逐帧 —— 60 秒历史不需要平滑，也不该占渲染循环。
  function drawKpiSpark(u, hist) {
    var ctx = u.kCtx;
    if (!ctx) return;

    // 宽度按实际布局量：卡片定宽 386，两个数值列是 auto，剩下的才是曲线的。
    // 第一版写死 112px，上传数值一长就把这格挤到 112 以下 —— canvas 溢出后被卡片裁掉，整条曲线看不见。
    var h = 26;
    var w = Math.max(40, Math.round(u.kCv.clientWidth || 112));
    var bw = Math.round(w * u.kDpr), bh = Math.round(h * u.kDpr);
    if (u.kCv.width !== bw || u.kCv.height !== bh) {
      u.kCv.width = bw; u.kCv.height = bh;
      ctx.setTransform(u.kDpr, 0, 0, u.kDpr, 0, 0);   // 改 backing store 会重置变换，必须重设
    }
    var n = (hist && hist.rx && hist.tx) ? hist.rx.length : 0;   // 历史万一还没建好也不抛，曲线画不出来不该影响别的
    ctx.clearRect(0, 0, w, h);

    if (n < 2) return;
    ctx.strokeStyle = rgba(mix(P.ink, P.bg, 0.55), 0.35); ctx.lineWidth = 1;   // 中线 = 64 KB/s：P 里没有 mute 键，用 ink/bg 现算
    ctx.beginPath(); ctx.moveTo(0, h / 2 + .5); ctx.lineTo(w, h / 2 + .5); ctx.stroke();
    // 两条线用「亮度 + 线宽 + 同色序」三重区分，不只靠颜色：下载 = 亮+粗，上传 = 暗+细，
  // 和上方两个方向标签的颜色一一对应。
  [[hist.rx, P.accent, 1.7, 1.0], [hist.tx, P.bar, 1.1, 0.8]].forEach(function (def) {
      ctx.beginPath();
      for (var i = 0; i < n; i++) {
        var x = i * w / (n - 1);
        var y = h - 2 - (netH(def[0][i]) / 100) * (h - 4);
        if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      }
      ctx.strokeStyle = rgba(def[1], def[3]); ctx.lineWidth = def[2]; ctx.stroke();
    });
  }

  function buildSkeleton() {
    var gw = el("div", "gw");
    ui.gauges = [];
    ["CPU", "MEM"].forEach(function (label) {
      var cell = el("div", "gg");
      var g = gauge(cell, ui.gauges.length === 0);   // 第一块盘（CPU）画逐核星云
      var line = el("div", "gl");
      line.appendChild(el("b", null, label));
      var val = el("span", null, "—");
      line.appendChild(val);
      cell.appendChild(line);
      gw.appendChild(cell);
      gauges.push(g);
      ui.gauges.push({ g: g, val: val, line: line });
    });
    body.appendChild(gw);
    ui.gw = gw;

    ui.dt = {};
    // CPU / MEM 两行「只建不挂」：环中心已经有大字号百分比，型号与 GB 细节是重复信息。
    // 节点仍然保留 —— render() 照常往里写字、box.dataset.cores 照常写，所以宿主那项
    // 逐核自检不会跟着失效；只是不进布局，卡片相应矮两行。
    // 想恢复：把下面那句 body.appendChild 放回去即可（一行）。
    // NET 行必须留着且必须挂着：两根柱是相对刻度、柱上没有数字，
    // 网络上下行的数值与网卡名只有这一处出处。
    ["CPU", "MEM", "NET"].forEach(function (label) {
      var r = el("div", "dt");
      r.appendChild(el("b", null, label));
      var v = el("div", "dv");
      var txt = el("span", null, "—");
      v.appendChild(txt);
      r.appendChild(v);
      if (label === "NET") body.appendChild(r);
      ui.dt[label] = { row: r, txt: txt, dv: v };
    });

    ui.dt.NET.txt.remove();
    // 方案 G：KPI 大字 + 迷你曲线。当前值是主读数（20px），方向只做次级标识；
    // 曲线是过去 60 秒（对数）；占用条是线性真实百分比 —— 两套刻度并存，所以各写一行说明。
    var kw = el("div", "krow");
    function kpiValue(small) {
      var d = el("div", small ? "kv sm" : "kv");
      var t = el("i");
      t.appendChild(el("em", null, small ? "↑" : "↓"));
      t.appendChild(document.createTextNode(small ? "上传" : "下载"));
      var v = el("b", null, "—");
      d.appendChild(t); d.appendChild(v);
      return { node: d, v: v };
    }
    ui.kBig = kpiValue(false);
    ui.kSm = kpiValue(true);
    // 内层横向：两个数值列 + 靠右的曲线。用 flex + margin-left:auto 钉住右侧，
    // 不依赖 grid 自动列宽（实测那一格会被算成整卡宽，曲线被推到看不见的位置）。
    var kline = el("div", "kline");
    kw.appendChild(kline);
    kline.appendChild(ui.kBig.node);
    kline.appendChild(ui.kSm.node);
    var sp = el("div", "ksp");
    ui.kCv = document.createElement("canvas");
    ui.kDpr = window.__AO_PIXEL_RATIO__
      ? window.__AO_PIXEL_RATIO__()
      : Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    ui.kCv.width = Math.round(112 * ui.kDpr);
    ui.kCv.height = Math.round(26 * ui.kDpr);
    ui.kCv.style.height = "26px";        // 宽度交给布局：格子多宽就画多宽，不写死
    ui.kCtx = ui.kCv.getContext("2d");
    if (ui.kCtx) ui.kCtx.setTransform(ui.kDpr, 0, 0, ui.kDpr, 0, 0);

    sp.appendChild(ui.kCv);
    kline.appendChild(sp);
    var ln = el("div", "kln");
    ln.appendChild(el("span", null, "链路占用"));
    var ktrk = el("div", "trk"), kfill = el("i");
    ktrk.appendChild(kfill);
    ln.appendChild(ktrk);
    ui.kPct = el("b", null, "—");
    ln.appendChild(ui.kPct);
    ui.kChip = el("u", "nchip", "压链路");             // 状态用文字标记，不能只靠条子变色
    ui.kChip.style.display = "none";
    ln.appendChild(ui.kChip);
    ui.kFill = kfill;
    ui.kLine = ln;
    kw.appendChild(ln);
    ui.kCap = el("div", "kcap", "—");
    kw.appendChild(ui.kCap);
    ui.kHist = { rx: [], tx: [] };
    ui.dt.NET.dv.appendChild(kw);


    var sep = el("div", "sep", "DISKS");
    sep.appendChild(el("i", null, "盘符占用"));
    body.appendChild(sep);
    driveBox = el("div", "drv");
    driveBox.style.display = "grid";
    driveBox.style.gap = "6px";
        body.appendChild(driveBox);
    ui.drives = [];
  }

  function mkDriveRow(label) {
    var r = el("div", "sr");
    var lab = el("b", null, label);
    var mid = el("div", "cw"), bar = mkBar();
    mid.appendChild(bar.node);
    var pv = el("span", "pv", "—");
    var rest = el("span", "rest", "");
    r.appendChild(lab); r.appendChild(mid); r.appendChild(pv); r.appendChild(rest);
    driveBox.appendChild(r);
    return { row: r, lab: lab, mid: mid, bar: bar.node, fill: bar.fill, pv: pv, rest: rest };
  }


  /* DISKS 的 B 方案「单行压紧」：每块盘一行 —— 盘符 + 条形 + 占用率 + 剩余。
     H 方案的堆叠总线（mkSeg / busbar / busleg 的 CSS 与 setLg）都留在文件里，
     目前没有调用点，回退到总线只是改回调用点的事。 */
  function setRow(u, p, restTxt) {
    u.pv.textContent = pctText(p);
    u.fill.style.width = (p == null ? 0.4 : Math.max(0.4, Math.min(100, p))) + "%";
    var hot = p != null && p >= 90;
    if (u.bar.classList.contains("hot") !== hot) u.bar.classList.toggle("hot", hot);
    if (u.rest.textContent !== restTxt) u.rest.textContent = restTxt;
  }

  function setLg(n, s) { if (n && n.textContent !== s) n.textContent = s; }

  /* ---------------- 渲染：只改数值，不动结构 ---------------- */

  function render() {
    if (!box) return;
    var d = window.__AO_SYS__;

    if (!d) {
      gauges.forEach(function (g) { g.idle(); });
      ui.gauges.forEach(function (u) { u.val.textContent = "—"; u.line.classList.remove("hot"); });
      Object.keys(ui.dt).forEach(function (k) { ui.dt[k].txt.textContent = "—"; });
      ui.kBig.v.textContent = "—";
      ui.kSm.v.textContent = "—";
      ui.kHist.rx = [];
      ui.kHist.tx = [];
      if (ui.kCtx) ui.kCtx.clearRect(0, 0, (ui.kCv.width / ui.kDpr) || 112, 26);
      ui.kFill.style.width = "0";
      ui.kPct.textContent = "—";
      ui.kChip.style.display = "none";
      ui.kLine.classList.remove("hot");
      ui.kCap.textContent = "—";
        ui.drives.forEach(function (u) { u.fill.style.width = "0"; u.pv.textContent = "—"; u.rest.textContent = ""; });
        if (foot) foot.textContent = "";
      return;
    }

    var cpu = d.cpu || {}, mem = d.mem || {}, net = d.net || {}, disks = d.disks || [];

    function putGauge(i, p, hotAt) {
      var u = ui.gauges[i];
      u.g.set(p);
      u.val.textContent = pctText(p);
      var hot = p != null && p >= hotAt;
      if (u.line.classList.contains("hot") !== hot) u.line.classList.toggle("hot", hot);
    }
    var cores = Array.isArray(cpu.cores) && cpu.cores.length ? cpu.cores : null;
    ui.gauges[0].g.setCores(cores, cpu.threads || 0);
    putGauge(0, cpu.pct, 85);
    putGauge(1, mem.pct, 90);
    // 自检锚点：环上画的确实就是这两个数（宿主自检会读它并与平台数据比对）
    box.dataset.ring = (cpu.pct == null ? "-" : cpu.pct.toFixed(1)) + "|" + (mem.pct == null ? "-" : mem.pct.toFixed(1));

    var cpuDetail = (cpu.name || "CPU");
    if (cores) {
      var sum = 0, cn = 0, mxI = -1, mxV = -1;
      for (var ci2 = 0; ci2 < cores.length; ci2++) {
        if (cores[ci2] == null) continue;
        sum += cores[ci2]; cn++;
        if (cores[ci2] > mxV) { mxV = cores[ci2]; mxI = ci2; }
      }
      // 如实写「逻辑核」：这是 NtQuerySystemInformation 按逻辑处理器返回的数，超线程也算一个
      cpuDetail += " · " + cores.length + " 逻辑核"
                 + (cn ? " 均 " + (sum / cn).toFixed(1) + "%" : "")
                 + (mxI >= 0 ? " · 最忙 #" + mxI + " " + mxV.toFixed(1) + "%" : "");
      box.dataset.cores = cores.map(function (v) { return v == null ? "-" : String(Math.round(v)); }).join(",");
    } else {
      if (cpu.threads) cpuDetail += " · " + cpu.threads + " 线程";
      if (box.hasAttribute("data-cores")) box.removeAttribute("data-cores");
    }
    ui.dt.CPU.txt.textContent = cpuDetail;

    var memDetail = bytes(mem.used) + " / " + bytes(mem.total);
    if (mem.total && mem.used != null) memDetail += " · 可用 " + bytes(mem.total - mem.used);
    ui.dt.MEM.txt.textContent = memDetail;

    var link = net.link && net.link > 0 ? net.link : null;
    var netPct = link ? Math.min(100, 100 * ((net.rx || 0) + (net.tx || 0)) / link) : null;
    // 上传 / 下载：两根柱状。真实流量从几百 B/s 到几十 MB/s，跨 5 个数量级 —— 线性刻度（无论按链路带宽
    // 还是按近期峰值）都会让柱子永远贴地，等于没有。所以用固定对数量程：64 B/s → 0，64 KB/s → 50%，
    // 64 MB/s → 满格；量程写在文字里，读者知道一格代表什么。
    var rx = net.rx || 0, tx = net.tx || 0;
    ui.kBig.v.textContent = rate(rx);
    ui.kSm.v.textContent = rate(tx);
    ui.kHist.rx.push(rx);
    ui.kHist.tx.push(tx);
    var keep = Math.max(6, Math.round(60 / (d.sec || 2)));
    while (ui.kHist.rx.length > keep) { ui.kHist.rx.shift(); ui.kHist.tx.shift(); }
      // 曲线画不出来也只丢曲线：不能让一个 canvas 异常拖垮后面占用条/说明行的渲染
      try { drawKpiSpark(ui, ui.kHist); } catch (e) { window.__AO_KPI_E2 = e.message; }
    // 占用条走**线性真实百分比**（不是对数）：它回答的是「离链路极限还有多远」，必须等比。
    var tot = rx + tx;
    var occ = link ? Math.min(100, 100 * tot / link) : 0;
    ui.kFill.style.width = occ.toFixed(2) + "%";
    ui.kPct.textContent = netPct == null ? "—" : netPct.toFixed(netPct < 1 ? 2 : 1) + "%";
    var hotNet = link ? tot >= link * 0.20 : false;   // 真在压链路才变白，并同时亮文字标记
    if (ui.kLine.classList.contains("hot") !== hotNet) ui.kLine.classList.toggle("hot", hotNet);
    ui.kChip.style.display = hotNet ? "" : "none";
  
  ui.kCap.textContent = (link ? "链路 " + rate(link) : "链路速率未知")
                      + (net.iface ? " · " + net.iface : "")
                      + " · 曲线 60 秒（对数）· 占用条线性（算得出离极限多远）";

  
  box.dataset.net = Math.round(rx) + "|" + Math.round(tx) + "|" + occ.toFixed(2) + "|" + (link ? Math.round(link) : 0);

    // 盘符：数量会变，重建这几行（没有动画，重建不心疼）
    while (ui.drives.length < disks.length) ui.drives.push(mkDriveRow("?"));
    while (ui.drives.length > disks.length) ui.drives.pop().row.remove();
    disks.forEach(function (dk, i) {
      var u = ui.drives[i];
      var nm = dk.name || "?";
      if (u.lab.textContent !== nm) u.lab.textContent = nm;
      setRow(u, dk.pct, dk.free == null ? "" : "剩 " + bytes(dk.free));
    });

    if (foot) {
      foot.textContent = "";
      foot.appendChild(el("span", null, "采样 " + (d.at ? d.at.slice(11, 19) : "—") + " · " + ago(d.at)));
      var info = [];
      if (d.host) info.push(d.host);
      if (d.os) info.push(d.os);
      if (d.uptime != null) info.push("已开机 " + dur(d.uptime));
      if (info.length) foot.appendChild(el("span", null, info.join(" · ")));
    }

    headRight.textContent = d.sec ? "采样 " + d.sec + "s" : "";
    tick();
    if (REDUCE) gauges.forEach(function (g) { g.tick(0, true); });   // 减少动态效果：只画一张静态帧
  }

  /** 每秒：刷新新鲜度与过期变暗。环形盘的动画由 rAF 循环驱动。 */
  function tick() {
    var d = window.__AO_SYS__;
    if (!d || !foot) return;
    var first = foot.firstElementChild;
    var txt = "采样 " + (d.at ? d.at.slice(11, 19) : "—") + " · " + ago(d.at);
    if (first && first.textContent !== txt) first.textContent = txt;

    var s = d.at ? (Date.now() - Date.parse(d.at)) / 1000 : 0;
    var stale = !(s <= (d.sec || 2) * STALE_N + 2);
    if (box.classList.contains("stale") !== stale) box.classList.toggle("stale", stale);
  }

  /* ---------------- 动画循环：一个循环驱动两块盘 ---------------- */

  var lastFrame = 0, lastPal = 0;

  function loop(now) {
    requestAnimationFrame(loop);
    if (document.hidden || !box || box.offsetParent === null) return;   // 藏起来就彻底停帧
    if (now - lastFrame < 1000 / FPS) return;
    var dt = Math.min(0.12, (now - lastFrame) / 1000);
    lastFrame = now;

    if (!P || now - lastPal > 2000) { lastPal = now; readPalette(); }

    var d = window.__AO_SYS__ || {};
    var fresh = d.at ? (Date.now() - Date.parse(d.at)) / 1000 <= (d.sec || 2) * STALE_N + 2 : false;

    for (var i = 0; i < gauges.length; i++) gauges[i].tick(dt, !fresh);
  }

  /* ---------------- 位置 ---------------- */

  function place() {
    if (!box) return;
    var st = document.getElementById("stage") || document.querySelector(".stage");
    var rail = document.querySelector(".stage .top") || document.querySelector(".top");
    if (!st || !rail) return;
    var sr = st.getBoundingClientRect(), r = rail.getBoundingClientRect();
    if (!r.height) return;

    box.style.left = Math.round(r.left - sr.left) + "px";
    box.style.top = Math.round(r.bottom - sr.top + GAP) + "px";
    // 顶部指标轨改成六格一行后宽到 662，面板宽度跟着一起被拉宽，两块圆盘和 DISKS
    // 全变形。宽度钉死 380：左缘仍与指标轨对齐，但不联动宽度。
    box.style.width = MIN_W + "px";
  }

  /* ---------------- 挂载 ---------------- */

  function mount() {
    if (box) return;
    var st = document.getElementById("stage") || document.querySelector(".stage");
    if (!st) return;

    REDUCE = FORCE_MOTION ? false
      : !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

    var s = document.createElement("style");
    s.textContent = CSS;
    document.head.appendChild(s);

    readPalette();

    box = el("div", "ao-sys");
    box.id = "aoSys";

    var head = el("div", "sh");
    var title = el("b", null, "SYS MONITOR");
    title.appendChild(el("i", null, "本机监控"));
    head.appendChild(title);
    headRight = el("span");
    head.appendChild(headRight);

    body = el("div");
    foot = el("div", "df");

    buildSkeleton();

    box.appendChild(head);
    box.appendChild(body);
    box.appendChild(foot);
    st.appendChild(box);

    render();
    place();
    window.addEventListener("resize", function () { place(); });
    window.addEventListener("ao-sys", render);
    window.addEventListener("load", function () { place(); });

    setInterval(tick, 1000);

    if (!REDUCE) requestAnimationFrame(loop);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount);
  else mount();
})();
