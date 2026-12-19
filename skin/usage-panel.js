/* ============================================================================
 * AI 用量面板（Open Design 套餐额度）
 *
 * 这是一个「皮肤」文件，和上游页面（app\index.html）完全分开：
 * 宿主 AgentOpsDesk.exe 在每个新文档创建时把它注入页面，上游更新时直接覆盖
 * app\ 目录也不会丢掉它。改这里不用重新编译程序，重启大屏即可生效。
 *
 * 宿主与这个文件之间只有一条约定：
 *   宿主把查询结果写到 window.__AO_USAGE__，然后派发一个 ao-usage 事件。
 *   数据结构：
 *     { ok:true,  at:"2026-10-21T10:30:00+08:00", cmd:"…", ms:900,
 *       data:{ provider:"open-design", plan:{…}, codingPlan:{…}, account:{…} } }
 *     { ok:false, at:"…", cmd:"…", ms:900, err:"…", tail:"…" }
 *   data 就是 tools\od-usage.mjs 的原样输出。
 *
 * 字段口径（来源见 tools\od-usage.mjs 顶部注释，别自己发挥）：
 *   - codingPlan.percent 是**剩余**比例（remainingCredits / limitCredits），
 *     与火山方舟那套「已用」相反，接错会把告警色画反。
 *   - codingPlan.resetAt 是 7 天额度窗口的刷新时刻，不是订阅到期时间。
 *   - plan.periodEnd 才是订阅周期结束（billing/snapshot 的 currentPeriodEnd）。
 *   - 火山方舟（arkcli）那一路已经不用了，面板不再渲染 ARK 分组；
 *     items[] 的旧渲染路径留着，只是现在没有数据源会走它。
 * ==========================================================================*/
