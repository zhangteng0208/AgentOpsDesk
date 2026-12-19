/**
 * 极简 IMAP 客户端 —— 零依赖，只用 node:tls / node:net / node:dns。
 *
 * 只做一件事：连上 IMAP over TLS，登录，取未读邮件的头部（发件人 / 主题 / 日期）。
 * 不写邮件、不改已读状态（全程用 BODY.PEEK / EXAMINE 只读模式），不会碰你的邮箱内容。
 *
 * ── 为什么要处理「多地址竞速」──────────────────────────────────────────────
 * imap.gmail.com 在 DNS 里有好几条 A 记录，而在国内网络里**不是每条都通**：
 * 实测同一时刻 173.194.43.108 连不上、74.125.142.109 400ms 就握手成功。
 * 只取 DNS 返回的第一个地址去连，就会表现为「一会儿能收、一会儿超时」——
 * 看起来像要翻墙，其实是挑了条不通的线。
 *
 * 所以这里：解析出全部 A 记录 → **同时向所有地址发起 TLS 握手** → 谁先成功用谁，
 * 其余的立刻销毁；把成功的那个地址记下来，下次优先用（省掉一轮等待）。
 *
 * ── 代理 ─────────────────────────────────────────────────────────────────
 * 万一哪天一条都不通，可以配 proxy（SOCKS5 或 HTTP CONNECT），走本地代理出去。
 * 不配就永远直连，不会偷偷摸摸走代理。
 *
 * 用法：
 *   import { fetchUnread } from './imap.mjs';
 *   const r = await fetchUnread({ user, pass, proxy: 'socks5://127.0.0.1:7890' });
 *   // → { unread, items: [...], route: 'direct', addr: '74.125.142.109' }
 */

import tls from 'node:tls';
import net from 'node:net';
import dns from 'node:dns/promises';

const CRLF = '\r\n';

/* ---------------- 连接：直连多地址竞速 / 代理隧道 ---------------- */

/** 上次握手成功的地址，下次优先试它（Google 的可用 IP 在一段时间内是稳定的） */
let stickyAddr = null;

/** 'socks5://user:pass@127.0.0.1:7890' / 'http://127.0.0.1:7890' / 对象 / 空=直连 */
export function parseProxy(v) {
  if (!v) return null;
  if (typeof v === 'object') return v.host ? v : null;
  const s = String(v).trim();
  if (!s) return null;
  let kind = 'http', rest = s;
  const m = /^([a-z0-9]+):\/\/(.+)$/i.exec(s);
  if (m) { kind = m[1].toLowerCase(); rest = m[2]; }
  if (kind === 'socks') kind = 'socks5';
  if (kind !== 'socks5' && kind !== 'http' && kind !== 'https') {
    throw new Error('不认识的代理协议：' + kind + '（只支持 socks5 和 http）');
  }
  const at = rest.lastIndexOf('@');
  let auth = null;
  if (at >= 0) { auth = rest.slice(0, at); rest = rest.slice(at + 1); }
  const c = rest.lastIndexOf(':');
  if (c < 0) throw new Error('代理地址要写成 host:port：' + s);
  const host = rest.slice(0, c).replace(/^\[|\]$/g, '');
  const port = Number(rest.slice(c + 1));
  if (!host || !Number.isFinite(port)) throw new Error('代理地址解析失败：' + s);
  const out = { kind: kind === 'https' ? 'http' : kind, host, port };
  if (auth) {
    const i = auth.indexOf(':');
    out.user = i < 0 ? auth : auth.slice(0, i);
    out.pass = i < 0 ? '' : auth.slice(i + 1);
  }
  return out;
}

/** 域名 → 全部 A 记录（粘住上次成功的那个，排在最前） */
async function resolveAddresses(host) {
  if (net.isIP(host)) return [host];
  let list = [];
  try {
    list = await dns.resolve4(host);
  } catch { /* 有些网络不给 resolve4，退回 lookup */ }
  if (!list.length) {
    const all = await dns.lookup(host, { all: true, family: 4 });
    list = all.map((x) => x.address);
  }
  if (!list.length) throw new Error('解析不出 ' + host + ' 的 IPv4 地址');
  if (stickyAddr && list.includes(stickyAddr)) {
    return [stickyAddr, ...list.filter((a) => a !== stickyAddr)];
  }
  return list;
}

