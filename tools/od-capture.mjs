#!/usr/bin/env node
// od-capture.mjs —— 在已开启远程调试的 Edge 里等用户登录 Open Design，
// 抓到会话 cookie 后立刻把额度写成本机凭据文件（od-session.json）。
// 用法: node tools/od-capture.mjs [--port 9223] [--dir D:\AgentOpsDesk] [--wait 900]

import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf("--" + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const PORT = Number(opt("port", "9223"));
const TARGET_DIRS = opt("dir", "D:\\AgentOpsDesk,F:\\AgentOpsDesk").split(",");
const WAIT_SEC = Number(opt("wait", "900"));
const API = "https://amr-api.open-design.ai";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cdpCookies() {
  const ver = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  let n = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  };
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const i = ++n;
      pending.set(i, (m) => (m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result)));
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  await new Promise((r) => (ws.onopen = r));
  const { cookies } = await send("Storage.getCookies", {});
  ws.close();
  return cookies;
}

const isSession = (c) => /^__Secure-better-auth\.session_token/.test(c.name) && /open-design|amr-api/.test(c.domain);

function cookieHeader(cookies) {
  // amr-api 域优先，其余（.open-design.ai）一并带上
  const pick = cookies.filter((c) => /open-design|amr-api/.test(c.domain));
  return pick.map((c) => `${c.name}=${c.value}`).join("; ");
}

async function api(pathname, cookie, extraHeaders = {}) {
  const res = await fetch(API + pathname, {
    headers: { accept: "application/json", cookie, origin: "https://open-design.ai", referer: "https://open-design.ai/", ...extraHeaders },
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

async function main() {
  const deadline = Date.now() + WAIT_SEC * 1000;
  console.log(`等待 Open Design 登录会话（最多 ${WAIT_SEC}s，CDP :${PORT}）…`);
  let cookie = null;
  while (Date.now() < deadline) {
    try {
      const cookies = await cdpCookies();
      if (cookies.some(isSession)) {
        cookie = cookieHeader(cookies);
        break;
      }
    } catch (e) {
      console.error("CDP 读取失败:", e.message);
      await sleep(5000);
      continue;
    }
    await sleep(4000);
  }
  if (!cookie) {
    console.error("超时：没抓到会话 cookie。请在打开的 Edge 窗口里登录 open-design.ai 后重试。");
    process.exit(2);
  }
  console.log("✓ 抓到会话 cookie（长度 " + cookie.length + "）");

  const ws = await api("/api/v1/workspaces", cookie);
  let workspaceId = null;
  // 真实响应：{ items:[{ workspaceId, workspaceName, isDefault, role }] }
  // 老版本/别处可能套一层 data.workspaces，这里几种都认，别只认一种形状。
  const list = ws.json?.items ?? ws.json?.data?.items ?? ws.json?.data?.workspaces ?? ws.json?.workspaces ?? ws.json?.data ?? ws.json;
  if (Array.isArray(list) && list[0]) {
    const own = list.find((w) => w && (w.isDefault || w.role === "owner")) || list[0];
    workspaceId = own.workspaceId ?? own.id ?? null;
  }
  console.log("workspaces:", ws.status, JSON.stringify(ws.json).slice(0, 300));

  const summary = await api("/api/v1/billing/summary?timeZone=Asia%2FShanghai", cookie);
  console.log("billing/summary:", summary.status, JSON.stringify(summary.json).slice(0, 600));

  if (!workspaceId) {
    const guess = JSON.stringify(summary.json ?? "").match(/"workspaceId"\s*:\s*"([^"]+)"/);
    if (guess) workspaceId = guess[1];
  }
  if (workspaceId) {
    const usage = await api(`/api/v1/workspaces/${workspaceId}/billing/coding-plan-usage`, cookie);
    console.log("coding-plan-usage:", usage.status, JSON.stringify(usage.json).slice(0, 800));
  }

  const payload = { cookie, workspaceId, at: Date.now(), source: "od-capture.mjs" };
  for (const dir of TARGET_DIRS) {
    const d = dir.trim();
    if (!d) continue;
    try {
      fs.mkdirSync(d, { recursive: true });
      const file = path.join(d, "od-session.json");
      fs.writeFileSync(file, JSON.stringify(payload, null, 1), { mode: 0o600 });
      console.log("✓ 已写入", file);
    } catch (e) {
      console.error("写入失败", d, e.message);
    }
  }
}

await main();
