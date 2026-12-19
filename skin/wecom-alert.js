/* ===========================================================================
 * 企业微信来消息提醒
 *
 * 数据来自桥：GET /api/wecom（每 2 秒一次）。判据很简单——state.seq 变了就是有新告警。
 * 桥那边由 tools/wecom-watch.ps1 常驻检测（任务栏红点 + 新增弹窗 + 标题变化），
 * 这里只负责「看起来发生了什么」。
 *
 * 特效两段，都不打扰操作：
 *   1) 一圈金色脉冲从屏幕边缘收一次（2 拍），border 用 --accent，不遮内容；
 *   2) 顶部滑下一条提示卡，4.5 秒自动收走，最多同时叠 3 条。
 * 尊重 prefers-reduced-motion：只淡入淡出，不做位移与脉冲。
 * 卡片 pointer-events:none，绝不挡住底下的真实控件。
 * ==========================================================================*/
(function () {
  'use strict';
  if (window.__AO_WECOM_ALERT__) return;
  window.__AO_WECOM_ALERT__ = true;

  var POLL = 2000;
  var DWELL = 4500;              // 提示卡停留
  var MAX_TOAST = 3;
  var REDUCE = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  var CSS = [
    // 整屏脉冲：两条同心的金色边框，向外扩散后消失
    ".ao-pulse{position:absolute;inset:0;z-index:9000;pointer-events:none;",
    "border:2px solid var(--accent);opacity:0;",
    "box-shadow:inset 0 0 60px -20px var(--accent)}",
    "@keyframes aoRing{0%{opacity:.55;transform:scale(1)}",
    "70%{opacity:.14}100%{opacity:0;transform:scale(1.015)}}",
    ".ao-pulse.go{animation:aoRing .9s ease-out 2}",
    // 提示卡容器：贴舞台顶部居中，纵向堆叠
    ".ao-alerts{position:absolute;left:50%;top:10px;transform:translateX(-50%);z-index:9100;",
    "display:flex;flex-direction:column;gap:6px;align-items:center;pointer-events:none}",
    ".ao-toast{box-sizing:border-box;min-width:250px;max-width:520px;",
    "padding:9px 14px 8px;display:grid;gap:4px;",
    "background:color-mix(in srgb,var(--panel) 92%,transparent);",
    "border:1px solid var(--hair);border-left:2px solid var(--accent);",
    "text-shadow:0 0 2px var(--bg),0 0 6px var(--bg),0 0 12px var(--bg);",
    "box-shadow:0 6px 26px -12px var(--accent);",
    "animation:aoDrop .34s cubic-bezier(.16,.9,.3,1) both}",
    "@keyframes aoDrop{from{opacity:0;transform:translateY(-12px)}to{opacity:1;transform:none}}",
    ".ao-toast.out{animation:aoLift .3s ease-in both}",
    "@keyframes aoLift{to{opacity:0;transform:translateY(-8px)}}",
    ".ao-toast .th{display:flex;justify-content:space-between;align-items:baseline;gap:12px}",
    ".ao-toast .th b{font-size:9px;font-weight:800;letter-spacing:.14em;white-space:nowrap}",
    ".ao-toast .th b i{font-style:normal;font-family:var(--cjk);font-weight:500;",
    "color:var(--mute);letter-spacing:.06em;margin-left:6px}",
    ".ao-toast .th em{font-style:normal;font-size:8.5px;color:var(--mute);",
    "font-variant-numeric:tabular-nums;white-space:nowrap}",
    ".ao-toast .tb{font-size:11px;color:var(--ink);font-family:var(--cjk);letter-spacing:.04em}",
    ".ao-toast .tb b{color:var(--accent);font-family:var(--font);",
    "font-variant-numeric:tabular-nums;font-weight:800}",
    // OCR 出来的「谁 + 说了什么」：两行封顶，多了省略，别把卡片撑高
    ".ao-toast .tx{font-size:10.5px;color:var(--ink2);font-family:var(--cjk);line-height:1.5;",
    "display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;",
    "word-break:break-all;white-space:pre-line}",
    ".ao-toast .tf{font-size:8.5px;color:var(--mute);font-family:var(--cjk)}",
    // 没有动画偏好时也保留淡入，只是不做位移
    "@media (prefers-reduced-motion: reduce){",
    ".ao-toast{animation:aoFade .2s linear both}",
    "@keyframes aoDrop{from{opacity:0}to{opacity:1}}",
    ".ao-pulse.go{animation:none}}",
    "@media (max-width:820px){.ao-alerts{max-width:88%}}"
  ].join("");

  var SRC_CN = { badge: '任务栏红点', popup: '通知弹窗', title: '窗口标题', selftest: '自检', test: '手动测试' };

  var layer = null, pulse = null, host = null;
  var lastSeq = null, lastSig = '';
  var queue = [];

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function clock(d) { return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds()); }

  function ensureLayer() {
    var stage = document.querySelector(".stage");
    if (!stage) return false;
    if (!document.getElementById("ao-wecom-css")) {
      var st = el("style");
      st.id = "ao-wecom-css";
      st.textContent = CSS;
      (document.head || document.documentElement).appendChild(st);
    }
    if (!pulse || !pulse.parentElement) {
      pulse = el("div", "ao-pulse");
      stage.appendChild(pulse);
    }
    if (!host || !host.parentElement) {
      host = el("div", "ao-alerts");
      stage.appendChild(host);
    }
    return true;
  }

  /** 一圈金色脉冲：先把 animation 复位，再加类，保证连续两次也能重放 */
  function ring() {
    if (!pulse || REDUCE) return;
    pulse.classList.remove("go");
    void pulse.offsetWidth;          // 强制回流，重启动画
    pulse.classList.add("go");
  }

  /** 一条提示卡 */
  function toast(info) {
    if (!host) return;
    while (host.children.length >= MAX_TOAST) host.removeChild(host.firstChild);

    var t = el("div", "ao-toast");

    var th = el("div", "th");
    var b = el("b", null, "WECOM");
    b.appendChild(el("i", null, "企业微信"));
    th.appendChild(b);
    th.appendChild(el("em", null, clock(new Date(info.at ? Date.parse(info.at) : Date.now()))));
    t.appendChild(th);

    var tb = el("div", "tb");
    tb.appendChild(el("b", null, info.unread > 1 ? info.unread + " 条" : "1 条"));
    tb.appendChild(document.createTextNode(" 新消息"));
    t.appendChild(tb);

    // OCR 读到的「谁 + 说了什么」。识别质量只够看大意，所以不加引号、不装作原文
    if (info.text) t.appendChild(el("div", "tx", info.text));

    var tf = el("div", "tf", "触发源：" + (SRC_CN[info.src] || info.src || '—'));
    t.appendChild(tf);

    host.appendChild(t);
    ring();

    setTimeout(function () {
      t.classList.add("out");
      setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, 320);
    }, DWELL);
  }

  /* ---------------- 取数 ---------------- */

  function load() {
    fetch("/api/wecom", { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (s) {
        if (!s) return;
        if (!ensureLayer()) return;
        // 首次拿到 seq 只记基线，不补播历史告警（免得一开页面就炸一串）
        if (lastSeq === null) { lastSeq = Number(s.seq || 0); report(s); return; }
        var seq = Number(s.seq || 0);
        if (seq > lastSeq) {
          lastSeq = seq;
          // 告警先到、OCR 后到（OCR 要 ~1 秒）。第一次等到文字再弹，
          // 免得卡片先空一下、再突然多出一行，看起来像卡了。
          var fresh = (Date.now() - Date.parse(s.at || 0)) < 6000;
          if (!s.text && fresh && !pendingSeq) {
            pendingSeq = seq;
            setTimeout(function () { pendingSeq = null; load(); }, 1200);
            return;
          }
          toast({ at: s.at, src: s.src, unread: s.unread, text: s.text });
        } else if (seq < lastSeq) {
          lastSeq = seq;               // 桥重启过，承认新基线
        }
        report(s);
      })
      .catch(function () { /* 桥没起来就静默等下一轮 */ });
  }

  /** 自检：把当前监听状态回传，日志里能确认「到底在看什么」 */
  function report(s) {
    var sig = (s.watching ? '监听中' : '未监听') + '|' + s.pid + '|' + s.badge + '|' + s.base + '|' + s.seq;
    if (sig === lastSig) return;
    lastSig = sig;
    var q = [
      'watch=' + (s.watching ? 1 : 0),
      'pid=' + (s.pid || 0),
      'badge=' + s.badge,
      'base=' + s.base,
      'popups=' + s.popups,
      'seq=' + s.seq,
      'src=' + (s.src || '-'),
      'note=' + (s.note || '-'),
      'toast=' + (host ? host.children.length : 0),
    ].join(' ');
    fetch('/api/ui/probe?tag=wecom&q=' + encodeURIComponent(q)).catch(function () {});
  }

  function boot() {
    if (!ensureLayer()) { setTimeout(boot, 120); return; }
    load();
    setInterval(load, POLL);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();