/** 同时向所有地址握手，第一个成功的胜出；其余立刻销毁 */
function raceTls(host, port, addrs, perTryMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const tries = [];
    const kill = (s) => { try { s.destroy(); } catch { /* 已经没了 */ } };

    for (const addr of addrs) {
      tries.push(new Promise((res, rej) => {
        const s = tls.connect({ host: addr, port, servername: host });
        s.setTimeout(perTryMs);
        s.once('secureConnect', () => res({ socket: s, addr }));
        s.once('timeout', () => { kill(s); rej(new Error(addr + ' 握手超时')); });
        s.once('error', (e) => { kill(s); rej(new Error(addr + ' ' + e.code)); });
      }));
    }

    for (const p of tries) {
      p.then((v) => {
        if (settled) { kill(v.socket); return; }     // 已经有人先成功了
        settled = true;
        stickyAddr = v.addr;
        resolve(v);
      }).catch(() => { /* 失败的地址不用管，等 allSettled 汇总 */ });
    }

    Promise.allSettled(tries).then((rs) => {
      if (settled) return;
      settled = true;
      stickyAddr = null;                            // 全军覆没，下次重新排
      reject(new Error('所有地址都连不上（' + addrs.length + ' 个）：' +
        rs.map((r) => (r.reason && r.reason.message) || '?').join(' / ')));
    });
  });
}

/** SOCKS5 隧道：握手 → （可选）认证 → CONNECT 目标 → 交回裸 socket */
function socks5Tunnel(proxy, host, port) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxy.port, proxy.host);
    sock.setTimeout(12000);
    let buf = Buffer.alloc(0);
    let stage = 'greet';
    const fail = (e) => { try { sock.destroy(); } catch { } reject(e); };

    sock.once('error', (e) => fail(new Error('连代理失败：' + e.code)));
    sock.once('timeout', () => fail(new Error('代理握手超时')));
    sock.once('connect', () => {
      sock.write(proxy.user
        ? Buffer.from([0x05, 0x02, 0x00, 0x02])      // 支持：无认证 / 用户名密码
        : Buffer.from([0x05, 0x01, 0x00]));
    });

    function sendConnect() {
      const h = Buffer.from(host);
      sock.write(Buffer.concat([
        Buffer.from([0x05, 0x01, 0x00, 0x03, h.length]), h,
        Buffer.from([(port >> 8) & 0xff, port & 0xff]),
      ]));
      stage = 'reply';
    }

    function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'greet') {
        if (buf.length < 2) return;
        if (buf[0] !== 0x05) return fail(new Error('对端不是 SOCKS5 代理'));
        const method = buf[1];
        buf = buf.slice(2);
        if (method === 0x02) {
          const u = Buffer.from(proxy.user || '');
          const p = Buffer.from(proxy.pass || '');
          sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
          stage = 'auth';
          return;
        }
        if (method !== 0x00) return fail(new Error('代理不接受可用的认证方式'));
        sendConnect();
        return;
      }
      if (stage === 'auth') {
        if (buf.length < 2) return;
        if (buf[1] !== 0x00) return fail(new Error('代理认证失败'));
        buf = buf.slice(2);
        sendConnect();
        return;
      }
      if (stage === 'reply') {
        if (buf.length < 5) return;
        if (buf[1] !== 0x00) return fail(new Error('代理拒绝连接（SOCKS 代码 ' + buf[1] + '）'));
        const atyp = buf[3];
        let need = 4;
        if (atyp === 0x01) need += 4;
        else if (atyp === 0x03) need += 1 + buf[4];
        else if (atyp === 0x04) need += 16;
        else return fail(new Error('代理回复里有不认识的地址类型'));
        need += 2;
        if (buf.length < need) return;
        sock.removeListener('data', onData);
        sock.setTimeout(0);
        resolve(sock);
      }
    }
    sock.on('data', onData);
  });
}

/** HTTP CONNECT 隧道 */
function httpTunnel(proxy, host, port) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxy.port, proxy.host);
    sock.setTimeout(12000);
    let buf = '';
    const fail = (e) => { try { sock.destroy(); } catch { } reject(e); };

    sock.once('error', (e) => fail(new Error('连代理失败：' + e.code)));
    sock.once('timeout', () => fail(new Error('代理握手超时')));
    sock.once('connect', () => {
      const auth = proxy.user
        ? 'Proxy-Authorization: Basic ' +
          Buffer.from(proxy.user + ':' + (proxy.pass || '')).toString('base64') + '\r\n'
        : '';
      sock.write('CONNECT ' + host + ':' + port + ' HTTP/1.1\r\n' +
        'Host: ' + host + ':' + port + '\r\n' + auth + '\r\n');
    });

    function onData(chunk) {
      buf += chunk.toString('latin1');
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = buf.slice(0, end);
      if (!/^HTTP\/1\.[01] 2\d\d/.test(head)) {
        return fail(new Error('代理 CONNECT 失败：' + head.split('\r\n')[0]));
      }
      sock.removeListener('data', onData);
      sock.setTimeout(0);
      resolve(sock);
    }
    sock.on('data', onData);
  });
}

