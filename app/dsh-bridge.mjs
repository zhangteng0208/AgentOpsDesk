/**
 * Agent Ops 调度大屏 —— 多数据源桥。
 *
 * 支持三种来源，页面右上角可切换（也支持 ?source=codex 这种锁死写法）：
 *   dsh    DeepSeek Harness   ~/.dsh/sessions/<工作区>/<会话>/session.v4.jsonl.zstd
 *   codex  OpenAI Codex       ~/.codex/sessions/**、~/.codex/archived_sessions/**
 *   claude Claude Code        ~/.claude/projects/<工作区>/<sessionId>.jsonl
 *   all    以上合并
 *
 * 全部只读，不改任何工具的数据。
 *
 *   node dsh-bridge.mjs                    # http://127.0.0.1:8778
 *   PORT=9000 ACTIVE_MIN=120 node dsh-bridge.mjs
 *   SOURCE=codex node dsh-bridge.mjs       # 默认打开 codex
 *   OPEN=1 node dsh-bridge.mjs             # 服务就绪后自动打开浏览器
 *   TOKEN=xxx node dsh-bridge.mjs          # 给接口加访问令牌
 *   ALLOW_ORIGIN=https://a.com node dsh-bridge.mjs   # 允许跨域读取（默认不允许）
 *   DEBUG=1 node dsh-bridge.mjs            # 开 /api/agent-ops/debug
 *
 * 安全默认值：只监听 127.0.0.1；校验 Host/Origin，挡 DNS rebinding；
 * 不返回任何 CORS 头；调试接口默认关闭且不返回绝对路径。
 */
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join, basename, delimiter, dirname } from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createLive, createCodes, buildState } from './lib/core.mjs';
import { fetchUnread } from './lib/imap.mjs';
import * as srcDsh from './sources/dsh.mjs';
import * as srcCodex from './sources/codex.mjs';
import * as srcClaude from './sources/claude.mjs';

/* 服务是从哪个目录起的 —— 页面永远用这个目录里的 index.html，容易搞混，所以到处报一下 */
const SERVED_DIR = process.cwd();
const SERVED_NAME = basename(SERVED_DIR);

const PORT = Number(process.env.PORT || 8778);
const ACTIVE_MIN = Number(process.env.ACTIVE_MIN || 45);
const ACTIVE_MS = ACTIVE_MIN * 60_000;
/* 工作区（hub）用更宽的窗口：五个槽位要都有归属，而且工作区身份本来就该是「最近用过」
   而不是「现在在忙」。智能体与任务仍按 ACTIVE_MIN 取，避免陈旧会话挤满右栏。 */
const WS_MIN = Number(process.env.WS_MIN || 2880);
const WS_MS = Math.max(ACTIVE_MS, WS_MIN * 60_000);
const MAX_AGENTS = Number(process.env.MAX_AGENTS || 12);
const MAX_TASKS = 240;
const WANT_SOURCE = String(process.env.SOURCE || '').trim();
const OPEN_BROWSER = process.env.OPEN === '1';

/* ---------------- 数据源 ---------------- */

const globalLive = createLive();   // all 模式用的大池子
/* 每个视图（dsh / codex / claude / all）各用一本编号。
   共用一本的话，查 A 源时会把 B 源释放掉，切回去编号就变空了。 */
const codeBooks = new Map();
const codesFor = id => {
  if (!codeBooks.has(id)) codeBooks.set(id, createCodes());
  return codeBooks.get(id);
};
/* 进程实例标识：后端一重启序号就从 1 开始，前端靠它判断该不该重置游标 */
const EPOCH = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
let defaultSource = 'dsh';

function makeEntry(mod, opts) {
  const live = createLive();
  const sink = {
    live,
    push: (item, sid, name) => { live.push(item, sid, name); globalLive.push(item, sid, name); },
  };
  const src = mod.create({ ...opts, live: sink });
  return { src, live };
}

/* 环境变量里给的目录：支持 ~ 开头，支持用系统分隔符（Windows 是 ;）给多个 */
function expandDir(s) {
  const t = String(s || '').trim();
  if (!t) return '';
  if (t === '~') return homedir();
  if (t.startsWith('~')) return join(homedir(), t.slice(1).replace(/^[\\/]+/, ''));
  return t;
}
function envDirs(name, fallback) {
  const raw = String(process.env[name] || '').trim();
  if (!raw) return fallback;
  const list = raw.split(delimiter).map(expandDir).filter(Boolean);
  return list.length ? list : fallback;
}
function envPath(name, fallback) { return envDirs(name, [fallback])[0]; }

