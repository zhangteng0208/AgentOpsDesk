/* ===========================================================================
 * 日历看板：贴在右上角时间看板（#aoClock）正下方
 *
 * 用户要求：宽度一致、风格一致。
 * 这两点都不靠「抄一份数字」，而是靠**继承**：
 *   · 宽度/右缘 —— 直接读 #aoClock 的 getBoundingClientRect()，和用量面板同一套算法；
 *   · 风格 —— 只用页面注入的 CSS 变量（--panel/--hair/--accent/--ink/--ink2/--mute/--bg/
 *     --font/--cjk），换夜间配色时整体跟着变，不写死任何颜色。
 *
 * 布局链：.ctls → #aoClock → #aoCalendar → #aoUsage
 * 每次重排都派发 ao-calendar，让下面的用量面板跟着下移（它原本只听 ao-clock）。
 *
 * 横幅里那行小字是「本月第几周 / 今年第几天」，和时钟卡片的「今日进度」同一口径，
 * 这样两块卡看起来是一套东西，而不是两个拼凑的控件。
 * ==========================================================================*/
(function () {
  'use strict';
  if (window.__AO_CALENDAR__) return;
  window.__AO_CALENDAR__ = true;

  var GAP = 10;                        // 卡片之间的呼吸距离，与时钟/用量保持一致
  var MIN_W = 232;
  var WEEK_CN = ['日', '一', '二', '三', '四', '五', '六'];
  var WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];   // 周一开头（中文习惯），周日排最后

  var CSS = [
    ".ao-cal{position:absolute;z-index:2;box-sizing:border-box;",
    "display:grid;gap:5px;padding:9px 12px 8px;pointer-events:none;",
    "background:color-mix(in srgb,var(--panel) 86%,transparent);",
    "border:1px solid var(--hair);border-left:2px solid var(--accent);",
    "text-shadow:0 0 2px var(--bg),0 0 6px var(--bg),0 0 12px var(--bg);",
    "transition:opacity .5s ease}",
    // 抬头：左边 CALENDAR · 日历，右边年月
    ".ao-cal .klh{display:flex;justify-content:space-between;align-items:baseline;gap:10px;",
    "border-bottom:1px solid var(--hair);padding-bottom:6px}",
    ".ao-cal .klh b{font-size:9px;font-weight:800;letter-spacing:.14em;white-space:nowrap}",
    ".ao-cal .klh b i{font-style:normal;font-family:var(--cjk);font-weight:500;color:var(--mute);",
    "letter-spacing:.06em;margin-left:6px}",
    ".ao-cal .klh em{font-style:normal;font-size:8.5px;color:var(--mute);",
    "font-variant-numeric:tabular-nums;white-space:nowrap}",
    // 星期表头
    ".ao-cal .klw{display:grid;grid-template-columns:repeat(7,1fr);gap:2px;",
    "font-size:8px;line-height:11px;color:var(--mute);text-align:center;",
    "font-family:var(--cjk);letter-spacing:.04em}",
    // 日期格：等宽数字，行列固定高，保证 6 行月份不会把卡片撑高
    ".ao-cal .klg{display:grid;grid-template-columns:repeat(7,1fr);gap:2px}",
    ".ao-cal .d{display:flex;align-items:center;justify-content:center;height:14px;",
    "font-size:9px;line-height:1;color:var(--ink2);font-variant-numeric:tabular-nums}",
    ".ao-cal .d.out{color:var(--mute);opacity:.4}",              // 上月/下月的补位日
    ".ao-cal .d.wk{color:var(--mute)}",                          // 周末
    ".ao-cal .d.td{color:var(--bg);font-weight:800;background:var(--accent)}",  // 今天
    // 页脚：本月天数 + 今天星期几
    ".ao-cal .klf{display:flex;justify-content:space-between;align-items:baseline;gap:8px;",
    "font-size:8.5px;color:var(--mute);font-family:var(--cjk);white-space:nowrap;",
    "border-top:1px solid var(--hair);padding-top:5px}",
    ".ao-cal .klf b{font-weight:500;color:var(--ink2);font-family:var(--font);",
    "font-variant-numeric:tabular-nums}",
    "@media (max-width:1150px){.ao-cal{display:none}}"
  ].join("");

  var box = null, ym = null, grid = null, footL = null, footR = null;
  var lastSig = "";                    // 布局签名，没变化就不动 DOM
  var lastKey = "";                    // 日期签名，跨天/跨月才重绘
  var mountedAt = 0;                   // 挂载时刻，用于「等时钟 3 秒」的兜底

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function sameDay(a, b) {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }
  /** 年内第几天（1 起算） */
  function dayOfYear(d) {
    return Math.floor((d - new Date(d.getFullYear(), 0, 1)) / 86400000) + 1;
  }
  /** 本月第几个周一所在的周序号（1 起算），口径同 ISO 周 */
  function weekOfMonth(d) {
    return Math.floor((d.getDate() + new Date(d.getFullYear(), d.getMonth(), 1).getDay() + 6) / 7);
  }

  /* ---------------- 贴到时钟下面 ---------------- */

  function place() {
    if (!box || !box.parentElement) return;
    var stage = box.parentElement;
    var sr = stage.getBoundingClientRect();
    // 时钟优先。本文件按字母序排在 clock-panel.js 之前，挂载时时钟往往还没画出来，
    // 这时先藏起来等它（否则会先按控件区落位、再被时钟顶下去，肉眼看得到跳一下）；
    // 万一时钟在 3 秒内都没出现（皮肤被删了之类），就退回控件区，至少还能看到日历。
    var ck = document.getElementById("aoClock");
    if (!ck && Date.now() - mountedAt < 3000) { box.style.visibility = "hidden"; return; }
    var host = ck
      || document.querySelector(".stage .ctls") || document.querySelector(".ctls");
    if (!host) return;
    var r = host.getBoundingClientRect();
    if (!r.height) { box.style.visibility = "hidden"; return; }
    if (box.style.visibility) box.style.visibility = "";

    var top = Math.round(r.bottom - sr.top) + GAP;
    var right = Math.round(sr.right - r.right);
    // 宽度取「列宽」而不是时钟总宽：时钟为了让左缘压住 GIT 卡，已经横跨了整行（CON 那一列 + 本列），
    // 日历只需要本列那么宽，否则会盖到 GIT 上。__AO_CLOCK_COLW__ 由 clock-panel 写。
    var width = Math.max(MIN_W, Math.round(window.__AO_CLOCK_COLW__ || r.width));
    var sig = top + "/" + right + "/" + width;
    if (sig === lastSig) return;
    lastSig = sig;

    box.style.left = "auto";                       // 只让 right 生效，避免左右同时约束
    box.style.top = top + "px";
    box.style.right = right + "px";
    box.style.width = width + "px";

    // 通知下游（用量面板）重新贴边
    try { window.dispatchEvent(new CustomEvent("ao-calendar")); } catch (e) { /* 老内核没有构造器 */ }
  }

  /* ---------------- 画月历 ---------------- */

  function render(force) {
    var now = new Date();
    var key = now.getFullYear() + "-" + now.getMonth() + "-" + now.getDate();
    if (!force && key === lastKey) return;
    lastKey = key;

    var y = now.getFullYear(), m = now.getMonth();
    ym.textContent = y + " 年 " + pad(m + 1) + " 月";

    // 本月 1 号落在周几（0=周日），换成周一开头的列偏移
    var firstDow = (new Date(y, m, 1).getDay() + 6) % 7;
    var daysInMonth = new Date(y, m + 1, 0).getDate();
    var prevDays = new Date(y, m, 0).getDate();
    var cells = Math.ceil((firstDow + daysInMonth) / 7) * 7;   // 5 行或 6 行，按需

    grid.textContent = "";
    var frag = document.createDocumentFragment();

    for (var i = 0; i < cells; i++) {
      var dayNum, out = false, dow = i % 7;
      if (i < firstDow) {                       // 上个月补位
        dayNum = prevDays - firstDow + 1 + i;
        out = true;
      } else if (i >= firstDow + daysInMonth) { // 下个月补位
        dayNum = i - firstDow - daysInMonth + 1;
        out = true;
      } else {
        dayNum = i - firstDow + 1;
      }

      var cls = "d";
      if (out) cls += " out";
      else if (dow >= 5) cls += " wk";          // 周六日
      var cell = el("div", cls, String(dayNum));

      if (!out && dayNum === now.getDate()) {
        cell.className = "d td";                // 今天压掉周末样式，保持强调色一致
        cell.title = "今天";
      }
      frag.appendChild(cell);
    }
    grid.appendChild(frag);

    // 页脚：本月总天数 + 本周序号与星期几（补充时钟卡片没有的信息）
    footL.textContent = "本月 " + daysInMonth + " 天";
    footR.textContent = "第 " + weekOfMonth(now) + " 周 · " + WEEK_CN[now.getDay()];
  }

  /* ---------------- 自检：把几何回传到桥，便于远程核对 ---------------- */

  var probeBusy = false, probeAt = 0;
  function probe(force) {
    if (!box) return;
    var now = Date.now();
    if (!force && (probeBusy || now - probeAt < 1500)) return;
    probeAt = now;
    probeBusy = true;

    function rect(id) {
      var n = document.getElementById(id);
      if (!n) return "无";
      var r = n.getBoundingClientRect();
      if (!r.height) return "无";
      return Math.round(r.width) + "x" + Math.round(r.height) + "@(" + Math.round(r.left) + "," + Math.round(r.top) + ")";
    }
    function bottom(id) {
      var n = document.getElementById(id);
      if (!n) return null;
      var r = n.getBoundingClientRect();
      return r.height ? r.bottom : null;
    }

    var ck = document.getElementById("aoClock");
    var cr = box.getBoundingClientRect();
    var sr = box.parentElement ? box.parentElement.getBoundingClientRect() : null;
    var parts = [];
    // 等时钟的那几百毫秒里卡片是隐藏且未定位的，探针要标出来，
    // 否则日志里会出现一条 (16,14) 的假坐标，让人误以为布局错了。
    if (box.style.visibility === "hidden") parts.push("状态=等待时钟");
    parts.push("cal=" + Math.round(cr.width) + "x" + Math.round(cr.height) +
      "@(" + Math.round(cr.left) + "," + Math.round(cr.top) + ")");
    parts.push("clock=" + rect("aoClock"));
    parts.push("usage=" + rect("aoUsage"));
    parts.push("gap=" + (ck ? Math.round(cr.top - ck.getBoundingClientRect().bottom) : "?"));

    // 宽度是否与时钟一致（用户的核心要求）
    if (ck) {
    // 比的是「列宽」：时钟为了让左缘压住 GIT 卡已经跨到整行宽，跟本卡不该等宽
    var cw = Math.round(window.__AO_CLOCK_COLW__ || ck.getBoundingClientRect().width);
    parts.push("列宽一致=" + (cw === Math.round(cr.width) ? "是" : "否(" + cw + ")"));
    }
    // 和用量面板是否重叠
    var ur = document.getElementById("aoUsage");
    if (ur) {
      var u = ur.getBoundingClientRect();
      parts.push("压用量=" + (u.top < cr.bottom - 0.5 ? "是" : "无"));
    }
    // 右侧底部两个写死偏移的浮层会不会被顶到
    ["hud", "note"].forEach(function (cls) {
      var n = document.querySelector("." + cls);
      if (!n) return;
      var r = n.getBoundingClientRect();
      if (!r.height) return;
      var uu = document.getElementById("aoUsage");
      if (uu) {
        var a = uu.getBoundingClientRect();
        var hit = !(a.bottom <= r.top || a.top >= r.bottom || a.right <= r.left || a.left >= r.right);
        if (hit) parts.push("压" + cls + "=是");
      }
    });
    // 整列底部是否超出舞台
    var uu2 = document.getElementById("aoUsage") || box;
    if (sr) {
      var ub = uu2.getBoundingClientRect().bottom;
      parts.push("底部余量=" + Math.round(sr.bottom - ub));
      parts.push("stage=" + Math.round(sr.width) + "x" + Math.round(sr.height));
    }
    parts.push("月=" + ym.textContent.replace(/\s+/g, ""));
    parts.push("行=" + (grid.children.length / 7));

    var q = parts.join(" ");
    fetch("/api/ui/probe?tag=calendar&q=" + encodeURIComponent(q))
      .catch(function () { /* 自检失败不影响功能 */ })
      .then(function () { probeBusy = false; });
  }

  /* ---------------- 挂载 ---------------- */

  function mount() {
    var stage = document.querySelector(".stage");
    if (!stage) return false;
    if (document.getElementById("aoCalendar")) return true;
    if (document.getElementById("aoClock")) {
      // 时钟在就等它先落位，避免先按控件区对齐再跳一下
    }

    var st = document.getElementById("ao-cal-css");
    if (!st) {
      st = el("style");
      st.id = "ao-cal-css";
      st.textContent = CSS;
      document.head.appendChild(st);
    }

    box = el("div", "ao-cal");
    box.id = "aoCalendar";

    var head = el("div", "klh");
    var t = el("b", null, "CALENDAR");
    t.appendChild(el("i", null, "日历"));
    ym = el("em", null, "—");
    head.appendChild(t);
    head.appendChild(ym);
    box.appendChild(head);

    var wrow = el("div", "klw");
    WEEK_ORDER.forEach(function (d) {
      var n = el("span", null, WEEK_CN[d]);
      if (d === 0 || d === 6) n.style.opacity = ".7";
      wrow.appendChild(n);
    });
    box.appendChild(wrow);

    grid = el("div", "klg");
    box.appendChild(grid);

    var foot = el("div", "klf");
    footL = el("span", null, "—");
    footR = el("b", null, "—");
    foot.appendChild(footL);
    foot.appendChild(footR);
    box.appendChild(foot);

    stage.appendChild(box);
    mountedAt = Date.now();
    render(true);
    place();
    probe(true);

    window.addEventListener("resize", function () { place(); });
    window.addEventListener("ao-clock", function () { place(); });

    // 跨天检查：30 秒看一次日期，变了就重画（不必整屏轮询）
    setInterval(function () {
      render(false);
      place();
      probe(false);
    }, 30000);

    return true;
  }

  function boot() {
    if (mount()) return;
    var tries = 0;
    var t = setInterval(function () {
      if (mount() || ++tries > 60) clearInterval(t);
    }, 100);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