/** 在已有裸 socket 上做 TLS（走代理时用） */
function tlsOver(socket, servername, timeoutMs) {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ socket, servername });
    s.setTimeout(timeoutMs);
    s.once('secureConnect', () => resolve(s));
    s.once('error', (e) => { try { s.destroy(); } catch { } reject(e); });
    s.once('timeout', () => { try { s.destroy(); } catch { } reject(new Error('TLS 握手超时')); });
  });
}

/**
 * 建立到 IMAP 的 TLS 连接。
 * @returns {Promise<{socket: import('node:tls').TLSSocket, route: string, addr: string}>}
 */
async function openTls({ host, port, proxy, timeoutMs }) {
  if (proxy) {
    const raw = proxy.kind === 'socks5'
      ? await socks5Tunnel(proxy, host, port)
      : await httpTunnel(proxy, host, port);
    const s = await tlsOver(raw, host, timeoutMs);
    return { socket: s, route: proxy.kind + '://' + proxy.host + ':' + proxy.port, addr: host };
  }
  const addrs = await resolveAddresses(host);
  const per = Math.min(timeoutMs, 9000);
  const { socket, addr } = await raceTls(host, port, addrs, per);
  return { socket, route: 'direct', addr };
}

/* ---------------- 报文解析 ---------------- */

/**
 * IMAP 响应里带字面量（literal）时会这样：
 *   * 12 FETCH (UID 34 BODY[HEADER.FIELDS (FROM)] {58}
 *   From: someone@example.com\r\n\r\n)
 * 也就是一行以 {n} 结尾，紧跟着 n 个原始字节，再接着这一行的剩余部分。
 * 所以不能按行硬切，必须先把字面量摘出来。
 */
function makeReader(socket) {
  let buf = Buffer.alloc(0);
  const events = [];            // { text, literals: [Buffer] }
  const waiters = [];           // { tag, resolve }
  let closedError = null;

  function pump() {
    for (;;) {
      const crlf = buf.indexOf(CRLF);
      if (crlf < 0) break;
      const head = buf.slice(0, crlf).toString('latin1');
      const m = /\{(\d+)\}$/.exec(head);
      if (m) {
        const n = Number(m[1]);
        if (buf.length < crlf + 2 + n) break;                    // 字面量还没收全
        const lit = buf.slice(crlf + 2, crlf + 2 + n);
        const rest = buf.indexOf(CRLF, crlf + 2 + n);
        if (rest < 0) break;                                     // 字面量后面的尾巴还没到
        const tail = buf.slice(crlf + 2 + n, rest).toString('latin1');
        events.push({ text: head.slice(0, head.length - m[0].length) + '{}' + tail, literals: [lit] });
        buf = buf.slice(rest + 2);
      } else {
        events.push({ text: head, literals: [] });
        buf = buf.slice(crlf + 2);
      }
      flush();
    }
  }

  function flush() {
    while (waiters.length) {
      const w = waiters[0];
      const hit = events.some((e) => e.text.startsWith(w.tag + ' '));
      if (!hit) break;
      waiters.shift();
      const own = [];
      while (events.length) {
        const e = events.shift();
        own.push(e);
        if (e.text.startsWith(w.tag + ' ')) break;
      }
      w.resolve(own);
    }
  }

  socket.on('data', (chunk) => { buf = Buffer.concat([buf, chunk]); pump(); });
  socket.on('error', (err) => { closedError = err; for (const w of waiters.splice(0)) w.reject(err); });
  socket.on('close', () => {
    const err = closedError || new Error('连接被服务端关闭');
    for (const w of waiters.splice(0)) w.reject(err);
  });

  return {
    /** 等某条命令（tag）的完成响应；同时把这一轮的所有行取回来 */
    wait(tag) {
      return new Promise((resolve, reject) => waiters.push({ tag, resolve, reject }));
    },
    /** 连上后的欢迎语（无 tag） */
    greet() {
      return new Promise((resolve, reject) => {
        const iv = setInterval(() => {
          if (events.length) { clearInterval(iv); resolve(events.shift()); }
        }, 5);
        setTimeout(() => { clearInterval(iv); reject(new Error('等待 IMAP 欢迎语超时')); }, 10000);
      });
    },
    send(line) { socket.write(line + CRLF); },
    get error() { return closedError; },
  };
}

