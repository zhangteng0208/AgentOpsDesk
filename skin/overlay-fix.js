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
    // 舞台带 transform 缩放时 gBCR 是视口像素，写回 bottom 前换回舞台 CSS 像素。
    var k = stage.offsetHeight ? sr.height / stage.offsetHeight : 1;
    if (!(k > 0)) k = 1;
    var bottom = Math.round((sr.bottom - nr.top) / k) + GAP;
    var want = bottom + 'px';
    if (hud.style.bottom !== want) hud.style.bottom = want;   // 只在真的变了才写，避免无谓触发排版
  }

  /* 右列对齐：#note（WORKFLOW / REVIEW STATE）是宿主原生块，只写了 right:14px + bottom:14px，
     宽度由内容撑开（min-width:238px）。失败原因一长就比上面两张卡（#aoUsage / #aoMail，232px~列宽）
     更宽，左缘凸出去。这里照抄 #aoUsage 的 right/width（它们由 usage-panel 的 place() 按 .ctls 实测得出，
     #aoMail 也是照它定位的），再把 min-width 压回 0，三张卡的左右边就落在同一条竖线上。 */
  function alignNote() {
    var note = document.getElementById('note');
    var up = document.getElementById('aoUsage');
    if (!note || !up) return;
    var right = up.style.right, width = up.style.width;
    if (!right || !width) return;
    if (note.style.right !== right) note.style.right = right;
    if (note.style.width !== width) note.style.width = width;
    if (note.style.left !== 'auto') note.style.left = 'auto';
    if (note.style.minWidth !== '0px') note.style.minWidth = '0px';
    if (note.style.boxSizing !== 'border-box') note.style.boxSizing = 'border-box';
  }

  function install() {
    var note = document.getElementById('note');
    var hud = document.querySelector('.hud');
    if (!note || !hud) return false;

    restack();
    // note 高度变化（工作流条数、失败原因换行）时重新让位
    if (window.ResizeObserver) new ResizeObserver(restack).observe(note);
    // 窗口尺寸/断点变化
    window.addEventListener('resize', function () { restack(); alignNote(); });
    // 右列三张卡：额度卡的 place() 会改自己的 right/width，时钟重排时再通知一次
    window.addEventListener('ao-clock', alignNote);
    window.addEventListener('ao-usage', alignNote);
    // 注入顺序不可控：额度卡/时钟可能在 DOMContentLoaded 之后才挂出来，先试几次再转为低频兜底
    var tries = 0;
    var wait = setInterval(function () {
      alignNote();
      if (document.getElementById('aoUsage') && ++tries > 8) clearInterval(wait);
    }, 200);
    setInterval(alignNote, 1000);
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