const entries = [
  makeEntry(srcDsh, { root: envPath('DSH_SESSIONS', join(homedir(), '.dsh', 'sessions')), activeMs: WS_MS }),
  makeEntry(srcCodex, {
    roots: envDirs('CODEX_SESSIONS', [
      join(homedir(), '.codex', 'sessions'),
      join(homedir(), '.codex', 'archived_sessions'),
    ]),
    activeMs: ACTIVE_MS,
  }),
  makeEntry(srcClaude, { root: envPath('CLAUDE_PROJECTS', join(homedir(), '.claude', 'projects')), activeMs: ACTIVE_MS }),
];

const byId = new Map(entries.map(e => [e.src.id, e]));

/** @param {boolean} withPath 只有调试接口才给绝对路径 */
function sourceInfo(withPath) {
  return entries.map(({ src }) => {
    const available = src.available();
    const st = available ? src.stats() : { sessions: 0, active: 0, files: 0 };
    const o = {
      id: src.id, name: src.name, note: src.note,
      available: st.sessions > 0 ? true : available,
      sessions: st.sessions, active: st.active, running: st.running || 0, files: st.files,
    };
    if (withPath) o.path = src.path;
    return o;
  });
}

function pickSource(requested) {
  const want = String(requested || '').trim();
  if (want === 'all') return 'all';
  if (want && byId.has(want)) return want;
  return defaultSource;
}

/* 只看指定目录的 DSH 会话：dsh-only.txt 写一个 cwd 子串（不区分大小写）就锁定，
   文件不存在或为空 = 不过滤（默认）。改文件不用重启，下一次轮询就生效。 */
const ONLY_CWD_FILE = join(SERVED_DIR, 'dsh-only.txt');
let onlyCwdCache = { at: 0, v: '' };
function onlyCwd() {
  if (Date.now() - onlyCwdCache.at < 2000) return onlyCwdCache.v;
  let v = '';
  try { v = readFileSync(ONLY_CWD_FILE, 'utf8').trim().toLowerCase(); } catch { v = ''; }
  onlyCwdCache = { at: Date.now(), v };
  return v;
}

/* 数据源下拉里的会话数：codex/claude 目录加起来两百多个文件，每 3 秒轮询都全量扫一遍纯属浪费。
   30 秒缓存一次，够用；真要看最新数字，切一次源就会重算。 */
let srcInfoAt = 0, srcInfoData = null;
function sourceListCached() {
  const now = Date.now();
  if (!srcInfoData || now - srcInfoAt > 30_000) { srcInfoData = sourceInfo(false); srcInfoAt = now; }
  return srcInfoData;
}

function stateFor(sourceId) {
  const list = sourceId === 'all' ? entries.map(e => e.src) : [byId.get(sourceId).src];
  const only = onlyCwd();
  const sessions = [];
  for (const s of list) {
    for (const x of s.sessions()) {
      if (only && !String(x.cwd || '').toLowerCase().includes(only)) continue;
      sessions.push(x);
    }
  }
  const live = sourceId === 'all' ? globalLive : byId.get(sourceId).live;
  const st = buildState({
    sessions, live, codes: codesFor(sourceId),
    activeMs: ACTIVE_MS, wsMs: WS_MS, maxAgents: MAX_AGENTS, maxTasks: MAX_TASKS,
    servedFrom: SERVED_NAME, source: sourceId,
  });
  st.sourceList = sourceListCached();
  st.epoch = EPOCH;
  return st;
}

function eventsFor(sourceId, after) {
  const live = sourceId === 'all' ? globalLive : byId.get(sourceId).live;
  const book = codesFor(sourceId);
  const n = Number.isFinite(after) ? Math.max(0, after) : 0;
  return live.since(n).map(e => {
    // 会话编号按当前上墙结果实时解析。all 模式下 sid 可能重名，取不到就留空。
    let agent = '';
    if (sourceId === 'all') {
      for (const k of byId.keys()) { const c = book.get(`${k}:${e.sid}`); if (c) { agent = c; break; } }
    } else {
      agent = book.get(`${sourceId}:${e.sid}`);
    }
    return { seq: e.seq, verb: e.verb, task_name: e.task_name, kind: e.kind, name: e.name, agent, ok: e.ok !== false };
  });
}

