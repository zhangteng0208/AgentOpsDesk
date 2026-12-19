/* ===========================================================================
 * 叠层修正：右下角两个块分开一点
 *
 * 页面原来的写法是两个块各自写死偏移量：
 *   .note{right:14px;bottom:14px}   —— WORKFLOW / REVIEW STATE，高度随工作流条数变
 *   .hud {right:14px;bottom:96px}   —— STABILITY CHECK，偏移写死
 * 只要 note 长高一截（多一个工作流、或者某条失败原因多出一行），
 * 上沿就会顶穿上方的 hud，两个块叠在一起。
 *
 * 这里不改 app\ 里的任何东西，只在运行期把 hud 的下沿压到 note 上沿之上：
 * 每次重新实测 note 的位置，行数变了也会跟着让位。
 * ==========================================================================*/
(function () {
  'use strict';
  if (window.__AO_OVERLAY_FIX__) return;
  window.__AO_OVERLAY_FIX__ = true;

  var GAP = 8;                       // 两块之间留的空

  /** 让 .hud 的下沿正好落在 .note 上沿之上 GAP 像素处 */
  function restack() {
    var hud = document.querySelector('.hud');
    var note = document.getElementById('note');
    if (!hud || !note || !hud.parentElement) return;
    var stage = hud.parentElement;                     // .stage 是这两个块的定位参照
    var sr = stage.getBoundingClientRect();
    var nr = note.getBoundingClientRect();
    if (!sr.height || !nr.height) return;              // 还没排版，量不到
    // note 上沿距离舞台底边多远，再往上让出 GAP
    var bottom = Math.round(sr.bottom - nr.top) + GAP;
    var want = bottom + 'px';
    if (hud.style.bottom !== want) hud.style.bottom = want;   // 只在真的变了才写，避免无谓触发排版
  }

  function install() {
    var note = document.getElementById('note');
    var hud = document.querySelector('.hud');
    if (!note || !hud) return false;

    restack();
    // note 高度变化（工作流条数、失败原因换行）时重新让位
    if (window.ResizeObserver) new ResizeObserver(restack).observe(note);
    // 窗口尺寸/断点变化
    window.addEventListener('resize', restack);
    return true;
  }

  function boot() {
    if (install()) return;
    // 注入点在文档创建阶段，结构可能还没解析出来；补几次再放弃
    var tries = 0;
    var t = setInterval(function () {
      if (install() || ++tries > 40) clearInterval(t);
    }, 100);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();