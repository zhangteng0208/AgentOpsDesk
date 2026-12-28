/* 「未读邮件」卡片（皮肤）：挂在「OPEN DESIGN 额度」卡片正下方，滚动展示收件箱里的未读邮件。
 *
 * 数据 —— 桥接服务（app/dsh-bridge.mjs 的 /api/mail）用 IMAP 只读取回来的头部：
 *          发件人 / 主题 / 日期。密码留在服务端，前端永远拿不到。
 *          EXAMINE + BODY.PEEK，只读打开、只读头部，不会把你的邮件标成已读。
 *
 * 位置 —— 跟着右列走：左缘和宽度直接取 #aoUsage 的实测值，上缘取它的下沿 + GAP。
 *          右列本来就是 CLOCK → CALENDAR → 额度 的一条窄列，邮件卡进这条列，
 *          宽度自动跟上面三块完全一致，不用再手抄一个宽度常量。
 *          皮肤按文件名排序注入（clock → mail → overlay → sys → usage），这里执行时
 *          #aoUsage 往往还不存在：place() 每秒自检一次，先退回 GIT 下方，等额度卡
 *          挂出来立刻归位。
 *
 * 配色 —— 全部用宿主注入的 CSS 变量（--panel/--hair/--accent/--ink/--mute/--bar…），
 *          和「本机监控」同一套金调，不写死任何颜色。
 */
