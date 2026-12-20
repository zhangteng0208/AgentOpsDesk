#!/usr/bin/env node
/**
 * Open Design 套餐余额 / 额度窗口（「AI 用量」面板的第二个数据源）。
 *
 * 两种凭据，二选一，放在 <安装目录>\od-session.json（已在 .gitignore 里，不会进仓库）：
 *
 *   A. API Key —— 只能读钱包余额（Open Design 未开放 Coding Plan 窗口给 API Key）
 *      { "apiKey": "sk-amr-..." }
 *      GET https://amr-api.open-design.ai/api/v1/wallet/balance
 *
 *   B. 控制台会话 —— 能读 5 小时 / 7 天窗口 + 账单摘要，权限等同账号本身，会过期
 *      { "cookie": "…", "workspaceId": "24位小写字母数字" }
 *      GET https://amr-api.open-design.ai/api/v1/workspaces/<id>/billing/coding-plan-usage
 *      GET https://amr-api.open-design.ai/api/v1/billing/summary?timeZone=Asia/Shanghai
 *
 * 也可以用环境变量：OD_API_KEY / OD_SESSION_COOKIE / OD_WORKSPACE_ID。
 *
 * 输出（stdout，单行 JSON）—— 形状就是皮肤画的那种：
 *   { provider:"open-design",
 *     plan:{ tier, interval, periodEnd, status },
 *     codingPlan:{ percent, resetAt, windows:[{label,percent,resetAt,remainingUsd,limitUsd}] },
 *     wallet:{ balanceUsd, creditsPerUsd },
 *     account:{ name } }
 *
 * 任何一步失败都写 stderr 并以非 0 退出：面板会显示失败原因，而不是装成 0%。
 */

import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const INSTALL_DIR = join(HERE, '..');
const CONF = join(INSTALL_DIR, 'od-session.json');

const API = 'https://amr-api.open-design.ai/api/v1';
const TZ = 'Asia/Shanghai';
const TIMEOUT = 15000;
/** vela billing summary 自 2026-10-19 起 403；拿不到汇率时用文档常量 10,000 credits = $1 */
const FALLBACK_CREDITS_PER_USD = 10000;

function fail(msg) {
  process.stderr.write(String(msg) + '\n');
  process.exit(1);
}

async function loadConf() {
  let file = {};
  try { file = JSON.parse(await readFile(CONF, 'utf8')); } catch { /* 没文件就走环境变量 */ }
  return {
    apiKey: process.env.OD_API_KEY || file.apiKey || '',
    cookie: process.env.OD_SESSION_COOKIE || file.cookie || '',
    workspaceId: process.env.OD_WORKSPACE_ID || file.workspaceId || '',
    timeZone: file.timeZone || TZ,
  };
}

async function get(url, headers) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT);
  try {
    const res = await fetch(url, { headers, signal: ac.signal });
    const text = await res.text();
    if (!res.ok) {
      const hint = res.status === 401 || res.status === 403
        ? '（凭据失效或权限不足：控制台会话会过期，去 open-design.ai/cloud/dashboard 重新取一次）'
        : '';
      fail(`GET ${url} → HTTP ${res.status}${hint}\n${text.slice(0, 300)}`);
    }
    try { return JSON.parse(text); } catch { fail(`GET ${url} 返回的不是 JSON：${text.slice(0, 200)}`); }
  } finally {
    clearTimeout(timer);
  }
}

/** 窗口标签由 durationSeconds 反推，套餐改窗口长度时描述自动跟随 */
function windowLabel(sec) {
  const s = Number(sec) || 0;
  if (!s) return '窗口';
  if (s % 86400 === 0) return s / 86400 + ' 天';
  if (s % 3600 === 0) return s / 3600 + ' 小时';
  return Math.round(s / 60) + ' 分';
}

/** 从任意一层里把 windows 数组抠出来：不同接口/版本包裹深度不一样 */
function findWindows(obj) {
  const seen = new Set();
  const walk = (o) => {
    if (!o || typeof o !== 'object' || seen.has(o)) return null;
    seen.add(o);
    if (Array.isArray(o)) {
      for (const it of o) { const r = walk(it); if (r) return r; }
      return null;
    }
    if (Array.isArray(o.windows)) return o.windows;
    for (const v of Object.values(o)) { const r = walk(v); if (r) return r; }
    return null;
  };
  return walk(obj) || [];
}

function mapWindows(raw, perUsd) {
  return raw.map((w) => {
    const limit = Number(w.limitCredits);
    const remaining = Number(w.remainingCredits);
    const used = Number.isFinite(Number(w.usedCredits))
      ? Number(w.usedCredits)
      : (Number.isFinite(limit) && Number.isFinite(remaining) ? limit - remaining : NaN);
    if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(remaining)) return null; // 必填缺失就丢弃，不补 0
    const percent = Math.max(0, Math.min(100, (remaining / limit) * 100));
    return {
      label: windowLabel(w.durationSeconds),
      percent,
      resetAt: w.resetsAt || w.resetAt || '',
      remainingUsd: remaining / perUsd,
      limitUsd: limit / perUsd,
      usedUsd: Number.isFinite(used) ? used / perUsd : null,
    };
  }).filter(Boolean);
}