/* ---------------- 邮件（IMAP 只读） ----------------

   凭据不写在源码里，也不进前端：只放在仓库根的 mail.json（或用 MAIL_CONFIG 指路）。
   接口只吐「发件人 / 主题 / 日期」，密码永远不出这台机器、也不出这个进程。

   取信用 EXAMINE + BODY.PEEK：只读打开收件箱、只读头部，不会把任何邮件标成已读。
   结果带 TTL 缓存，页面轮询不等于每次都登录 IMAP（Gmail 对频繁登录会限速）。
*/

const MAIL_CFG_PATH = process.env.MAIL_CONFIG || join(SERVED_DIR, '..', 'mail.json');
let mailCfgCache = { mtimeMs: -1, cfg: null };

async function readMailCfg() {
  try {
    const st = await stat(MAIL_CFG_PATH);
    if (st.mtimeMs !== mailCfgCache.mtimeMs) {
      mailCfgCache = { mtimeMs: st.mtimeMs, cfg: JSON.parse(await readFile(MAIL_CFG_PATH, 'utf8')) };
    }
    return mailCfgCache.cfg;
  } catch {
    return null;                       // 没有配置文件 = 没启用，不算错误
  }
}

/* 最后一次结果。取信失败时保留上次的条目，只把 ok / error 换掉，
   这样网络抖一下不会把已经滚起来的列表清空。 */
let mailState = { ok: false, at: null, unread: 0, items: [], error: '等待首次取信', user: '' };
let mailBusy = null;
let mailLastTry = 0;
let mailServedOnce = false;            // 第一次被页面取用 = 前端面板确实挂上了

function mailTtlMs(cfg) {
  return Math.max(30, Math.min(1800, Number((cfg && cfg.ttlSec) || 120))) * 1000;
}

function refreshMail(cfg, force) {
  const ttl = mailTtlMs(cfg);
  // 缓存还新鲜就不碰网络
  if (!force && mailState.at && Date.now() - mailLastTry < ttl) return Promise.resolve(mailState);
  if (mailBusy) return mailBusy;       // 并发请求合并成一次登录

  mailLastTry = Date.now();
  mailBusy = (async () => {
    try {
      const r = await fetchUnread({
        user: cfg.user, pass: cfg.pass, host: cfg.host, port: cfg.port,
        mailbox: cfg.mailbox, limit: cfg.limit,
        proxy: cfg.proxy, retries: cfg.retries,
      });
      mailState = {
        ok: true, at: new Date().toISOString(), error: null,
        user: cfg.user, unread: r.unread, exists: r.exists,
        items: r.items, mailbox: r.mailbox,
        route: r.route, addr: r.addr,     // 直连就报命中的 IP，走代理就报代理地址
      };
      console.log(`[mail] ${r.unread} 封未读（共 ${r.exists} 封），取回 ${r.items.length} 条 · ` +
        (r.route === 'direct' ? `直连 ${r.addr}` : `经代理 ${r.route}`));
    } catch (err) {
      const msg = (err && err.message) || String(err);
      mailState = { ...mailState, ok: false, error: msg, user: cfg.user, at: mailState.at };
      console.warn('[mail] 取信失败:', msg);
    } finally {
      mailBusy = null;
    }
    return mailState;
  })();
  return mailBusy;
}

/* ============================================================================
 * 企业微信来消息提醒（只读）
 *
 * 为什么是这个方案：企业微信是自绘界面，UI Automation 整窗只能拿到 2 个 Panel，
 * 读不到会话列表和未读数；托盘/任务栏的可访问名称里也不带条数（都实测过）。
 * 所以改用一个必然成立的信号——任务栏按钮上的未读红点：它由系统绘制，
 * 窗口最小化、被遮挡、未聚焦时都成立。检测器是独立的 PowerShell 常驻进程
 * （tools/wecom-watch.ps1），每 ~0.8 秒截 44x42 的小图数红色像素，
 * 再叠加「该进程新增可见顶层窗口」「主窗口标题变化」两个旁证。
 *
 * 桥这里只做三件事：守护那个进程、把它的 JSON 行变成状态、按 seq 让前端取告警。
 * 不读消息内容、不碰聊天记录、不注入目标进程。
 * ==========================================================================*/

const WECOM_CFG_PATH = process.env.WECOM_CONFIG || join(SERVED_DIR, '..', 'wecom.json');
const WECOM_SCRIPT = process.env.WECOM_SCRIPT || join(SERVED_DIR, '..', 'tools', 'wecom-watch.ps1');
const WECOM_OCR = process.env.WECOM_OCR || join(SERVED_DIR, '..', 'tools', 'wecom-ocr.ps1');
const WECOM_CROP = process.env.WECOM_CROP || join(SERVED_DIR, '..', 'tools', 'wecom-crop.ps1');

