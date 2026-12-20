/* ============================================================================
 * GIT 提交面板 —— 时间模块左侧整列（时钟顶 → 用量底）
 *
 * 数据契约（宿主写入 window.__AO_GIT__ 后派发 ao-git 事件）：
 *   { at, enabled, show, intervalSec,
 *     repos:    [{ name, path, branch, count, error }],
 *     timeline: [{ repo, shortSha, author, at, subject, add, del, files, merge }],
 *     stats:    { repos, total, today, week, lastAt } }
 *   timeline 已按时间倒序（最新在前）。
 *
 * 显示开关（托盘 → Git 仓库 → 显示 GIT 提交模块）：
 *   宿主在文档创建阶段先写好 window.__AO_GIT_SHOW__（true / false）。
 *   false 时本脚本根本不挂卡片；运行期切换走 window.__AO_GIT_SET_SHOW__(bool)，
 *   摘 / 挂都不重新加载大屏。注意这是纯显示开关：__AO_GIT__ 照旧推送，
 *   所以切回来时卡片立刻有数据。
 *
 * 版式（300×568，五段，每段回答一个问题）：
 *   ① 读数     最新一笔是什么            3.5 秒轮播
 *   ② 每日柱   这段时间忙不忙            柱高=当天提交数
 *   ③ 热力阵   你什么时候在写代码        7 天 × 12 时段（2h 一档），循环扫描
 *   ④ 条带     具体是哪几笔              竖条高度=改动行数，连续左移
 *   ⑤ 仓库条   哪个仓库最活跃            横向占比条，宽度带过渡
 *
 * 为什么加热力图：可用的只有时间戳 / 行数 / 作者 / 仓库四个维度，
 * 「星期 × 时段」是唯一还没被利用、又不需要额外数据源的二维维度，
 * 而且正好把中段那块留白填成信息（chart 域的 Heatmap 建议：2D 网格的强度/密度）。
 * ==========================================================================*/
