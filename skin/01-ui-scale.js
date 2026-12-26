/* 分辨率自适应：整套大屏按 1920×1080 设计，这里等比缩放到当前视口。
 *
 * 16:9 屏幕（1920×1080、2560×1440、3840×2160）正好铺满；其它比例保持等比，
 * 多出的部分用主题底色（--bg）留边，不拉伸面板、不让网格变形。
 *
 * 注意：宿主用 WebView2 的 AddScriptToExecuteOnDocumentCreated 注入本文件，
 * 那一刻文档可能还没有 documentElement/head。所以启动阶段只做无 DOM 的
 * 准备工作，真正落地样式要等到能拿到 documentElement 之后再重试。
 */
(function () {
  "use strict";

  var DESIGN_W = 1920;
  var DESIGN_H = 1080;
  var STYLE_ID = "ao-ui-scale";
  var MIN_SCALE = 0.4;
  var MAX_SCALE = 4;

  var BASE_CSS = [
    "html,body{height:100%!important;overflow:hidden!important}",
    "body{background:var(--bg)}",
    ".app{",
    "position:absolute!important;",
    "left:50%!important;top:50%!important;",
    "width:" + DESIGN_W + "px!important;height:" + DESIGN_H + "px!important;",
    "min-height:0!important;margin:0!important;box-sizing:border-box!important;",
    "transform:translate(-50%,-50%) scale(var(--ao-scale,1))!important;",
    "transform-origin:50% 50%!important;",
    "will-change:transform;",
    "}"
  ].join("");

  // 画布类皮肤按这个像素比放大 backing store，避免 1.5× / 2× 屏幕上被
  // transform 拉伸后发虚。先挂上，其它皮肤随时可以取用。
  window.__AO_PIXEL_RATIO__ = function () {
    var base = window.devicePixelRatio || 1;
    var scale = window.__AO_UI_SCALE__ || 1;
    return Math.max(1, Math.min(3, base * scale));
  };

  function viewport() {
    var doc = document.documentElement;
    var w = window.innerWidth || (doc && doc.clientWidth) || DESIGN_W;
    var h = window.innerHeight || (doc && doc.clientHeight) || DESIGN_H;
    return { w: w, h: h };
  }

  function computeScale() {
    var vp = viewport();
    var s = Math.min(vp.w / DESIGN_W, vp.h / DESIGN_H);
    if (!isFinite(s) || s <= 0) s = 1;
    return Math.max(MIN_SCALE, Math.min(MAX_SCALE, s));
  }

  function installStyle() {
    if (document.getElementById(STYLE_ID)) return true;
    var host = document.head || document.documentElement;
    if (!host) return false;
    var el = document.createElement("style");
    el.id = STYLE_ID;
    el.textContent = BASE_CSS;
    host.appendChild(el);
    return true;
  }

  function apply() {
    if (!document.documentElement) return false;
    if (!installStyle()) return false;
    var scale = computeScale();
    document.documentElement.style.setProperty("--ao-scale", scale.toFixed(5));
    window.__AO_UI_SCALE__ = scale;
    return true;
  }

  // 安全执行：任何一步抛错都不连带其它皮肤。
  function safeApply() {
    try {
      return apply();
    } catch (e) {
      return false;
    }
  }

  var retryTimer = 0;
  var retryLeft = 240; // 最多约 6 秒，够等到 <html> 出现
  function retry() {
    if (safeApply()) return;
    if (retryLeft-- <= 0) return;
    retryTimer = window.setTimeout(retry, 25);
  }

  if (!safeApply()) retry();

  var pending = 0;
  function schedule() {
    if (pending) return;
    pending = window.setTimeout(function () {
      pending = 0;
      safeApply();
    }, 60);
  }

  window.addEventListener("resize", schedule, { passive: true });
  window.addEventListener("orientationchange", schedule, { passive: true });
  window.addEventListener("load", schedule);

  if (document.readyState === "loading") {
    document.addEventListener(
      "DOMContentLoaded",
      function () {
        if (!safeApply()) retry();
        schedule();
      },
      { once: true }
    );
  }

  // 有些宿主只改窗口尺寸而不派发 resize（比如贴着屏幕边缘吸附），
  // 用尺寸观察再兜一层；没有该 API 时静默跳过。
  try {
    if (typeof ResizeObserver === "function") {
      var lastW = viewport().w;
      var lastH = viewport().h;
      new ResizeObserver(function () {
        var vp = viewport();
        if (vp.w === lastW && vp.h === lastH) return;
        lastW = vp.w;
        lastH = vp.h;
        schedule();
      }).observe(document.documentElement || document.body || window.document);
    }
  } catch (e) {
    /* 忽略：resize 仍然可用 */
  }
})();