/* ---------------- 小工具 ---------------- */

/** IMAP 引号字符串转义 */
function q(s) {
  return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/** RFC 2047 编码字（=?UTF-8?B?...?= / =?GB2312?Q?...?=）解成可读文本 */
export function decodeMimeWords(s) {
  // 相邻编码字之间的空白要吃掉（RFC 2047 §6.2）：长主题会被切成多段编码，中间的
  // 换行+空格不是内容，留着就会变成「账号数 据」「Cre dits」这种莫名断字。
  const joined = String(s || '').replace(/(\?=)\s+(?==\?)/g, '$1');
  return joined.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (all, charset, enc, text) => {
    try {
      let bytes;
      if (enc.toUpperCase() === 'B') bytes = Buffer.from(text, 'base64');
      else {
        // Q 编码：_ 表示空格，=XX 表示字节
        const t = text.replace(/_/g, ' ');
        const arr = [];
        for (let i = 0; i < t.length; i++) {
          if (t[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(t.slice(i + 1, i + 3))) {
            arr.push(parseInt(t.slice(i + 1, i + 3), 16)); i += 2;
          } else arr.push(t.charCodeAt(i));
        }
        bytes = Buffer.from(arr);
      }
      const cs = String(charset).toLowerCase();
      let out;
      if (/^(utf-?8)$/.test(cs)) out = bytes.toString('utf8');
      else if (/^(gb2312|gbk|gb18030)$/.test(cs)) out = decodeGb(bytes);
      else if (/^(iso-8859-1|latin1|us-ascii|ascii)$/.test(cs)) out = bytes.toString('latin1');
      else out = bytes.toString('utf8');
      return out;
    } catch { return all; }
  });
}

/** GBK 解码：Node 没内置 GBK，用 TextDecoder（Node 18+ 的完整 ICU 带 gbk） */
function decodeGb(bytes) {
  try { return new TextDecoder('gbk').decode(bytes); }
  catch {
    try { return new TextDecoder('gb18030').decode(bytes); }
    catch { return bytes.toString('utf8'); }
  }
}

/** 解析 `From: 张三 <a@b.com>` */
function parseFrom(v) {
  const raw = decodeMimeWords(String(v || '').replace(/\s+/g, ' ').trim());
  const m = /^(.*?)\s*<([^>]+)>\s*$/.exec(raw);
  if (m) return { fromName: (m[1] || '').replace(/^"|"$/g, '').trim(), from: m[2].trim() };
  return { fromName: '', from: raw };
}

/** 解析 RFC 2822 日期 */
function parseDate(v) {
  const s = String(v || '').trim();
  const t = s ? Date.parse(s) : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** 把头部字面量拆成 { name: value }（同名取第一个） */
function parseHeaders(text) {
  const out = {};
  const unfolded = String(text).replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    if (!(k in out)) out[k] = line.slice(i + 1).trim();
  }
  return out;
}

/** 连接类错误值得重试一次：换了 IP / 网络抖一下通常就好了 */
function retryable(err) {
  const m = String((err && err.message) || err);
  return /超时|timeout|ECONN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|所有地址|socket hang up|连接被服务端关闭|TLS/i.test(m);
}

/* ---------------- 一次完整会话 ---------------- */

async function runOnce(o) {
  const opened = await openTls(o);
  const socket = opened.socket;
  socket.setTimeout(o.timeoutMs);

  const conn = makeReader(socket);
  const close = () => {
    try { socket.end(); } catch { /* 已断 */ }
    try { socket.destroy(); } catch { /* 已断 */ }
  };

  try {
    await conn.greet();

    /* ① 登录。Gmail 应用密码里带空格，两种写法都试一遍，省得用户回来改配置。 */
    const passwords = [String(o.pass || '')];
    const nospace = passwords[0].replace(/\s+/g, '');
    if (nospace !== passwords[0]) passwords.push(nospace);

    let loggedIn = false, lastErr = '';
    for (let i = 0; i < passwords.length && !loggedIn; i++) {
      conn.send(`A${i + 1} LOGIN ${q(o.user)} ${q(passwords[i])}`);
      const res = await conn.wait(`A${i + 1}`);
      const last = res[res.length - 1]?.text || '';
      if (/^A\d+ OK/i.test(last)) loggedIn = true;
      else lastErr = last;
    }
    if (!loggedIn) {
      throw new Error(/IMAP access is disabled/i.test(lastErr)
        ? 'Gmail 设置里没有开启 IMAP（需要在 Gmail 网页版「设置 → 转发和 POP/IMAP」里启用）'
        : /Invalid credentials|AUTHENTICATIONFAILED|Application-specific password required/i.test(lastErr)
          ? '账号或应用专用密码不对（Gmail 需要用「应用专用密码」，不能用登录密码）'
          : 'IMAP 登录失败：' + lastErr.replace(/^A\d+ /, ''));
    }

    /* ② 只读打开收件箱（EXAMINE，不会把邮件标记成已读） */
    conn.send(`B1 EXAMINE ${q(o.mailbox)}`);
    const box = await conn.wait('B1');
    const boxText = box.map((e) => e.text).join('\n');
    if (!/B1 OK/i.test(boxText)) throw new Error('打不开邮箱 ' + o.mailbox + '：' + (box[box.length - 1]?.text || ''));
    const exists = Number((/^\* (\d+) EXISTS/m.exec(boxText) || [])[1] || 0);

    /* ③ 未读 UID 列表 */
    conn.send('B2 UID SEARCH UNSEEN');
    const sr = await conn.wait('B2');
    const searchLine = sr.find((e) => /^\* SEARCH/i.test(e.text));
    const uids = searchLine ? searchLine.text.replace(/^\* SEARCH/i, '').trim().split(/\s+/).filter(Boolean) : [];
    const unread = uids.length;

    if (!uids.length) {
      conn.send('B3 LOGOUT');
      await conn.wait('B3').catch(() => {});
      close();
      return { unread: 0, exists, items: [], mailbox: o.mailbox, host: o.host, route: opened.route, addr: opened.addr };
    }

    /* ④ 取最新 limit 封的头部。SEARCH 是升序，取尾部。
          用 BODY.PEEK 读头部，服务端不会因为读取把邮件标已读。 */
    const want = uids.slice(-o.limit);
    conn.send(`B4 UID FETCH ${want.join(',')} (UID BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)])`);
    const fr = await conn.wait('B4');

    const items = [];
    for (const ev of fr) {
      if (!ev.literals.length) continue;
      const uid = Number((/UID (\d+)/.exec(ev.text) || [])[1] || 0);
      const h = parseHeaders(ev.literals[0].toString('utf8'));
      const f = parseFrom(h.from);
      items.push({
        uid,
        fromName: f.fromName,
        from: f.from,
        subject: decodeMimeWords(h.subject || '(无主题)') || '(无主题)',
        date: parseDate(h.date),
      });
    }
    // 新邮件排前面
    items.sort((a, b) => (b.date || '').localeCompare(a.date || '') || b.uid - a.uid);

    conn.send('B5 LOGOUT');
    await conn.wait('B5').catch(() => {});
    close();

    return { unread, exists, items, mailbox: o.mailbox, host: o.host, route: opened.route, addr: opened.addr };
  } catch (err) {
    close();
    throw err;
  }
}

/* ---------------- 主流程 ---------------- */

/**
 * 取未读邮件头部。
 * @param {object} o
 * @param {string} o.user 邮箱账号
 * @param {string} o.pass 应用专用密码（Gmail 那种 16 位，带不带空格都行）
 * @param {string} [o.host] 默认 imap.gmail.com
 * @param {number} [o.port] 默认 993
 * @param {string} [o.mailbox] 默认 INBOX
 * @param {number} [o.limit] 最多取几封，默认 12
 * @param {number} [o.timeoutMs] 单次连接超时，默认 20000
 * @param {string|object} [o.proxy] 'socks5://127.0.0.1:7890' / 'http://127.0.0.1:7890' / 空=直连
 * @param {number} [o.retries] 连接失败重试次数，默认 1
 */
export async function fetchUnread(o) {
  const opt = {
    user: o.user,
    pass: o.pass,
    host: o.host || 'imap.gmail.com',
    port: Number(o.port || 993),
    mailbox: o.mailbox || 'INBOX',
    limit: Math.max(1, Math.min(50, Number(o.limit || 12))),
    timeoutMs: Number(o.timeoutMs || 20000),
    proxy: parseProxy(o.proxy),
  };
  const retries = Math.max(0, Math.min(3, Number(o.retries ?? 1)));

  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      return await runOnce(opt);
    } catch (err) {
      lastErr = err;
      if (i === retries || !retryable(err)) throw err;
      await new Promise((r) => setTimeout(r, 800 + i * 700));
    }
  }
  throw lastErr;
}