let wecomCfg = null, wecomCfgAt = 0;
let wecomProc = null, wecomRestarts = 0, wecomNextTry = 0, wecomStopping = false;
let ocrBusy = null;

/** 进前端的状态；seq 每告警一次 +1，前端据此判断「有新告警」 */
let wecomState = {
  ok: false, enabled: false, watching: false, pid: 0,
  badge: -1, base: -1, popups: 0, fresh: 0, title: '',
  unread: 0, seq: 0, at: null, src: null, note: '未启动', text: '', textAt: null,
};

async function readWecomCfg() {
  try {
    const st = await stat(WECOM_CFG_PATH);
    if (wecomCfg && st.mtimeMs === wecomCfgAt) return wecomCfg;
    const raw = await readFile(WECOM_CFG_PATH, 'utf8');
    const j = JSON.parse(raw.replace(/^\uFEFF/, ''));
    wecomCfg = {
      enabled: j.enabled !== false,
      intervalMs: Math.max(300, Math.min(5000, Number(j.intervalMs || 800))),
      debounceSec: Math.max(3, Math.min(120, Number(j.debounceSec || 8))),
    };
    wecomCfgAt = st.mtimeMs;
    return wecomCfg;
  } catch {
    if (!wecomCfg) wecomCfg = { enabled: true, intervalMs: 800, debounceSec: 8 };
    return wecomCfg;
  }
}

function wecomHandle(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.t === 'hello') {
    wecomState = { ...wecomState, ok: true, watching: false, note: '检测器已启动' };
    return;
  }
  if (msg.t === 'state') {
    wecomState = {
      ...wecomState,
      ok: true,
      pid: msg.pid ?? wecomState.pid,
      badge: msg.pills ?? msg.badge ?? wecomState.badge,
      base: msg.base ?? wecomState.base,
      pills: msg.pills ?? wecomState.pills,
      rail: msg.rail ?? wecomState.rail,
      rows: msg.rows ?? wecomState.rows,
      diff: msg.diff ?? wecomState.diff,
      busy: msg.busy ?? wecomState.busy,
      iconic: msg.iconic ?? wecomState.iconic,
      popups: msg.popups ?? wecomState.popups,
      fresh: msg.fresh ?? wecomState.fresh,
      title: msg.title || wecomState.title,
      watching: msg.watched !== false,
      note: msg.note || (msg.watched === false ? '企业微信未运行'
        : (msg.iconic === true ? '窗口已最小化：只能响铃，取不到内容' : '监听中')),
    };
    return;
  }
  if (msg.t === 'obs') {
    // 没有告警但有明显变化：留痕，方便事后查「来消息那一刻什么在动」
    console.log(`[wecom] 观察 pills=${msg.pills}（前 ${msg.prevPills}）diff=${msg.diff} busy=${msg.busy} focused=${msg.focused}`);
    return;
  }
  if (msg.t === 'alert') {
    wecomState = {
      ...wecomState,
      ok: true,
      watching: true,
      seq: wecomState.seq + 1,             // 前端只看它有没有变
      at: msg.at || new Date().toISOString(),
      src: msg.src || 'pills',
      text: '',                            // 先清空：OCR 没成时不能留着上一条的残值冒充本轮内容
      textAt: null,
      badge: msg.pills ?? wecomState.badge,
      pills: msg.pills ?? wecomState.pills,
      diff: msg.diff ?? wecomState.diff,
      unread: Math.max(1, Number(msg.unread || 1)),
      note: '有新消息',
    };
    console.log(`[wecom] 新消息告警 · 来源=${wecomState.src} 徽标像素=${wecomState.pills} diff=${wecomState.diff} 弹窗数=${msg.popups ?? '-'} busy=${msg.busy}`);
    // 顺手 OCR 一下列表顶部几行，把「谁 + 说了什么」带出来
    if (msg.crop) ocrWecomCrop(msg.crop).catch(() => {});
    else if (msg.src !== 'test') cropAndOcrNow().catch(() => null);   // 兜底：那一拍没截到图就现截
    return;
  }
  if (msg.t === 'fatal' || msg.t === 'warn') {
    wecomState = { ...wecomState, ok: false, watching: false, note: (msg.msg || '异常').slice(0, 200) };
    console.warn('[wecom] ' + (msg.t === 'fatal' ? '致命' : '告警') + '：' + wecomState.note);
  }
}

