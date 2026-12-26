/* ============================================================================
 * GIT PULSE · 提交脉冲
 * 时钟卡片下方左侧的 Git 遥测面板；与右侧用量/邮件并排。
 *
 * 数据契约保持不变（宿主写入 window.__AO_GIT__ 后派发 ao-git 事件）：
 *   { at, enabled, show, intervalSec,
 *     repos:    [{ name, path, branch, count, dirtyFiles, error }],
 *     timeline: [{ repo, shortSha, author, at, subject, add, del, files, merge }],
 *     stats:    { repos, total, today, week, lastAt } }
 * 显示开关：window.__AO_GIT_SHOW__ / window.__AO_GIT_SET_SHOW__(bool)。
 * 离线静态：window.__AO_GIT_STATIC__；系统 prefers-reduced-motion 同样停住画面。
 *
 * 视觉结构（全部数字都来自现有 Git 数据，不虚构指标）：
 *   ① HERO      总提交 + 今日 / 近 7 日 / 单日峰值，右侧轨道表盘显示仓库数
 *   ② 提交快讯   自动轮播时间线：仓库、SHA、提交说明、作者、增删行、文件数
 *   ③ FLOW      全宽提交流量：单色柱 + 面积线 + 扫描游标 + 日期/总量标注
 *   ④ RHYTHM    星期 × 2 小时活跃节律：纯白明度热度 + 扫光 + 当前时段框
 *   ⑤ REPOS     仓库脉冲榜：序号、名称、提交数、占比、单色能量条
 *   配色         参照 DESIGN-spacex.md：纯黑、冷白、发丝线、无彩色强调。
 * ==========================================================================*/