(function () {
  "use strict";
  if (window.__AO_MAIL_PANEL__) return;
  window.__AO_MAIL_PANEL__ = true;

  var GAP = 12;          // 与上方卡片的下间距
  var MIN_W = 288;       // 现在贴在 GIT 下方、跟 GIT 同宽（300），窄了就把发件人列收起来
  var MIN_H = 62;        // 空间实在不够时的地板
  var MAX_H = 178;       // 再高就喧宾夺主了
  var SPEED = 15;        // 滚动速度 px/s（慢到能看清主题）
  var STEP_MS = 4200;    // 降级模式：每 X 毫秒跳一行

  var box = null, head = null, cnt = null, mv = null, trk = null, foot = null;
  var items = [];
  var lastSig = "";
  var y = 0, contentH = 0, lastT = 0, rafId = 0;
  var stepTimer = 0, stepIdx = 0;
  var REDUCE = false;
  var pollSec = 60;
  var state = { ok: false, error: "", unread: 0, user: "", at: null };

  var CSS = [
    ".ao-mail{position:absolute;z-index:2;left:16px;top:560px;width:460px;box-sizing:border-box;",
    "display:grid;grid-template-rows:auto minmax(0,1fr) auto;gap:5px;padding:9px 12px 7px;",
    "pointer-events:none;overflow:hidden;",
    "background:color-mix(in srgb,var(--panel) 86%,transparent);",
    "border:1px solid var(--hair);border-left:2px solid var(--accent);",
    "text-shadow:0 0 2px var(--bg),0 0 6px var(--bg);transition:opacity .4s ease}",
    ".ao-mail.stale{opacity:.55}",
    ".ao-mail .sh{display:flex;justify-content:space-between;align-items:baseline;gap:8px;min-width:0}",
    ".ao-mail .sh b{font-size:9px;font-weight:800;letter-spacing:.12em;white-space:nowrap}",
    ".ao-mail .sh b i{font-style:normal;font-family:var(--cjk);font-weight:500;color:var(--mute);",
    "letter-spacing:.06em;margin-left:6px}",
    ".ao-mail .sh .cnt{display:flex;align-items:baseline;gap:4px;font-size:8px;color:var(--mute);",
    "white-space:nowrap;font-variant-numeric:tabular-nums}",
    ".ao-mail .sh .cnt u{text-decoration:none;font-size:9px;font-weight:800;color:var(--accent)}",
    ".ao-mail .sh .cnt u.warn{color:var(--c-hot)}",
    ".ao-mail .sh .cnt em{font-style:normal;font-family:var(--cjk)}",
    /* 视口：太多封就滚动；这里不能有滚动条，桌面层要干净 */
    ".ao-mail .mv{position:relative;overflow:hidden;min-height:0}",
    ".ao-mail .trk{position:absolute;left:0;right:0;top:0;will-change:transform}",
    ".ao-mail .mi{display:grid;grid-template-columns:34px minmax(0,64px) minmax(0,1fr);gap:7px;",
    "align-items:baseline;height:15px;line-height:15px;min-width:0}",
    // 窄版（贴在 GIT 下方、和 GIT 同宽 300px）：300 减 padding 只剩 278，
    // 硬塞「发件人」列主题就只剩半个字，所以窄版把发件人列整列收起来
    ".ao-mail.narrow .mi{grid-template-columns:32px minmax(0,1fr);gap:6px}",
    ".ao-mail.narrow .mi .fr{display:none}",
    ".ao-mail.narrow .hd .fr{display:none}",
    ".ao-mail .mi .tm{font-size:7.5px;color:var(--mute);font-variant-numeric:tabular-nums;",
    "white-space:nowrap;letter-spacing:.02em}",
    ".ao-mail .mi .fr{font-size:8px;color:var(--ink2);font-family:var(--cjk);",
    "white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
    ".ao-mail .mi .sb{font-size:9px;color:var(--ink);font-family:var(--cjk);",
    "white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
    ".ao-mail .mi.fresh .sb{color:var(--ink)}",
    ".ao-mail .mi .sb u{text-decoration:none;color:var(--accent);margin-right:3px}",
    /* 没有邮件 / 出错时的正文 */
    ".ao-mail .msg{grid-row:2;display:flex;align-items:center;gap:6px;font-size:9px;line-height:1.5;",
    "color:var(--mute);font-family:var(--cjk);overflow:hidden}",
    ".ao-mail .msg b{font-weight:800;color:var(--ink2);letter-spacing:.06em;white-space:nowrap}",
    ".ao-mail .df{border-top:1px solid var(--hair);padding-top:4px;font-size:7.5px;color:var(--mute);",
    "font-family:var(--cjk);line-height:1.45;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;",
    "font-variant-numeric:tabular-nums}",
    ".ao-mail .df.err{color:var(--c-hot)}",
    ".ao-mail.tight .sh b i{display:none}",
    "@media (max-width:1150px){.ao-mail{display:none}}",
  ].join("");

  /* ---------------- 小工具 ---------------- */

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function pad2(n) { return n < 10 ? "0" + n : "" + n; }

  /** 今天只显示时分，更早显示「月-日」，跨年再带年份 */
  function stamp(iso) {
    if (!iso) return "—";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "—";
    var now = new Date();
    var sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    if (sameDay) return pad2(d.getHours()) + ":" + pad2(d.getMinutes());
    if (d.getFullYear() === now.getFullYear()) return pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
    return String(d.getFullYear()).slice(2) + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
  }

  function clockText(iso) {
    if (!iso) return "尚未取信";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "尚未取信";
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
  }

  /** 主题里把「为自己」标记去掉，太长的自然会被 CSS 截断 */
  function tidySubject(s) {
    return String(s || "").replace(/^\s*(Re|Fw|Fwd|回复|转发)\s*[:：]\s*/gi, "").trim() || "(无主题)";
  }

  function senderName(it) {
    var n = (it.fromName || "").trim();
    if (n) return n;
    var a = (it.from || "").split("@")[0] || "";
    return a || "未知发件人";
  }

  /* ---------------- 骨架 ---------------- */

  function build() {
    box = el("div", "ao-mail");
    box.id = "aoMail";

    head = el("div", "sh");
    var t = el("b", null, "MAIL");
    t.appendChild(el("i", null, "未读邮件"));
    head.appendChild(t);
    cnt = el("span", "cnt");
    head.appendChild(cnt);

    mv = el("div", "mv");
    trk = el("div", "trk");
    mv.appendChild(trk);

    foot = el("div", "df", "等待取信…");

    box.appendChild(head);
    box.appendChild(mv);
    box.appendChild(foot);
  }

  /* ---------------- 渲染 ---------------- */

  function renderHead() {
    while (cnt.firstChild) cnt.removeChild(cnt.firstChild);
    if (!state.ok && !state.at) {
      cnt.appendChild(el("u", "warn", "!"));
      cnt.appendChild(el("em", null, state.error ? "未取到" : "连接中"));
      return;
    }
    var n = state.unread | 0;
    var u = el("u", n > 0 ? "" : null, n > 0 ? String(n) : "0");
    cnt.appendChild(u);
    cnt.appendChild(el("em", null, n > 0 ? "封未读" : "封未读"));
    if (items.length && items.length < n) {
      cnt.appendChild(el("em", null, "· 展示 " + items.length));
    }
  }

  function renderList() {
    while (trk.firstChild) trk.removeChild(trk.firstChild);
    y = 0;
    stepIdx = 0;
    trk.style.transform = "translate3d(0,0,0)";

    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var row = el("div", "mi");
      row.appendChild(el("b", "tm", stamp(it.date)));
      row.appendChild(el("span", "fr", senderName(it)));
      var sb = el("span", "sb");
      // 未读数多于展示数时，最上面一条标个小点，提示「还有更新的没放进来」
      sb.appendChild(document.createTextNode(tidySubject(it.subject)));
      row.appendChild(sb);
      trk.appendChild(row);
    }

    if (!items.length) {
      trk.style.display = "none";
      return;
    }
    trk.style.display = "";

    // 内容超过视口才复制一份做无缝循环
    requestAnimationFrame(function () {
      contentH = trk.scrollHeight;
      var viewH = mv.clientHeight;
      if (!contentH || contentH <= viewH + 1) {
        box.classList.remove("scrolling");
        stopScroll();
        return;
      }
      box.classList.add("scrolling");
      // 复制：无缝滚动靠「原件滚完立刻接克隆件」
      var frag = document.createDocumentFragment();
      for (var k = 0; k < trk.children.length; k++) frag.appendChild(trk.children[k].cloneNode(true));
      trk.appendChild(frag);
      startScroll();
    });
  }

  function renderFoot() {
    foot.classList.toggle("err", !state.ok && !!state.error);
    // 窄列（232px，跟额度卡同宽）放不下邮箱，只留时间；宽版才带账号
    var narrow = box && box.classList.contains("narrow");
    if (!state.ok && state.error) {
      var lim = narrow ? 46 : 90;
      foot.textContent = state.error.length > lim ? state.error.slice(0, lim - 2) + "…" : state.error;
      return;
    }
    var who = narrow ? "" : (state.user || "");
    foot.textContent = (who ? who + " · " : "") + "更新 " + clockText(state.at) + " · 每 " + pollSec + " 秒";
  }

  function renderAll() {
    // 先定尺寸再写 head/foot：narrow 类是在 place() 里按实测宽度挂上去的，
    // 顺序反了首屏就会按宽版拼出邮箱再被截断。
    place();
    renderHead();
    renderList();
    renderFoot();
    box.classList.toggle("stale", !state.ok && !!state.at);
    if (!items.length && state.ok) {
      if (!msgNode) {
        msgNode = el("div", "msg");
        msgNode.appendChild(el("b", null, "收件箱清爽"));
        msgNode.appendChild(document.createTextNode("没有未读邮件"));
        box.insertBefore(msgNode, foot);
      }
      mv.style.display = "none";
    } else if (msgNode) {
      msgNode.remove();
      msgNode = null;
      mv.style.display = "";
    }
    probe(true);
  }
  var msgNode = null;

  /* ---------------- 滚动 ---------------- */

  function tick(now) {
    rafId = 0;
    if (!contentH) return;
    if (!lastT) lastT = now;
    // 15px/s 的慢速滚动不需要每次 vsync 都改 DOM。限到 30fps，避免整页合成器被邮件一条动画驱到 60fps。
    if (now - lastT < 1000 / 24 - 1) { rafId = requestAnimationFrame(tick); return; }
    var dt = Math.min(0.1, (now - lastT) / 1000);
    lastT = now;
    y += SPEED * dt;
    if (y >= contentH) y -= contentH;
    trk.style.transform = "translate3d(0," + (-y).toFixed(2) + "px,0)";
    rafId = requestAnimationFrame(tick);
  }

  function step() {
    if (!contentH) return;
    var rowH = 15;
    stepIdx = (stepIdx + 1) % Math.ceil(contentH / rowH);
    y = stepIdx * rowH;
    if (y >= contentH) { y = 0; stepIdx = 0; }
    trk.style.transform = "translate3d(0," + (-y).toFixed(0) + "px,0)";
  }

  function startScroll() {
    stopScroll();
    lastT = 0;
    if (REDUCE) stepTimer = setInterval(step, STEP_MS);
    else rafId = requestAnimationFrame(tick);
  }

  function stopScroll() {
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    if (stepTimer) { clearInterval(stepTimer); stepTimer = 0; }
  }

  /* ---------------- 位置 ---------------- */

  function place() {
    if (!box) return;
    var st = document.getElementById("stage") || document.querySelector(".stage");
    if (!st) return;
    var sr = st.getBoundingClientRect();
    if (!sr.height) return;
    // 大屏皮肤会给舞台整体加 transform 缩放：gBCR 量到的是视口像素，而这里写回的
    // left/top/width/height 是舞台坐标系里的 CSS 像素，先按实际缩放比换回去。
    var k = st.offsetWidth ? sr.width / st.offsetWidth : 1;
    if (!(k > 0)) k = 1;

    // 用户要求：挂在「OPEN DESIGN 额度」卡片（#aoUsage）正下方，宽度跟它一模一样。
    // 额度卡固定在右上控件区下方（232px 列宽），邮件卡紧随其后，
    // 左缘 = 额度卡左缘、宽度 = 额度卡宽度，上下只留 GAP。
    // 皮肤按文件名注入，顺序不可控：额度卡还没挂载时就退回 GIT 下方，至少别飘着。
    var left = 16, width = MIN_W, top = 560, anchor = null;
    var usageEl = document.getElementById("aoUsage");
    var u = usageEl ? usageEl.getBoundingClientRect() : null;
    if (u && u.height) {
      anchor = u;
      left = Math.round((u.left - sr.left) / k);
      width = Math.round(u.width / k);
      top = Math.round((u.bottom - sr.top) / k + GAP);
    } else {
      var gitEl = document.getElementById("aoGit");
      var g = gitEl ? gitEl.getBoundingClientRect() : null;
      if (g && g.height) {
        anchor = g;
        left = Math.round((g.left - sr.left) / k);
        width = Math.round(g.width / k);
        top = Math.round((g.bottom - sr.top) / k + GAP);
      }
    }
    if (!anchor) {
      var anchors = ["aoUsage", "aoCalendar", "aoClock", "aoGit"]
        .map(function (id) { return document.getElementById(id); })
        .filter(Boolean);
      var L = Infinity, R = -Infinity, B = -Infinity;
      anchors.forEach(function (n) {
        var r = n.getBoundingClientRect();
        if (!r.height) return;
        if (r.left < L) L = r.left;
        if (r.right > R) R = r.right;
        if (r.bottom > B) B = r.bottom;
      });
      if (isFinite(L)) {
        left = Math.round((L - sr.left) / k);
        width = Math.max(MIN_W, Math.round((R - L) / k));
        top = Math.round((B - sr.top) / k + GAP);
      }
    }

    var avail = Math.round(sr.height / k - top - 10);
    // 右下角 .hud（STABILITY CHECK）是原生块，不能被盖上 —— 上一版就压了它 4px
    var hud = document.querySelector(".hud");
    if (hud) {
      var hr = hud.getBoundingClientRect();
      if (hr.height) avail = Math.min(avail, Math.round((hr.top - sr.top) / k - top - 8));
    }
    // #note（WORKFLOW / REVIEW STATE）也贴右下角。hud 被隐藏后它会上移，
    // 只判 hud 就会把它上面两三行压掉 —— 这里按水平相交再夹一次。
    var noteEl = document.querySelector("#note");
    if (noteEl) {
      var nr = noteEl.getBoundingClientRect();
      var vLeft = sr.left + left * k, vRight = vLeft + width * k;
      if (nr.height && nr.left < vRight && nr.right > vLeft) {
        avail = Math.min(avail, Math.round((nr.top - sr.top) / k - top - 8));
      }
    }
    var h = Math.min(MAX_H, Math.max(MIN_H, avail));
    box.classList.toggle("tight", h < 104 || avail < MIN_H);
    box.classList.toggle("narrow", width < 340);

    var sig = left + "," + top + "," + width + "," + h;
    if (sig !== lastSig) {
      lastSig = sig;
      box.style.left = left + "px";
      box.style.top = top + "px";
      box.style.width = width + "px";
      box.style.height = h + "px";
      // 高度变了要重算「够不够滚」
      if (items.length) {
        var copyH = contentH;
        contentH = 0;
        requestAnimationFrame(function () {
          contentH = trk.scrollHeight;
          if (contentH <= mv.clientHeight + 1) { stopScroll(); y = 0; trk.style.transform = "translate3d(0,0,0)"; }
          else if (!rafId && !stepTimer) startScroll();
          if (!copyH && contentH) renderList();
        });
      }
    }
  }

  /* ---------------- 自检回传 ----------------
     桌面层的窗口是 WorkerW 的子窗口，外部枚举不到、也截不到图。
     所以让面板把自己量到的东西报回桥接服务，日志里就是可核对的数字。 */

  var probeSent = 0;
  function probe(force) {
    var now = Date.now();
    if (!force && now - probeSent < 1500) return;
    probeSent = now;
    requestAnimationFrame(function () {
      try {
        var sr = (document.getElementById("stage") || document.querySelector(".stage")).getBoundingClientRect();
        var r = box.getBoundingClientRect();
        var parts = [];
        parts.push("mail=" + Math.round(r.width) + "x" + Math.round(r.height) +
          "@(" + Math.round(r.left - sr.left) + "," + Math.round(r.top - sr.top) + ")");
        // 锚点已经从 SYS 换到「OPEN DESIGN 额度」：量的是它，才能看出这一列有没有对齐
        var up = document.getElementById("aoUsage");
        if (up) {
          var ur = up.getBoundingClientRect();
          parts.push("用量=" + Math.round(ur.width) + "x" + Math.round(ur.height) +
            "@(" + Math.round(ur.left - sr.left) + "," + Math.round(ur.top - sr.top) + ")");
          parts.push("gap=" + Math.round(r.top - ur.bottom));
          parts.push("宽度一致=" + (Math.round(r.width) === Math.round(ur.width) ? "是" : "否(" + Math.round(ur.width) + ")"));
          parts.push("左缘对齐=" + (Math.round(r.left) === Math.round(ur.left) ? "是" : "否"));
        } else parts.push("用量=未挂载");
        var sys = document.getElementById("aoSys");
        if (sys) {
          var s = sys.getBoundingClientRect();
          var ovY = Math.min(r.bottom, s.bottom) - Math.max(r.top, s.top);
          var ovX = Math.min(r.right, s.right) - Math.max(r.left, s.left);
          parts.push("重叠监控=" + (ovY > 0 && ovX > 0 ? Math.round(ovY) + "px" : "无"));
        }
        parts.push("rows=" + trk.children.length + (box.classList.contains("scrolling") ? "(滚)" : "(静)"));
        parts.push("view=" + Math.round(mv.clientHeight) + " content=" + Math.round(contentH || trk.scrollHeight));
        parts.push("unread=" + state.unread + " ok=" + (state.ok ? 1 : 0));
        parts.push("stage=" + Math.round(sr.width) + "x" + Math.round(sr.height));
        // 和同屏其它卡片的高度重叠
        var others = { aoUsage: "用量", aoClock: "时钟" };
        for (var k in others) {
          var o = document.getElementById(k);
          if (!o) continue;
          var or = o.getBoundingClientRect();
          if (!or.height) continue;
          var ov = Math.min(r.bottom, or.bottom) - Math.max(r.top, or.top);
          var oh = Math.min(r.right, or.right) - Math.max(r.left, or.left);
          parts.push("重叠" + others[k] + "=" + (ov > 0 && oh > 0 ? Math.round(ov) + "px" : "无"));
        }
        var h = document.querySelector(".hud");
        if (h) {
          var hr = h.getBoundingClientRect();
          var hv = Math.min(r.bottom, hr.bottom) - Math.max(r.top, hr.top);
          var hh = Math.min(r.right, hr.right) - Math.max(r.left, hr.left);
          parts.push("重叠hud=" + (hv > 0 && hh > 0 ? Math.round(hv) + "px" : "无"));
        }
        if (items.length) parts.push("首条=" + tidySubject(items[0].subject).slice(0, 24));
        fetch("/api/mail/probe?q=" + encodeURIComponent(parts.join(" ")), { cache: "no-store" }).catch(function () {});
      } catch (e) { /* 自检不能影响显示 */ }
    });
  }

  /* ---------------- 取数 ---------------- */

  function apply(d) {
    state = {
      ok: !!d.ok,
      error: d.error || "",
      unread: d.unread | 0,
      user: d.user || "",
      at: d.at || null,
    };
    if (Array.isArray(d.items) && d.items.length) items = d.items;
    else if (d.ok) items = [];          // 成功但确实没有未读
    if (d.pollSec) pollSec = d.pollSec;
    renderAll();
  }

  function load(first) {
    fetch("/api/mail", { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(apply)
      .catch(function (e) {
        state = { ok: false, error: "取信失败：" + (e && e.message ? e.message : e), unread: 0, user: state.user, at: state.at };
        renderAll();
      })
      .then(function () {
        if (first) setTimeout(function () { load(false); }, 8000);   // 首次失败早点再试一次
      });
  }

  /* ---------------- 挂载 ---------------- */

  function mount() {
    if (box) return;
    var st = document.getElementById("stage") || document.querySelector(".stage");
    if (!st) return;

    REDUCE = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

    var s = document.createElement("style");
    s.textContent = CSS;
    document.head.appendChild(s);

    build();
    st.appendChild(box);
    place();

    window.addEventListener("resize", place);
    window.addEventListener("load", place);
    // 皮肤注入顺序不可控：每秒对一次位，SYS 卡片挪了/高度变了都能跟上
    setInterval(place, 1000);

    load(true);
    setInterval(function () { load(false); }, Math.max(15, pollSec) * 1000);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount);
  else mount();
})();