function startWecomWatcher(cfg) {
  if (wecomProc || wecomStopping) return;
  try {
    wecomProc = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', WECOM_SCRIPT,
      '-IntervalMs', String(cfg.intervalMs),
      '-DebounceSec', String(cfg.debounceSec),
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

    const rl = createInterface({ input: wecomProc.stdout });
    rl.on('line', (line) => {
      const s = line.trim();
      if (!s) return;
      try { wecomHandle(JSON.parse(s)); } catch { /* 半行或非 JSON 就丢掉 */ }
    });
    wecomProc.stderr.on('data', (b) => {
      const s = String(b).trim();
      if (s) console.warn('[wecom] stderr:', s.slice(0, 300));
    });
    wecomProc.on('exit', (code) => {
      wecomProc = null;
      wecomRestarts++;
      wecomState = { ...wecomState, watching: false, ok: false, note: '检测器已退出（' + code + '），稍后重启' };
      console.warn(`[wecom] 检测器退出 code=${code}，第 ${wecomRestarts} 次，5 秒后重启`);
      wecomNextTry = Date.now() + 5000;
    });
    console.log(`[wecom] 检测器已启动（间隔 ${cfg.intervalMs}ms，去抖 ${cfg.debounceSec}s）`);
  } catch (err) {
    wecomState = { ...wecomState, ok: false, note: '启动失败：' + err.message };
    console.warn('[wecom] 检测器启动失败:', err.message);
    wecomNextTry = Date.now() + 30000;
  }
}

function stopWecomWatcher() {
  wecomStopping = true;
  if (wecomProc) { try { wecomProc.kill(); } catch { /* 已经没了 */ } wecomProc = null; }
}

/** 立刻截一张会话列表（测试通道用）：先截图，再 OCR，两步都是外部进程 */
function cropAndOcrNow() {
  return new Promise((resolve) => {
    try {
      const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', WECOM_CROP], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      p.stdout.on('data', (b) => { out += String(b); });
      p.on('error', (e) => { console.log('[wecom] 截图进程起不来：' + e.message); resolve(null); });
      p.on('exit', (code) => {
        const path = out.trim().split(/\r?\n/).pop();
        // 窗口最小化时 PrintWindow 只能拿到过期画面，宁可报错也别把旧内容当新消息
        if (!path || code !== 0) { console.log('[wecom] 截图失败（exit=' + code + '）：企业微信窗口可能已最小化，取不到内容'); resolve(null); return; }
        ocrWecomCrop(path).then(resolve).catch(() => resolve(null));
      });
    } catch { resolve(null); }
  });
}

/** 供 /api/wecom/test 与真实告警共用的一条通道 */
function pushWecomAlert(src) {
  wecomHandle({ t: 'alert', src: src || 'test', badge: wecomState.badge, base: wecomState.base, at: new Date().toISOString() });
}

/**
 * 对告警截图做 OCR，回来填 wecomState.text。
 *
 * 为什么走外部进程：Windows 自带 OCR 是 WinRT 接口，Node 调不到；起一个
 * powershell 跑 tools/wecom-ocr.ps1 大约 0.6-1 秒（含启动），比在采样循环里
 * 同步做 OCR 安全得多——采样是 400ms 级的，不能被阻塞。
 * 识别质量只够「看大意」，所以字段叫 text 而不是 content，也别拿它当存档。
 */
function ocrWecomCrop(cropPath) {
  if (ocrBusy) return ocrBusy;
  ocrBusy = new Promise((resolve) => {
    try {
      const p = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', WECOM_OCR, '-Path', cropPath,
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      let buf = '';
      p.stdout.on('data', (b) => { buf += String(b); });
      p.on('error', () => resolve(null));
      p.on('exit', () => {
        const lines = buf.split(/\r?\n/).map(s => s.trim()).filter(s => s.length >= 2).slice(0, 2);
        if (lines.length) {
          wecomState = { ...wecomState, text: lines.join('\n').slice(0, 160), textAt: new Date().toISOString() };
          console.log('[wecom] OCR：' + wecomState.text.replace(/\n/g, ' | '));
        } else {
          console.log('[wecom] OCR 没读出字（列表可能是空的或窗口被最小化）');
        }
        resolve(lines);
      });
    } catch {
      resolve(null);
    }
  }).finally(() => { ocrBusy = null; });
  return ocrBusy;
}

