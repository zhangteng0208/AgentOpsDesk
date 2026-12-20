#!/usr/bin/env node
/**
 * 「AI 用量」面板的统一入口（config.json 的 UsageCmd 指向这里）。
 *
 * 顺序：
 *   1) 先试 Open Design 套餐额度（tools/od-usage.mjs，需要 <安装目录>\od-session.json 里的凭据）；
 *      成功就直接输出它的 JSON，面板画额度窗口。
 *   2) 没有凭据 / 接口失败 —— 退回本机 DSH 日志统计（tools/dsh-local.mjs），
 *      并把 od 的失败原因顺带写进 note，面板上不至于"悄悄换了数据源还不知道为什么"。
 *
 * 这样换数据源不用改 config、不用重启：放上/删掉 od-session.json，下一次刷新就生效。
 */

import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

function run(script) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [join(HERE, script)], {
      cwd: join(HERE, '..'),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    p.stdout.setEncoding('utf8');
    p.stderr.setEncoding('utf8');
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => p.kill(), 20000);
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out: out.trim(), err: err.trim() });
    });
    p.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out: '', err: e.message });
    });
  });
}

async function main() {
  const od = await run('od-usage.mjs');
  if (od.code === 0) {
    try {
      const data = JSON.parse(od.out);
      process.stdout.write(JSON.stringify(data) + '\n');
      return;
    } catch {
      /* 解析不了就当没接上，继续回落 */
    }
  }

  const local = await run('dsh-local.mjs');
  if (local.code !== 0) {
    process.stderr.write('本机统计也失败了：' + (local.err || 'exit ' + local.code) + '\n');
    process.exit(1);
  }

  let data;
  try {
    data = JSON.parse(local.out);
  } catch (e) {
    process.stderr.write('本机统计输出不是 JSON：' + local.out.slice(0, 200) + '\n');
    process.exit(1);
  }

  data.sourceNote = od.err
    ? '本机 DSH 统计（未接 Open Design：' + od.err.replace(/\s+/g, ' ').slice(0, 120) + '）'
    : '本机 DSH 统计（od-usage 没有输出可用数据）';
  process.stdout.write(JSON.stringify(data) + '\n');
}

main().catch((e) => {
  process.stderr.write('usage 入口失败：' + (e && e.message ? e.message : String(e)) + '\n');
  process.exit(1);
});
