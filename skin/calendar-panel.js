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

  var CSS = `
/* CALENDAR 月历 · 时间卡片右侧遥测子模块 */
.ao-clock .ao-cal{grid-column:3;grid-row:1 / span 2;box-sizing:border-box;position:relative;display:grid;grid-template-rows:auto auto minmax(0,1fr) auto;gap:3px;align-self:stretch;min-width:0;min-height:0;
  padding:0 0 0 11px;border-left:1px solid color-mix(in srgb,var(--accent) 32%,var(--hair));color:var(--ink2);font-family:var(--cjk);pointer-events:none}
.ao-clock .ao-cal .klh{display:flex;justify-content:space-between;align-items:center;gap:8px;min-width:0;padding-bottom:4px;white-space:nowrap;
  border-bottom:1px solid color-mix(in srgb,var(--hair) 86%,var(--accent));box-shadow:0 1px 0 color-mix(in srgb,var(--hair2) 82%,transparent)}
.ao-clock .ao-cal .klh b{display:inline-flex;align-items:center;flex:none;font-size:9.5px;font-weight:800;letter-spacing:.15em;color:var(--ink2);white-space:nowrap}
.ao-clock .ao-cal .klh b::before{content:'';display:inline-block;box-sizing:border-box;width:6px;height:6px;margin-right:6px;border:1px solid color-mix(in srgb,var(--accent) 72%,transparent);border-radius:1px;transform:rotate(45deg);
  background:linear-gradient(135deg,color-mix(in srgb,var(--accent) 26%,transparent),transparent);box-shadow:0 0 6px color-mix(in srgb,var(--accent) 42%,transparent)}
.ao-clock .ao-cal .klh b i{font-style:normal;font-family:var(--cjk);font-weight:500;color:var(--mute);letter-spacing:.06em;margin-left:5px}
.ao-clock .ao-cal .klh em{flex:none;font-style:normal;font-family:var(--font);font-size:9px;font-weight:600;line-height:1.3;color:var(--accent);letter-spacing:-.01em;padding:1px 5px;
  border:1px solid color-mix(in srgb,var(--accent) 20%,transparent);background:color-mix(in srgb,var(--accent) 6%,transparent);font-variant-numeric:tabular-nums;white-space:nowrap}
.ao-clock .ao-cal .klw{display:grid;grid-template-columns:repeat(7,1fr);gap:2px;padding:1px 0;font-size:8.5px;line-height:13px;color:color-mix(in srgb,var(--ink2) 70%,var(--mute));text-align:center;font-family:var(--cjk);letter-spacing:.02em;
  background:color-mix(in srgb,var(--accent) 5%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--hair) 52%,transparent)}
.ao-clock .ao-cal .klw span:nth-child(n+6){color:color-mix(in srgb,var(--accent) 72%,var(--mute));opacity:1!important}
.ao-clock .ao-cal .klg{display:grid;grid-template-columns:repeat(7,1fr);gap:2px;min-height:0;height:100%}
.ao-clock .ao-cal .d{position:relative;display:flex;align-items:center;justify-content:center;height:auto;min-height:0;font-family:var(--font);font-size:10px;line-height:1;font-weight:500;color:var(--ink2);font-variant-numeric:tabular-nums;border:1px solid transparent}
.ao-clock .ao-cal .d.out{color:var(--mute);opacity:.28;font-weight:400}
.ao-clock .ao-cal .d.wk{color:color-mix(in srgb,var(--accent) 58%,var(--mute))}
.ao-clock .ao-cal .d.past:not(.td){color:color-mix(in srgb,var(--ink2) 70%,var(--mute))}
.ao-clock .ao-cal .d.cw:not(.td){background:color-mix(in srgb,var(--accent) 8%,transparent);color:var(--ink);box-shadow:inset 0 -1px 0 color-mix(in srgb,var(--accent) 22%,transparent)}
.ao-clock .ao-cal .d.td{z-index:1;color:var(--chip-fg);font-weight:800;letter-spacing:-.03em;text-shadow:none;border-color:transparent;
  background:linear-gradient(135deg,var(--c-hi) 0%,var(--accent) 34%,var(--ink2) 100%);
  clip-path:polygon(4px 0,100% 0,100% calc(100% - 4px),calc(100% - 4px) 100%,0 100%,0 4px);
  animation:cxToday 3.6s ease-in-out infinite}
.ao-clock .ao-cal .klf{position:relative;display:flex;justify-content:space-between;align-items:center;gap:6px;padding-top:4px;padding-bottom:5px;font-size:9px;color:color-mix(in srgb,var(--ink2) 70%,var(--mute));font-family:var(--cjk);white-space:nowrap;
  border-top:1px solid color-mix(in srgb,var(--hair) 86%,var(--accent))}
.ao-clock .ao-cal .klf::after{content:'';position:absolute;left:0;right:0;bottom:0;height:2px;opacity:.88;
  background:linear-gradient(90deg,var(--accent) 0 var(--cx-mp,0%),color-mix(in srgb,var(--hair) 78%,transparent) var(--cx-mp,0%) 100%)}
.ao-clock .ao-cal .klf b{font-weight:600;color:var(--accent);font-family:var(--cjk);font-variant-numeric:tabular-nums}
@keyframes cxToday{0%,100%{filter:drop-shadow(0 0 2px var(--accent))}50%{filter:drop-shadow(0 0 6px var(--accent))}}
:root[data-theme='light'] .ao-clock .ao-cal .klw,
:root[data-theme='light'] .ao-clock .ao-cal .klf{color:var(--ink2)}
:root[data-theme='light'] .ao-clock .ao-cal .d.td{animation:none!important;filter:none!important}
@media (prefers-reduced-motion:reduce){.ao-clock .ao-cal .d.td{animation:none!important;filter:none!important}}
`;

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
    var todayRow = Math.floor((firstDow + now.getDate() - 1) / 7);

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
      else {
        if (dow >= 5) cls += " wk";             // 周六日
        if (dayNum < now.getDate()) cls += " past";
        if (Math.floor(i / 7) === todayRow) cls += " cw";   // 今天所在的整周
      }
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
    box.style.setProperty("--cx-mp", ((now.getDate() - 1) / daysInMonth * 100).toFixed(1) + "%");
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