/* ---------------- 访问控制 ---------------- */

const TOKEN = String(process.env.TOKEN || '').trim();
const DEBUG = process.env.DEBUG === '1';
const ALLOW_ORIGINS = String(process.env.ALLOW_ORIGIN || '')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** 去掉端口，取主机名 */
function hostOnly(v) {
  let s = String(v || '').trim().toLowerCase();
  s = s.replace(/^https?:\/\//, '');
  if (s.startsWith('[')) return s.slice(0, s.indexOf(']') + 1);
  return s.replace(/:\d+$/, '');
}

/**
 * Host 必须是本机回环（挡 DNS rebinding：攻击者域名解析到 127.0.0.1 时 Host 会是他的域名）。
 * 带了 Origin 的，必须是回环本身或显式允许的来源。
 */
function checkRequest(req) {
  const host = hostOnly(req.headers.host);
  if (!LOOPBACK_HOSTS.has(host)) return 'bad host';
  const origin = req.headers.origin;
  if (origin) {
    const o = String(origin).trim().toLowerCase();
    if (ALLOW_ORIGINS.includes(o)) return null;
    if (!LOOPBACK_HOSTS.has(hostOnly(o))) return 'bad origin';
  }
  return null;
}

/** 只有显式允许的来源才回 CORS 头，默认一个都不回 */
function corsHeaders(req) {
  const origin = String(req.headers.origin || '').trim();
  if (origin && ALLOW_ORIGINS.includes(origin.toLowerCase())) {
    return {
      'access-control-allow-origin': origin,
      'access-control-allow-headers': 'x-dsh-token, content-type',
      'vary': 'Origin',
    };
  }
  return {};
}

function tokenOk(req, url) {
  if (!TOKEN) return true;
  const got = url.searchParams.get('token') || String(req.headers['x-dsh-token'] || '');
  return got === TOKEN;
}

/* ---------------- HTTP ---------------- */

function sendText(res, code, text) {
  if (res.headersSent) { try { res.end(); } catch { /* 已经断了 */ } return; }
  res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

const sendJSON = (req, res, obj, code = 200) => {
  if (res.headersSent) { try { res.end(); } catch { /* 已经断了 */ } return; }
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...corsHeaders(req),
  });
  res.end(JSON.stringify(obj));
};