function rankByWindow(ws) {
  // 取最紧的那个窗口作为面板主条：剩余最少的最先卡住用量
  return ws.slice().sort((a, b) => a.percent - b.percent)[0] || null;
}

async function main() {
  const conf = await loadConf();
  const perUsd = FALLBACK_CREDITS_PER_USD;
  const out = {
    provider: 'open-design',
    plan: {},
    codingPlan: null,
    wallet: null,
    account: {},
  };

  if (conf.cookie && conf.workspaceId) {
    const headers = { cookie: conf.cookie, accept: 'application/json' };
    const usage = await get(`${API}/workspaces/${conf.workspaceId}/billing/coding-plan-usage`, headers);
    const windows = mapWindows(findWindows(usage), perUsd);
    if (!windows.length) fail('接口里没找到可用的额度窗口（字段缺失，按契约丢弃而不是补 0）');

    let summary = null;
    try { summary = await get(`${API}/billing/summary?timeZone=${encodeURIComponent(conf.timeZone)}`, headers); } catch { /* 摘要失败不影响窗口 */ }

    const worst = rankByWindow(windows);
    out.codingPlan = {
      percent: worst.percent,
      resetAt: worst.resetAt,
      label: worst.label,
      windows,
    };
    if (summary) {
      // 真实响应是扁平的：membershipTier / billingInterval / subscriptionStatus /
      // subscriptionCurrentPeriodEnd / balanceUsd / creditsPerUsd …；老版本可能套一层 data。
      const s = summary.data && typeof summary.data === 'object' ? summary.data : summary;
      const wsName = s.workspace && (s.workspace.name || s.workspace.slug);
      const money = s.wallet && (s.wallet.balanceUsd != null ? s.wallet.balanceUsd : s.wallet.balance);
      const bal = s.balanceUsd != null ? s.balanceUsd : (s.totalAvailableCreditsUsd != null ? s.totalAvailableCreditsUsd : money);
      if (bal != null && Number.isFinite(Number(bal))) out.wallet = { balanceUsd: Number(bal), creditsPerUsd: perUsd };

      const planName = (s.plan && (s.plan.tier || s.plan.name || s.plan.slug)) || s.membershipTier || usage.tier;
      if (planName) out.plan.tier = String(planName);
      const interval = (s.plan && s.plan.interval) || s.billingInterval;
      if (interval) out.plan.interval = String(interval);
      const pe = (s.plan && (s.plan.periodEnd || s.plan.currentPeriodEnd)) || s.periodEnd
        || s.subscriptionCurrentPeriodEnd || s.currentPeriodEnd;
      if (pe) out.plan.periodEnd = pe;
      const status = (s.plan && s.plan.status) || s.subscriptionStatus || s.subscriptionEntitlementStatus;
      if (status) out.plan.status = String(status);
      if (s.creditsPerUsd) out.wallet = { ...(out.wallet || {}), creditsPerUsd: Number(s.creditsPerUsd) };
      if (wsName) out.account.name = String(wsName);

      // 宿主日志摘要（UsageFeed.Summarize）读的是 balance.totalUsd / consumption.todayUsd，
      // 这里按同一套键再写一份别名，免得为了换个字段名去重编译宿主。
      if (out.wallet) out.balance = { totalUsd: out.wallet.balanceUsd };
      const today = s.todayConsumedUsd != null ? Number(s.todayConsumedUsd) : NaN;
      if (Number.isFinite(today)) out.consumption = { todayUsd: today };
    }
    if (!out.wallet) out.wallet = null;
    process.stdout.write(JSON.stringify(out) + '\n');
    return;
  }

  if (conf.apiKey) {
    const bal = await get(`${API}/wallet/balance`, {
      authorization: 'Bearer ' + conf.apiKey,
      accept: 'application/json',
    });
    const d = bal && bal.data && typeof bal.data === 'object' ? bal.data : bal;
    const usd = d.balanceUsd != null ? d.balanceUsd : d.balance;
    if (usd == null || !Number.isFinite(Number(usd))) fail('钱包接口里没有 balanceUsd：' + JSON.stringify(bal).slice(0, 200));
    out.wallet = { balanceUsd: Number(usd), creditsPerUsd: perUsd };
    out.plan.status = 'wallet-only';
    // 说明白为什么没有窗口，别让人以为程序坏了
    out.note = 'API Key 读不到 Coding Plan 窗口（Open Design 未开放该接口）；要 5 小时 / 7 天进度条请在 od-session.json 里配控制台会话 cookie + workspaceId';
    process.stdout.write(JSON.stringify(out) + '\n');
    return;
  }

  fail(`没有凭据：请在 ${CONF} 里写 {"apiKey":"sk-amr-..."} 或 {"cookie":"…","workspaceId":"…"}（控制台会话可读完整额度窗口）`);
}

main().catch((e) => fail('od-usage 失败：' + (e && e.message ? e.message : String(e))));