(function () {
  'use strict';
  if (window.__AO_GIT_PANEL__) return;
  window.__AO_GIT_PANEL__ = true;

  var WIDTH = 300;
  var GAP = 10;
  // 仓库占比每一行的高度与行间距。位置计算（place）要按它推算卡片的自然高度，
  // 所以从 paintRepos 的局部变量提成模块常量 —— 两处必须用同一个数，不然「撑开」和「能放几行」会对不上。
  var ROW_H = 15, ROW_GAP = 3;
  var BAR_W = 3;
  var BAR_GAP = 2;
  var SPEED = 14;
  var ROTATE_MS = 3500;
  var DAYS = 30;
  var SLOTS = 12;                    // 2 小时一档
  var VISIBLE_DAYS = 12;             // 一屏显示多少天（横轴放大：天越少每天越宽）
  var SCROLL_DAYS_PER_SEC = 0.6;     // 每秒滚多少天 → 21 天约为 35 秒一轮
  // 线型而不是颜色：金色系里五个颜色太接近，dash 模式才是可辨的
  var DASHES = [[], [5, 3], [1.5, 2.5], [8, 3, 2, 3], [2, 2]];
  var FORCE_MOTION = true;
  // 离线渲染台（_preview/git-harness.html）用它让页面完全静止，便于截图；大屏不设。
  var STATIC = !!window.__AO_GIT_STATIC__;

  var CSS = [
    ".ao-git{position:absolute;z-index:2;box-sizing:border-box;display:flex;flex-direction:column;",
    "gap:12px;padding:9px 9px 10px;pointer-events:none;",
    "background:color-mix(in srgb,var(--panel) 86%,transparent);",
    "border:1px solid var(--hair);border-left:2px solid var(--accent);",
    "text-shadow:0 0 2px var(--bg),0 0 6px var(--bg),0 0 12px var(--bg);",
    "transition:opacity .5s ease;overflow:hidden}",
    ".ao-git.stale{opacity:.5}",

    ".ao-git .gh{display:flex;justify-content:space-between;align-items:baseline;gap:8px;",
    "border-bottom:1px solid var(--hair);padding-bottom:4px;flex:none}",
    ".ao-git .gh b{font-size:8.5px;font-weight:800;letter-spacing:.13em;white-space:nowrap}",
    ".ao-git .gh b i{font-style:normal;font-family:var(--cjk);font-weight:500;color:var(--mute);",
    "letter-spacing:.06em;margin-left:5px}",
    ".ao-git .gh em{font-style:normal;font-size:8px;color:var(--mute);white-space:nowrap;",
    "font-variant-numeric:tabular-nums;flex:none}",

    ".ao-git .now{flex:none;min-width:0;display:grid;gap:1px;transition:opacity .4s ease}",
    ".ao-git .now.fade{opacity:0}",
    ".ao-git .now .m{font-size:8px;color:var(--ink2);white-space:nowrap;overflow:hidden;",
    "text-overflow:ellipsis;font-variant-numeric:tabular-nums;letter-spacing:.04em}",
    ".ao-git .now .m u{text-decoration:none;color:var(--accent)}",
    ".ao-git .now .s{font-size:9.5px;color:var(--ink);font-family:var(--cjk);line-height:1.4;",
    "letter-spacing:.02em;display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical;",
    "overflow:hidden;white-space:nowrap;text-overflow:ellipsis}",

    // 标签不再占独立一行：绝对定位到各自图表的左上角，压在图表上沿。
    // 4 段各占一行标签会吃掉 56px，正是「全都堆在一起」的主要来源。
    ".ao-git .fig{position:relative;flex:none;box-sizing:border-box;padding:2px 3px 3px;",
    "background:color-mix(in srgb,var(--band) 62%,transparent);",
    "box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--hair) 50%,transparent)}",
    ".ao-git .lab2{box-shadow:inset 0 1px 0 color-mix(in srgb,var(--hair) 55%,transparent);padding-top:4px}",
    ".ao-git .lab2{flex:none;font-size:7px;letter-spacing:.1em;color:var(--mute);font-weight:700}",
    ".ao-git .fig .cap{position:absolute;left:0;top:0;z-index:2;display:flex;gap:5px;align-items:baseline;",
    "font-size:7px;letter-spacing:.1em;color:var(--mute);font-weight:700;pointer-events:none}",
    ".ao-git .fig .cap em{font-style:normal;font-variant-numeric:tabular-nums;letter-spacing:.02em;",
    "color:color-mix(in srgb,var(--mute) 72%,transparent)}",

    // position:static 必须显式写 —— app/index.html 里有全局
    // canvas{position:absolute;inset:0;height:100%}，不覆盖就会脱离文档流、
    // 容器高度塌成 0，面积图与热力图直接叠在一起（sys-panel 也踩过同一个坑）。
    ".ao-git canvas{position:static;display:block;width:100%;flex:none}",
    // 两张图并排：各自缩小一半宽，高度统一，省下一整段纵向空间给仓库占比
    ".ao-git .pair{display:grid;grid-template-columns:1fr 1fr;gap:5px;flex:none;align-items:start}",
    ".ao-git .pair .cap{gap:3px;white-space:nowrap}",
    ".ao-git .pair .cap em{font-size:7.5px;letter-spacing:0}",
    ".ao-git canvas.dbar{height:112px}",
    ".ao-git canvas.hbar{height:112px}",
    
    // ⑤ 仓库占比：每行 名字 + 条 + 数；条宽用 transition 生长
    // 吸收剩余高度：热力图高度可调，砍下来的空间由仓库列表均摊，
    // 否则固定 568px 的容器底部会空出一大块。
    ".ao-git .repos{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;gap:3px;overflow:hidden}",
    ".ao-git .rp{flex:0 0 auto;height:15px;align-content:center;",
    "display:grid;grid-template-columns:minmax(0,1fr) 26px;grid-template-rows:auto 3px;",
    "column-gap:6px;row-gap:1px;align-items:center;font-size:8px;min-width:0;overflow:hidden}",
    ".ao-git .rp span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;",
    "color:var(--ink2);font-family:var(--cjk);letter-spacing:.02em}",
    ".ao-git .rp b{text-align:right;color:var(--mute);font-weight:500;",
    "font-variant-numeric:tabular-nums}",
    ".ao-git .rp i{grid-column:1/3;display:block;height:3px;border-radius:1px;",
    "background:color-mix(in srgb,var(--hair) 80%,transparent);overflow:hidden}",
    ".ao-git .rp i u{display:block;height:100%;width:0;text-decoration:none;",
    "transition:width .9s cubic-bezier(.2,.8,.25,1)}",
    ".ao-git .empty{font-size:9px;color:var(--mute);font-family:var(--cjk);line-height:1.5}",
    "@media (max-width:1500px){.ao-git{display:none}}"
  ].join("");

  var box = null, headEl = null, nowEl = null, metaEl = null, subEl = null;
  var dbar = null, dctx = null, hbar = null, hctx = null;
  var reposEl = null;

  var data = null;
  var rotIdx = 0, rotTimer = 0, rafId = 0, lastT = 0, offset = 0;
  var heatPhase = 0;                 // 热力阵的扫描相位（0..1）
  var lastHeat = 0, lastDaily = 0;
  var bound = false;                 // 窗口级监听只绑一次：卡片可以摘了再挂

  /* ---------------- 显示开关 ---------------- */

  /**
   * 宿主注入的开关：window.__AO_GIT_SHOW__。
   * 没注入（老宿主 / 离线渲染台）一律按「显示」处理，别把面板弄没。
   */
  function wantShow() { return window.__AO_GIT_SHOW__ !== false; }

  /** 摘掉卡片：停掉动画与轮播，节点从舞台上移除，再把引用清空，省得挂第二张时撞车。 */
  function teardown() {
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    if (rotTimer) { clearInterval(rotTimer); rotTimer = 0; }
    if (box && box.parentElement) box.parentElement.removeChild(box);
    box = null; headEl = null; nowEl = null; metaEl = null; subEl = null;
    reposEl = null; dbar = null; dctx = null; hbar = null; hctx = null;
    lastT = 0; rotIdx = 0; offset = 0;
  }

  /**
   * 宿主调用：true = 挂上（有数据就立刻画），false = 摘掉。幂等。
   * 挂的时候舞台可能还没排出来（刚 reload），所以失败就短延时重试几次。
   */
  var showTries = 0;
  function setShown(on) {
    // 开关自己也要落到同一面旗上：5 秒轮询靠它判断「该不该把卡片挂回来」，
    // 只摘不记的话，下一次轮询又会把卡片挂回去。
    window.__AO_GIT_SHOW__ = !!on;
    if (on) {
      if (mount()) { showTries = 0; render(); }
      else if (showTries++ < 25) setTimeout(function () { if (wantShow()) setShown(true); }, 300);
    } else {
      showTries = 0;
      teardown();
    }
    return on ? 'on' : 'off';
  }
  window.__AO_GIT_SET_SHOW__ = setShown;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }

  function ago(iso) {
    var t = Date.parse(iso);
    if (!isFinite(t)) return '';
    var s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return Math.floor(s) + ' 秒前';
    if (s < 3600) return Math.floor(s / 60) + ' 分前';
    if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
    if (s < 86400 * 30) return Math.floor(s / 86400) + ' 天前';
    return Math.floor(s / (86400 * 30)) + ' 个月前';
  }

  function pal(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '';
  }

  /** 变量色 + 透明度 → canvas 可用的 rgba()；只认 hex 与 rgb()/rgba()，其它返回 ''。 */
  function palAlpha(name, alpha) {
    var v = pal(name);
    if (!v) return '';
    var m = /^#([0-9a-f]{6})$/i.exec(v);
    if (m) {
      var n = parseInt(m[1], 16);
      return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + alpha + ')';
    }
    m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(v);
    if (m) return 'rgba(' + m[1] + ',' + m[2] + ',' + m[3] + ',' + alpha + ')';
    return '';
  }

  var repoColors = {};
  function repoColor(name) {
    if (repoColors[name]) return repoColors[name];
    // 明暗阶梯要拉开：--c-hi(近白) → --accent → --c-hot(热态) → --ink2 → --mute
    var palette = ['--c-hi', '--accent', '--c-hot', '--ink2', '--mute'];
    var c = pal(palette[Object.keys(repoColors).length % palette.length]) || pal('--accent');
    repoColors[name] = c;
    return c;
  }

  /* ---------------- canvas 工具 ---------------- */

  /** 按提交数从多到少排列仓库；折线图、占比列表、配色都依赖它 */
  function repoOrder() {
    var m = {};
    ((data && data.timeline) || []).forEach(function (c) { m[c.repo] = (m[c.repo] || 0) + 1; });
    return Object.keys(m).sort(function (a, b) { return m[b] - m[a]; });
  }

  /** 先按固定顺序把颜色占好，避免「谁先被画谁拿第一个色」导致图例和折线对不上 */
  function ensureColors() {
    repoColors = {};
    repoOrder().forEach(function (name) { repoColor(name); });
  }

  function fit(cv) {
    if (!cv) return null;
    var r = cv.getBoundingClientRect();
    // 容器刚建好那一拍可能量不到，用内联 height 兜底，别让 bitmap 停在 0×0
    var h = r.height || parseFloat(cv.style.height) || 0;
    if (!r.width || !h) return null;
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    cv.width = Math.round(r.width * dpr);
    cv.height = Math.round(h * dpr);
    var c = cv.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    return c;
  }

  function resizeAll() {
    dctx = fit(dbar);
    hctx = fit(hbar);
    drawDaily();
    drawHeat();
    // 仓库行数按可用高度分配，但 place() 每 5 秒都调这里；
    // 高度没变就别重建，否则进度条每轮都从 0 重新生长一遍。
    if (data && reposEl) {
      var hNow = reposEl.clientHeight;
      if (hNow !== resizeAll._reposH) {
        resizeAll._reposH = hNow;
        paintRepos();
      }
    }
  }

  /* ---------------- ② 近 30 天 ---------------- */

  function dailyBuckets() {
    var byDay = {}, max = 1, list = (data && data.timeline) || [];
    list.forEach(function (c) {
      var t = Date.parse(c.at);
      if (!isFinite(t)) return;
      var d = new Date(t);
      var k = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
      byDay[k] = (byDay[k] || 0) + 1;
      if (byDay[k] > max) max = byDay[k];
    });
    return { byDay: byDay, max: max };
  }

  var series = null;          // { days: [], per: {repo:[n...]}, max, span }
  var scrollOff = 0;          // 当前滚动位置（天，浮点）

  /** 数据变化时重建：按天分桶 + 定窗口长度。滚动是每帧的事，分桶只做一次。 */
  function buildSeries() {
    series = null;
    if (!data || !data.timeline || !data.timeline.length) return;

    var today = new Date(); today.setHours(0, 0, 0, 0);
    var latestTs = 0;
    (data.timeline || []).forEach(function (c) {
      var t = Date.parse(c.at);
      if (isFinite(t) && t > latestTs) latestTs = t;
    });
    var rightMs = today.getTime();
    if (latestTs && latestTs < today.getTime() - 7 * 86400000) {
      var lt = new Date(latestTs); lt.setHours(0, 0, 0, 0);
      rightMs = lt.getTime();
    }

    // 窗口长度：30 天起步，覆盖不到 70% 提交就加长，上限 90 天
    var span = 30, totalN = data.timeline.length;
    while (span < 90) {
      var cnt = 0;
      data.timeline.forEach(function (c) {
        var t = Date.parse(c.at);
        if (isFinite(t) && t >= rightMs - (span - 1) * 86400000) cnt++;
      });
      if (cnt >= totalN * 0.7) break;
      span += 15;
    }
    window.__AO_GIT_SPAN__ = span;

    var days = [], i;
    for (i = 0; i < span; i++) {
      var d = new Date(rightMs - (span - 1 - i) * 86400000);
      days.push(d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate());
    }

    var names = repoOrder();
    var per = {}, max = 1;
    names.forEach(function (nm) { per[nm] = new Array(span).fill(0); });
    data.timeline.forEach(function (c) {
      var t = Date.parse(c.at);
      if (!isFinite(t) || !per[c.repo]) return;
      var dt = new Date(t);
      var k = dt.getFullYear() + '-' + (dt.getMonth() + 1) + '-' + dt.getDate();
      var idx = days.indexOf(k);
      if (idx < 0) return;
      per[c.repo][idx]++;
      if (per[c.repo][idx] > max) max = per[c.repo][idx];
    });

    series = { days: days, per: per, max: max, span: span, names: names };

    // 开屏停在提交最密集的那一屏，而不是最左边 —— 最左边往往是空档，
    // 第一眼看到一条贴着基线的细线，很容易误判「没画出来」。
    var vis0 = Math.min(VISIBLE_DAYS, span);
    var bestStart = 0, bestSum = -1;
    for (var st = 0; st + vis0 <= span; st++) {
      var sum = 0;
      for (var q = 0; q < vis0; q++) {
        names.forEach(function (nm) { sum += per[nm][st + q]; });
      }
      if (sum > bestSum) { bestSum = sum; bestStart = st; }
    }
    scrollOff = bestStart;
  }

  function drawDaily(dt) {
    if (!dctx || !dbar) return;
    var W = dbar.clientWidth, H = dbar.clientHeight;
    dctx.clearRect(0, 0, W, H);
    if (!series) return;

    var TOP = 13, baseY = H - 2;
    var span = series.span;
    var vis = Math.min(VISIBLE_DAYS, span);

    // 循环滚动：滚到末尾回到起点。数据短于一屏时不滚。
    var maxOff = Math.max(0, span - vis);
    if (FORCE_MOTION && maxOff > 0) {
      scrollOff += (dt || 0) * SCROLL_DAYS_PER_SEC;
      if (scrollOff > maxOff) scrollOff = 0;
    } else {
      scrollOff = 0;
    }

    // 横轴放大：一屏 vis 天，每天占 W/(vis-1)
    var dayW = vis > 1 ? W / (vis - 1) : W;
    var px = function (dayIdx) { return (dayIdx - scrollOff) * dayW; };
    var py = function (v) { return baseY - (v / series.max) * (H - 5 - TOP); };

    // 基线
    dctx.fillStyle = palAlpha('--accent', 0.14);
    dctx.fillRect(0, baseY, W, 1);

    var first = Math.max(0, Math.floor(scrollOff) - 1);
    var last = Math.min(span - 1, Math.ceil(scrollOff + vis) + 1);

    series.names.forEach(function (nm, si) {
      var vals = series.per[nm];
      var color = repoColor(nm);
      dctx.setLineDash(DASHES[si % DASHES.length]);      // 线型区分，不靠颜色

      // 面积只用极淡一层，避免五条线的填充互相糊住
      dctx.beginPath();
      dctx.moveTo(px(first), baseY);
      for (var j = first; j <= last; j++) dctx.lineTo(px(j), py(vals[j]));
      dctx.lineTo(px(last), baseY);
      dctx.closePath();
      dctx.fillStyle = color;
      dctx.globalAlpha = 0.06;
      dctx.fill();
      dctx.globalAlpha = 1;

      dctx.beginPath();
      for (var k = first; k <= last; k++) {
        if (k === first) dctx.moveTo(px(k), py(vals[k]));
        else dctx.lineTo(px(k), py(vals[k]));
      }
      dctx.strokeStyle = color;
      dctx.lineWidth = 1.9 + si * 0.15;
      dctx.globalAlpha = 0.95;
      dctx.stroke();
      dctx.globalAlpha = 1;
      dctx.setLineDash([]);

      // 有提交的那天点一颗（实心点不受 dash 影响）
      for (var m = first; m <= last; m++) {
        if (!vals[m]) continue;
        dctx.fillStyle = color;
        dctx.fillRect(px(m) - 1.2, py(vals[m]) - 1.2, 2.4, 2.4);
      }
    });
  }

  /* ---------------- ③ 星期 × 时段 热力阵 ---------------- */

  /** grid[星期][时段]，星期 0=周一 … 6=周日；时段 0..11 对应 0-2 点 … 22-24 点。 */
  function heatBuckets() {
    var grid = [], i, j;
    for (i = 0; i < 7; i++) { grid.push(new Array(SLOTS).fill(0)); }
    var max = 1;
    ((data && data.timeline) || []).forEach(function (c) {
      var t = Date.parse(c.at);
      if (!isFinite(t)) return;
      var d = new Date(t);
      var wd = (d.getDay() + 6) % 7;            // JS 周日=0 → 我们的周一=0
      var sl = Math.min(SLOTS - 1, Math.floor(d.getHours() / 2));
      grid[wd][sl]++;
      if (grid[wd][sl] > max) max = grid[wd][sl];
    });
    return { grid: grid, max: max };
  }

  function drawHeat() {
    if (!hctx || !hbar) return;
    var W = hbar.clientWidth, H = hbar.clientHeight;
    hctx.clearRect(0, 0, W, H);
    if (!data || !data.timeline || !data.timeline.length) return;

    var b = heatBuckets();
    var padL = 14, padB = 10, padT = 14;   // 顶部给浮标标签让位
    var cw = (W - padL) / SLOTS;
    var ch = (H - padT - padB) / 7;
    var accent = pal('--accent');

    // 时段刻度（0/6/12/18/24 点）
    hctx.fillStyle = palAlpha('--accent', 0.42);
    hctx.font = '7px ui-monospace, monospace';
    hctx.textBaseline = 'top';
    [0, 6, 12, 18, 23].forEach(function (slot) {
      var x = padL + slot * cw + 0.5;
      hctx.fillRect(x, H - padB + 2, 1, 3);
      var label = String(slot * 2);
      hctx.fillText(label, x - (label.length > 1 ? 5 : 2), H - padB + 6);
    });

    for (var wd = 0; wd < 7; wd++) {
      for (var sl = 0; sl < SLOTS; sl++) {
        var n = b.grid[wd][sl];
        var x = padL + sl * cw + 0.5;
        var y = padT + wd * ch + 0.5;
        var w = Math.max(1, cw - 2.2), h = Math.max(1, ch - 2.2);

        if (!n) {
          hctx.fillStyle = palAlpha('--accent', 0.1);
          hctx.fillRect(x, y, w, h);
          continue;
        }
        // 密度 → 透明度；再加一层和扫描相位同步的呼吸，让整块「活」着
        var inten = n / b.max;
        var scan = Math.abs(((sl / SLOTS) + 1 - heatPhase) % 1);
        var glow = scan < 0.08 ? 0.35 : 0;
        hctx.globalAlpha = Math.min(1, 0.40 + 0.55 * inten + glow);
        hctx.fillStyle = accent;
        hctx.fillRect(x, y, w, h);
        hctx.globalAlpha = 1;
      }
    }

    // 行标签（一/三/五/日）只标奇数行，避免 7 行字挤在一起
    hctx.fillStyle = palAlpha('--accent', 0.6);
    hctx.font = '7px ui-monospace, monospace';
    hctx.textAlign = 'right';
    hctx.textBaseline = 'middle';
    ['一', '二', '三', '四', '五', '六', '日'].forEach(function (cn, i) {
      if (i % 2) return;
      hctx.fillText(cn, padL - 3, padT + i * ch + ch / 2);
    });
    hctx.textAlign = 'left';

    // 当前所处的那一格加个描边，让「现在」在阵列里有位置
    var now = new Date();
    var wdNow = (now.getDay() + 6) % 7;
    var slNow = Math.min(SLOTS - 1, Math.floor(now.getHours() / 2));
    hctx.strokeStyle = pal('--c-hot') || pal('--accent');
    hctx.lineWidth = 1;
    hctx.strokeRect(padL + slNow * cw + 0.5, padT + wdNow * ch + 0.5, Math.max(1, cw - 1.5), Math.max(1, ch - 1.5));
  }

  /* ---------------- ④ 逐条条带 ---------------- */

  function barHeight(c, h) {
    var n = (c.add || 0) + (c.del || 0);
    var v = Math.log(1 + n) / Math.log(1 + 1200);
    var px = 3 + (h - 3) * Math.min(1, Math.max(0, v));
    if (c.merge) px = Math.max(3, px * 0.55);
    return px;
  }

  function draw(now) {
    rafId = requestAnimationFrame(draw);
    if (document.hidden || !box || box.offsetParent === null) return;

    var dt = lastT ? Math.min(0.1, (now - lastT) / 1000) : 0;
    lastT = now;

    // 热力阵扫描：8 秒扫一轮。限到 ~15fps —— 84 个格子的重绘没必要跟满 60fps，
    // 拉满会把合成器占住（实测会让外部截图请求排队超时）。
    if (FORCE_MOTION) {
      heatPhase = (heatPhase + dt / 8) % 1;
      if (hctx && now - lastHeat > 66) { lastHeat = now; drawHeat(); }
    }

    // 折线要连续滚动，所以每帧重画（限 30fps）。每帧只画一屏 21 天 × 5 条，很轻。
    if (now - lastDaily > 33) { lastDaily = now; drawDaily(dt); }

  }

  /* ---------------- ① 读数 ---------------- */

  function paintNow() {
    if (!metaEl || !subEl) return;
    var list = (data && data.timeline) || [];
    if (!list.length) return;
    if (rotIdx >= list.length) rotIdx = 0;
    var c = list[rotIdx];

    metaEl.textContent = '';
    metaEl.appendChild(el('u', null, c.repo || '?'));
    metaEl.appendChild(document.createTextNode(
      ' · ' + (c.author || '?') + ' · ' + ago(c.at) + ' · ' + (c.shortSha || '') +
      (c.merge ? ' · merge' : '')
    ));
    subEl.textContent = c.subject || '(无提交信息)';
  }

  function rotate() {
    var list = (data && data.timeline) || [];
    if (!list.length) return;
    nowEl.classList.add('fade');
    setTimeout(function () {
      rotIdx = (rotIdx + 1) % list.length;
      paintNow();
      nowEl.classList.remove('fade');
    }, 200);
  }

  /* ---------------- ⑤ 仓库占比 ---------------- */

  /** 时间线里有几个仓库 —— 也就是占比区要画几行，place() 靠它决定卡片撑多高 */
  function repoCount() {
    var list = (data && data.timeline) || [];
    var seen = {}, n = 0;
    for (var i = 0; i < list.length; i++) {
      var k = list[i] && list[i].repo;
      if (k && !seen[k]) { seen[k] = 1; n++; }
    }
    return n;
  }

  function paintRepos() {
    if (!reposEl) return;
    reposEl.textContent = '';
    var list = (data && data.timeline) || [];
    if (!list.length) return;

    var counts = {}, total = 0;
    list.forEach(function (c) { counts[c.repo] = (counts[c.repo] || 0) + 1; total++; });
    var names = Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; });

    // 能放几行由容器实测高度决定（行高 ROW_H + 间隙 ROW_GAP）；
    // 正常情况下 place() 已经把卡片撑到装得下全部仓库，这里只在「确实到顶了」（舞台底/便笺）时才折叠，
    // 绝不靠 overflow 硬裁。
    var avail = reposEl.clientHeight || 0;
    var cap = avail > 0 ? Math.max(2, Math.floor((avail + ROW_GAP) / (ROW_H + ROW_GAP))) : 5;
    var SHOW = Math.min(names.length, cap);
    if (SHOW < names.length) SHOW = Math.max(1, cap - 1);   // 给「其余」行留一格

    build(SHOW);

    // 兜底：字体度量有出入时继续折叠，直到真的放得下（布局未完成时跳过）
    var guard = 0;
    while (avail > 0 && reposEl.scrollHeight > reposEl.clientHeight + 1 && SHOW > 1 && guard++ < 8) {
      SHOW--;
      build(SHOW);
    }

    function build(show) {
      reposEl.textContent = '';
      reposEl.dataset.hidden = '0';
      var shown = names.slice(0, show);
      var rest = names.slice(show);

      shown.forEach(function (name, idx) {
        var row = el('div', 'rp');
        row.appendChild(el('span', null, name));
        row.appendChild(el('b', null, String(counts[name])));
        var track = el('i');
        var fill = el('u');
        fill.style.background = repoColor(name);
        // 首帧宽度从 0 开始，下一帧再赋值 → 触发 CSS transition 生长
        fill.style.width = '0%';
        track.appendChild(fill);
        row.appendChild(track);
        reposEl.appendChild(row);

        var pct = Math.max(2, Math.round(counts[name] / total * 100));
        (function (f) {
          requestAnimationFrame(function () {
            setTimeout(function () { f.style.width = pct + '%'; }, 60 + idx * 70);
          });
        })(fill);
      });

      if (rest.length) {
        var restN = rest.reduce(function (a, k) { return a + counts[k]; }, 0);
        reposEl.dataset.hidden = String(rest.length);
        var row = el('div', 'rp');
        var label = el('span', null, '其余 ' + rest.length + ' 个仓库');
        label.style.color = 'color-mix(in srgb,var(--mute) 82%,transparent)';
        row.appendChild(label);
        row.appendChild(el('b', null, String(restN)));
        var track = el('i');
        var fill = el('u');
        // 折叠行用一条渐变，表示「多个仓库拼起来的一段」
        fill.style.background = 'linear-gradient(90deg,' + rest.map(function (k) { return repoColor(k); }).join(',') + ')';
        fill.style.width = '0%';
        track.appendChild(fill);
        row.appendChild(track);
        reposEl.appendChild(row);
        var pct = Math.max(2, Math.round(restN / total * 100));
        requestAnimationFrame(function () {
          setTimeout(function () { fill.style.width = pct + '%'; }, 60 + shown.length * 70);
        });
      }
    }
  }

  /* ---------------- 渲染 ---------------- */

  function render() {
    if (!box) return;
    var d = window.__AO_GIT__;
    data = d || null;
    repoColors = {};

    if (headEl) {
      headEl.textContent = '';
      if (!d) headEl.appendChild(el('em', null, '等待数据'));
      else if (!d.enabled) headEl.appendChild(el('em', null, '已关闭'));
      else {
        var s = d.stats || {};
        headEl.appendChild(el('em', null,
          (s.repos || 0) + ' 仓 · 今日 ' + (s.today || 0) + ' · 共 ' + (s.total || 0)));
      }
    }

    var empty = !d || !d.enabled || !d.timeline || !d.timeline.length;
    if (empty) {
      nowEl.classList.add('fade');
      if (metaEl) metaEl.textContent = '';
      if (subEl) subEl.textContent = (d && d.enabled === false)
        ? 'Git 采集已关闭（托盘 → Git 仓库）'
        : '还没有仓库：托盘 → Git 仓库 → 添加仓库…';
      if (rotTimer) { clearInterval(rotTimer); rotTimer = 0; }
      if (dctx) dctx.clearRect(0, 0, dbar.clientWidth, dbar.clientHeight);
      if (hctx) hctx.clearRect(0, 0, hbar.clientWidth, hbar.clientHeight);
      if (reposEl) reposEl.textContent = '';
      place();               // 仓库全没了，卡片也该收回原来的高度
      return;
    }

    rotIdx = Math.min(rotIdx, d.timeline.length - 1);
    nowEl.classList.remove('fade');
    paintNow();
    if (!rotTimer) rotTimer = setInterval(rotate, ROTATE_MS);

    ensureColors();          // 先按提交数定序分色，折线与占比列表共用
    buildSeries();           // 分桶 + 定窗口长度（滚动本身在 rAF 里）
    drawHeat();
    paintRepos();

    var age = d.at ? (Date.now() - Date.parse(d.at)) / 1000 : 999;
    box.classList.toggle('stale', age > (d.intervalSec || 60) * 3);
    offset = 0;
    place();                 // 数据一到就按仓库数重排高度，不用等那 5 秒的轮询
  }

  /* ---------------- 位置 ---------------- */

  var placeTries = 0;
  function place() {
    if (!box || !box.parentElement) return;
    var stage = box.parentElement;
    var clock = document.getElementById('aoClock');
    var usage = document.getElementById('aoUsage');
    var cal = document.getElementById('aoCalendar');
    if (!clock || !usage) { if (placeTries++ < 25) setTimeout(place, 300); return; }
    placeTries = 0;

    var cr = clock.getBoundingClientRect();
    var ur = usage.getBoundingClientRect();
    var sr = stage.getBoundingClientRect();
    var kr = cal ? cal.getBoundingClientRect() : null;
    if (!cr.height || !ur.height) { if (placeTries++ < 25) setTimeout(place, 300); return; }

    // 用户要求：GIT 卡下移，顶边与 CALENDAR 卡齐平（右列自上而下 CLOCK → CALENDAR）。
    // 日历还没挂载时退回 CLOCK 顶，至少不会飘。
    var anchorTop = (kr && kr.height) ? kr.top : cr.top;
    var topPx = Math.round(anchorTop - sr.top);
    box.style.top = topPx + 'px';

    // 高度：用户要求「高度随着仓库增加向下展开」—— 取消 336 封顶，按仓库行数把卡片撑开。
    // 自然高度 = 固定段（头 + 最新一条 + 双图 + 标签栏）+ N 行仓库；
    // 固定段用「当前总高 − 仓库区高」反推，这样以后往卡里加东西不用再来改这里。
    var repos = box.querySelector('.repos');
    var fixedH = box.offsetHeight - (repos ? repos.offsetHeight : 0);
    var rows = repoCount() || 1;
    var natural = Math.round(fixedH + rows * ROW_H + (rows - 1) * ROW_GAP);

    // 上限只剩两个真实约束：舞台底，以及右下角便笺（同一条水平带里，展开不能压上去）。
    var room = Math.round(sr.height - topPx - 10);
    var note = document.getElementById('note');
    if (note) {
      var nr = note.getBoundingClientRect();
      if (nr.height && nr.top > anchorTop + 20)
        room = Math.min(room, Math.round(nr.top - sr.top - 10 - topPx));
    }
    box.style.height = Math.max(200, Math.min(natural, room)) + 'px';

    // 横向：左缘压到 CLOCK 左缘。CLOCK 已加宽成「控件区 + GIT 列 + 缝」，
    // 所以它的左缘就是这一列的左缘；本卡宽度不变，右缘自然还是跟控件区齐平。
    box.style.left = Math.round(cr.left - sr.left) + 'px';
    box.style.right = 'auto';
    box.style.width = WIDTH + 'px';

    resizeAll();

    var now2 = Date.now();
    if (!place._lastProbe || now2 - place._lastProbe > 3000) {
      place._lastProbe = now2;
      try {
        var d = window.__AO_GIT__ || {};
        var r2 = box.getBoundingClientRect();
        fetch('/api/ui/probe?tag=git&q=' + encodeURIComponent(
          'git=' + Math.round(r2.width) + 'x' + Math.round(r2.height) +
          '@(' + Math.round(r2.left) + ',' + Math.round(r2.top) + ')' +
          ' 用量(b=' + Math.round(ur.bottom) + ',h=' + Math.round(ur.height) + ')' +
          ' 对齐日历顶=' + ((kr && kr.height) ? (Math.round(kr.top) === Math.round(r2.top) ? '是(' + Math.round(kr.top) + ')' : '否(' + Math.round(kr.top) + ')') : '无日历') +
          ' cv=' + [dbar, hbar].map(function (c) {
            var cs2 = getComputedStyle(c);
            return Math.round(c.getBoundingClientRect().height) + '/' + cs2.height + '/' + cs2.position;
          }).join(',') +
          ' kids=' + [...box.children].map(function (e) {
            var b = e.getBoundingClientRect();
            return (e.className || e.id || e.tagName) + ':' + Math.round(b.top - box.getBoundingClientRect().top) + '+' + Math.round(b.height);
          }).join('|') +
          ' 条数=' + ((d.timeline || []).length) +
          (function () {
            // 仓库列表是否还有被裁掉的行 —— 有就说明折叠逻辑失效了
            var rl = box.querySelector('.repos');
            if (!rl) return ' 仓库行=-';
            var over = rl.scrollHeight - rl.clientHeight;
            return ' 仓库行=' + rl.children.length + '/' + (rl.dataset.hidden || 0) +
              ' 溢出=' + (over > 1 ? over + 'px' : '无');
          })()
        )).catch(function () {});
      } catch (e) { }
    }
  }

  /* ---------------- 挂载 ---------------- */

  function mount() {
    if (box) return true;
    var stage = document.querySelector('.stage');
    if (!stage) return false;

    var st = document.getElementById('ao-git-css');
    if (!st) {
      st = el('style');
      st.id = 'ao-git-css';
      st.textContent = CSS;
      (document.head || document.documentElement).appendChild(st);
    }

    box = el('div', 'ao-git');
    box.id = 'aoGit';

    var gh = el('div', 'gh');
    var title = el('b', null, 'GIT 提交');
    title.appendChild(el('i', null, '仓库 · 最近'));
    gh.appendChild(title);
    headEl = el('span');
    gh.appendChild(headEl);

    var now = el('div', 'now');
    metaEl = el('div', 'm');
    subEl = el('div', 's', '等待数据');
    now.appendChild(metaEl);
    now.appendChild(subEl);
    nowEl = now;

    // 标签不再独占一行：包一层 .fig，把 caption 绝对定位到图表左上角。
    // 4 段各占一行标签会吃掉 ~56px，正是「全都堆在一起」的主要来源。
    function fig(cv, main, hint) {
      var wrap = el("div", "fig");
      var cap = el("div", "cap");
      cap.appendChild(el("span", null, main));
      if (hint) cap.appendChild(el("em", null, hint));
      wrap.appendChild(cap);
      wrap.appendChild(cv);
      return wrap;
    }

    dbar = document.createElement('canvas'); dbar.className = 'dbar';
    hbar = document.createElement('canvas'); hbar.className = 'hbar';
    // 内联定位与高度：app/index.html 有全局 canvas{position:absolute;inset:0;height:100%}，
    // 靠选择器覆盖已经翻过车（容器塌成 0），这里直接用内联样式钉死，不再赌优先级。
    [[dbar, '112px'], [hbar, '112px']].forEach(function (pair) {
      var cv = pair[0];
      cv.style.position = 'static';
      cv.style.display = 'block';
      cv.style.width = '100%';
      cv.style.height = pair[1];
      cv.style.flex = 'none';
    });
    reposEl = el('div', 'repos');

    box.appendChild(gh);
    box.appendChild(now);
    var dbarCap = fig(dbar, "近 30 天", "每日提交数");
    var hbarCap = fig(hbar, "活跃时段", "星期 × 2 小时");
    var pairEl = el("div", "pair");
    pairEl.appendChild(dbarCap);
    pairEl.appendChild(hbarCap);
    box.appendChild(pairEl);
    // place() 之后再回头改文案：那时才知道真正的右端
    setTimeout(function () {
      var em = dbarCap.querySelector('.cap em');
      if (!em) return;
      var dd = window.__AO_GIT__ && window.__AO_GIT__.timeline;
      if (!dd || !dd.length) return;
      var ts = 0;
      dd.forEach(function (c) { var t = Date.parse(c.at); if (isFinite(t) && t > ts) ts = t; });
      var t0 = new Date();
      t0.setHours(0,0,0,0);
      var rightMs = t0.getTime();
      if (ts && ts < t0.getTime() - 7 * 86400000) { var lt = new Date(ts); lt.setHours(0,0,0,0); rightMs = lt.getTime(); }
      var sp = window.__AO_GIT_SPAN__ || 30;
      var a = new Date(rightMs - (sp - 1) * 86400000), b = new Date(rightMs);
      var f2 = function (x) { return (x.getMonth() + 1) + '-' + x.getDate(); };
      em.textContent = f2(a) + " ~ " + f2(b);
      var head2 = dbarCap.querySelector(".cap span");
      if (head2) head2.textContent = "近 " + sp + " 天";
    }, 1200);
    box.appendChild(el("div", "lab2", "仓库占比"));
    box.appendChild(reposEl);
    stage.appendChild(box);

    place();
    render();
    if (STATIC) { offset = 0; heatPhase = 0; drawHeat(); drawDaily(0); lastT = 0; draw(0); }
    else rafId = requestAnimationFrame(draw);

    // 摘了再挂不能重复绑：否则一次 resize 会触发 N 遍 place
    if (!bound) {
      bound = true;
      window.addEventListener('resize', place);
      window.addEventListener('ao-clock', place);
      window.addEventListener('ao-calendar', place);
      window.addEventListener('ao-usage', place);
    }
    return true;
  }

  function boot() {
    // 宿主说「不显示」就压根不挂：卡片位置会先按兜底值闪一帧，遮都遮不住。
    if (wantShow()) mount();

    window.addEventListener('ao-git', render);
    // 宿主只改 flag 没调函数时（比如手工在控制台里改）兜一下：flag 一开就把卡片挂回去
    window.addEventListener('ao-git-show', function () {
      if (wantShow() && !box) mount();
      place();
    });

    setInterval(function () {
      var d = window.__AO_GIT__;
      if (!box) { if (wantShow()) mount(); return; }   // 切回显示时兜底挂回来
      if (d !== data) render();
      else if (box && data && data.at) {
        var age = (Date.now() - Date.parse(data.at)) / 1000;
        box.classList.toggle('stale', age > (data.intervalSec || 60) * 3);
      }
      place();
    }, 5000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