async function handle(req, res) {
  // ① URL 解析：坏的请求直接 400，不让它把进程带走
  let url;
  try {
    url = new URL(req.url || '/', 'http://localhost');
  } catch {
    return sendText(res, 400, 'bad request');
  }

  // ② Host / Origin 校验
  const bad = checkRequest(req);
  if (bad) return sendText(res, 403, bad);

  // ③ 访问令牌：**页面本身也要令牌**。
  //    如果只在接口上校验、却把令牌注入到不设防的首页里，任何人打开首页就能抠出令牌再调接口 —— 等于没防护。
  if (TOKEN && !tokenOk(req, url)) {
    if (url.pathname.startsWith('/api/')) return sendJSON(req, res, { error: 'unauthorized' }, 401);
    return sendText(res, 401, '需要访问令牌：请在地址后面加 ?token=<你的令牌>');
  }

  if (url.pathname === '/api/sources') {
    return sendJSON(req, res, { current: pickSource(url.searchParams.get('source')), sources: sourceInfo(false) });
  }
  if (url.pathname === '/api/agent-ops/state') {
    return sendJSON(req, res, stateFor(pickSource(url.searchParams.get('source'))));
  }
  if (url.pathname === '/api/agent-ops/events') {
    const after = Number(url.searchParams.get('after') || 0);
    return sendJSON(req, res, eventsFor(pickSource(url.searchParams.get('source')), after));
  }
  if (url.pathname === '/api/agent-ops/debug') {
    // 调试接口默认关闭；开着的时候才给绝对路径
    if (!DEBUG) return sendText(res, 404, 'not found');
    const src = pickSource(url.searchParams.get('source'));
    const list = src === 'all' ? entries.map(e => e.src) : [byId.get(src).src];
    return sendJSON(req, res, {
      servedFrom: SERVED_NAME,
      servedDir: SERVED_DIR,
      source: src,
      defaultSource,
      activeMin: ACTIVE_MIN,
      sources: sourceInfo(true),
      sessions: list.flatMap(s => s.sessions()).map(s => ({
        src: s.src, id: s.id, title: s.title, depth: s.depth,
        running: !!(s.current || s.openStep != null),
        ageMin: Math.round((Date.now() - s.mtime) / 60000),
        calls: s.calls.length, todos: s.todos.length,
      })).sort((a, b) => a.ageMin - b.ageMin).slice(0, 20),
    });
  }
  if (url.pathname === '/api/mail/probe') {
    // 面板自检回传：桌面层的卡片看不见窗口句柄，让页面自己把几何报回来，
    // 日志里就有「在哪、多大、几行、有没有滚、跟谁重叠」的客观数字。
    const q = url.searchParams.get('q') || '';
    if (q) console.log('[mail] 自检 ' + q.slice(0, 400));
    return sendText(res, 200, 'ok');
  }
  if (url.pathname === '/api/wecom') {
    // 前端每 2 秒取一次：看 seq 有没有变就知道「来没来新消息」
    const cfg = await readWecomCfg();
    return sendJSON(req, res, {
      ...wecomState,
      enabled: cfg.enabled,
      intervalMs: cfg.intervalMs,
      debounceSec: cfg.debounceSec,
      pollSec: 2,
    });
  }
  if (url.pathname === '/api/wecom/test') {
    // 手动触发一条，用来验证「提醒特效 + OCR 内容」整条通路（不依赖真的有人发消息）
    // 顺序必须是「先告警再 OCR」：告警分支会清空 text，反过来的话 OCR 刚写的内容会被自己清掉
    pushWecomAlert('test');
    // ?img=<png> 用现成图片走 OCR，不截图——窗口最小化时也能验整条链路
    const img = url.searchParams.get('img');
    (img ? ocrWecomCrop(img) : cropAndOcrNow()).catch(() => null);
    return sendJSON(req, res, { ok: true, ...wecomState, pollSec: 2 });
  }
  if (url.pathname === '/api/ui/probe') {
    // 通用面板自检：任何 skin 卡片都可以把自身几何回传，日志里带 tag 便于区分。
    const tag = (url.searchParams.get('tag') || 'panel').replace(/[^\w-]/g, '').slice(0, 24);
    const q = url.searchParams.get('q') || '';
    if (q) console.log('[ui] ' + tag + ' 自检 ' + q.slice(0, 400));
    return sendText(res, 200, 'ok');
  }
  if (url.pathname === '/api/mail') {
    const cfg = await readMailCfg();
    if (!cfg || !cfg.user || !cfg.pass) {
      return sendJSON(req, res, {
        ok: false, configured: false, unread: 0, items: [],
        error: '未配置邮箱：请在 mail.json 里填 user / pass', at: null,
      });
    }
    const state = await refreshMail(cfg, url.searchParams.get('refresh') === '1');
    if (!mailServedOnce) {
      mailServedOnce = true;
      console.log('[mail] 页面已开始取信 —— 前端邮件面板已挂载');
    }
    // 密码、主机这些都不回给前端，只回展示需要的字段
    return sendJSON(req, res, {
      ...state,
      configured: true,
      pollSec: Math.max(15, Math.min(600, Number(cfg.pollSec || 60))),
      scrollSec: Math.max(0, Math.min(60, Number(cfg.scrollSec || 0))),
    });
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    let html;
    try {
      html = await readFile(join(process.cwd(), 'index.html'), 'utf8');
    } catch (err) {
      return sendText(res, 500, '读不到 index.html：' + err.message);
    }
    // 注意：不把令牌注入到页面里。页面靠 URL 上的 ?token= 自己带上，
    // 这样没令牌的人连页面都拿不到，也就抠不出令牌。
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(html);
  }
  sendText(res, 404, 'not found');
}

const server = createServer((req, res) => {
  // 任何异常都不能让服务退出
  handle(req, res).catch(err => {
    console.error('[bridge] 请求处理失败:', err && err.message);
    sendText(res, 500, 'internal error');
  });
});

// 畸形请求（比如篡改的 HTTP 报文）不要抛到进程层
server.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

/* ---------------- 启动 ---------------- */

for (const e of entries) await e.src.scan(true).catch(() => {});
setInterval(() => {
  for (const e of entries) e.src.scan(false).catch(() => {});
}, 800);

