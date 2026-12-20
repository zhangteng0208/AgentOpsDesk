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
 *   data 就是宿主按 config.json 的 UsageCmd 跑出来那条命令的原样输出。
 *
 * 字段口径（来源见数据源脚本顶部注释，别自己发挥）：
 *   - codingPlan.percent 是**剩余**比例（remainingCredits / limitCredits），
 *     与「已用」口径相反，接错会把告警色画反。
 *   - codingPlan.resetAt 是 7 天额度窗口的刷新时刻，不是订阅到期时间。
 *   - plan.periodEnd 才是订阅周期结束（billing/snapshot 的 currentPeriodEnd）。
 *   - 皮肤只认形状、不认厂商：换数据源改宿主那边的 UsageCmd，这里按 provider 分支；
 *     不认识的形状就明说「不认识」，绝不硬套成一张看着像额度的图。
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

  /**
   * 失败时给一条可执行的修复命令。
   *
   * 不在这里记任何厂商的命令：数据源自己会在报错里写 "please run `xxx`" 或
   * "请运行 `xxx`"，把反引号里那句捞出来就是最准的修复方式；捞不到就不给，
   * 免得像以前那样在皮肤里留一条早就作废的硬编码命令。
   */
  function fixHint(d) {
    var s = [d && d.err, d && d.tail].filter(Boolean).join(" ");
    var m = /(?:please run|请运行|请执行|run)\s*`([^`\n]{2,120})`/i.exec(s);
    if (m) return "修复：" + m[1].trim();
    m = /`([^`\n]{2,120})`/.exec(s);          // 报错里只带了反引号命令，也认
    if (m) return "修复：" + m[1].trim();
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
   * 本机 DSH 用量面板。
   *
   * 数据形状：今日的工具调用 / 消息 / 会话数 + 工具榜 + 工作区分布，全部来自本机
   * 会话日志，不联网。这里没有「额度」这个概念，所以一根进度条都不画——把调用次数
   * 画成百分比会让人误读成剩余额度。工具榜用条形只是因为那是相对量，条长 = 占榜首比例。
   */
  function renderDSH(raw, d) {
    if (titleEl) {
      titleEl.textContent = "";
      titleEl.appendChild(document.createTextNode("AI USAGE"));
      titleEl.appendChild(el("i", null, "今日用量"));
    }
    var tot = raw.totals || {};
    var stale = false;

    var g1 = el("div", "g");
    var gh = el("div", "gh");
    gh.appendChild(el("b", null, "今日"));
    gh.appendChild(el("em", null, raw.day ? String(raw.day).slice(5) + " · 本机日志" : "本机日志"));
    g1.appendChild(gh);
    g1.appendChild(kv("工具调用", String(tot.calls != null ? tot.calls : 0)));
    g1.appendChild(kv("消息", String(tot.msgs != null ? tot.msgs : 0)));
    var extra = "会话 " + (tot.sessions != null ? tot.sessions : 0);
    if (tot.turns) extra += " · 轮次 " + tot.turns;
    if (tot.failed) extra += " · 失败 " + tot.failed;
    g1.appendChild(el("div", "msg rs", extra));
    body.appendChild(g1);

    var g2 = el("div", "g");
    var top = Array.isArray(raw.top) ? raw.top.filter(function (x) { return x && x[0]; }) : [];
    if (top.length) {
      var max = Math.max.apply(null, top.map(function (x) { return Number(x[1]) || 0; })) || 1;
      for (var i = 0; i < top.length && i < 4; i++) {
        var name = String(top[i][0]);
        var n = Number(top[i][1]) || 0;
        var row = el("div", "p");
        row.appendChild(el("span", "lab", name.length > 7 ? name.slice(0, 7) : name));
        var bar = el("div", "bar");
        var fill = el("span");
        fill.style.width = Math.round((n / max) * 100) + "%";
        bar.appendChild(fill);
        row.appendChild(bar);
        row.appendChild(el("span", "pc", String(n)));
        g2.appendChild(row);
      }
    } else {
      g2.appendChild(el("div", "msg", "今天还没有工具调用"));
      stale = true;
    }
    body.appendChild(g2);

    foot.textContent = "";
    var ws = raw.workspaces && raw.workspaces[0];
    foot.appendChild(el("span", null, ws ? String(ws.name) + (raw.workspaces.length > 1 ? " 等 " + raw.workspaces.length + " 个" : "") : "—"));
    var line2 = [];
    if (d && d.at) line2.push("更新 " + when(d.at));
    if (d && d.ms) line2.push(d.ms + "ms");
    foot.appendChild(el("span", null, line2.join(" · ")));

    box.classList.toggle("stale", stale);
    tickAll();
    place();
  }

  /**
   * 一根额度行：标签 + 进度条（按**剩余**百分比画）+ 百分比 + 重置倒计时/剩余金额。
   * 按剩余画是跟着控制台口径——同一个数字在两个界面不该有相反的观感。
   */
  function quotaRow(label, percent, resetAt, remainUsd, limitUsd) {
    var left = Math.max(0, Math.min(100, percent));
    var low = left <= 15;                         // 剩余不多：换告警色
    var row = el("div", "p");
    row.appendChild(el("span", "lab", label));
    var bar = el("div", "bar" + (low ? " hot" : ""));
    var fill = el("span");
    fill.style.width = left + "%";
    bar.appendChild(fill);
    row.appendChild(bar);
    row.appendChild(el("span", "pc" + (low ? " hot" : ""), pct(left)));
    var ex = el("div", "ex");
    var note = el("span");
    if (typeof remainUsd === "number" && isFinite(remainUsd)) {
      note.textContent = money(remainUsd) + (typeof limitUsd === "number" && isFinite(limitUsd) ? " / " + money(limitUsd) : " 余");
    }
    var rt = el("span", "rt");
    ex.appendChild(note);
    ex.appendChild(rt);
    row.appendChild(ex);
    if (resetAt) {
      var t = Date.parse(resetAt);
      if (isFinite(t)) { rt.textContent = remainText(resetAt); live.push({ node: rt, iso: resetAt }); }
      else rt.textContent = String(resetAt);
    }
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
    var wins = cp && Array.isArray(cp.windows)
      ? cp.windows.filter(function (w) { return w && typeof w.percent === "number"; })
      : [];
    if (wins.length) {
      // 多个窗口（5 小时 / 7 天）各给一行：最紧的那个排最前，一眼看到会先卡住谁
      wins.slice().sort(function (a, b) { return a.percent - b.percent; }).forEach(function (w) {
        g2.appendChild(quotaRow(w.label || "窗口", w.percent, w.resetAt, w.remainingUsd, w.limitUsd));
      });
    } else if (cp && typeof cp.percent === "number") {
      g2.appendChild(quotaRow(cp.label || "额度", cp.percent, cp.resetAt || cp.resetText, null, null));
    } else {
      g2.appendChild(el("div", "msg", "没有 Coding Plan 额度数据"));
      stale = true;
    }
    if (cp && typeof cp.ageMin === "number" && cp.ageMin > 45) {
      g2.appendChild(el("div", "msg rs",
        "数据 " + (cp.ageMin >= 60 ? Math.round(cp.ageMin / 60) + " 小时" : cp.ageMin + " 分") + "前"));
      stale = true;
    }
    body.appendChild(g2);

    // 钱包余额：没有窗口数据时（只用 API Key）这是唯一能给出的真实数字
    if (raw.wallet && typeof raw.wallet.balanceUsd === "number" && isFinite(raw.wallet.balanceUsd)) {
      var gw = el("div", "g");
      gw.appendChild(kv("钱包", money(raw.wallet.balanceUsd)));
      if (p.periodEnd) gw.appendChild(kv("周期至", whenShort(p.periodEnd)));
      body.appendChild(gw);
    }
    if (raw.note) body.appendChild(el("div", "msg rs", String(raw.note)));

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
      // 没配数据源：卡片照挂，但说清是「没接」而不是「正在读」——后者看着像卡死。
      // 接一条命令就自动变成正常额度图，不用改代码。
      if (window.__AO_USAGE_NOSRC__) {
        body.appendChild(el("div", "msg", "未接数据源"));
        body.appendChild(el("div", "msg rs", "config.json 的 UsageCmd 为空：填一条输出额度 JSON 的命令即可"));
        foot.textContent = "UsageCmd 未配置";
        tickAll();
        return;
      }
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
      var fix = fixHint(d);
      if (fix) body.appendChild(el("div", "msg fix", fix));
      foot.textContent = d.cmd || "";
      tickAll();
      return;
    }

    // 目前只有一种形状：订阅 + 一个额度池 + 账号级数字
    if (raw && raw.provider === "open-design") { renderOD(raw, d); return; }
    if (raw && raw.provider === "dsh-local") { renderDSH(raw, d); return; }

    // 不认识的形状：说实话，别硬画。多半是 UsageCmd 换了数据源、这块皮肤还没跟上。
    body.appendChild(el("div", "msg",
      "不认识的数据形状：" + (raw && raw.provider ? String(raw.provider) : "没写 provider")));
    foot.textContent = d.cmd || "";
    tickAll();
    place();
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
