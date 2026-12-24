/* ===========================================================================
 * CALENDAR 月历 —— CLOCK 时间卡片的右侧子模块
 *
 * 版式：卡片内部自左向右为「时间｜天气｜月历」。月历不再单独占一行，
 * 不另起边框/底色；它直接挂在 #aoClock 内，由时间卡片统一负责背景、边框、
 * 列宽和主题变量。本模块只负责绘制月历并通知下游卡片重排。
 * ==========================================================================*/
(function () {
  'use strict';
  if (window.__AO_CALENDAR__) return;
  window.__AO_CALENDAR__ = true;

  var WEEK_CN = ['日', '一', '二', '三', '四', '五', '六'];
  var WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];   // 周一开头（中文习惯），周日排最后

  var CSS = [
    // 直接作为 .ao-clock 的第三列：跨外层两行，与左侧 CLOCK 抬头顶端对齐。
    ".ao-clock .ao-cal{grid-column:3;grid-row:1 / span 2;box-sizing:border-box;",
    "display:grid;gap:5px;align-self:stretch;min-width:0;min-height:0;",
    "padding:0 0 0 12px;border-left:1px solid var(--hair);",
    "color:var(--ink2);font-family:var(--cjk);pointer-events:none}",
    // 抬头：左边 CALENDAR · 日历，右边年月
    ".ao-clock .ao-cal .klh{display:flex;justify-content:space-between;align-items:baseline;gap:10px;",
    "border-bottom:1px solid var(--hair);padding-bottom:6px;min-width:0}",
    ".ao-clock .ao-cal .klh b{font-size:9px;font-weight:800;letter-spacing:.14em;white-space:nowrap}",
    ".ao-clock .ao-cal .klh b i{font-style:normal;font-family:var(--cjk);font-weight:500;color:var(--mute);",
    "letter-spacing:.06em;margin-left:6px}",
    ".ao-clock .ao-cal .klh em{font-style:normal;font-size:8.5px;color:var(--mute);",
    "font-variant-numeric:tabular-nums;white-space:nowrap}",
    // 星期表头
    ".ao-clock .ao-cal .klw{display:grid;grid-template-columns:repeat(7,1fr);gap:2px;",
    "font-size:8px;line-height:11px;color:var(--mute);text-align:center;",
    "font-family:var(--cjk);letter-spacing:.04em}",
    // 日期格：等宽数字；五周或六周月份由外层网格自动承接高度。
    ".ao-clock .ao-cal .klg{display:grid;grid-template-columns:repeat(7,1fr);gap:2px}",
    ".ao-clock .ao-cal .d{display:flex;align-items:center;justify-content:center;height:14px;",
    "font-size:9px;line-height:1;color:var(--ink2);font-variant-numeric:tabular-nums}",
    ".ao-clock .ao-cal .d.out{color:var(--mute);opacity:.4}",
    ".ao-clock .ao-cal .d.wk{color:var(--mute)}",
    ".ao-clock .ao-cal .d.td{color:var(--bg);font-weight:800;background:var(--accent)}",
    // 页脚：本月天数 + 本周序号与星期几
    ".ao-clock .ao-cal .klf{display:flex;justify-content:space-between;align-items:baseline;gap:8px;",
    "font-size:8.5px;color:var(--mute);font-family:var(--cjk);white-space:nowrap;",
    "border-top:1px solid var(--hair);padding-top:5px}",
    ".ao-clock .ao-cal .klf b{font-weight:500;color:var(--ink2);font-family:var(--font);",
    "font-variant-numeric:tabular-nums}"
  ].join("");

  var box = null, ym = null, grid = null, footL = null, footR = null;
  var lastKey = "";                    // 日期签名，跨天才重绘
  var lastLayout = "";                 // 自身宽高签名，变化时通知下游

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  /** 本月第几个周一所在的周序号（1 起算），口径同 ISO 周 */
  function weekOfMonth(d) {
    return Math.floor((d.getDate() + new Date(d.getFullYear(), d.getMonth(), 1).getDay() + 6) / 7);
  }

  /* ---------------- 通知时间卡片的下游（GIT / 用量 / 邮件） ---------------- */

  function announceLayout(force) {
    if (!box || !box.isConnected) return;
    var r = box.getBoundingClientRect();
    var sig = Math.round(r.width) + "/" + Math.round(r.height);
    if (!force && sig === lastLayout) return;
    lastLayout = sig;
    try { window.dispatchEvent(new CustomEvent("ao-calendar")); } catch (e) { /* 老内核没有构造器 */ }
  }

  /* ---------------- 画月历 ---------------- */

  function render(force) {
    var now = new Date();
    var key = now.getFullYear() + "-" + now.getMonth() + "-" + now.getDate();
    if (!force && key === lastKey) return false;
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

    // 页脚：本月总天数 + 本周序号与星期几
    footL.textContent = "本月 " + daysInMonth + " 天";
    footR.textContent = "第 " + weekOfMonth(now) + " 周 · " + WEEK_CN[now.getDay()];
    return true;
  }

  /* ---------------- 自检：把几何回传到桥，便于远程核对 ---------------- */

  var probeBusy = false, probeAt = 0;
  function probe(force) {
    if (!box) return;
    var now = Date.now();
    if (!force && (probeBusy || now - probeAt < 1500)) return;
    probeAt = now;
    probeBusy = true;

    function rect(n) {
      if (!n) return "无";
      var r = n.getBoundingClientRect();
      if (!r.height) return "无";
      return Math.round(r.width) + "x" + Math.round(r.height) + "@(" + Math.round(r.left) + "," + Math.round(r.top) + ")";
    }

    var ck = document.getElementById("aoClock");
    var wx = ck ? ck.querySelector(".wx") : null;
    var cr = box.getBoundingClientRect();
    var wr = wx ? wx.getBoundingClientRect() : null;
    var parts = ["cal=" + rect(box), "clock=" + rect(ck), "weather=" + rect(wx)];
    parts.push("内嵌=" + (ck && box.parentElement === ck ? "是" : "否"));
    if (wr && wr.height) {
      var rightOfWeather = cr.left >= wr.right - 0.5;
      var sharesBand = cr.top < wr.bottom && cr.bottom > wr.top;
      parts.push("天气右侧=" + (rightOfWeather ? "是" : "否"));
      parts.push("同一排=" + (rightOfWeather && sharesBand ? "是" : "否"));
      parts.push("列缝=" + Math.round(cr.left - wr.right));
    }

    var uu = document.getElementById("aoUsage");
    if (uu) {
      var u = uu.getBoundingClientRect();
      parts.push("压用量=" + (u.top < cr.bottom - 0.5 ? "是" : "无"));
    }
    ["hud", "note"].forEach(function (cls) {
      var n = document.querySelector("." + cls);
      if (!n && cls === "note") n = document.getElementById("note");
      if (!n) return;
      var r = n.getBoundingClientRect();
      if (!r.height) return;
      var hit = !(cr.bottom <= r.top || cr.top >= r.bottom || cr.right <= r.left || cr.left >= r.right);
      if (hit) parts.push("压" + cls + "=是");
    });
    if (ck) {
      var kr = ck.getBoundingClientRect();
      parts.push("卡片底部余量=" + Math.round(cr.bottom - kr.bottom));
    }
    var stage = document.querySelector(".stage");
    if (stage && uu) {
      var sr = stage.getBoundingClientRect();
      parts.push("用量距卡片=" + Math.round(uu.getBoundingClientRect().top - cr.bottom));
      parts.push("底部余量=" + Math.round(sr.bottom - uu.getBoundingClientRect().bottom));
      parts.push("stage=" + Math.round(sr.width) + "x" + Math.round(sr.height));
    }
    parts.push("月=" + ym.textContent.replace(/\s+/g, ""));
    parts.push("行=" + (grid.children.length / 7));

    var q = parts.join(" ");
    fetch("/api/ui/probe?tag=calendar&q=" + encodeURIComponent(q))
      .catch(function () { /* 自检失败不影响功能 */ })
      .then(function () { probeBusy = false; });
  }

  /* ---------------- 挂载到时间卡片内部 ---------------- */

  function mount() {
    var stage = document.querySelector(".stage");
    var clock = document.getElementById("aoClock");
    if (!stage || !clock) return false;
    if (document.getElementById("aoCalendar")) return true;

    var st = document.getElementById("ao-cal-css");
    if (!st) {
      st = el("style");
      st.id = "ao-cal-css";
      st.textContent = CSS;
      (document.head || document.documentElement).appendChild(st);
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

    // 关键：不是 stage，而是时间卡片。背景/边框/主题由此统一继承。
    clock.appendChild(box);
    render(true);
    announceLayout(true);
    probe(true);

    window.addEventListener("resize", function () { announceLayout(false); });
    window.addEventListener("ao-clock", function () { announceLayout(false); });

    // 跨天检查：30 秒看一次日期，变了就重画；五周/六周切换会改变外层卡片高度。
    setInterval(function () {
      var changed = render(false);
      announceLayout(changed);
      probe(changed);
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