// 邮件：开机先取一次，之后按 ttl 自己续。这样页面一打开就有内容，
// 不用等第一次轮询，也不会因为页面没开着就一直不更新。
const bootMailCfg = await readMailCfg();
if (bootMailCfg && bootMailCfg.user && bootMailCfg.pass) {
  refreshMail(bootMailCfg, true).catch(() => {});
  const every = mailTtlMs(bootMailCfg);
  setInterval(() => refreshMail(bootMailCfg, true).catch(() => {}), every).unref?.();
  console.log(`[mail] 已启用 ${bootMailCfg.user || '(未填账号)'} · 每 ${Math.round(every / 1000)} 秒自动取信`);
} else {
  console.log('[mail] 未配置：' + MAIL_CFG_PATH + ' 不存在或缺少 user / pass');
}

// 企业微信：开一个只读检测器进程，挂了自动重启（间隔 5s，退避到最多 30s）
{
  const cfg = await readWecomCfg();
  if (cfg.enabled) {
    startWecomWatcher(cfg);
    // 守护：定期看一眼，进程不在且过了重试时间就拉起来
    setInterval(() => {
      if (wecomStopping) return;
      if (wecomProc) return;
      if (Date.now() < wecomNextTry) return;
      const backoff = Math.min(30000, 5000 + wecomRestarts * 5000);
      wecomNextTry = Date.now() + backoff;
      startWecomWatcher(cfg);
    }, 4000).unref?.();
  } else {
    console.log('[wecom] 配置里关掉了（' + WECOM_CFG_PATH + ' enabled=false）');
  }
  // 桥退出时把检测器一起收掉，别留下孤儿 PowerShell 进程
  for (const sig of ['exit', 'SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      stopWecomWatcher();
      if (sig !== 'exit') process.exit(0);
    });
  }
}

const avail = sourceInfo(false).filter(s => s.sessions > 0);
defaultSource = (WANT_SOURCE && byId.has(WANT_SOURCE)) ? WANT_SOURCE
  : (avail.find(s => s.id === 'dsh') ? 'dsh'
    : (avail.slice().sort((a, b) => b.active - a.active)[0] || { id: 'dsh' }).id);

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]]
      : ['xdg-open', [url]];
  try {
    const child = spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' });
    // 异步错误一定要接住，否则没有 xdg-open 的机器会直接把进程带走
    child.on('error', () => console.log('  （自动打开浏览器失败，请手动访问上面地址）'));
    child.unref();
  } catch {
    console.log('  （自动打开浏览器失败，请手动访问上面地址）');
  }
}

server.listen(PORT, '127.0.0.1', () => {
  const pageUrl = `http://127.0.0.1:${PORT}/${TOKEN ? '?token=' + encodeURIComponent(TOKEN) : ''}`;
  console.log('');
  console.log(`  当前目录  ${SERVED_DIR}`);
  console.log(`  提供页面  this dir / index.html   ← 页面永远来自这个目录`);
  console.log('  ' + '─'.repeat(62));
  console.log(`[bridge] 大屏  ${pageUrl}`);
  console.log(`[bridge] 接口  http://127.0.0.1:${PORT}/api/agent-ops/state?source=codex${TOKEN ? '&token=...' : ''}`);
  if (DEBUG) console.log(`[bridge] 自检  http://127.0.0.1:${PORT}/api/agent-ops/debug`);
  console.log(`[bridge] 窗口  智能体近 ${ACTIVE_MIN} 分钟 · 工作区近 ${WS_MIN} 分钟 · 一屏最多 ${MAX_AGENTS} 个 · 默认源 ${defaultSource}`);
  console.log(`[bridge] 访问  仅回环 · CORS ${ALLOW_ORIGINS.length ? ALLOW_ORIGINS.join(',') : '关闭'}${TOKEN ? ' · 已启用令牌' : ''}${DEBUG ? ' · 调试开启' : ''}`);
  console.log('  ' + '─'.repeat(62));
  for (const s of sourceInfo(true)) {
    const mark = s.sessions > 0 ? '✓' : (s.available ? '·' : '✗');
    console.log(`  ${mark} ${s.name.padEnd(12)} 会话 ${String(s.sessions).padStart(3)} · 近活跃 ${String(s.active).padStart(2)} · 运行中 ${String(s.running).padStart(2)}   ${s.path}`);
  }
  const over = ['DSH_SESSIONS', 'CODEX_SESSIONS', 'CLAUDE_PROJECTS'].filter(k => process.env[k]);
  if (over.length) console.log(`  路径由环境变量覆盖: ${over.join(' / ')}`);
  console.log('  ' + '─'.repeat(62));
  console.log('  切换数据源：浏览器右上角下拉，或 URL 加 ?source=codex / ?source=all');
  console.log('');
  if (OPEN_BROWSER) openBrowser(pageUrl);
});
