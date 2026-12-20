#!/usr/bin/env node
/**
 * 本机 AI 用量：统计 DSH 会话日志里「今天」的活动量。
 *
 * 用途：作为「AI 用量」面板的数据源（config.json 的 UsageCmd）。
 * 不联网、不调用任何厂商接口、不改动 DSH 的任何文件，只读 ~/.dsh/sessions 下的会话日志。
 *
 *   ~/.dsh/sessions/<工作区>/<会话id>/session.v4.jsonl.zstd
 *     文件是「拼接的 zstd 帧 + 每帧一行 JSON」，追加写入，尾巴可能是半帧。
 *
 * 输出（stdout，单行 JSON）：
 *   { provider:"dsh-local", day, totals:{calls,msgs,turns,sessions,failed,workspaces},
 *     top:[[工具名, 次数], …], workspaces:[{name, calls}], tokens:{…}, at }
 */

import { readdir, stat, readFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';
import * as zlib from 'node:zlib';

const zstd = typeof zlib.zstdDecompressSync === 'function' ? zlib.zstdDecompressSync : null;
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** 把「拼接的 zstd 帧」逐帧解开；遇到假位点或半帧就往外扩一帧再试 */
function decodeFrames(buf) {
  if (!zstd) return '';
  const offs = [];
  for (let p = buf.indexOf(ZSTD_MAGIC); p >= 0; p = buf.indexOf(ZSTD_MAGIC, p + 4)) offs.push(p);
  const parts = [];
  let i = 0;
  while (i < offs.length) {
    let ok = false;
    for (let span = 1; span <= 3 && i + span <= offs.length; span++) {
      const end = i + span < offs.length ? offs[i + span] : buf.length;
      try {
        parts.push(zstd(buf.subarray(offs[i], end)).toString('utf8'));
        i += span; ok = true; break;
      } catch { /* 假位点，继续扩 */ }
    }
    if (!ok) i++;
  }
  return parts.join('');
}

function eventsOf(buf) {
  const text = buf.subarray(0, 4).equals(ZSTD_MAGIC) ? decodeFrames(buf) : buf.toString('utf8');
  const out = [];
  for (const line of text.split('\n')) {
    const l = line.trim();
    if (!l) continue;
    try { out.push(JSON.parse(l)); } catch { /* 半行，忽略 */ }
  }
  return out;
}

/** 工作区目录名还原成人能读的路径：--F-AgentOpsDesk-- → F:\AgentOpsDesk */
function spaceLabel(dir) {
  const raw = String(dir || '');
  let s = raw.replace(/^--/, '').replace(/--$/, '');
  const m = /^([A-Za-z])-(.*)$/.exec(s);
  if (m) s = m[1].toUpperCase() + ':\\' + m[2].replace(/-/g, '\\');
  return s || raw || '未知工作区';
}

/** 今天 0 点（本地时区）的毫秒数 */
function todayStart() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function dayKey(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

async function walkSessions(root) {
  const files = [];
  let spaces;
  try { spaces = await readdir(root, { withFileTypes: true }); } catch { return files; }
  for (const sp of spaces) {
    if (!sp.isDirectory()) continue;
    const spDir = join(root, sp.name);
    let sessions;
    try { sessions = await readdir(spDir, { withFileTypes: true }); } catch { continue; }
    for (const s of sessions) {
      if (!s.isDirectory()) continue;
      const dir = join(spDir, s.name);
      for (const name of ['session.v4.jsonl.zstd', 'session.v4.jsonl']) {
        const p = join(dir, name);
        try { const st = await stat(p); files.push({ path: p, workspace: sp.name, id: s.name, mtime: st.mtimeMs }); } catch { /* 没这个文件 */ }
      }
    }
  }
  return files;
}

function main() {
  return (async () => {
    const root = join(homedir(), '.dsh', 'sessions');
    const from = todayStart();
    const all = await walkSessions(root);

    // 只看今天动过的会话：日志是追加写，昨天以前没增量就不用读整包
    const fresh = all.filter((f) => f.mtime >= from - 6 * 3600 * 1000);

    const byTool = new Map();
    const bySpace = new Map();
    const tokens = {};
    let calls = 0, msgs = 0, turns = 0, failed = 0;
    const hitSessions = new Set();
    const openCall = new Map();

    for (const f of fresh) {
      let buf;
      try { buf = await readFile(f.path); } catch { continue; }
      const events = eventsOf(buf);
      let touched = false;
      for (const e of events) {
        const t = Number(e.time) || 0;
        if (!t || t < from) continue;
        const d = (e.data && typeof e.data === 'object') ? e.data : e;
        touched = true;
        switch (e.type) {
          case 'tool/call': {
            const name = String(d.name || 'tool');
            calls++;
            byTool.set(name, (byTool.get(name) || 0) + 1);
            bySpace.set(f.workspace, (bySpace.get(f.workspace) || 0) + 1);
            if (d.callId) openCall.set(String(d.callId), name);
            break;
          }
          case 'tool/result': {
            const key = String(d.toolCallId || (d.message && d.message.toolCallId) || '');
            if (d.message && d.message.isError) failed++;
            openCall.delete(key);
            break;
          }
          case 'assistant/message': msgs++; break;
          case 'turn/start': turns++; break;
          default: break;
        }
        // 顺手把真正的 token 计数累加起来（DSH 现在不一定写，写了就用）；
        // maxTokens / contextTokens 这类是模型上限，不是用量，排除掉。
        for (const [k, v] of Object.entries(d || {})) {
          if (!/(input|output|cache|total)[_A-Za-z]*token/i.test(k)) continue;
          if (!/token/i.test(k) || typeof v !== 'number' || !isFinite(v)) continue;
          tokens[k] = (tokens[k] || 0) + v;
        }
      }
      if (touched) hitSessions.add(f.id);
    }

    const top = [...byTool.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4)
      .map(([name, n]) => [name, n]);
    const workspaces = [...bySpace.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([name, n]) => ({ name: spaceLabel(name), calls: n }));

    const now = Date.now();
    process.stdout.write(JSON.stringify({
      provider: 'dsh-local',
      day: dayKey(now),
      at: new Date(now).toISOString(),
      totals: { calls, msgs, turns, sessions: hitSessions.size, failed, workspaces: bySpace.size },
      top, workspaces, tokens,
    }) + '\n');
  })();
}

main().catch((e) => {
  process.stderr.write('dsh-usage 失败：' + (e && e.message ? e.message : String(e)) + '\n');
  process.exit(1);
});
