/* ===========================================================================
 * 时间看板：右上角控件区（数据源下拉 + 夜间 / 暂停两个按钮）下方
 *
 * 左列：大字时间 + 日期/星期/年内第几天 + 今日进度条。
 * 中列：实况天气的当前条件、未来五天和一条紧凑的实况指标栏。
 * 右列：CALENDAR 月历（由 calendar-panel.js 作为本卡片的子模块挂载）。
 *
 * 位置不写死 —— 运行期实测 .ctls 的底边与右缘再贴上去。
 * 颜色全部走页面自己的 CSS 变量，所以换主题/配色时它跟着变。
 * ==========================================================================*/
(function () {
  'use strict';
  if (window.__AO_CLOCK__) return;
  window.__AO_CLOCK__ = true;

  var WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  var MIN_W = 232;                 // 比控件区窄时的兜底宽度
  var GIT_COL = 300;               // 左侧 GIT 提交卡的宽度
  var GIT_GAP = 10;                // 那一列与右列之间的缝
  var CAL_GAP = 12;                // 天气与右侧月历之间的列缝

  /* 与左侧用量面板同一套观感：面板底 + 左侧强调边 + 刻度条。
   * 总宽不变（542），把更多横向空间让给天气；左列缩到 152px 后重排，
   * 日期旁保留年内天数，页脚保留已过比例和今日剩余。 */
  var CSS = `
/* CHRONOS · 本地时间中枢 */
.ao-clock{position:absolute;z-index:2;box-sizing:border-box;opacity:0;isolation:isolate;
  display:grid;grid-template-columns:168px minmax(0,1fr) var(--ao-cal-w,232px);grid-template-rows:auto minmax(0,1fr);
  row-gap:7px;column-gap:10px;padding:9px 12px 10px 13px;pointer-events:none;border:0;
  background:linear-gradient(135deg,color-mix(in srgb,var(--accent) 78%,var(--hair)) 0%,var(--hair) 22%,color-mix(in srgb,var(--accent) 32%,var(--hair)) 50%,var(--hair) 76%,color-mix(in srgb,var(--accent) 66%,var(--hair)) 100%);
  clip-path:polygon(0 0,calc(100% - 15px) 0,100% 15px,100% 100%,15px 100%,0 calc(100% - 15px));
  filter:drop-shadow(0 12px 20px rgba(0,0,0,.46)) drop-shadow(0 0 14px color-mix(in srgb,var(--accent) 12%,transparent));
  text-shadow:0 0 2px var(--bg),0 0 8px var(--bg);transition:opacity .5s ease}
.ao-clock::before{content:'';position:absolute;z-index:-1;inset:1px;pointer-events:none;
  clip-path:polygon(0 0,calc(100% - 14px) 0,100% 14px,100% 100%,14px 100%,0 calc(100% - 14px));
  background:radial-gradient(54% 120% at 0% 0%,color-mix(in srgb,var(--accent) 12%,transparent) 0%,transparent 64%),
    radial-gradient(48% 130% at 100% 100%,color-mix(in srgb,var(--v-build,#7fb2ff) 8%,transparent) 0%,transparent 64%),
    linear-gradient(138deg,color-mix(in srgb,var(--panel) 97%,transparent) 0%,color-mix(in srgb,var(--band) 92%,var(--panel)) 54%,color-mix(in srgb,var(--panel) 94%,transparent) 100%)}
.ao-clock::after{content:'';position:absolute;z-index:-1;inset:1px;pointer-events:none;opacity:.72;
  clip-path:polygon(0 0,calc(100% - 14px) 0,100% 14px,100% 100%,14px 100%,0 calc(100% - 14px));
  background-image:linear-gradient(color-mix(in srgb,var(--accent) 9%,transparent) 1px,transparent 1px),
    linear-gradient(90deg,color-mix(in srgb,var(--accent) 8%,transparent) 1px,transparent 1px);background-size:14px 14px;
  -webkit-mask-image:radial-gradient(74% 112% at 100% 0%,#000 0%,transparent 70%);mask-image:radial-gradient(74% 112% at 100% 0%,#000 0%,transparent 70%)}

/* 顶部统一遥测条 */
.ao-clock .ch{grid-column:1/3;grid-row:1;position:relative;z-index:2;display:flex;align-items:center;gap:7px;min-width:0;align-self:start;
  padding-bottom:6px;border-bottom:1px solid color-mix(in srgb,var(--hair) 86%,var(--accent));
  box-shadow:0 1px 0 color-mix(in srgb,var(--hair2) 82%,transparent)}
.ao-clock .ch b{flex:none;display:inline-flex;align-items:center;font-size:9.5px;font-weight:800;letter-spacing:.14em;color:var(--ink2);white-space:nowrap}
.ao-clock .ch b::before{content:'';display:inline-block;box-sizing:border-box;width:6px;height:6px;margin-right:6px;border:1px solid color-mix(in srgb,var(--accent) 72%,transparent);border-radius:1px;transform:rotate(45deg);
  background:linear-gradient(135deg,color-mix(in srgb,var(--accent) 26%,transparent),transparent);box-shadow:0 0 6px color-mix(in srgb,var(--accent) 42%,transparent)}
.ao-clock .ch b i{font-style:normal;font-family:var(--cjk);font-weight:500;color:var(--mute);letter-spacing:.06em;margin-left:6px}
.ao-clock .ch .cx-rail{flex:1 1 30px;height:6px;min-width:12px;opacity:.72;
  background:repeating-linear-gradient(90deg,color-mix(in srgb,var(--accent) 46%,transparent) 0 1px,transparent 1px 6px);
  -webkit-mask-image:linear-gradient(90deg,transparent,#000 15%,#000 85%,transparent);mask-image:linear-gradient(90deg,transparent,#000 15%,#000 85%,transparent)}
.ao-clock .ch .cx-year{flex:none;font:700 8.5px/1 var(--font);letter-spacing:.08em;color:var(--ink2);font-variant-numeric:tabular-nums;white-space:nowrap}
.ao-clock .ch .cx-live{flex:none;display:inline-flex;align-items:center;gap:3px;padding:1px 4px;border:1px solid color-mix(in srgb,var(--accent) 26%,transparent);
  background:color-mix(in srgb,var(--accent) 7%,transparent);font:700 7.5px/1.3 var(--font);letter-spacing:.11em;color:var(--accent)}
.ao-clock .ch .cx-live::before{content:'';width:3px;height:3px;border-radius:50%;background:var(--accent);box-shadow:0 0 5px color-mix(in srgb,var(--accent) 85%,transparent);animation:cxBeat 2.4s ease-in-out infinite}
.ao-clock .ch em{flex:none;font-style:normal;font:500 8px/1 var(--font);color:var(--mute);font-variant-numeric:tabular-nums;white-space:nowrap;letter-spacing:.02em}

/* 左列：时间仪表 */
.ao-clock .cl{grid-column:1;grid-row:2;position:relative;isolation:isolate;display:grid;gap:8px;min-width:0;align-content:center;
  padding:3px 4px 3px 8px;border-left:1px solid color-mix(in srgb,var(--accent) 38%,var(--hair));
  background:linear-gradient(100deg,color-mix(in srgb,var(--accent) 7%,transparent) 0%,color-mix(in srgb,var(--accent) 2%,transparent) 55%,transparent 100%)}
.ao-clock .cl::before{content:'';position:absolute;z-index:0;right:-8px;top:50%;width:90px;height:90px;margin-top:-45px;border-radius:50%;pointer-events:none;opacity:.42;
  background:repeating-conic-gradient(from 0deg,color-mix(in srgb,var(--accent) 46%,transparent) 0deg 1deg,transparent 1deg 12deg);
  -webkit-mask-image:radial-gradient(circle,transparent 0 61%,#000 62% 69%,transparent 70%);mask-image:radial-gradient(circle,transparent 0 61%,#000 62% 69%,transparent 70%);
  animation:cxDial 36s linear infinite}
.ao-clock .cl>*{position:relative;z-index:1}
.ao-clock .tm{display:flex;align-items:baseline;font-size:37px;font-weight:800;line-height:.95;letter-spacing:-.055em;color:var(--ink);font-variant-numeric:tabular-nums;white-space:nowrap;
  text-shadow:0 0 14px color-mix(in srgb,var(--accent) 34%,transparent)}
.ao-clock .tm i{font-style:normal;font-size:21px;font-weight:700;line-height:1;color:var(--accent);letter-spacing:-.03em;margin-left:3px;text-shadow:0 0 10px color-mix(in srgb,var(--accent) 48%,transparent)}
.ao-clock .dt{display:flex;align-items:center;gap:5px;font-size:9.5px;font-weight:700;color:var(--ink2);letter-spacing:.015em;font-variant-numeric:tabular-nums;white-space:nowrap;min-width:0}
.ao-clock .dt>span:first-child{color:var(--ink);letter-spacing:.025em}
.ao-clock .dt i{font-style:normal;font-family:var(--cjk);font-weight:600;font-size:8px;line-height:1;color:var(--accent);padding:2px 4px;border:1px solid color-mix(in srgb,var(--accent) 26%,transparent);
  background:color-mix(in srgb,var(--accent) 7%,transparent);letter-spacing:.04em}
.ao-clock .dt .dy{margin-left:auto;font-family:var(--cjk);font-size:8.5px;font-weight:500;color:color-mix(in srgb,var(--ink2) 72%,var(--mute));letter-spacing:.02em;white-space:nowrap}
.ao-clock .bar{position:relative;height:10px;border:1px solid color-mix(in srgb,var(--accent) 26%,var(--hair));overflow:hidden;
  background:repeating-linear-gradient(90deg,transparent 0 15px,color-mix(in srgb,var(--accent) 19%,transparent) 15px 16px),
    linear-gradient(180deg,color-mix(in srgb,var(--band) 82%,var(--panel)) 0%,color-mix(in srgb,var(--panel) 50%,var(--band)) 100%);
  clip-path:polygon(4px 0,100% 0,calc(100% - 4px) 100%,0 100%)}
.ao-clock .bar span{position:absolute;left:0;top:0;bottom:0;min-width:3px;overflow:hidden;background:linear-gradient(90deg,var(--ink2) 0%,var(--accent) 58%,var(--c-hi) 100%);
  box-shadow:0 0 8px color-mix(in srgb,var(--accent) 55%,transparent);transition:width .45s linear}
.ao-clock .bar span::after{content:'';position:absolute;top:0;bottom:0;left:0;width:50%;background:linear-gradient(90deg,transparent,color-mix(in srgb,var(--accent) 50%,#fff) 50%,transparent);opacity:.7;transform:translateX(-160%);animation:cxSweep 4.6s cubic-bezier(.4,0,.2,1) infinite}
.ao-clock .cf{display:flex;justify-content:space-between;align-items:center;gap:6px;font-size:9px;color:var(--mute);font-family:var(--cjk);white-space:nowrap}
.ao-clock .cf span{display:inline-flex;align-items:center;gap:4px;color:var(--ink2)}
.ao-clock .cf span::before{content:'';width:4px;height:4px;transform:rotate(45deg);background:var(--accent);box-shadow:0 0 5px color-mix(in srgb,var(--accent) 70%,transparent)}
.ao-clock .cf b{font-weight:700;color:var(--ink);font-family:var(--font);font-variant-numeric:tabular-nums;letter-spacing:.01em;text-shadow:0 0 8px color-mix(in srgb,var(--accent) 26%,transparent)}

/* 中列：天气观测站 */
.ao-clock .wx{grid-column:2;grid-row:2;position:relative;box-sizing:border-box;display:grid;row-gap:6px;align-content:center;min-width:0;
  padding:2px 0 1px 12px;border-left:1px solid color-mix(in srgb,var(--accent) 30%,var(--hair));color:var(--ink2);font-family:var(--cjk)}
.ao-clock .wxt{display:flex;justify-content:space-between;align-items:center;gap:8px;min-width:0;font-size:9.5px;line-height:1.15;white-space:nowrap}
.ao-clock .wxloc{display:flex;align-items:center;gap:5px;font-weight:700;color:var(--ink);letter-spacing:.05em;overflow:hidden;text-overflow:ellipsis;min-width:0}
.ao-clock .wxloc::before{content:'';flex:none;width:5px;height:5px;border-radius:50%;border:1px solid var(--accent);background:color-mix(in srgb,var(--accent) 40%,transparent);box-shadow:0 0 6px color-mix(in srgb,var(--accent) 70%,transparent)}
.ao-clock .wxmeta{display:flex;align-items:center;gap:6px;flex:none;color:var(--mute);font-size:8.5px}
.ao-clock .wxrange{display:inline-flex;align-items:center;gap:2px;padding:1px 5px;border:1px solid color-mix(in srgb,var(--accent) 18%,var(--hair));background:color-mix(in srgb,var(--accent) 5%,transparent);
  color:var(--ink2);font-family:var(--cjk);letter-spacing:.02em;line-height:1.3}
.ao-clock .wxrange b,.ao-clock .wxrange .lo{font-family:var(--font);font-weight:600;font-variant-numeric:tabular-nums;letter-spacing:0}
.ao-clock .wxrange b{color:var(--ink)}
.ao-clock .wxrange .lo{color:var(--ink2);opacity:.82}
.ao-clock .wxrange .sep{opacity:.4;margin:0 1px}
.ao-clock .wxage{font-size:8px;color:var(--mute);letter-spacing:.015em;font-variant-numeric:tabular-nums}
.ao-clock .wxflag{color:var(--mute);font-size:8px;letter-spacing:.04em}

/* 天气状态色：晴/多云暖金，雨雪月相冷蓝，雷暴玫红；全部取既有主题 token */
.ao-clock [data-wx='clear'],.ao-clock [data-wx='partly']{--wx-hue:var(--v-check,#ffc857)}
.ao-clock [data-wx='moon'],.ao-clock [data-wx='drizzle'],.ao-clock [data-wx='rain'],.ao-clock [data-wx='snow']{--wx-hue:var(--v-build,#7fb2ff)}
.ao-clock [data-wx='cloud'],.ao-clock [data-wx='cloudy'],.ao-clock [data-wx='fog']{--wx-hue:var(--ink2)}
.ao-clock [data-wx='storm'],.ao-clock [data-wx='alert']{--wx-hue:var(--v-review,#ff8ad4)}
.ao-clock .wxmain{display:flex;align-items:center;gap:7px;min-width:0;min-height:68px}
.ao-clock .wxnow{flex:1 1 148px;display:grid;grid-template-columns:54px minmax(0,1fr);grid-template-rows:auto auto;column-gap:2px;row-gap:0;align-items:center;align-content:center;min-width:0;white-space:nowrap;color:var(--ink2)}
.ao-clock .wxnow .wxsym{grid-column:1;grid-row:1 / span 2;position:relative;display:grid;place-items:center;width:52px;height:52px;color:var(--wx-hue,var(--accent));border-radius:50%;
  background:radial-gradient(circle at 38% 30%,color-mix(in srgb,var(--wx-hue,var(--accent)) 24%,transparent) 0%,color-mix(in srgb,var(--wx-hue,var(--accent)) 6%,transparent) 48%,transparent 72%);
  box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--wx-hue,var(--accent)) 22%,transparent),0 0 18px color-mix(in srgb,var(--wx-hue,var(--accent)) 12%,transparent)}
.ao-clock .wxnow .wxsym::before{content:'';position:absolute;inset:-3px;border-radius:50%;border:1px dashed color-mix(in srgb,var(--wx-hue,var(--accent)) 46%,transparent);opacity:.72;animation:cxOrbit 18s linear infinite}
.ao-clock .wxnow .wxsym::after{content:'';position:absolute;right:1px;top:5px;width:4px;height:4px;border-radius:50%;background:var(--wx-hue,var(--accent));box-shadow:0 0 7px var(--wx-hue,var(--accent));animation:cxBeat 2.8s ease-in-out infinite}
.ao-clock .wxnow .wxsym svg{width:38px;height:38px;filter:drop-shadow(0 0 5px color-mix(in srgb,var(--wx-hue,var(--accent)) 50%,transparent));animation:cxFloat 5.6s ease-in-out infinite}
.ao-clock .wxtemp{grid-column:2;grid-row:1;align-self:end;justify-self:start;display:flex;align-items:flex-start;font-family:var(--font);font-size:46px;font-weight:800;line-height:.88;color:var(--ink);font-variant-numeric:tabular-nums;letter-spacing:-.07em;
  text-shadow:0 0 16px color-mix(in srgb,var(--wx-hue,var(--accent)) 32%,transparent)}
.ao-clock .wxtemp u{text-decoration:none;font-size:15px;font-weight:600;line-height:1;color:var(--wx-hue,var(--accent));margin-left:2px;margin-top:3px;letter-spacing:0;text-shadow:0 0 8px color-mix(in srgb,var(--wx-hue,var(--accent)) 46%,transparent)}
.ao-clock .wxdesc{grid-column:2;grid-row:2;display:grid;gap:1px;align-content:center;min-width:0;overflow:hidden;line-height:1.12}
.ao-clock .wxdesc strong{display:block;min-width:0;overflow:hidden;text-overflow:ellipsis;font-size:11.5px;font-weight:700;color:var(--ink2);letter-spacing:.02em;white-space:nowrap}
.ao-clock .wxdesc small{display:flex;align-items:baseline;gap:2px;font-size:8.5px;color:var(--mute);letter-spacing:.015em;white-space:nowrap;font-variant-numeric:tabular-nums}
.ao-clock .wxdesc small b{font-family:var(--font);font-weight:600;color:var(--ink2)}
.ao-clock .wxdays{box-sizing:border-box;display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:3px;flex:1 1 180px;min-width:176px;max-width:204px;align-self:stretch;align-items:stretch;padding-left:0;border-left:0}
.ao-clock .wd{position:relative;display:grid;grid-template-rows:auto 1fr auto;justify-items:center;align-items:center;gap:1px;min-width:0;padding:4px 0 3px;color:var(--ink2);font-family:var(--cjk);
  background:linear-gradient(180deg,color-mix(in srgb,var(--panel) 72%,transparent) 0%,color-mix(in srgb,var(--band) 78%,transparent) 100%);border:1px solid color-mix(in srgb,var(--hair) 86%,transparent);
  clip-path:polygon(3px 0,100% 0,100% calc(100% - 3px),calc(100% - 3px) 100%,0 100%,0 3px);animation:cxForecastIn .48s cubic-bezier(.2,.8,.2,1) both;animation-delay:calc(var(--i,0)*45ms)}
.ao-clock .wd:first-child{border-color:color-mix(in srgb,var(--accent) 34%,var(--hair));background:linear-gradient(180deg,color-mix(in srgb,var(--accent) 10%,var(--panel)) 0%,color-mix(in srgb,var(--band) 86%,transparent) 100%)}
.ao-clock .wd:first-child::before{content:'';position:absolute;left:4px;right:4px;top:0;height:1px;background:linear-gradient(90deg,transparent,var(--wx-hue,var(--accent)),transparent);opacity:.85}
.ao-clock .wdd{font-size:8.5px;line-height:1.1;color:color-mix(in srgb,var(--ink2) 72%,var(--mute));letter-spacing:.03em;white-space:nowrap;font-family:var(--cjk)}
.ao-clock .wd:first-child .wdd{color:var(--accent);font-weight:700}
.ao-clock .wdi{display:grid;place-items:center;height:18px;color:var(--wx-hue,var(--ink2))}
.ao-clock .wdi svg{width:18px;height:18px;filter:drop-shadow(0 0 4px color-mix(in srgb,var(--wx-hue,var(--accent)) 35%,transparent));animation:cxBob 4.2s ease-in-out infinite;animation-delay:calc(var(--i,0)*-.45s)}
.ao-clock .wdt{display:grid;gap:0;font-family:var(--font);font-size:8.5px;line-height:1.13;font-variant-numeric:tabular-nums;letter-spacing:-.025em;white-space:nowrap;text-align:center;color:var(--ink2)}
.ao-clock .wdt div{display:flex;align-items:baseline;justify-content:center;gap:2px}
.ao-clock .wdt i{font-style:normal;font-family:var(--cjk);font-size:7.5px;line-height:1.1;color:color-mix(in srgb,var(--ink2) 68%,var(--mute));letter-spacing:0}
.ao-clock .wh b{font-weight:700;color:var(--ink)}
.ao-clock .wl span{font-weight:500;color:var(--mute)}
.ao-clock .wxf{position:relative;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:3px 6px;min-width:0;padding:4px 8px;overflow:hidden;
  border:1px solid color-mix(in srgb,var(--hair) 84%,var(--accent));background:linear-gradient(90deg,color-mix(in srgb,var(--accent) 7%,transparent),color-mix(in srgb,var(--accent) 2%,transparent) 45%,transparent);
  clip-path:polygon(4px 0,100% 0,calc(100% - 4px) 100%,0 100%);font-size:8.8px;line-height:1.18;color:var(--mute);white-space:nowrap}
.ao-clock .wfitem{position:relative;display:flex;align-items:baseline;justify-content:space-between;gap:3px;min-width:0;padding-left:7px;color:color-mix(in srgb,var(--ink2) 74%,var(--mute))}
.ao-clock .wfitem>i{font-style:normal;min-width:0}
.ao-clock .wfitem::before{content:'';position:absolute;left:1px;top:50%;width:3px;height:3px;margin-top:-1.5px;transform:rotate(45deg);background:var(--wf-tone,var(--accent));opacity:.9}
.ao-clock .wf-water{--wf-tone:var(--v-build,#7fb2ff)}
.ao-clock .wf-energy{--wf-tone:var(--v-check,#ffc857)}
.ao-clock .wfitem b{flex:none;font-family:var(--font);font-weight:700;color:var(--wf-tone,var(--ink));font-variant-numeric:tabular-nums}
.ao-clock .wfitem small{font-family:var(--font);font-size:7.5px;font-weight:600;color:color-mix(in srgb,var(--wf-tone,var(--ink2)) 74%,var(--mute));margin-left:0}

/* 等待首包 / 未设置 / 获取失败 */
.ao-clock .wx.quiet .wxt{color:var(--mute)}
.ao-clock .wx.quiet .wxloc{color:var(--mute)}
.ao-clock .wx.quiet .wxloc::before{border-color:var(--mute);background:transparent;box-shadow:none}
.ao-clock .wx.quiet .wxmain{display:flex;align-items:center;gap:9px;min-height:66px}
.ao-clock .wx.quiet .wxsym{display:grid;place-items:center;flex:none;width:46px;height:46px;color:var(--mute);opacity:.78;border-radius:50%;background:radial-gradient(circle,color-mix(in srgb,var(--mute) 11%,transparent),transparent 70%)}
.ao-clock .wx.quiet .wxsym svg{width:34px;height:34px;animation:none}
.ao-clock .wx.quiet .wxsym::before,.ao-clock .wx.quiet .wxsym::after{display:none}
.ao-clock .wxmsg{display:grid;gap:3px;min-width:0;line-height:1.2}
.ao-clock .wxmsg strong{font-size:12px;font-weight:600;color:var(--ink2);letter-spacing:.04em;white-space:nowrap}
.ao-clock .wxmsg small{font-size:9px;color:var(--mute);letter-spacing:.015em;line-height:1.35;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow-wrap:anywhere}
.ao-clock.ready{opacity:1}

@keyframes cxBeat{0%,100%{opacity:.4;transform:scale(.84)}50%{opacity:1;transform:scale(1.18)}}
@keyframes cxDial{to{transform:rotate(360deg)}}
@keyframes cxOrbit{to{transform:rotate(360deg)}}
@keyframes cxFloat{0%,100%{transform:translateY(1px)}50%{transform:translateY(-2px)}}
@keyframes cxBob{0%,100%{transform:translateY(.6px)}50%{transform:translateY(-1.1px)}}
@keyframes cxSweep{0%,18%{transform:translateX(-160%)}62%,100%{transform:translateX(260%)}}
@keyframes cxForecastIn{from{opacity:0;transform:translateY(5px) scale(.97)}to{opacity:1;transform:none}}

/* 宽屏底栏：仍占五栏正中，与两侧面板同高 */
@media (min-width:1760px){
  .panels>.panel{grid-row:1}
  .panels>.panel:nth-of-type(1){grid-column:1}
  .panels>.panel:nth-of-type(2){grid-column:2}
  .panels>.panel:nth-of-type(3){grid-column:4}
  .panels>.panel:nth-of-type(4){grid-column:5}
  .panels>.ao-clock{position:relative;inset:auto;grid-column:3;grid-row:1;align-self:center;justify-self:center;z-index:1;max-width:100%}
  .panels>.ao-clock.docked{height:184px;padding-top:9px;padding-bottom:10px;grid-template-rows:auto minmax(0,1fr)}
  .panels.ao-compact>.panel:nth-of-type(2) .ph{flex-wrap:wrap;row-gap:0}
  .panels.ao-compact>.panel:nth-of-type(2) .ph h2{overflow:visible;flex:0 0 auto}
  .panels.ao-compact>.panel:nth-of-type(2) .ph span{margin-left:auto}
  .panels.ao-compact>.panel:nth-of-type(4) .agents:not(:has(>li:nth-child(n+7))){grid-template-columns:minmax(0,1fr);grid-template-rows:none!important;grid-auto-flow:row;grid-auto-rows:minmax(0,1fr);row-gap:4px}
}
:root[data-theme='light'] .ao-clock{filter:drop-shadow(0 8px 14px rgba(28,32,30,.18)) drop-shadow(0 0 10px color-mix(in srgb,var(--accent) 7%,transparent))}
:root[data-theme='light'] .ao-clock .tm,
:root[data-theme='light'] .ao-clock .tm i,
:root[data-theme='light'] .ao-clock .wxtemp,
:root[data-theme='light'] .ao-clock .wxtemp u,
:root[data-theme='light'] .ao-clock .cf b{text-shadow:none}
:root[data-theme='light'] .ao-clock .wxnow .wxsym svg{filter:none}
:root[data-theme='light'] .ao-clock .wfitem,
:root[data-theme='light'] .ao-clock .wd:not(:first-child) .wdd,
:root[data-theme='light'] .ao-clock .wdt i,
:root[data-theme='light'] .ao-clock .dt .dy{color:var(--ink2)}
:root[data-theme='light'] .ao-clock .ch b i,
:root[data-theme='light'] .ao-clock .cf,
:root[data-theme='light'] .ao-clock .wxage{color:color-mix(in srgb,var(--ink2) 68%,var(--mute))}
:root[data-theme='light'] .ao-clock .ao-cal .d.out{opacity:.46}
@media (prefers-reduced-motion:reduce){
  .ao-clock,.ao-clock *,.ao-clock *::before,.ao-clock *::after{animation:none!important;transition:none!important}
  .ao-clock .bar span::after{display:none}
}
@media (max-width:1150px){.ao-clock{display:none}}
`;

  var box = null, hhmm = null, ss = null, day = null, wk = null, dy = null, fill = null, pct = null, rest = null;
  var wx = null, wxAge = null, yearStat = null;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function pad(n) { return (n < 10 ? "0" : "") + n; }

  /* ---------------- 天气的数据格式化与图标 ----------------
   * 天气是外部数据：所有文本写入都走 textContent，只有下面的静态 SVG 用 innerHTML。
   * 图标是自己画的一组 24×24 单色线稿，不依赖系统是否有 emoji / 天气符号字体。
   */
  var ICON = {
    clear: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2.2M12 19.8V22M2 12h2.2M19.8 12H22M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M19.1 4.9l-1.6 1.6M6.5 17.5l-1.6 1.6"/>',
    moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8Z"/>',
    partly: '<path d="M16.4 3.7v1.6M20.7 8h-1.6M19.4 4.9l-1.1 1.1"/><circle cx="16" cy="8.4" r="2.5"/><path d="M17.5 20H8a4.4 4.4 0 0 1-.8-8.73 5.7 5.7 0 0 1 10.95 1.37A3.7 3.7 0 0 1 17.5 20Z"/>',
    cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
    cloudy: '<path d="M9.2 16.5H6.5a3.6 3.6 0 0 1-.7-7.12 5 5 0 0 1 9.5-1.27"/><path d="M18.2 20H10a4 4 0 0 1-.85-7.9 5 5 0 0 1 9.47 1.33A3.3 3.3 0 0 1 18.2 20Z"/>',
    fog: '<path d="M4 8.5h16M3 12h18M5.5 15.5h13M8 19h8"/>',
    drizzle: '<g transform="translate(0 -2)"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></g><path d="M8.5 18.5l-.6 1.7M12.5 18.5l-.6 1.7M16.5 18.5l-.6 1.7"/>',
    rain: '<g transform="translate(0 -2)"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></g><path d="M8.5 18.2l-1.2 3M12.5 18.2l-1.2 3M16.5 18.2l-1.2 3"/>',
    snow: '<g transform="translate(0 -2)"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></g><path d="M8 19.2v2M7.1 20.2h1.8M12 19.2v2M11.1 20.2h1.8M16 19.2v2M15.1 20.2h1.8"/>',
    storm: '<g transform="translate(0 -2.5)"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></g><path d="M12.6 15.2l-2.1 4.1h2.7l-1.2 3.2"/>',
    alert: '<path d="M12 3 2.8 20h18.4L12 3Z"/><path d="M12 9v5M12 17h.01"/>'
  };
  var KINDS = { clear: 1, moon: 1, partly: 1, cloud: 1, cloudy: 1, fog: 1, drizzle: 1, rain: 1, snow: 1, storm: 1, alert: 1 };

  function weatherKind(code, isDay) {
    code = Number(code);
    if (code === 0) return isDay ? 'clear' : 'moon';
    if (code === 1 || code === 2) return isDay ? 'partly' : 'moon';
    if (code === 3) return 'cloudy';
    if (code === 45 || code === 48) return 'fog';
    if (code >= 51 && code <= 57) return 'drizzle';
    if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return 'rain';
    if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
    if (code >= 95 && code <= 99) return 'storm';
    return isDay ? 'partly' : 'moon';
  }

  function iconNode(kind, size) {
    var wrap = el('span', 'wdi');
    var safe = KINDS[kind] ? kind : 'partly';
    wrap.setAttribute('data-wx', safe);
    wrap.innerHTML = '<svg viewBox="0 0 24 24" width="' + size + '" height="' + size + '" fill="none" ' +
      'stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" ' +
      'aria-hidden="true" focusable="false">' + ICON[safe] + '</svg>';
    return wrap;
  }

  function finite(v) { return typeof v === 'number' && isFinite(v); }
  function minus(s) { return String(s).replace('-', '−'); }
  function intText(v) { return finite(v) ? minus(Math.round(v)) : '—'; }
  function tempText(v) { return finite(v) ? intText(v) + '°' : '—'; }
  function decimalText(v, digits) {
    if (!finite(v)) return '—';
    return minus(Number(v.toFixed(digits)).toString());
  }
  function placeText(w) {
    var parts = [];
    if (w.prov) parts.push(w.prov);
    if (w.city && (!w.prov || w.city !== w.prov)) parts.push(w.city);
    return parts.join(' · ');
  }
  function weatherKindNow(w) { return weatherKind(w.code, Number(w.day) !== 0); }
  function validDate(v) { var t = Date.parse(v); return isFinite(t) ? new Date(t) : null; }
  function clockHM(d) { return pad(d.getHours()) + ':' + pad(d.getMinutes()); }

  function weatherAge(w) {
    var d = validDate(w.at);
    if (!d) return '';
    var age = Math.max(0, Date.now() - d.getTime());
    if (age < 60000) return '刚刚更新';
    if (age < 3600000) return Math.floor(age / 60000) + ' 分钟前更新';
    if (age < 86400000) return clockHM(d) + ' 更新';
    return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' 更新';
  }

  function dayLabel(day, i) {
    if (i === 0) return '明天';
    if (i === 1) return '后天';
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day && day.date || '');
    if (!m) return '';
    return WEEK[new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getDay()];
  }

  function weatherSummary(w, place, kind) {
    var bits = [place || '天气', w.txt || ''];
    if (finite(w.t)) bits.push('当前 ' + tempText(w.t));
    if (finite(w.feels)) bits.push('体感 ' + tempText(w.feels));
    if (finite(w.tmax) || finite(w.tmin)) bits.push('今日高 ' + tempText(w.tmax) + ' 低 ' + tempText(w.tmin));
    bits.push('未来五天：' + (Array.isArray(w.days) ? w.days.slice(1, 6).map(function (d, i) {
      return dayLabel(d, i) + ' ' + (d.txt || '') + ' 高 ' + tempText(d.tmax) + ' 低 ' + tempText(d.tmin);
    }).join('；') : ''));
    return bits.filter(Boolean).join('。') + (kind === 'quiet' ? '' : '。' + weatherAge(w));
  }

  /* 实况指标：只显示有值的项；老版本宿主（无风向/气压/紫外线）也能正常退化。 */
  function metricsNode(w) {
    var f = el('div', 'wxf');
    var tone = { '湿度': 'water', '降水': 'water', '气压': 'energy', '紫外线': 'energy' };
    function add(label, value, unit) {
      var item = el('span', 'wfitem' + (tone[label] ? ' wf-' + tone[label] : ''));
      item.appendChild(el('i', null, label));
      var b = el('b', null, value);
      if (unit) b.appendChild(el('small', null, unit));
      item.appendChild(b);
      f.appendChild(item);
    }
    if (finite(w.hum)) add('湿度', intText(w.hum), '%');
    if (finite(w.wind)) add(typeof w.windDirTxt === 'string' && w.windDirTxt ? w.windDirTxt : '风速', intText(w.wind), 'km/h');
    if (finite(w.gust)) add('阵风', intText(w.gust), 'km/h');
    if (finite(w.precip)) add('降水', intText(w.precip), '%');
    if (finite(w.pressure)) add('气压', intText(w.pressure), 'hPa');
    if (finite(w.uv)) add('紫外线', decimalText(w.uv, 1), '');
    return f.childNodes.length ? f : null;
  }

  /* 天气块的数据由宿主推（window.__AO_WEATHER__ + ao-weather 事件），这里只管画。
   * 四种状态：等待首包 / 没选城市 / 拿到了 / 取不到（带原因）。都不是空白。 */
  function paintWeather() {
    if (!wx) return;
    var w = window.__AO_WEATHER__ || null;
    wx.textContent = '';
    wxAge = null;
    wx.title = '';
    wx.removeAttribute('aria-label');
    wx.removeAttribute('data-wx');

    function quiet(kind, title, detail) {
      wx.classList.add('quiet');
      wx.setAttribute('role', 'group');
      wx.setAttribute('aria-label', title + '。' + detail);
      var t = el('div', 'wxt');
      var loc = el('div', 'wxloc', '天气 · ' + (kind === 'loading' ? '本地' : '实况'));
      t.appendChild(loc);
      t.appendChild(el('span', 'wxflag', kind === 'loading' ? '正在获取' : kind === 'empty' ? '尚未设置' : '获取失败'));
      var m = el('div', 'wxmain');
      var icon = iconNode(kind === 'error' ? 'alert' : 'cloud', 34);
      icon.classList.add('wxsym');
      m.appendChild(icon);
      var msg = el('div', 'wxmsg');
      msg.appendChild(el('strong', null, title));
      msg.appendChild(el('small', null, detail));
      m.appendChild(msg);
      wx.appendChild(t);
      wx.appendChild(m);
    }

    if (!w) {
      quiet('loading', '正在获取天气…', '稍候显示实况、未来五天与细节指标');
      return;
    }
    if (w.needCity) {
      quiet('empty', '尚未设置天气城市', '托盘 → 天气城市 → 选择省份城市');
      return;
    }
    if (!w.ok) {
      quiet('error', '取不到天气', (w.err || '未知错误') + '');
      return;
    }
    wx.classList.remove('quiet');
    wx.setAttribute('data-wx', weatherKindNow(w));

    var place = placeText(w) || '当前城市';
    wx.setAttribute('role', 'group');
    wx.setAttribute('aria-label', weatherSummary(w, place, 'ok'));

    var top = el('div', 'wxt');
    top.appendChild(el('div', 'wxloc', place));
    var meta = el('div', 'wxmeta');
    if (finite(w.tmax) || finite(w.tmin)) {
      var range = el('span', 'wxrange');
      range.appendChild(document.createTextNode('今日 '));
      range.appendChild(el('b', null, tempText(w.tmax)));
      range.appendChild(el('span', 'sep', '/'));
      range.appendChild(el('span', 'lo', tempText(w.tmin)));
      meta.appendChild(range);
    }
    var age = weatherAge(w);
    if (age) {
      wxAge = el('span', 'wxage', age);
      var when = validDate(w.at);
      if (when) wxAge.title = when.toLocaleString('zh-CN', { hour12: false }) + ' · ' + (w.src || 'open-meteo');
      meta.appendChild(wxAge);
    }
    top.appendChild(meta);
    wx.appendChild(top);

    var main = el('div', 'wxmain');
    var now = el('div', 'wxnow');
    var sym = iconNode(weatherKindNow(w), 34);
    sym.classList.add('wxsym');
    now.appendChild(sym);
    var te = el('span', 'wxtemp', intText(w.t));
    te.appendChild(el('u', null, '°'));
    now.appendChild(te);
    var desc = el('div', 'wxdesc');
    desc.appendChild(el('strong', null, w.txt || '实况'));
    if (finite(w.feels)) {
      var feels = el('small', null, '体感 ');
      feels.appendChild(el('b', null, tempText(w.feels)));
      desc.appendChild(feels);
    }
    now.appendChild(desc);
    main.appendChild(now);

    var days = Array.isArray(w.days) ? w.days.slice(1, 6) : [];
    if (days.length) {
      var strip = el('div', 'wxdays');
      strip.setAttribute('role', 'list');
      strip.setAttribute('aria-label', '未来五天预报');
      strip.style.gridTemplateColumns = 'repeat(' + days.length + ',minmax(0,1fr))';
      days.forEach(function (d, i) {
        if (!d || typeof d !== 'object') return;
        var col = el('div', 'wd');
        col.style.setProperty('--i', i);
        col.setAttribute('role', 'listitem');
        col.setAttribute('aria-label', dayLabel(d, i) + '，' + (d.txt || '') + '，最高 ' + tempText(d.tmax) + '，最低 ' + tempText(d.tmin));
        col.appendChild(el('span', 'wdd', dayLabel(d, i)));
        col.appendChild(iconNode(weatherKind(d.code, true), 16));
        var tt = el('div', 'wdt');
        var hi = el('div', 'wh');
        hi.appendChild(el('i', null, '高'));
        hi.appendChild(el('b', null, tempText(d.tmax)));
        var lo = el('div', 'wl');
        lo.appendChild(el('i', null, '低'));
        lo.appendChild(el('span', null, tempText(d.tmin)));
        tt.appendChild(hi);
        tt.appendChild(lo);
        col.appendChild(tt);
        strip.appendChild(col);
      });
      main.appendChild(strip);
    }
    wx.appendChild(main);

    var f = metricsNode(w);
    if (f) wx.appendChild(f);
  }

  /** 距当天零点的秒数 */
  function secsOfDay(d) { return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds(); }

  /** 年内第几天（1 起算） */
  function dayOfYear(d) {
    var start = new Date(d.getFullYear(), 0, 1);
    return Math.floor((d - start) / 86400000) + 1;
  }

  /** 剩余时长：9h44m / 44m / 12s */
  function leftText(sec) {
    if (sec <= 0) return '0s';
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
    if (h > 0) return h + 'h' + pad(m) + 'm';
    if (m > 0) return m + 'm';
    return sec + 's';
  }

  /** 本机时区偏移，例如 UTC+08:00 */
  function zoneText() {
    var off = -new Date().getTimezoneOffset(), sign = off < 0 ? '-' : '+';
    off = Math.abs(off);
    return 'UTC' + sign + pad(Math.floor(off / 60)) + ':' + pad(off % 60);
  }

  /** 每秒重画时间；进度条宽度就是当日已过比例，不做平滑动画 */
  function tick() {
    var d = new Date();
    var s = secsOfDay(d);
    hhmm.textContent = pad(d.getHours()) + ':' + pad(d.getMinutes());
    ss.textContent = ':' + pad(d.getSeconds());
    day.textContent = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
    wk.textContent = WEEK[d.getDay()];
    var doy = dayOfYear(d);
    dy.textContent = '第 ' + doy + ' 天';
    if (yearStat) {
      var fy = d.getFullYear();
      var daysY = (fy % 4 === 0 && (fy % 100 !== 0 || fy % 400 === 0)) ? 366 : 365;
      yearStat.textContent = 'YEAR ' + (doy / daysY * 100).toFixed(1) + '%';
    }
    var p = s / 864;                             // = 已过秒数 / 86400 * 100
    fill.style.width = Math.max(0.4, Math.min(100, p)) + '%';
    pct.textContent = '已过 ' + p.toFixed(1) + '%';
    rest.textContent = '剩 ' + leftText(86400 - s);
    if (wxAge) {
      var w = window.__AO_WEATHER__;
      var label = w && w.ok ? weatherAge(w) : '';
      if (label && wxAge.textContent !== label) wxAge.textContent = label;
    }
  }

  /** 对齐到整秒再触发下一次，秒位跳得干脆；用完之后自校正，不怕定时器漂移 */
  function loop() {
    tick();
    setTimeout(loop, 1000 - (Date.now() % 1000) + 4);
  }

  /** 宽屏时成为底栏中间的第五个模块；窄屏回到舞台底边上方居中 */
  var placeTries = 0;
  var WIDE_ROW = 1760;
  function place() {
    if (!box || !box.isConnected) return;
    var stage = document.querySelector('.stage');
    var panels = document.querySelector('.panels');
    if (!stage) return;
    var ctls = document.querySelector('.stage .ctls') || document.querySelector('.ctls');
    var sr = stage.getBoundingClientRect();
    var width = MIN_W;                            // 找不到控件区时的保守值
    var ok = false;                               // 这一轮有没有量到控件区
    if (ctls) {
      var cr = ctls.getBoundingClientRect();
      if (cr.height > 0 && cr.width > 0) {
        // 列宽 = 控件区宽（右上方的 GIT、额度/邮件仍照它排）。
        // 本卡保留原来跨住 GIT 列的宽度，并在天气右侧多留一个等宽的月历列。
        var colW = Math.max(MIN_W, Math.round(cr.width));
        window.__AO_CLOCK_COLW__ = colW;
        box.style.setProperty("--ao-cal-w", colW + "px");
        width = Math.min(colW + GIT_COL + GIT_GAP + CAL_GAP + colW, Math.round(sr.width) - 40);
        ok = true;
      }
    }
    // 宽屏：让出底栏的正中一格；中列宽度跟 CLOCK 实测宽度一致，
    // 四张底栏面板在两边等宽收缩，模块高度仍由原来的 184px 面板决定。
    var dock = window.innerWidth >= WIDE_ROW && !!panels && panels.clientWidth > 0;
    if (dock) {
      panels.style.gridTemplateColumns = 'minmax(0,1fr) minmax(0,1fr) ' + width + 'px minmax(0,1fr) minmax(0,1fr)';
      // 四列共分剩下的一条；低于 300px 一列时使用紧凑排版，给回表头与状态文字。
      panels.classList.toggle('ao-compact', (panels.clientWidth - width - 32) / 4 < 300);
      if (box.parentElement !== panels) panels.appendChild(box);
      box.classList.add('docked');
      box.style.removeProperty('top');
      box.style.removeProperty('bottom');
      box.style.removeProperty('left');
      box.style.removeProperty('right');
      box.style.width = width + 'px';
    } else {
      // 窄屏：回到舞台内底部居中，底边与下面四张面板只留原来的 10px 缝。
      if (panels) {
        panels.style.removeProperty('grid-template-columns');
        panels.classList.remove('ao-compact');
      }
      if (box.parentElement !== stage) stage.appendChild(box);
      box.classList.remove('docked');
      box.style.top = 'auto';
      box.style.bottom = '0px';
      box.style.right = 'auto';
      box.style.left = Math.round((sr.width - width) / 2) + 'px';
      box.style.width = width + 'px';
    }
    // 页面刚 reload 时控件区可能还没排出来，这时宽度还是兜底值。
    // 那一帧别让用户看见：量准宽度再淡入；最多等 6 秒，等不到也放行。
    if (ok) {
      placeTries = 0;
      box.classList.add('ready');
    } else if (++placeTries < 60) {
      setTimeout(place, 100);
    } else {
      box.classList.add('ready');
    }
    // 通知右上侧的皮肤（GIT、AI 用量）重新测量各自的列宽与锚点
    try { window.dispatchEvent(new CustomEvent('ao-clock')); } catch (e) { /* 发不出去也不该影响本卡 */ }
  }

  function mount() {
    var stage = document.querySelector('.stage');
    if (!stage) return false;
    if (document.getElementById('aoClock')) return true;

    var st = document.getElementById('ao-clock-css');
    if (!st) {
      st = el('style');
      st.id = 'ao-clock-css';
      st.textContent = CSS;
      (document.head || document.documentElement).appendChild(st);
    }

    box = el('div', 'ao-clock');
    box.id = 'aoClock';

    var ch = el('div', 'ch');
    ch.appendChild(el('b', null, 'CLOCK · 时间')).appendChild(el('i', null, '本地'));
    var rail = el('span', 'cx-rail');
    rail.setAttribute('aria-hidden', 'true');
    ch.appendChild(rail);
    yearStat = el('span', 'cx-year', 'YEAR —');
    ch.appendChild(yearStat);
    var live = el('span', 'cx-live', 'LIVE');
    live.setAttribute('aria-hidden', 'true');
    ch.appendChild(live);
    ch.appendChild(el('em', null, zoneText()));
    box.appendChild(ch);

    // 左列：大字时间（主时间 + 秒）/ 日期与年内天数 / 进度 / 页脚比例与剩余
    var cl = el('div', 'cl');
    box.appendChild(cl);

    var tm = el('div', 'tm');
    hhmm = el('span', null, '--:--');
    ss = el('i', null, ':--');
    tm.appendChild(hhmm);
    tm.appendChild(ss);
    cl.appendChild(tm);

    var dt = el('div', 'dt');
    day = el('span', null, '----------');
    wk = el('i', null, '—');
    dy = el('span', 'dy', '—');
    dt.appendChild(day);
    dt.appendChild(wk);
    dt.appendChild(dy);
    cl.appendChild(dt);

    var bar = el('div', 'bar');
    fill = el('span');
    bar.appendChild(fill);
    cl.appendChild(bar);

    var cf = el('div', 'cf');
    pct = el('span', null, '—');
    rest = el('b', null, '—');
    cf.appendChild(pct);
    cf.appendChild(rest);
    cl.appendChild(cf);

    // 右列：天气（实况 + 五日展望 + 指标）
    wx = el('div', 'wx');
    box.appendChild(wx);

    stage.appendChild(box);
    paintWeather();
    window.addEventListener('ao-weather', paintWeather);
    place();
    window.addEventListener('resize', place);
    loop();
    return true;
  }

  function boot() {
    if (mount()) return;
    var tries = 0;
    var t = setInterval(function () {
      if (mount() || ++tries > 40) clearInterval(t);
    }, 100);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
