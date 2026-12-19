/* ===========================================================================
 * 首帧遮罩：把皮肤卡片藏到"排好版"那一刻再淡入
 *
 * 页面每次 reload，皮肤脚本会在文档创建阶段就把卡片 append 到 .stage，
 * 但这时 .ctls 还没排出来，各卡拿到的都是兜底值——于是会闪一帧
 * 「半个钟挂在左上角、宽度只有 232」的画面，看起来就是屏幕在抖。
 *
 * 这里不动任何皮肤的逻辑，只在文档创建阶段给 <html> 挂 ao-boot，
 * 用一条 CSS 把 .stage 下的 ao 卡统一压成透明；等控件区就位（或兜底 1.2 秒）
 * 再摘掉这个 class，卡片一次性淡入。
 * ==========================================================================*/
(function () {
  'use strict';
  if (window.__AO_BOOT_VEIL__) return;
  window.__AO_BOOT_VEIL__ = true;

  var CSS = [
    "html.ao-boot .stage > [id^='ao']{opacity:0 !important}",
    ".stage > [id^='ao']{transition:opacity .18s ease}"
  ].join("\n");

  function ensureCss() {
    if (document.getElementById('ao-boot-veil-css')) return;
    var st = document.createElement('style');
    st.id = 'ao-boot-veil-css';
    st.textContent = CSS;
    (document.head || document.documentElement).appendChild(st);
  }

  function veilOn() {
    var h = document.documentElement;
    if (h) h.classList.add('ao-boot');
  }

  var released = false;
  function release() {
    if (released) return;
    released = true;
    var h = document.documentElement;
    if (h) h.classList.remove('ao-boot');
  }

  veilOn();
  ensureCss();

  // 页面骨架（含 .ctls）可能在文档创建之后才解析出来，这里持续补一下 class，
  // 直到真正放行——否则刚挂上的 class 会被后来的解析覆盖掉。
  var mark = 0;
  var timer = setInterval(function () {
    if (released || ++mark > 60) { clearInterval(timer); return; }
    ensureCss();
    if (!document.documentElement.classList.contains('ao-boot')) veilOn();
  }, 50);

  function go(delay) {
    setTimeout(function () {
      if (window.requestAnimationFrame) {
        requestAnimationFrame(function () { requestAnimationFrame(release); });
      } else {
        release();
      }
    }, delay);
  }

  window.addEventListener('load', function () {
    if (document.querySelector('.stage .ctls')) go(240);
    else go(600);
  });
  go(1200);      // 兜底：数据再慢也不让面板一直黑着
})();