(function () {
  'use strict';
  if (window.__AO_USAGE_PANEL__) return;
  window.__AO_USAGE_PANEL__ = true;

  /* 颜色全部走页面自己的 CSS 变量，所以换夜间配色时面板跟着变，不用改这里 */
  var CSS = [
    ".ao-usage{position:absolute;z-index:2;left:auto;right:14px;top:170px;width:232px;box-sizing:border-box;",
    "display:grid;padding:9px 10px 8px;pointer-events:none;",
    "background:color-mix(in srgb,var(--panel) 86%,transparent);",
    "border:1px solid var(--hair);border-left:2px solid var(--accent);",
    "text-shadow:0 0 2px var(--bg),0 0 6px var(--bg),0 0 12px var(--bg);",
    "transition:opacity .5s ease,width .2s ease,top .25s ease;overflow:hidden}",
    ".ao-usage.stale{opacity:.5}",
    ".ao-usage .uh{display:flex;justify-content:space-between;align-items:baseline;gap:10px;",
    "border-bottom:1px solid var(--hair);padding-bottom:6px;margin-bottom:8px}",
    ".ao-usage .ut{font-size:9px;font-weight:800;letter-spacing:.14em;white-space:nowrap;min-width:0;overflow:hidden;text-overflow:ellipsis}",
    ".ao-usage .ut i{font-style:normal;font-family:var(--cjk);font-weight:500;color:var(--mute);",
    "letter-spacing:.06em;margin-left:6px}",
    ".ao-usage .ua{font-size:8.5px;color:var(--mute);font-variant-numeric:tabular-nums;white-space:nowrap;",
    "flex:none;max-width:56%;overflow:hidden;text-overflow:ellipsis}",
    ".ao-usage .msg{font-size:9px;color:var(--mute);font-family:var(--cjk);line-height:1.5;",
    "white-space:normal;overflow-wrap:anywhere}",       // 失败原因是给人看的，宁可折行也不许被省略号吃掉
    ".ao-usage .msg.rs{color:var(--ink2)}",             // 从命令输出里挑出来的那句原因
    ".ao-usage .msg.fix{color:var(--accent)}",          // 可执行的修复提示
    ".ao-usage .g{margin-bottom:8px}",
    ".ao-usage .g:last-of-type{margin-bottom:6px}",
    ".ao-usage .gh{display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin-bottom:4px}",
    ".ao-usage .gh b{font-size:8.5px;font-weight:800;letter-spacing:.12em;white-space:nowrap;min-width:0;overflow:hidden;text-overflow:ellipsis}",
    ".ao-usage .gh em{font-style:normal;font-size:8px;color:var(--mute);letter-spacing:.06em;",
    "font-variant-numeric:tabular-nums;white-space:nowrap}",
    // 标签列 / 条形列 / 百分比列；列间距照旧，行间距压紧，整块更紧凑
    ".ao-usage .p{display:grid;grid-template-columns:34px minmax(0,1fr) 36px;",
    "column-gap:6px;row-gap:3px;align-items:center;font-size:9px}",
    ".ao-usage .p+.p{margin-top:2px}",
    ".ao-usage .lab{color:var(--mute);letter-spacing:.06em;font-family:var(--cjk);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
    // 条子按真实百分比画；额度几乎没用时填充很短，所以底色里先铺 25/50/75% 三根
    // 极淡的定位线，让空条也看得出是个刻度盘，而不是「没画出来」。
    // 轨道底：25/50/75% 各一根极淡的定位线，空条也看得出是个刻度盘、而不是「没画出来」。
    ".ao-usage .bar{position:relative;height:7px;border:1px solid var(--hair);overflow:hidden;background:",
    "linear-gradient(var(--hair) 0 0) 25% 0/1px 100% no-repeat,",
    "linear-gradient(var(--hair) 0 0) 50% 0/1px 100% no-repeat,",
    "linear-gradient(var(--hair) 0 0) 75% 0/1px 100% no-repeat,var(--band)}",
    // 填充：整条都不透明（--ink2 → --accent），一是亮、二是任何截图路径都能完整看到长度。
    // 宽度就是百分比本身，不挂动画/过渡 —— 条形长度应当永远等于「布局事实」。
    ".ao-usage .bar span{position:absolute;left:0;top:0;bottom:0;min-width:2px;",
    "background:linear-gradient(90deg,var(--ink2),var(--accent))}",
    ".ao-usage .bar.hot span{background:linear-gradient(90deg,var(--c-line),var(--c-hot))}",
    ".ao-usage .bar::after{content:'';position:absolute;inset:0;pointer-events:none;",
    "background:repeating-linear-gradient(to right,transparent 0 3px,var(--bg) 3px 4px);opacity:.45}",
    ".ao-usage .pc{text-align:right;font-variant-numeric:tabular-nums;font-weight:500;white-space:nowrap}",
    ".ao-usage .pc.hot{color:var(--c-hot)}",
    ".ao-usage .ex{grid-column:2 / 4;display:flex;justify-content:space-between;gap:8px;",
    "font-size:8px;color:var(--mute);font-variant-numeric:tabular-nums;margin-top:1px;white-space:nowrap}",
    ".ao-usage .ex .rt{color:var(--ink2);flex:none}",
    ".ao-usage .ex span{min-width:0;overflow:hidden;text-overflow:ellipsis;flex:0 1 auto}",
    ".ao-usage .uf{border-top:1px solid var(--hair);padding-top:5px;font-size:8px;color:var(--mute);",
    "display:grid;gap:2px;font-variant-numeric:tabular-nums}",
    ".ao-usage .uf span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
    // Open Design 版：账号级数字行（没有百分比可画，就不硬塞进度条）
    ".ao-usage .kv{display:flex;justify-content:space-between;align-items:baseline;gap:8px;",
    "font-size:9px;padding:1px 0;font-variant-numeric:tabular-nums;min-width:0}",
    ".ao-usage .kv em{font-style:normal;color:var(--mute);font-family:var(--cjk);letter-spacing:.04em;",
    "min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
    ".ao-usage .kv b{font-weight:500;color:var(--ink);white-space:nowrap;flex:none}",
    ".ao-usage .gh em{min-width:0;overflow:hidden;text-overflow:ellipsis}",
    "@media (max-width:1500px){.ao-usage{right:10px}}",
    "@media (max-width:1150px){.ao-usage{display:none}}"
  ].join("");

  var PRODUCT = {
    "agent-plan": "AGENT PLAN",
    "agent-plan-team": "AGENT PLAN / TEAM",
    "coding-plan": "CODING PLAN",
    "coding-plan-team": "CODING PLAN / TEAM"
  };
  var PERIOD = { "5h": "5h", session: "时段", weekly: "周", monthly: "月" };
  var ORDER = ["5h", "session", "weekly", "monthly"];
  var STALE_MS = 15 * 60 * 1000;   // 数据超过这么久没更新，面板整体压暗

  var box = null, body = null, foot = null, atEl = null, titleEl = null;
  var live = [];       // 需要每隔几秒刷新的节点（重置倒计时）
  var lastAt = "";

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  /* ---------------- 格式化 ---------------- */

  function pad2(n) { return n < 10 ? "0" + n : String(n); }

  /** 161.2287 -> "161.2"；整数就不带小数点 */
  function num(v) {
    if (typeof v !== "number" || !isFinite(v)) return "—";
    return Math.abs(v - Math.round(v)) < 0.05 ? String(Math.round(v)) : v.toFixed(1);
  }

  function pct(v) {
    return (typeof v === "number" && isFinite(v)) ? v.toFixed(1) + "%" : "—";
  }

  function when(iso) {
    var d = new Date(iso);
    if (isNaN(d)) return "—";
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
  }

  function ago(iso) {
    var d = new Date(iso);
    if (isNaN(d)) return "";
    var s = Math.max(0, (Date.now() - d.getTime()) / 1000);
    if (s < 90) return Math.round(s) + " 秒前";
    if (s < 5400) return Math.round(s / 60) + " 分钟前";
    if (s < 172800) return Math.round(s / 3600) + " 小时前";
    return Math.round(s / 86400) + " 天前";
  }

  /** 距离窗口刷新还有多久：1h30m / 3d5h / 已刷新 */
  function remain(iso) {
    var d = new Date(iso);
    if (isNaN(d)) return "";
    var s = Math.floor((d.getTime() - Date.now()) / 1000);
    if (s <= 0) return "已刷新";
    if (s < 3600) return Math.max(1, Math.round(s / 60)) + "m";
    if (s < 86400) {
      var h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
      return h + "h" + (m ? m + "m" : "");
    }
    var dd = Math.floor(s / 86400), hh = Math.floor((s % 86400) / 3600);
    return dd + "d" + (hh ? hh + "h" : "");
  }

  function remainText(iso) {
    var t = remain(iso);
    if (!t) return "";
    return t === "已刷新" ? t : t + " 后刷新";
  }

  /* ---------------- 渲染 ---------------- */

  function oneRow(p) {
    var f = el("div", "p");
    f.appendChild(el("span", "lab", PERIOD[p.label] || p.label || "?"));

    // percent 优先用后端给的；没有才由 used/total 反算
    var v = (typeof p.percent === "number" && isFinite(p.percent))
      ? p.percent
      : (typeof p.used === "number" && typeof p.total === "number" && p.total
        ? p.used / p.total * 100 : null);

    var hot = v !== null && v >= 85;               // 快用完了：换成告警色并轻微呼吸
    var bar = el("div", "bar" + (hot ? " hot" : ""));
    var fill = el("span");
    // 长度就是百分比本身（1fr 宽度的百分之几），按真实比例，不做任何美化缩放
    if (v !== null) fill.style.width = Math.max(0, Math.min(100, v)) + "%";
    bar.appendChild(fill);
    f.appendChild(bar);
    f.appendChild(el("span", "pc" + (hot ? " hot" : ""), pct(v)));

    // 副行左边：AgentPlan 给绝对值（AFP）；CodingPlan 后端只给百分比，就明说只有百分比
    var ex = el("div", "ex");
    var left = el("span");
    if (typeof p.used === "number" && typeof p.total === "number") {
      left.textContent = num(p.used) + " / " + num(p.total) + " AFP";
    } else {
      left.textContent = "仅百分比";
    }
    var rt = el("span", "rt");
    ex.appendChild(left);
    ex.appendChild(rt);
    f.appendChild(ex);

    if (p.reset_at) {
      rt.textContent = remainText(p.reset_at);
      live.push({ node: rt, iso: p.reset_at });
    }
    return f;
  }

  function oneGroup(it) {
    var g = el("div", "g");
    var head = el("div", "gh");
    head.appendChild(el("b", null, PRODUCT[it.product] || String(it.product || "?").toUpperCase()));

    var tags = [];
    if (it.edition) tags.push(it.edition);
    if (it.tier) tags.push(it.tier);
    if (it.seat_id) tags.push(it.seat_id);
    head.appendChild(el("em", null, tags.join(" · ")));
    g.appendChild(head);

    // 桶级隔离：错误和「未订阅」都要如实说，不能拿别的桶的数据顶上
    if (it.error) { g.appendChild(el("div", "msg", String(it.error))); return g; }
    if (it.subscribed === false) { g.appendChild(el("div", "msg", "未订阅")); return g; }

    var ps = (Array.isArray(it.periods) ? it.periods : [])
      .filter(function (p) { return p && PERIOD[p.label]; })
      .sort(function (a, b) { return ORDER.indexOf(a.label) - ORDER.indexOf(b.label); });

    if (!ps.length) {
      g.appendChild(el("div", "msg", "本期没有额度记录"));
      return g;
    }
    ps.forEach(function (p) { g.appendChild(oneRow(p)); });
    return g;
  }

  /**
   * 从命令输出里挑出人能读的那句原因。
   *
   * 宿主给的是**输出末尾 200 字**（截断过、可能只是半个 JSON），所以先按 message 字段捞，
   * 捞不到再尝试整体解析；都不行才原样返回 —— 绝不把"原因"换成一句编好的话。
   */
  function reason(tail) {
    if (!tail) return "";
    var t = String(tail).trim();
    var m = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(t);
    if (m) {
      try { return JSON.parse('"' + m[1] + '"'); } catch (e) { return m[1]; }
    }
    if (/^\{[\s\S]*\}$/.test(t)) {
      try {
        var j = JSON.parse(t);
        return (j.error && j.error.message) || j.message || "";
      } catch (e) { /* 半截 JSON 解析不了，落到下面原样返回 */ }
    }
    return t;
  }

  /** 失败时给一条可执行的修复命令：这条命令的输出就是本面板唯一的数据源 */
  function fixHint() {
    var s = Array.prototype.join.call(arguments, " ").toLowerCase();
    if (/session|cookie|登录态|过期|expired|401|403|unauthor/.test(s))
      return "修复：node tools\\od-refresh.mjs --login";
    return "";
  }

  /** 金额：控制台给的是字符串，统一成 $12.34 */
  function money(v) {
    if (v === null || v === undefined || !isFinite(v)) return "—";
    var n2 = Number(v);
    var abs = Math.abs(n2);
    if (abs === 0) return "$0.00";
    return "$" + (abs >= 0.01 ? n2.toFixed(2) : n2.toFixed(4));
  }

  /** 只显示月-日，订阅周期够用了 */
  function whenShort(iso) {
    var t = Date.parse(iso);
    if (!isFinite(t)) return "—";
    var d2 = new Date(t);
    return pad2(d2.getMonth() + 1) + "-" + pad2(d2.getDate());
  }

  function kv(k, v) {
    var row = el("div", "kv");
    row.appendChild(el("em", null, k));
    row.appendChild(el("b", null, v));
    return row;
  }

  /**
   * Open Design 面板。
   *
   * 数据形状：一个订阅 + 一个 Coding Plan 额度池 + 一组账号级美元数字。所以这里
   * 只画一根进度条（唯一带百分比的额度），其余用数字行——没有百分比却硬画一根
   * 空条，比不画更容易误读成「额度空了」。百分比口径是**剩余**，不是已用。
   */
  function renderOD(raw, d) {
    if (titleEl) {
      titleEl.textContent = "";
      titleEl.appendChild(document.createTextNode("OPEN DESIGN"));
      titleEl.appendChild(el("i", null, "额度"));
    }
    var stale = false;

    var p = raw.plan || {};
    var g1 = el("div", "g");
    var gh1 = el("div", "gh");
    gh1.appendChild(el("b", null, (p.tier || "—").toUpperCase()));
    var meta = [];
    if (p.interval === "monthly") meta.push("月付");
    else if (p.interval) meta.push(String(p.interval));
    if (p.periodEnd) meta.push("至 " + whenShort(p.periodEnd));
    gh1.appendChild(el("em", null, meta.join(" · ") || "—"));
    g1.appendChild(gh1);
    if (p.cancelAtPeriodEnd) g1.appendChild(el("div", "msg", "已取消续订，到期转按量"));
    if (p.status && p.status !== "active") g1.appendChild(el("div", "msg rs", "订阅状态：" + p.status));
    body.appendChild(g1);

    var cp = raw.codingPlan;
    var g2 = el("div", "g");
    // 组头省掉了：「CODING PLAN / 7 天额度」那一行是纯重复，而面板从 392 起、
    // HUD 在 714，可用只有 322px —— 省掉这一行正好把高度压回去。
    // 周期直接写进行的标签列。
    if (cp && typeof cp.percent === "number") {
      var left = Math.max(0, Math.min(100, cp.percent));
      var low = left <= 15;                       // 剩余不多：换告警色
      var rowP = el("div", "p");
      rowP.appendChild(el("span", "lab", "7天"));
      var bar = el("div", "bar" + (low ? " hot" : ""));
      var fill = el("span");
      fill.style.width = left + "%";
      bar.appendChild(fill);
      rowP.appendChild(bar);
      rowP.appendChild(el("span", "pc" + (low ? " hot" : ""), pct(left)));
      var ex = el("div", "ex");
      var note = el("span");
      if (cp.ageMin !== null && cp.ageMin > 45) {
        note.textContent = "数据 " + (cp.ageMin >= 60 ? Math.round(cp.ageMin / 60) + " 小时" : cp.ageMin + " 分") + "前";
        stale = true;
      }
      var rt = el("span", "rt");
      ex.appendChild(note);
      ex.appendChild(rt);
      rowP.appendChild(ex);
      g2.appendChild(rowP);
      if (cp.resetAt) { rt.textContent = remainText(cp.resetAt); live.push({ node: rt, iso: cp.resetAt }); }
      else if (cp.resetText) rt.textContent = cp.resetText;
    } else {
      g2.appendChild(el("div", "msg", "没有 Coding Plan 额度数据"));
      stale = true;
    }
    body.appendChild(g2);

    // 「额度 · 消耗」（余额 / 套餐 / 充值 / 今日 / 累计）按需求不展示，面板只留额度本体。
    // 数据本身仍在 od-usage.mjs 的输出里（balance / consumption），要恢复就把这一段接回来；
    // money() 与 kv() 两个函数保留着，就是给这一步用的。

    foot.textContent = "";
    var who = [];
    if (raw.account && raw.account.name) who.push(String(raw.account.name));
    if (p.tier) who.push(String(p.tier));
    foot.appendChild(el("span", null, who.join(" · ") || "—"));
    var line2 = [];
    if (d && d.at) line2.push("更新 " + when(d.at));
    if (d && d.ms) line2.push(d.ms + "ms");
    foot.appendChild(el("span", null, line2.join(" · ")));

    box.classList.toggle("stale", stale);
    tickAll();
    place();
  }

  function render() {
    if (!box || !body) return;
    var d = window.__AO_USAGE__;
    lastAt = d && d.at ? d.at : "";
    body.textContent = "";
    live = [];

    if (!d) {
      body.appendChild(el("div", "msg", "正在读取套餐用量…"));
      foot.textContent = "";
      return;
    }

    var raw = d.data || {};
    if (!d.ok) {
      body.appendChild(el("div", "msg", "查询失败：" + (d.err || "未知错误")));
      // 命令失败时原因常混在输出末尾（截断过、可能只是半个 JSON），
      // 所以挑出能读的那句、必要时再给一条可执行的修复命令。
      var why = reason(d.tail);
      if (why) body.appendChild(el("div", "msg rs", why));
      var fix = fixHint(d.err, why, d.tail);
      if (fix) body.appendChild(el("div", "msg fix", fix));
      foot.textContent = d.cmd || "";
      tickAll();
      return;
    }

    // Open Design 走自己的装配：它没有 periods[]，只有订阅 + 一个额度池 + 账号级数字
    if (raw && raw.provider === "open-design") { renderOD(raw, d); return; }

    var items = Array.isArray(raw.items) ? raw.items : [];
    if (!items.length) body.appendChild(el("div", "msg", "当前身份下没查到你订阅的套餐"));
    items.forEach(function (it) { body.appendChild(oneGroup(it)); });

    // 页脚两块：上一行「这是谁」，下一行「哪个档案 + 这次查询耗时」。
    // 面板收窄到与时间看板同宽后，四段挤不到一行 —— 拆两行，比让省略号吃掉半截数字老实。
    var v = raw.viewer || {};
    var who = [];
    if (v.auth_method) who.push(String(v.auth_method).toUpperCase());
    if (v.user_name) who.push(String(v.user_name));
    var tail = [];
    if (v.profile) tail.push(String(v.profile));
    if (d.ms) tail.push(d.ms + "ms");
    foot.textContent = "";
    foot.appendChild(el("span", null, who.join(" · ") || "—"));
    if (tail.length) foot.appendChild(el("span", null, tail.join(" · ")));

    tickAll();
    place();   // 内容换了高度就重算居中位置（重新量，不能沿用挂载时的空高度）
  }

  /** 只更新会随时间变的东西（时间戳、倒计时、过期变暗），不重建 DOM，避免条形重播动画 */
  function tickAll() {
    var d = window.__AO_USAGE__;
    if (!d || !box) return;
    if (atEl) {
      // 这里只放到「时刻 · 新鲜度」：收窄到跟时间看板同宽后，三段一起放不下，
      // 查询耗时挪到页脚第二行（那里本来就有一行档案，拼在一起反而更顺）。
      atEl.textContent = d.at ? when(d.at) + " · " + ago(d.at) : "—";
    }
    var old = d.at ? (Date.now() - Date.parse(d.at)) > STALE_MS : true;
    box.classList.toggle("stale", !!old);
    live.forEach(function (n) { n.node.textContent = remainText(n.iso); });
  }

  /* ---------------- 挂载 ---------------- */

  /**
   * 贴到右上角时间看板的正下方：宽度、右缘都跟时间看板对齐，两块看起来像一列。
   *
   * 所以不能各写各的偏移量 —— 时钟每次重排（窗口尺寸、控件区里数据源名字变长导致宽度变化）
   * 都会派发 ao-clock，这里跟着重排。时钟还没挂上时先按控件区对齐，等它出现再纠正。
   *
   * 插了日历卡片之后，这一列变成 .ctls → 时钟 → 日历 → 用量，
   * 所以锚点优先取日历（它本身已经贴着时钟），日历不在时再退回时钟。
   * 日历每次重排会派发 ao-calendar，这里同样跟着重排。
   */
  function place() {
    if (!box || !box.parentElement) return;
    var stage = box.parentElement;
    var sr = stage.getBoundingClientRect();
    var host = document.getElementById("aoCalendar")
      || document.getElementById("aoClock")
      || document.querySelector(".stage .ctls") || document.querySelector(".ctls");
    if (!host) return;
    var r = host.getBoundingClientRect();
    if (!r.height) return;
    box.style.left = "auto";                       // 只让 right 生效，避免 left/right 同时约束
    box.style.top = Math.round(r.bottom - sr.top) + 10 + "px";
    box.style.right = Math.round(sr.right - r.right) + "px";
    // 宽度跟「列宽」走，不跟宿主实测宽：宿主要是时钟（已经跨到 GIT 那一列），
    // 直接照抄就会把本卡撑到 GIT 上方去。__AO_CLOCK_COLW__ 由 clock-panel 写。
    box.style.width = Math.max(232, Math.round(window.__AO_CLOCK_COLW__ || r.width)) + "px";
  }

  function mount() {
    var stage = document.querySelector(".stage");
    if (!stage) return false;
    if (document.getElementById("aoUsage")) return true;

    var st = document.getElementById("ao-usage-css");
    if (!st) {
      st = el("style");
      st.id = "ao-usage-css";
      st.textContent = CSS;
      (document.head || document.documentElement).appendChild(st);
    }

    box = el("div", "ao-usage");
    box.id = "aoUsage";

    var uh = el("div", "uh");
    var ut = el("span", "ut");
    titleEl = ut;
    ut.appendChild(document.createTextNode("AI USAGE"));
    ut.appendChild(el("i", null, "用量 · 套餐"));
    atEl = el("span", "ua", "—");
    uh.appendChild(ut);
    uh.appendChild(atEl);

    body = el("div");
    foot = el("div", "uf");

    box.appendChild(uh);
    box.appendChild(body);
    box.appendChild(foot);
    stage.appendChild(box);

    place();
    window.addEventListener("resize", place);
    window.addEventListener("ao-clock", place);   // 时间看板重排时跟着重排（宽度/右缘要一致）
    window.addEventListener("ao-calendar", place); // 日历插在中间，它的底边才是本卡片的锚点
    render();
    return true;
  }

  function boot() {
    if (!mount()) return;
    window.addEventListener("ao-usage", render);
    // 兜底轮询：宿主推数据时如果事件没被接到（或页面刚加载完），这里也能补上
    setInterval(function () {
      var d = window.__AO_USAGE__;
      if (d && d.at !== lastAt) render();
      else tickAll();
    }, 5000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