(function () {
  'use strict';
  if (window.__AO_GIT_PANEL__) return;
  window.__AO_GIT_PANEL__ = true;

  var WIDTH = 300;
  var GAP = 10;
  var ROW_H = 21, ROW_GAP = 2;
  var DBAR_H = 88, HBAR_H = 90;
  var ROTATE_MS = 4200;
  var SLOTS = 12;                    // 2 小时一档
  var VISIBLE_DAYS = 16;
  var SCROLL_DAYS_PER_SEC = 0.32;
  var STATIC = !!window.__AO_GIT_STATIC__;
  var REDUCED = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  var MOTION = !STATIC && !REDUCED;

  var CSS = `
.ao-git{
  /* DESIGN-spacex.md · light surface: white canvas, ink, cool paper, light hairline */
  --gp-bg:#ffffff;--gp-surface:#f0f0fa;--gp-ink:#000000;--gp-ink2:#5a5a5f;--gp-mute:#5a5a5f;
  --gp-line:#e0e0e8;--gp-a:#000000;--gp-b:#000000;--gp-c:#3a3a3f;--gp-d:#5a5a5f;
  --gp-metal:#5a5a5f;--gp-sheen:rgba(255,255,255,.46);--gp-red:#c62828;
  /* canvas tokens: keep the neutral palette explicit inside this widget */
  --bg:var(--gp-bg);--band:var(--gp-surface);--panel:var(--gp-bg);--ink:var(--gp-ink);--ink2:var(--gp-ink2);--mute:var(--gp-mute);--hair:var(--gp-line);--accent:var(--gp-b);
  position:absolute;z-index:2;box-sizing:border-box;display:flex;flex-direction:column;gap:3px;
  padding:8px 12px 7px;pointer-events:none;overflow:hidden;
  font-family:var(--font);color:var(--gp-ink);
  text-shadow:none;
  background:var(--gp-bg);
  border:1px solid var(--gp-line);border-top-color:var(--gp-ink);
  transition:opacity .45s ease;
}
/* DESIGN-spacex.md · dark surface: canvas night, near-black soft, cool white, hairline on dark */
:root[data-theme="dark"] .ao-git{
  --gp-bg:#000000;--gp-surface:#0a0a0a;--gp-ink:#ffffff;--gp-ink2:#f0f0fa;--gp-mute:#a6a6b0;
  --gp-line:#3a3a3f;--gp-a:#ffffff;--gp-b:#f0f0fa;--gp-c:#c8c8d2;--gp-d:#a6a6b0;
  --gp-metal:#b5b5c0;--gp-sheen:rgba(0,0,0,.40);--gp-red:#ff6b6b;
}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) .ao-git{
  --gp-bg:#000000;--gp-surface:#0a0a0a;--gp-ink:#ffffff;--gp-ink2:#f0f0fa;--gp-mute:#a6a6b0;
  --gp-line:#3a3a3f;--gp-a:#ffffff;--gp-b:#f0f0fa;--gp-c:#c8c8d2;--gp-d:#a6a6b0;
  --gp-metal:#b5b5c0;--gp-sheen:rgba(0,0,0,.40);--gp-red:#ff6b6b;
}}
.ao-git.stale{opacity:.52}
.ao-git *{box-sizing:border-box}

/* header — restrained instrument chrome */
.ao-git .gh{display:flex;justify-content:space-between;align-items:center;gap:8px;border-bottom:1px solid var(--gp-line);padding-bottom:5px;flex:none;line-height:1.25}
.ao-git .gh>b{display:inline-flex;align-items:center;font-size:11.5px;font-weight:800;letter-spacing:.12em;white-space:nowrap;color:var(--gp-ink)}
.ao-git .gh>b i{font-style:normal;font-family:var(--cjk);font-weight:500;font-size:7.5px;color:var(--gp-ink);letter-spacing:.08em;margin-left:6px;padding:1px 4px;border:1px solid var(--gp-line);border-radius:1px;background:var(--gp-surface);text-shadow:none}
.ao-git .gp-status{display:inline-flex;align-items:center;gap:6px;flex:none}
.ao-git .gp-live{display:inline-flex;align-items:center;gap:3px}
.ao-git .gp-live u{display:inline-block;width:4px;height:4px;border-radius:50%;background:var(--gp-a);animation:gpBlink 2s ease-in-out infinite}
.ao-git .gp-live b{font-size:6.5px;font-weight:800;letter-spacing:.13em;color:var(--gp-a)}
.ao-git .gp-live.wait u{background:transparent;box-shadow:inset 0 0 0 1px var(--gp-c)}
.ao-git .gp-live.wait b{color:var(--gp-c)}
.ao-git .gp-live.off u{background:transparent;box-shadow:inset 0 0 0 1px var(--gp-d);animation:none;opacity:.6}
.ao-git .gp-live.off b{color:var(--gp-d);opacity:.72}
.ao-git .gh em{font-style:normal;font-size:6.5px;color:var(--gp-mute);white-space:nowrap;letter-spacing:.07em;font-variant-numeric:tabular-nums;flex:none}

/* hero — near-black instrument plate with a single white booster spine */
.ao-git .hero{position:relative;flex:none;display:grid;grid-template-columns:minmax(0,1fr) 78px;align-items:center;gap:4px;padding:5px 6px 6px 10px;border:1px solid var(--gp-line);border-radius:2px;overflow:hidden;background:var(--gp-surface)}
.ao-git .hero::before{content:"";position:absolute;left:0;top:0;bottom:0;width:2px;background:var(--gp-ink)}
.ao-git .hero::after{content:"";position:absolute;right:0;top:0;width:26px;height:1px;background:var(--gp-ink2);opacity:.72}
.ao-git .hero-copy{min-width:0;position:relative;z-index:1}
.ao-git .kicker{display:flex;align-items:center;gap:4px;font-size:6.5px;line-height:1.3;letter-spacing:.13em;color:var(--gp-mute);white-space:nowrap}
.ao-git .kicker .kp{display:inline-block;width:4px;height:4px;background:var(--gp-a);border-radius:50%}
.ao-git .kicker span{color:var(--gp-ink);font-weight:700}
.ao-git .kicker em{font-style:normal;font-family:var(--cjk);letter-spacing:.04em}
.ao-git .total{display:flex;align-items:baseline;gap:5px;line-height:1;margin:1px 0 3px;min-width:0}
.ao-git .total b{font-size:36px;font-weight:800;line-height:1.02;letter-spacing:-.06em;font-variant-numeric:tabular-nums;color:var(--gp-ink);
  background:linear-gradient(108deg,var(--gp-ink) 8%,var(--gp-metal) 36%,var(--gp-ink) 54%,var(--gp-ink) 90%);background-size:220% 100%;-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;animation:gpShimmer 7s linear infinite}
.ao-git .total span{font-size:6.5px;font-weight:800;letter-spacing:.15em;color:var(--gp-ink2);white-space:nowrap;text-shadow:none}
.ao-git .kpis{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:3px;max-width:172px}
.ao-git .kpi{display:flex;align-items:baseline;justify-content:space-between;gap:2px;min-width:0;padding:1px 4px;border:1px solid var(--gp-line);border-radius:1px;background:var(--gp-bg);white-space:nowrap;overflow:hidden;line-height:1.5}
.ao-git .kpi span{font-family:var(--cjk);font-size:6.5px;color:var(--gp-mute);letter-spacing:.01em}
.ao-git .kpi b{font-size:10px;font-weight:700;color:var(--gp-ink);font-variant-numeric:tabular-nums;letter-spacing:-.02em}
.ao-git .kpi.today b{color:var(--gp-a)}
.ao-git .kpi.week b{color:var(--gp-b)}
.ao-git .kpi.peak b{color:var(--gp-c)}

/* orbital dial — flat monochrome arcs, motion without glow */
.ao-git .dial{position:relative;width:78px;height:78px;display:grid;place-items:center;flex:none;justify-self:end}
.ao-git .dial .orb{position:absolute;inset:0;border-radius:50%;background:conic-gradient(from 0deg,transparent 0deg 42%,color-mix(in srgb,var(--gp-b) 24%,transparent) 66%,var(--gp-a) 85%,transparent 87% 100%);-webkit-mask:radial-gradient(farthest-side,transparent calc(100% - 2px),#000 calc(100% - 1.8px));mask:radial-gradient(farthest-side,transparent calc(100% - 2px),#000 calc(100% - 1.8px));animation:gpSpin 6.4s linear infinite}
.ao-git .dial .orb2{position:absolute;inset:6px;border-radius:50%;border:1px dashed color-mix(in srgb,var(--gp-c) 44%,transparent);animation:gpSpinRev 22s linear infinite}
.ao-git .dial .sat{position:absolute;inset:0;border-radius:50%;animation:gpSpin 11s linear infinite}
.ao-git .dial .sat::before{content:"";position:absolute;left:50%;top:-1px;width:3px;height:3px;margin-left:-1.5px;border-radius:50%;background:var(--gp-a)}
.ao-git .dial .core{position:absolute;inset:16px;border-radius:50%;background:radial-gradient(circle at 35% 30%,color-mix(in srgb,var(--gp-ink2) 9%,transparent),transparent 62%),var(--gp-bg);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--gp-ink2) 32%,transparent);animation:gpBreathe 3.8s ease-in-out infinite}
.ao-git .dial .dial-val{position:relative;z-index:2;display:flex;flex-direction:column;align-items:center;line-height:1}
.ao-git .dial .dial-val b{font-size:20px;font-weight:800;letter-spacing:-.04em;color:var(--gp-ink);font-variant-numeric:tabular-nums}
.ao-git .dial .dial-val small{font-size:5.5px;font-weight:800;letter-spacing:.15em;color:var(--gp-ink2);margin-top:2px}

/* latest commit ticker — one crisp datum rail */
.ao-git .now{position:relative;flex:none;min-width:0;display:flex;flex-direction:column;gap:1px;padding:4px 7px 6px 9px;border:1px solid var(--gp-line);border-radius:2px;overflow:hidden;
  background:linear-gradient(110deg,color-mix(in srgb,var(--gp-ink) 4%,transparent),transparent 42%),var(--gp-surface);
  transition:opacity .24s ease,transform .24s ease}
.ao-git .now::before{content:"";position:absolute;left:0;top:0;bottom:0;width:2px;background:var(--gp-ink)}
.ao-git .now.fade{opacity:0;transform:translateY(2px)}
.ao-git .now.idle{opacity:.68}
.ao-git .now.idle .tick{opacity:0}
.ao-git .now .sig{display:flex;align-items:center;gap:4px;min-width:0;line-height:1.25;font-size:6.5px}
.ao-git .now .lbl{display:inline-flex;align-items:center;gap:3px;flex:none;color:var(--gp-mute);letter-spacing:.09em;font-weight:700;white-space:nowrap}
.ao-git .now .lbl>i{display:inline-block;width:4px;height:4px;border-radius:50%;background:var(--gp-a)}
.ao-git .now .lbl .idx{font-style:normal;font-weight:500;color:var(--gp-a);letter-spacing:.01em;font-variant-numeric:tabular-nums}
.ao-git .now .sig .repo{min-width:0;flex:1 1 auto;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--gp-a);font-weight:700;letter-spacing:.01em}
.ao-git .now .sig .sha{flex:none;color:var(--gp-ink2);border:1px solid var(--gp-line);background:transparent;padding:0 3px;border-radius:1px;line-height:1.55;font-size:6.5px;font-variant-numeric:tabular-nums}
.ao-git .now .sig .sha:empty{display:none}
.ao-git .now .sig .age{flex:none;font-style:normal;color:var(--gp-mute);white-space:nowrap;letter-spacing:.01em}
.ao-git .now .sig .age:empty{display:none}
.ao-git .now .s{font-family:var(--cjk);font-size:9.5px;font-weight:500;color:var(--gp-ink);line-height:1.38;letter-spacing:.015em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ao-git .now .m{display:flex;align-items:center;gap:5px;min-width:0;font-size:6.5px;line-height:1.3;color:var(--gp-mute);white-space:nowrap;overflow:hidden}
.ao-git .now .m .au{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;color:var(--gp-ink2);letter-spacing:.015em}
.ao-git .now .m .add{flex:none;color:var(--gp-a);font-weight:700}
.ao-git .now .m .del{flex:none;color:var(--gp-d);font-weight:700;opacity:.68}
.ao-git .now .m .files{flex:none;color:var(--gp-mute)}
.ao-git .now .m .mtag{flex:none;color:var(--gp-c);border:1px solid color-mix(in srgb,var(--gp-c) 48%,transparent);padding:0 3px;border-radius:1px;font-size:6px;letter-spacing:.08em;line-height:1.5}
.ao-git .now .tick{position:absolute;left:0;right:0;bottom:0;height:1px;overflow:hidden}
.ao-git .now .tick u{display:block;width:100%;height:100%;background:linear-gradient(90deg,var(--gp-a),var(--gp-c));transform-origin:left;transform:scaleX(0);animation:gpTicker var(--gp-rotate) linear forwards;opacity:.85}

/* charts — flat paper plates with single-pixel registration ticks */
.ao-git .pair{display:flex;flex-direction:column;gap:5px;flex:none;min-width:0}
.ao-git .fig{position:relative;flex:none;min-width:0;padding:6px 8px 4px;border:1px solid var(--gp-line);border-radius:2px;overflow:hidden;background:var(--gp-surface)}
.ao-git .fig::after{content:"";position:absolute;right:0;top:0;width:22px;height:1px;background:var(--gp-ink2);opacity:.7}
.ao-git .hfig::after{background:var(--gp-c)}
.ao-git .cap{position:relative;z-index:2;display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:2px;font-size:7px;line-height:1.35;letter-spacing:.06em;color:var(--gp-mute);white-space:nowrap;pointer-events:none}
.ao-git .ttl{display:inline-flex;align-items:center;gap:4px;min-width:0;overflow:hidden;text-overflow:ellipsis}
.ao-git .ttl .mark{display:inline-block;flex:none;width:9px;height:2px;border-radius:1px;background:var(--gp-a)}
.ao-git .ttl .mark.heat{width:6px;height:6px;border-radius:1px;background:conic-gradient(from 45deg,var(--gp-a) 0 25%,var(--gp-c) 0 50%,var(--gp-a) 0 75%,var(--gp-c) 0)}
.ao-git .ttl .mark.repos{width:6px;height:6px;border-radius:1px;background:linear-gradient(135deg,var(--gp-a) 0 50%,var(--gp-c) 50%)}
.ao-git .ttl b{font-size:6.5px;font-weight:800;letter-spacing:.12em;color:var(--gp-a)}
.ao-git .hfig .ttl b{color:var(--gp-c)}
.ao-git .ttl u{text-decoration:none;font-family:var(--cjk);font-size:7px;font-weight:500;letter-spacing:.03em;color:var(--gp-ink2)}
.ao-git .cap em,.ao-git .lab2 em{font-style:normal;flex:none;font-size:6.5px;font-weight:500;letter-spacing:.02em;color:var(--gp-mute);font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis}
.ao-git canvas{position:static;inset:auto;display:block;width:100%;margin:0;flex:none}
.ao-git canvas.dbar{height:${DBAR_H}px}
.ao-git canvas.hbar{height:${HBAR_H}px}

/* repo leaderboard — equal white bars, rank encoded by length */
.ao-git .lab2{flex:none;display:flex;align-items:center;justify-content:space-between;gap:6px;padding:0;font-size:7px;line-height:1.35;white-space:nowrap}
.ao-git .repos-list{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;gap:${ROW_GAP}px;overflow:hidden}
.ao-git .rp{flex:0 0 auto;height:${ROW_H}px;display:flex;flex-direction:column;justify-content:center;gap:2px;min-width:0;overflow:hidden}
.ao-git .rp .rpt{display:flex;align-items:center;gap:4px;height:11px;line-height:11px;min-width:0}
.ao-git .rp .rk{flex:none;width:12px;font-size:6px;font-weight:700;color:var(--repo);letter-spacing:.01em;opacity:.92}
.ao-git .rp .rn{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--cjk);font-size:8px;font-weight:500;letter-spacing:.012em;color:var(--gp-ink)}
.ao-git .rp .uncommitted{flex:none;font-size:7.5px;line-height:11px;font-weight:800;color:var(--gp-red);letter-spacing:.01em;font-variant-numeric:tabular-nums}
.ao-git .rp .rv{flex:none;min-width:17px;text-align:right;font-size:8px;font-weight:700;color:var(--gp-ink);font-variant-numeric:tabular-nums}
.ao-git .rp .rpct{flex:none;width:28px;text-align:right;font-size:6px;color:var(--gp-mute);font-variant-numeric:tabular-nums;letter-spacing:.01em}
.ao-git .rp .rt{position:relative;height:4px;border-radius:1px;background:color-mix(in srgb,var(--gp-line) 76%,transparent);overflow:hidden}
.ao-git .rp .rt u{position:relative;display:block;width:0;height:100%;border-radius:1px;overflow:hidden;background:linear-gradient(90deg,color-mix(in srgb,var(--repo) 42%,var(--gp-bg)),var(--repo));transition:width .9s cubic-bezier(.2,.8,.25,1)}
.ao-git .rp .rt u::after{content:"";position:absolute;inset:0;background:linear-gradient(100deg,transparent 16%,var(--gp-sheen) 50%,transparent 84%);transform:translateX(-120%);animation:gpSheen 3.8s ease-in-out infinite;animation-delay:calc(var(--i) * .22s)}
.ao-git .repos-list .empty{display:flex;align-items:center;gap:6px;padding:4px 6px;font-family:var(--cjk);font-size:8px;line-height:1.45;color:var(--gp-mute);border:1px dashed var(--gp-line);border-radius:2px;background:var(--gp-bg)}
.ao-git .repos-list .empty::before{content:"";flex:none;width:4px;height:4px;border-radius:50%;background:var(--gp-c)}

/* empty / still states */
.ao-git.is-empty .hero{opacity:.76}
.ao-git.is-empty .dial .orb,.ao-git.is-empty .dial .orb2,.ao-git.is-empty .dial .sat{animation-play-state:paused;opacity:.3}
.ao-git.is-empty .dial .core{animation:none}
.ao-git.is-empty .total b{background:none;-webkit-text-fill-color:var(--gp-mute);color:var(--gp-mute);animation:none;letter-spacing:0}
.ao-git.static .orb,.ao-git.static .orb2,.ao-git.static .sat,.ao-git.static .core,.ao-git.static .total b,.ao-git.static .gp-live u,.ao-git.static .rp .rt u::after{animation:none!important}
.ao-git.static .now{transition:none}
.ao-git.static .now .tick u{animation:none!important;transform:scaleX(1)}
.ao-git.static .rp .rt u::after{display:none}
.ao-git.static .rp .rt u{transition:none}

@keyframes gpSpin{to{transform:rotate(360deg)}}
@keyframes gpSpinRev{to{transform:rotate(-360deg)}}
@keyframes gpBreathe{0%,100%{transform:scale(.95)}50%{transform:scale(1.03)}}
@keyframes gpShimmer{from{background-position:0% 50%}to{background-position:-220% 50%}}
@keyframes gpBlink{0%,100%{opacity:1}50%{opacity:.35}}
@keyframes gpTicker{from{transform:scaleX(0)}to{transform:scaleX(1)}}
@keyframes gpSheen{0%{transform:translateX(-120%)}58%,100%{transform:translateX(240%)}}
@media (prefers-reduced-motion:reduce){
  .ao-git,.ao-git *{animation:none!important;transition:none!important}
  .ao-git .now .tick u{transform:scaleX(1)!important}
  .ao-git .rp .rt u::after{display:none!important}
}
@media (max-width:1500px){.ao-git{display:none}}
`;

  var box = null, headEl = null, nowEl = null, metaEl = null, subEl = null;
  var dbar = null, dctx = null, hbar = null, hctx = null, reposEl = null;
  var totalNumEl = null, todayEl = null, weekEl = null, peakEl = null, dialNumEl = null;
  var nowRepoEl = null, nowShaEl = null, nowAgeEl = null, nowIndexEl = null, tickFill = null;
  var dCapEnEl = null, dCapHintEl = null, hCapHintEl = null, repoMetaEl = null;

  var data = null;
  var rotIdx = 0, rotTimer = 0, fadeTimer = 0, rafId = 0, countRaf = 0;
  var lastT = 0, offset = 0, heatPhase = 0;
  var lastHeat = 0, lastDaily = 0;
  var bound = false;
  var paintVersion = 0;

  /* ---------------- 显示开关 ---------------- */

  function wantShow() { return window.__AO_GIT_SHOW__ !== false; }

  function teardown() {
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    if (countRaf) { cancelAnimationFrame(countRaf); countRaf = 0; }
    if (rotTimer) { clearInterval(rotTimer); rotTimer = 0; }
    if (fadeTimer) { clearTimeout(fadeTimer); fadeTimer = 0; }
    if (box && box.parentElement) box.parentElement.removeChild(box);
    box = null; headEl = null; nowEl = null; metaEl = null; subEl = null;
    reposEl = null; dbar = null; dctx = null; hbar = null; hctx = null;
    totalNumEl = null; todayEl = null; weekEl = null; peakEl = null; dialNumEl = null;
    nowRepoEl = null; nowShaEl = null; nowAgeEl = null; nowIndexEl = null; tickFill = null;
    dCapEnEl = null; dCapHintEl = null; hCapHintEl = null; repoMetaEl = null;
    data = null; lastT = 0; rotIdx = 0; offset = 0;
    paintRepos._sig = ''; paintRepos._limit = -1;
    render._natural = 0;
  }

  var showTries = 0;
  function setShown(on) {
    window.__AO_GIT_SHOW__ = !!on;
    if (on) {
      if (mount()) { showTries = 0; render(); }
      else if (showTries++ < 25) setTimeout(function () { if (wantShow()) setShown(true); }, 300);
    } else {
      showTries = 0;
      teardown();
    }
    return on ? 'on' : 'off';
  }
  window.__AO_GIT_SET_SHOW__ = setShown;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function shortDate(key) { var p = String(key || '').split('-'); return p.length === 3 ? pad2(+p[1]) + '-' + pad2(+p[2]) : String(key || ''); }
  function weekName(wd) { return ['周一', '周二', '周三', '周四', '周五', '周六', '周日'][wd] || '—'; }

  function ago(iso) {
    var t = Date.parse(iso);
    if (!isFinite(t)) return '';
    var s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return Math.floor(s) + ' 秒前';
    if (s < 3600) return Math.floor(s / 60) + ' 分前';
    if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
    if (s < 86400 * 30) return Math.floor(s / 86400) + ' 天前';
    return Math.floor(s / (86400 * 30)) + ' 个月前';
  }

  function pal(name) {
    var node = box || document.documentElement;
    var v = getComputedStyle(node).getPropertyValue(name).trim();
    if (!v) v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return v || '';
  }

  function hexRgb(v) {
    var m = /^#([0-9a-f]{6})$/i.exec(v);
    if (m) { var n = parseInt(m[1], 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
    m = /^#([0-9a-f]{3})$/i.exec(v);
    if (m) { var s = m[1]; return [parseInt(s[0] + s[0], 16), parseInt(s[1] + s[1], 16), parseInt(s[2] + s[2], 16)]; }
    return null;
  }

  function palAlpha(name, alpha) {
    var v = pal(name);
    if (!v) return '';
    var rgb = hexRgb(v);
    if (rgb) return 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',' + alpha + ')';
    var m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(v);
    if (m) return 'rgba(' + m[1] + ',' + m[2] + ',' + m[3] + ',' + alpha + ')';
    return '';
  }

  var repoColors = {};
  function repoOrder() {
    var m = {}, list = (data && data.timeline) || [];
    list.forEach(function (c) { if (c && c.repo) m[c.repo] = (m[c.repo] || 0) + 1; });
    ((data && data.repos) || []).forEach(function (r) {
      if (r && r.name && !(r.name in m)) m[r.name] = typeof r.count === 'number' ? r.count : 0;
    });
    return Object.keys(m).sort(function (a, b) {
      var diff = (m[b] || 0) - (m[a] || 0);
      return diff || (a < b ? -1 : a > b ? 1 : 0);
    });
  }
  function repoColor(name) {
    if (repoColors[name]) return repoColors[name];
    var order = repoOrder(), idx = order.indexOf(name);
    var palette = ['--gp-a', '--gp-b', '--gp-c', '--gp-d'];
    if (idx < 0) idx = Object.keys(repoColors).length;
    repoColors[name] = pal(palette[idx % palette.length]) || pal('--gp-a') || '#ffffff';
    return repoColors[name];
  }
  function ensureColors() {
    repoColors = {};
    repoOrder().forEach(function (name) { repoColor(name); });
  }
  function repoSummary() {
    var t = {};
    ((data && data.timeline) || []).forEach(function (c) { if (c && c.repo) t[c.repo] = (t[c.repo] || 0) + 1; });
    var byName = {};
    ((data && data.repos) || []).forEach(function (r) { if (r && r.name) byName[r.name] = r; });
    var order = repoOrder(), rows = [];
    order.forEach(function (name) {
      var r = byName[name];
      rows.push({
        name: name,
        count: (r && typeof r.count === 'number') ? r.count : (t[name] || 0),
        dirtyFiles: (r && typeof r.dirtyFiles === 'number' && isFinite(r.dirtyFiles)) ? r.dirtyFiles : null
      });
    });
    var stats = (data && data.stats) || {};
    var total = Number(stats.total);
    if (!total || total < 0) total = Math.max((data && data.timeline || []).length, rows.reduce(function (s, r) { return s + r.count; }, 0));
    rows.forEach(function (r) { r.color = repoColor(r.name); r.pct = total > 0 ? Math.min(100, r.count / total * 100) : 0; });
    return rows;
  }

  /* ---------------- canvas ---------------- */

  function fit(cv) {
    if (!cv) return null;
    var r = cv.getBoundingClientRect();
    var h = r.height || parseFloat(cv.style.height) || 0;
    if (!r.width || !h) return null;
    var dpr = window.__AO_PIXEL_RATIO__
      ? window.__AO_PIXEL_RATIO__()
      : Math.min(2, window.devicePixelRatio || 1);
    cv.width = Math.round(r.width * dpr);
    cv.height = Math.round(h * dpr);
    var c = cv.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    return c;
  }

  function resizeAll() {
    dctx = fit(dbar);
    hctx = fit(hbar);
    drawDaily(0);
    drawHeat();
  }

  function rrect(c, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    c.beginPath();
    c.moveTo(x + r, y);
    c.lineTo(x + w - r, y);
    c.quadraticCurveTo(x + w, y, x + w, y + r);
    c.lineTo(x + w, y + h - r);
    c.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    c.lineTo(x + r, y + h);
    c.quadraticCurveTo(x, y + h, x, y + h - r);
    c.lineTo(x, y + r);
    c.quadraticCurveTo(x, y, x + r, y);
    c.closePath();
  }

  function drawNoSignal(c, W, H, text) {
    var y = H / 2 + 4;
    c.save();
    c.strokeStyle = palAlpha('--gp-b', .22); c.lineWidth = 1; c.setLineDash([2, 3]);
    c.beginPath(); c.moveTo(4, y + .5); c.lineTo(W - 4, y + .5); c.stroke();
    c.setLineDash([]);
    c.fillStyle = pal('--gp-b') || pal('--mute'); c.globalAlpha = .68;
    c.font = '6.5px "JetBrains Mono","Noto Sans SC",monospace'; c.textAlign = 'center'; c.textBaseline = 'bottom';
    c.fillText(text, W / 2, y - 5);
    c.beginPath(); c.arc(W / 2, y, 1.6, 0, Math.PI * 2); c.fill();
    c.restore();
  }

  /* ---------------- FLOW · 提交流量 ---------------- */

  var series = null;
  var scrollOff = 0;

  function buildSeries() {
    series = null;
    if (!data || !data.timeline || !data.timeline.length) return;

    var today = new Date(); today.setHours(0, 0, 0, 0);
    var latestTs = 0;
    data.timeline.forEach(function (c) { var t = Date.parse(c.at); if (isFinite(t) && t > latestTs) latestTs = t; });
    var rightMs = today.getTime();
    if (latestTs && latestTs < today.getTime() - 7 * 86400000) {
      var lt = new Date(latestTs); lt.setHours(0, 0, 0, 0);
      rightMs = lt.getTime();
    }

    var span = 30, totalN = data.timeline.length;
    while (span < 90) {
      var cnt = 0;
      data.timeline.forEach(function (c) {
        var t = Date.parse(c.at);
        if (isFinite(t) && t >= rightMs - (span - 1) * 86400000) cnt++;
      });
      if (cnt >= totalN * 0.7) break;
      span += 15;
    }
    window.__AO_GIT_SPAN__ = span;

    var days = [], i;
    for (i = 0; i < span; i++) {
      var d = new Date(rightMs - (span - 1 - i) * 86400000);
      days.push(d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate());
    }

    var names = repoOrder(), per = {}, total = new Array(span).fill(0);
    names.forEach(function (nm) { per[nm] = new Array(span).fill(0); });
    data.timeline.forEach(function (c) {
      var t = Date.parse(c.at);
      if (!isFinite(t) || !per[c.repo]) return;
      var dt = new Date(t);
      var idx = days.indexOf(dt.getFullYear() + '-' + (dt.getMonth() + 1) + '-' + dt.getDate());
      if (idx < 0) return;
      per[c.repo][idx]++;
      total[idx]++;
    });
    var max = 0;
    total.forEach(function (n) { if (n > max) max = n; });
    series = { days: days, per: per, total: total, max: Math.max(1, max), span: span, names: names };

    var vis0 = Math.min(VISIBLE_DAYS, span), bestStart = 0, bestSum = -1;
    for (var st = 0; st + vis0 <= span; st++) {
      var sum = 0;
      for (var q = 0; q < vis0; q++) sum += total[st + q];
      if (sum > bestSum) { bestSum = sum; bestStart = st; }
    }
    scrollOff = bestStart;
  }

  function drawDaily(dt) {
    if (!dctx || !dbar) return;
    var W = dbar.clientWidth, H = dbar.clientHeight;
    if (!W || !H) return;
    dctx.clearRect(0, 0, W, H);
    if (!series) { drawNoSignal(dctx, W, H, 'NO SIGNAL · 等待提交数据'); return; }

    var LEFT = 3, RIGHT = 3, TOP = 17, BOTTOM = 13;
    var baseY = H - BOTTOM, plotW = W - LEFT - RIGHT, plotH = baseY - TOP;
    if (plotW < 12 || plotH < 8) return;
    var span = series.span, vis = Math.min(VISIBLE_DAYS, span);
    var maxOff = Math.max(0, span - vis);
    if (maxOff <= 0) scrollOff = 0;
    else if (MOTION) {
      scrollOff += (dt || 0) * SCROLL_DAYS_PER_SEC;
      if (scrollOff > maxOff) scrollOff = 0;
    } else if (scrollOff > maxOff) scrollOff = maxOff;

    var dayW = vis > 1 ? plotW / (vis - 1) : plotW;
    function px(idx) { return LEFT + (idx - scrollOff) * dayW; }
    function py(v) { return baseY - (v / series.max) * plotH; }

    dctx.save();
    // horizontal guides
    for (var g = 0; g < 3; g++) {
      var gy = Math.round(baseY - plotH * g / 2) + .5;
      dctx.beginPath(); dctx.moveTo(LEFT, gy); dctx.lineTo(W - RIGHT, gy);
      dctx.lineWidth = 1; dctx.setLineDash(g === 0 ? [] : [2, 3]);
      dctx.strokeStyle = palAlpha('--gp-b', g === 0 ? .28 : .13); dctx.stroke();
    }
    dctx.setLineDash([]);

    var first = Math.max(0, Math.floor(scrollOff) - 1);
    var last = Math.min(span - 1, Math.ceil(scrollOff + vis) + 1);

    // vertical bars
    dctx.save();
    dctx.beginPath(); dctx.rect(LEFT - 1, TOP - 1, plotW + 2, plotH + 2); dctx.clip();
    var barGrad = dctx.createLinearGradient(0, baseY, 0, TOP);
    barGrad.addColorStop(0, palAlpha('--gp-b', .40));
    barGrad.addColorStop(.6, palAlpha('--gp-a', .23));
    barGrad.addColorStop(1, palAlpha('--gp-a', .05));
    var bw = Math.max(2, Math.min(6.5, dayW * .32));
    for (var j = first; j <= last; j++) {
      var tv = series.total[j];
      if (!tv) continue;
      var bx = px(j), by = py(tv), bh = baseY - by;
      if (bx + bw < 0 || bx - bw > W) continue;
      dctx.fillStyle = barGrad;
      dctx.fillRect(bx - bw / 2, by, bw, bh);
    }
    dctx.restore();

    // scan reticle behind the curve
    var focusDay = Math.max(0, Math.min(span - 1, Math.round(scrollOff + (vis - 1) * 0.64)));
    var fx = px(focusDay), fy = py(series.total[focusDay]);
    if (fx >= LEFT && fx <= W - RIGHT) {
      var beam = dctx.createLinearGradient(0, TOP, 0, baseY);
      beam.addColorStop(0, palAlpha('--gp-a', .04));
      beam.addColorStop(.55, palAlpha('--gp-a', .26));
      beam.addColorStop(1, palAlpha('--gp-b', .10));
      dctx.strokeStyle = beam; dctx.lineWidth = 1;
      dctx.beginPath(); dctx.moveTo(fx + .5, TOP); dctx.lineTo(fx + .5, baseY); dctx.stroke();
    }

    // clipped area + glowing line
    dctx.save();
    dctx.beginPath(); dctx.rect(LEFT - 1, TOP - 1, plotW + 2, plotH + 3); dctx.clip();
    dctx.beginPath();
    dctx.moveTo(px(first), baseY);
    for (var a = first; a <= last; a++) dctx.lineTo(px(a), py(series.total[a]));
    dctx.lineTo(px(last), baseY); dctx.closePath();
    var areaGrad = dctx.createLinearGradient(0, TOP, 0, baseY);
    areaGrad.addColorStop(0, palAlpha('--gp-a', .32));
    areaGrad.addColorStop(.5, palAlpha('--gp-a', .11));
    areaGrad.addColorStop(1, palAlpha('--gp-b', 0));
    dctx.fillStyle = areaGrad; dctx.fill();

    dctx.beginPath();
    for (var s = first; s <= last; s++) {
      var sx = px(s), sy = py(series.total[s]);
      if (s === first) dctx.moveTo(sx, sy); else dctx.lineTo(sx, sy);
    }
    var lineGrad = dctx.createLinearGradient(LEFT, 0, W - RIGHT, 0);
    lineGrad.addColorStop(0, pal('--gp-b') || '#f0f0fa');
    lineGrad.addColorStop(.48, pal('--gp-a') || '#ffffff');
    lineGrad.addColorStop(1, pal('--gp-c') || '#c8c8d2');
    dctx.lineJoin = 'round'; dctx.lineCap = 'round';
    dctx.strokeStyle = lineGrad; dctx.lineWidth = 1.7;
    dctx.stroke();

    // day markers
    for (var m = first; m <= last; m++) {
      if (!series.total[m]) continue;
      var mx = px(m), my = py(series.total[m]);
      if (mx < LEFT - 1 || mx > W - RIGHT + 1) continue;
      dctx.beginPath(); dctx.arc(mx, my, 1.35, 0, Math.PI * 2);
      dctx.fillStyle = pal('--gp-a') || '#ffffff'; dctx.fill();
    }
    dctx.restore();

    // pulsing reticle
    if (fx >= LEFT && fx <= W - RIGHT) {
      var pulse = MOTION ? (Date.now() % 1900) / 1900 : 0;
      dctx.save();
      dctx.beginPath(); dctx.arc(fx, fy, 3.2 + pulse * 4.2, 0, Math.PI * 2);
      dctx.strokeStyle = palAlpha('--gp-a', (1 - pulse) * .75); dctx.lineWidth = 1; dctx.stroke();
      dctx.beginPath(); dctx.arc(fx, fy, 2.35, 0, Math.PI * 2);
      dctx.fillStyle = pal('--gp-a') || '#ffffff'; dctx.fill();
      dctx.beginPath(); dctx.arc(fx, fy, 1.05, 0, Math.PI * 2);
      dctx.fillStyle = pal('--bg') || '#000000'; dctx.fill();
      dctx.restore();
    }

    // top telemetry labels
    dctx.save();
    dctx.font = '6.5px "JetBrains Mono","Noto Sans SC",monospace';
    dctx.textBaseline = 'top'; dctx.textAlign = 'left';
    var tip = shortDate(series.days[focusDay]) + ' · ' + series.total[focusDay] + ' COMMITS';
    var tw = dctx.measureText(tip).width;
    var tipX = LEFT + 1, tipY = 1, tipH = 11;
    rrect(dctx, tipX, tipY, tw + 8, tipH, 1.5);
    dctx.fillStyle = palAlpha('--band', .9); dctx.fill();
    dctx.strokeStyle = palAlpha('--gp-a', .38); dctx.lineWidth = 1; dctx.stroke();
    dctx.fillStyle = pal('--gp-a') || '#ffffff'; dctx.fillText(tip, tipX + 4, tipY + 2.3);

    dctx.textAlign = 'right'; dctx.fillStyle = palAlpha('--gp-c', .9);
    dctx.fillText('MAX ' + series.max, W - RIGHT, 2.5);
    dctx.restore();

    // bottom date ticks
    var ticks = [Math.round(scrollOff), Math.round(scrollOff + (vis - 1) / 2), Math.round(scrollOff + vis - 1)];
    ticks = ticks.map(function (v) { return Math.max(0, Math.min(span - 1, v)); });
    dctx.save();
    dctx.font = '6.5px "JetBrains Mono",monospace'; dctx.textBaseline = 'top'; dctx.fillStyle = palAlpha('--mute', .95);
    for (var t = 0; t < ticks.length; t++) {
      var ti = ticks[t], tx = px(ti);
      if (tx < LEFT || tx > W - RIGHT) continue;
      dctx.fillStyle = palAlpha('--gp-b', .56);
      dctx.fillRect(Math.round(tx), baseY + 1, 1, 2);
      dctx.fillStyle = palAlpha('--ink2', .68);
      dctx.textAlign = t === 0 ? 'left' : t === ticks.length - 1 ? 'right' : 'center';
      var label = shortDate(series.days[ti]);
      var lx = t === 0 ? Math.max(LEFT, tx) : t === ticks.length - 1 ? Math.min(W - RIGHT, tx) : tx;
      dctx.fillText(label, lx, baseY + 4);
    }
    dctx.restore();
  }

  /* ---------------- RHYTHM · 星期 × 时段 ---------------- */

  function heatBuckets() {
    var grid = [], i, j;
    for (i = 0; i < 7; i++) grid.push(new Array(SLOTS).fill(0));
    var max = 1, peak = { wd: -1, sl: -1, n: 0 };
    ((data && data.timeline) || []).forEach(function (c) {
      var t = Date.parse(c.at);
      if (!isFinite(t)) return;
      var d = new Date(t);
      var wd = (d.getDay() + 6) % 7;
      var sl = Math.min(SLOTS - 1, Math.floor(d.getHours() / 2));
      grid[wd][sl]++;
      if (grid[wd][sl] > max) max = grid[wd][sl];
    });
    for (var w = 0; w < 7; w++) for (var s = 0; s < SLOTS; s++) {
      if (grid[w][s] > peak.n) peak = { wd: w, sl: s, n: grid[w][s] };
    }
    return { grid: grid, max: max, peak: peak };
  }

  function drawHeat() {
    if (!hctx || !hbar) return;
    var W = hbar.clientWidth, H = hbar.clientHeight;
    if (!W || !H) return;
    hctx.clearRect(0, 0, W, H);
    if (!data || !data.timeline || !data.timeline.length) { drawNoSignal(hctx, W, H, 'NO RHYTHM · 等待活跃采样'); return; }

    var b = heatBuckets();
    var padL = 16, padR = 2, padT = 12, padB = 2;
    var plotW = W - padL - padR, plotH = H - padT - padB;
    var cw = plotW / SLOTS, ch = plotH / 7;
    if (cw < 4 || ch < 4) return;

    // hour ticks
    hctx.save();
    hctx.font = '6px "JetBrains Mono",monospace'; hctx.textBaseline = 'top'; hctx.textAlign = 'center';
    [0, 3, 6, 9, 11].forEach(function (slot) {
      hctx.fillStyle = palAlpha('--gp-b', .72);
      hctx.fillText(pad2(slot * 2), padL + (slot + .5) * cw, 0.5);
    });

    var sweepX = padL + heatPhase * plotW;
    // SpaceX palette: intensity is luminance, not hue (white → cool white → silver).
    var hot = pal('--gp-a') || '#ffffff';
    var accent = pal('--gp-b') || '#f0f0fa';
    var cool = pal('--gp-c') || '#c8c8d2';
    var now = new Date(), nowWd = (now.getDay() + 6) % 7;
    var nowSl = Math.min(SLOTS - 1, Math.floor(now.getHours() / 2));

    for (var wd = 0; wd < 7; wd++) {
      for (var sl = 0; sl < SLOTS; sl++) {
        var n = b.grid[wd][sl];
        var x = padL + sl * cw + 1.1;
        var y = padT + wd * ch + .9;
        var w = Math.max(1.5, cw - 2.2), h = Math.max(1.5, ch - 1.8);
        var cx = x + w / 2;
        var dist = Math.abs(cx - sweepX);
        var boost = Math.max(0, 1 - dist / (cw * 1.35));
        rrect(hctx, x, y, w, h, 1.4);
        if (!n) {
          hctx.fillStyle = palAlpha('--gp-b', .055 + boost * .10);
          hctx.fill();
          hctx.strokeStyle = palAlpha('--gp-b', .10 + boost * .12);
          hctx.lineWidth = .6; hctx.stroke();
          continue;
        }
        var inten = n / b.max;
        var col = inten >= .66 ? hot : inten >= .30 ? accent : cool;
        hctx.globalAlpha = Math.min(1, .34 + .56 * Math.sqrt(inten) + boost * .32);
        hctx.fillStyle = col;
        hctx.fill();
        hctx.globalAlpha = 1;
      }
    }

    // sweeping light sheet
    var sheet = hctx.createLinearGradient(sweepX - cw * .65, 0, sweepX + cw * .65, 0);
    sheet.addColorStop(0, palAlpha('--gp-a', 0));
    sheet.addColorStop(.5, palAlpha('--gp-a', .12));
    sheet.addColorStop(1, palAlpha('--gp-a', 0));
    hctx.fillStyle = sheet; hctx.fillRect(Math.max(padL, sweepX - cw * .65), padT, Math.min(cw * 1.3, W - padL - Math.max(padL, sweepX - cw * .65)), plotH);
    hctx.fillStyle = palAlpha('--gp-a', .32); hctx.fillRect(Math.round(sweepX), padT, 1, plotH);

    // weekday labels
    hctx.font = '6.5px "Noto Sans SC",sans-serif'; hctx.textAlign = 'right'; hctx.textBaseline = 'middle';
    var names = ['一', '二', '三', '四', '五', '六', '日'];
    for (var d = 0; d < 7; d++) {
      hctx.fillStyle = d === nowWd ? palAlpha('--gp-a', .95) : palAlpha('--ink2', .62);
      hctx.fillText(names[d], padL - 4.5, padT + d * ch + ch / 2 + .2);
    }

    // current time-slot outline + small crown
    var cux = padL + nowSl * cw + 1.1, cuy = padT + nowWd * ch + .9;
    rrect(hctx, cux, cuy, Math.max(1.5, cw - 2.2), Math.max(1.5, ch - 1.8), 1.4);
    hctx.strokeStyle = pal('--gp-a') || '#ffffff'; hctx.lineWidth = 1;
    hctx.stroke();
    hctx.restore();
  }

  /* ---------------- render loop ---------------- */

  function draw(now) {
    rafId = 0;
    if (!box) return;
    if (!MOTION) { drawHeat(); drawDaily(0); return; }
    rafId = requestAnimationFrame(draw);
    if (document.hidden || box.offsetParent === null) return;

    var dt = lastT ? Math.min(0.1, (now - lastT) / 1000) : 0;
    lastT = now;
    heatPhase = (heatPhase + dt / 7.5) % 1;
    if (hctx && now - lastHeat > 66) { lastHeat = now; drawHeat(); }
    if (now - lastDaily > 49) { lastDaily = now; drawDaily(dt); }
  }

  /* ---------------- latest signal ---------------- */

  function paintNow() {
    if (!nowEl || !metaEl || !subEl || !data) return;
    var list = data.timeline || [];
    if (!list.length) return;
    if (rotIdx >= list.length) rotIdx = 0;
    var c = list[rotIdx];

    nowIndexEl.textContent = pad2(rotIdx + 1) + '/' + pad2(list.length);
    nowRepoEl.textContent = c.repo || 'UNKNOWN';
    nowShaEl.textContent = c.shortSha || '';
    nowAgeEl.textContent = ago(c.at);
    subEl.textContent = c.subject || '(无提交信息)';
    subEl.title = subEl.textContent;

    metaEl.textContent = '';
    metaEl.appendChild(el('span', 'au', '@ ' + (c.author || 'unknown')));
    if (c.merge) {
      metaEl.appendChild(el('span', 'mtag', 'MERGE'));
      if (c.add || c.del) {
        metaEl.appendChild(el('span', 'add', '+' + (c.add || 0)));
        metaEl.appendChild(el('span', 'del', '−' + (c.del || 0)));
      }
    } else {
      metaEl.appendChild(el('span', 'add', '+' + (c.add || 0)));
      metaEl.appendChild(el('span', 'del', '−' + (c.del || 0)));
    }
    if (typeof c.files === 'number') metaEl.appendChild(el('span', 'files', c.files + ' FILE' + (c.files === 1 ? '' : 'S')));

    if (MOTION && tickFill) {
      tickFill.style.animation = 'none';
      void tickFill.offsetWidth;
      tickFill.style.animation = '';
    }
  }

  function rotate() {
    if (!MOTION || !data) return;
    var list = data.timeline || [];
    if (list.length < 2) return;
    if (fadeTimer) clearTimeout(fadeTimer);
    nowEl.classList.add('fade');
    fadeTimer = setTimeout(function () {
      fadeTimer = 0;
      if (!box || !data) return;
      rotIdx = (rotIdx + 1) % Math.max(1, (data.timeline || []).length);
      paintNow();
      nowEl.classList.remove('fade');
    }, 190);
  }

  /* ---------------- repo leaderboard ---------------- */

  function paintRepos(maxRows) {
    if (!reposEl) return;
    var list = repoSummary();
    var limit = list.length ? Math.max(0, Math.min(list.length, maxRows == null ? list.length : maxRows)) : 0;
    var sig = paintVersion + '|' + (data ? (data.enabled === false ? 'off' : 'on') : 'nil');
    if (paintRepos._sig === sig && paintRepos._limit === limit) return;
    paintRepos._sig = sig; paintRepos._limit = limit;
    reposEl.textContent = '';
    reposEl.dataset.total = String(list.length);
    reposEl.dataset.hidden = String(Math.max(0, list.length - limit));

    if (!list.length) {
      var msg = !data ? '等待 Git 遥测接入…'
        : data.enabled === false ? 'Git 采集已关闭（托盘 → Git 仓库）'
        : '还没有仓库：托盘 → Git 仓库 → 添加仓库…';
      reposEl.appendChild(el('div', 'empty', msg));
      return;
    }

    var total = Number(data && data.stats && data.stats.total);
    if (!total || total < 0) total = Math.max((data && data.timeline || []).length, list.reduce(function (s, r) { return s + r.count; }, 0));

    list.slice(0, limit).forEach(function (r, idx) {
      var row = el('div', 'rp');
      row.style.setProperty('--repo', r.color);
      row.style.setProperty('--i', String(idx));
      var top = el('div', 'rpt');
      top.appendChild(el('span', 'rk', pad2(idx + 1)));
      top.appendChild(el('span', 'rn', r.name));
      top.querySelector('.rn').title = r.name;
      if (r.dirtyFiles > 0) {
        var dirty = el('span', 'uncommitted', '+' + r.dirtyFiles);
        dirty.title = r.dirtyFiles + ' 个文件有未提交改动';
        dirty.setAttribute('aria-label', dirty.title);
        top.appendChild(dirty);
      }
      top.appendChild(el('b', 'rv', String(r.count)));
      var pct = total > 0 ? Math.min(100, r.count / total * 100) : 0;
      top.appendChild(el('span', 'rpct', pct.toFixed(1) + '%'));
      row.appendChild(top);
      var track = el('div', 'rt');
      var fill = el('u');
      track.appendChild(fill);
      row.appendChild(track);
      reposEl.appendChild(row);
      var width = r.count > 0 ? Math.max(2, pct) : 0;
      var apply = function () { if (fill.isConnected) fill.style.width = Math.max(0, Math.min(100, width)) + '%'; };
      if (!MOTION) apply();
      else requestAnimationFrame(function () { setTimeout(apply, 30 + idx * 55); });
    });
  }

  /* ---------------- render ---------------- */

  function localDayKey(d) { return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate(); }

  function countToday(list) {
    var k = localDayKey(new Date()), n = 0;
    (list || []).forEach(function (c) { var t = Date.parse(c.at); if (isFinite(t) && localDayKey(new Date(t)) === k) n++; });
    return n;
  }

  function countLast7(list) {
    var start = new Date(); start.setHours(0, 0, 0, 0); start = start.getTime() - 6 * 86400000;
    var n = 0;
    (list || []).forEach(function (c) { var t = Date.parse(c.at); if (isFinite(t) && t >= start) n++; });
    return n;
  }

  function peakDayCount(list) {
    var by = {}, max = 0;
    (list || []).forEach(function (c) {
      var t = Date.parse(c.at); if (!isFinite(t)) return;
      var k = localDayKey(new Date(t)); by[k] = (by[k] || 0) + 1;
      if (by[k] > max) max = by[k];
    });
    return max;
  }

  function animateTotal(to) {
    if (countRaf) { cancelAnimationFrame(countRaf); countRaf = 0; }
    var target = Math.max(0, Number(to) || 0);
    if (!MOTION) { totalNumEl.textContent = target.toLocaleString('en-US'); return; }
    var from = parseInt((totalNumEl.textContent || '').replace(/[^0-9]/g, ''), 10);
    if (!isFinite(from)) from = 0;
    var startT = 0;
    function step(t) {
      if (!totalNumEl || !box) return;
      if (!startT) startT = t;
      var u = Math.min(1, (t - startT) / 760);
      var e = 1 - Math.pow(1 - u, 3);
      totalNumEl.textContent = Math.round(from + (target - from) * e).toLocaleString('en-US');
      if (u < 1) countRaf = requestAnimationFrame(step); else countRaf = 0;
    }
    countRaf = requestAnimationFrame(step);
  }

  function setHeader(d, kind) {
    headEl.textContent = '';
    var live = el('span', 'gp-live' + (kind === 'LIVE' ? '' : kind === 'OFFLINE' ? ' off' : ' wait'));
    live.appendChild(el('u'));
    live.appendChild(el('b', null, kind));
    headEl.appendChild(live);
    var n = 0;
    if (d && d.enabled !== false) {
      var summary = repoSummary();
      n = Number(d.stats && d.stats.repos);
      if (!n || n < 0) n = summary.length;
    }
    headEl.appendChild(el('em', null, (kind === 'LIVE' || kind === 'IDLE') ? pad2(n) + ' REPOS' : '— REPOS'));
  }

  function render() {
    if (!box) return;
    var d = window.__AO_GIT__ || null;
    data = d; repoColors = {}; paintVersion++;
    var list = (d && d.timeline) || [];
    var empty = !d || d.enabled === false || !list.length;

    if (empty) {
      var kind = !d ? 'STANDBY' : d.enabled === false ? 'OFFLINE' : 'IDLE';
      setHeader(d, kind);
      box.classList.add('is-empty');
      box.classList.remove('stale');
      if (rotTimer) { clearInterval(rotTimer); rotTimer = 0; }
      if (fadeTimer) { clearTimeout(fadeTimer); fadeTimer = 0; }
      if (countRaf) { cancelAnimationFrame(countRaf); countRaf = 0; }
      nowEl.classList.remove('fade'); nowEl.classList.add('idle');
      nowIndexEl.textContent = '--';
      nowRepoEl.textContent = kind === 'OFFLINE' ? 'CAPTURE OFF' : 'NO SIGNAL';
      nowShaEl.textContent = ''; nowAgeEl.textContent = '';
      subEl.textContent = kind === 'OFFLINE' ? 'Git 采集已关闭（托盘 → Git 仓库）'
        : kind === 'IDLE' ? '还没有仓库：托盘 → Git 仓库 → 添加仓库…'
        : '正在接入提交遥测…';
      subEl.title = subEl.textContent;
      metaEl.textContent = '';
      metaEl.appendChild(el('span', 'au', kind === 'STANDBY' ? 'WAITING FOR BRIDGE' : 'WAITING FOR COMMITS'));
      totalNumEl.textContent = '—';
      todayEl.textContent = '—'; weekEl.textContent = '—'; peakEl.textContent = '—';
      dialNumEl.textContent = '—';
      dCapEnEl.textContent = 'FLOW'; dCapHintEl.textContent = '—'; hCapHintEl.textContent = '等待采样'; repoMetaEl.textContent = '—';
      series = null;
      paintRepos(0);
      if (dctx && dbar) dctx.clearRect(0, 0, dbar.clientWidth, dbar.clientHeight);
      if (hctx && hbar) hctx.clearRect(0, 0, hbar.clientWidth, hbar.clientHeight);
      render._natural = measureNatural();
      place();
      return;
    }

    box.classList.remove('is-empty');
    setHeader(d, 'LIVE');
    ensureColors();
    buildSeries();
    var summary = repoSummary();
    var stats = d.stats || {};
    var totalN = Number(stats.total);
    if (!isFinite(totalN) || totalN < 0) totalN = Math.max(list.length, summary.reduce(function (s, r) { return s + r.count; }, 0));
    var todayN = Number(stats.today);
    if (!isFinite(todayN) || todayN < 0) todayN = countToday(list);
    todayEl.textContent = todayN.toLocaleString('en-US');
    weekEl.textContent = countLast7(list).toLocaleString('en-US');
    peakEl.textContent = peakDayCount(list).toLocaleString('en-US');
    dialNumEl.textContent = pad2(summary.length);
    animateTotal(totalN);

    if (series) {
      dCapEnEl.textContent = 'FLOW ' + series.span + 'D';
      dCapHintEl.textContent = shortDate(series.days[0]) + ' → ' + shortDate(series.days[series.span - 1]);
    }
    var hb = heatBuckets(), pk = hb.peak;
    hCapHintEl.textContent = pk.n > 0 ? '峰 ' + pk.n + ' · ' + weekName(pk.wd) + ' ' + pad2(pk.sl * 2) + '–' + pad2(pk.sl * 2 + 2) : '等待采样';
    repoMetaEl.textContent = summary.length + ' 仓库 · 提交数降序';

    if (fadeTimer) { clearTimeout(fadeTimer); fadeTimer = 0; }
    rotIdx = 0;
    nowEl.classList.remove('fade'); nowEl.classList.remove('idle');
    paintNow();
    if (MOTION && list.length > 1 && !rotTimer) rotTimer = setInterval(rotate, ROTATE_MS);

    drawHeat(); drawDaily(0);
    paintRepos(summary.length);
    render._natural = measureNatural();
    var age = d.at ? (Date.now() - Date.parse(d.at)) / 1000 : 999;
    box.classList.toggle('stale', age > (d.intervalSec || 60) * 3);
    offset = 0;
    place();
  }

  /* ---------------- placement ---------------- */

  function measureNatural() {
    if (!box) return 0;
    box.style.height = 'auto';
    return Math.ceil(box.getBoundingClientRect().height);
  }

  var placeTries = 0;
  function place() {
    if (!box || !box.parentElement) return;
    var stage = box.parentElement;
    var usage = document.getElementById('aoUsage');
    if (!usage) { if (placeTries++ < 25) setTimeout(place, 300); return; }
    placeTries = 0;

    var ctls = document.querySelector('.stage .ctls') || document.querySelector('.ctls');
    if (!ctls) { if (placeTries++ < 25) setTimeout(place, 300); return; }
    var cr = ctls.getBoundingClientRect();
    var ur = usage.getBoundingClientRect();
    var sr = stage.getBoundingClientRect();
    if (!cr.height || !cr.width || !ur.height) { if (placeTries++ < 25) setTimeout(place, 300); return; }

    var topPx = Math.round(cr.bottom - sr.top) + GAP;
    box.style.top = topPx + 'px';

    var natural = render._natural || measureNatural();
    var room = Math.round(sr.height - topPx - 10);
    var note = document.getElementById('note');
    if (note) {
      var nr = note.getBoundingClientRect();
      if (nr.height && nr.top > sr.top + topPx + 20)
        room = Math.min(room, Math.round(nr.top - sr.top - 10 - topPx));
    }
    var targetH = Math.max(160, Math.min(natural, room));
    box.style.height = targetH + 'px';

    var rows = repoSummary().length;
    if (rows && reposEl) {
      var avail = reposEl.clientHeight;
      var canShow = Math.max(1, Math.min(rows, Math.floor((avail + ROW_GAP) / (ROW_H + ROW_GAP))));
      paintRepos(canShow);
    }

    var colW = Math.max(232, Math.round(window.__AO_CLOCK_COLW__ || 232));
    box.style.left = Math.round(cr.right - sr.left) - colW - GAP - WIDTH + 'px';
    box.style.right = 'auto';
    box.style.width = WIDTH + 'px';

    resizeAll();

    var now2 = Date.now();
    if (!place._lastProbe || now2 - place._lastProbe > 3000) {
      place._lastProbe = now2;
      try {
        var d = window.__AO_GIT__ || {};
        var r2 = box.getBoundingClientRect();
        fetch('/api/ui/probe?tag=git&q=' + encodeURIComponent(
          'gitpulse=' + Math.round(r2.width) + 'x' + Math.round(r2.height) +
          '@(' + Math.round(r2.left) + ',' + Math.round(r2.top) + ')' +
          ' 用量(b=' + Math.round(ur.bottom) + ',h=' + Math.round(ur.height) + ')' +
          ' 与用量齐顶=' + (Math.round(r2.top) === Math.round(ur.top) ? '是' : '否(' + Math.round(r2.top) + '/' + Math.round(ur.top) + ')') +
          ' cv=' + [dbar, hbar].map(function (c) {
            if (!c) return '-';
            var cs2 = getComputedStyle(c);
            return Math.round(c.getBoundingClientRect().height) + '/' + cs2.height + '/' + cs2.position;
          }).join(',') +
          ' 条数=' + ((d.timeline || []).length) +
          ' 仓库行=' + (reposEl ? reposEl.children.length : 0) + '/' + (reposEl ? reposEl.dataset.hidden || '0' : '-') +
          ' 自然高=' + natural + ' 可用=' + room
        )).catch(function () {});
      } catch (e) { /* probe is diagnostic only */ }
    }
  }

  /* ---------------- mount ---------------- */

  function makeCaption(en, cn, markCls, hintText) {
    var ttl = el('span', 'ttl');
    var mark = el('i', 'mark' + (markCls ? ' ' + markCls : ''));
    var enEl = el('b', null, en);
    var cnEl = el('u', null, cn);
    ttl.appendChild(mark); ttl.appendChild(enEl); ttl.appendChild(cnEl);
    var hint = el('em', null, hintText || '');
    return { ttl: ttl, en: enEl, hint: hint };
  }

  function makeFigure(cv, en, cn, markCls) {
    var wrap = el('div', 'fig' + (markCls === 'heat' ? ' hfig' : ''));
    var cap = el('div', 'cap');
    var info = makeCaption(en, cn, markCls, '');
    cap.appendChild(info.ttl); cap.appendChild(info.hint);
    wrap.appendChild(cap); wrap.appendChild(cv);
    wrap._info = info;
    return wrap;
  }

  function makeCanvas(cls, height) {
    var cv = document.createElement('canvas');
    cv.className = cls;
    // app/index.html 的全局 canvas 规则会让绝对定位画布脱离文档流；内联钉住尺寸，避免容器塌陷。
    cv.style.position = 'static';
    cv.style.inset = 'auto';
    cv.style.display = 'block';
    cv.style.width = '100%';
    cv.style.height = height + 'px';
    cv.style.flex = 'none';
    return cv;
  }

  function mount() {
    if (box) return true;
    var stage = document.querySelector('.stage');
    if (!stage) return false;

    var st = document.getElementById('ao-git-css');
    if (!st) {
      st = el('style'); st.id = 'ao-git-css'; st.textContent = CSS;
      (document.head || document.documentElement).appendChild(st);
    }

    box = el('div', 'ao-git' + (MOTION ? '' : ' static'));
    box.id = 'aoGit';

    // header
    var gh = el('div', 'gh');
    var title = el('b', null, 'GIT PULSE');
    title.appendChild(el('i', null, '提交脉搏'));
    gh.appendChild(title);
    headEl = el('span', 'gp-status');
    gh.appendChild(headEl);

    // hero
    var hero = el('section', 'hero');
    var copy = el('div', 'hero-copy');
    var kick = el('div', 'kicker');
    kick.appendChild(el('i', 'kp'));
    kick.appendChild(el('span', null, 'COMMIT VOLUME'));
    kick.appendChild(el('em', null, '/ 总提交'));
    var total = el('div', 'total');
    totalNumEl = el('b', 'num', '—');
    total.appendChild(totalNumEl);
    total.appendChild(el('span', null, 'COMMITS'));
    var kpis = el('div', 'kpis');
    function addKpi(cls, label) {
      var k = el('div', 'kpi ' + cls);
      k.appendChild(el('span', null, label));
      var v = el('b', null, '—'); k.appendChild(v); kpis.appendChild(k); return v;
    }
    todayEl = addKpi('today', '今日'); weekEl = addKpi('week', '近7日'); peakEl = addKpi('peak', '单日峰');
    copy.appendChild(kick); copy.appendChild(total); copy.appendChild(kpis);
    var dial = el('div', 'dial');
    dial.appendChild(el('i', 'orb')); dial.appendChild(el('i', 'orb2')); dial.appendChild(el('i', 'sat')); dial.appendChild(el('i', 'core'));
    var dialVal = el('span', 'dial-val');
    dialNumEl = el('b', null, '—');
    dialVal.appendChild(dialNumEl); dialVal.appendChild(el('small', null, 'REPOS'));
    dial.appendChild(dialVal);
    hero.appendChild(copy); hero.appendChild(dial);

    // latest signal ticker
    var now = el('div', 'now'); nowEl = now;
    var sig = el('div', 'sig');
    var lbl = el('span', 'lbl');
    lbl.appendChild(el('i'));
    lbl.appendChild(el('span', null, 'FEED'));
    nowIndexEl = el('em', 'idx', '--'); lbl.appendChild(nowIndexEl);
    nowRepoEl = el('span', 'repo', 'NO SIGNAL');
    nowShaEl = el('span', 'sha', '');
    nowAgeEl = el('em', 'age', '');
    sig.appendChild(lbl); sig.appendChild(nowRepoEl); sig.appendChild(nowShaEl); sig.appendChild(nowAgeEl);
    subEl = el('div', 's', '正在接入提交遥测…');
    metaEl = el('div', 'm');
    var tick = el('i', 'tick'); tickFill = el('u'); tick.appendChild(tickFill);
    now.appendChild(sig); now.appendChild(subEl); now.appendChild(metaEl); now.appendChild(tick);

    // full-width telemetry charts
    dbar = makeCanvas('dbar', DBAR_H);
    hbar = makeCanvas('hbar', HBAR_H);
    var dfig = makeFigure(dbar, 'FLOW', '提交流量', '');
    var hfig = makeFigure(hbar, 'RHYTHM', '活跃节律', 'heat');
    var pair = el('div', 'pair'); pair.appendChild(dfig); pair.appendChild(hfig);
    dCapEnEl = dfig._info.en; dCapHintEl = dfig._info.hint; hCapHintEl = hfig._info.hint;

    // repo leaderboard
    var lab = el('div', 'lab2');
    var rinfo = makeCaption('REPOS', '仓库脉冲', 'repos', '—');
    repoMetaEl = rinfo.hint;
    lab.appendChild(rinfo.ttl); lab.appendChild(rinfo.hint);
    reposEl = el('div', 'repos repos-list');

    box.appendChild(gh); box.appendChild(hero); box.appendChild(now); box.appendChild(pair); box.appendChild(lab); box.appendChild(reposEl);
    stage.appendChild(box);

    // CSS keyframes use var(--gp-rotate) on ticker fill
    nowEl.style.setProperty('--gp-rotate', ROTATE_MS + 'ms');

    place();
    render();
    if (MOTION) rafId = requestAnimationFrame(draw); else draw(0);

    if (!bound) {
      bound = true;
      window.addEventListener('resize', place);
      window.addEventListener('ao-clock', place);
      window.addEventListener('ao-calendar', place);
      window.addEventListener('ao-usage', place);
    }
    return true;
  }

  function boot() {
    if (wantShow()) mount();
    window.addEventListener('ao-git', render);
    window.addEventListener('ao-git-show', function () {
      if (wantShow() && !box) mount();
      place();
    });
    setInterval(function () {
      var d = window.__AO_GIT__;
      if (!box) { if (wantShow()) mount(); return; }
      if (d !== data) render();
      else if (box && data && data.at) {
        var age = (Date.now() - Date.parse(data.at)) / 1000;
        box.classList.toggle('stale', age > (data.intervalSec || 60) * 3);
      }
      place();
    }, 5000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
