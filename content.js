// Meridian content script (runs in the top frame of every http(s) page).
//   1. measures active engagement (mouse/scroll/key/touch) and reports 30s windows
//   2. renders a subtle, dismissable focus-score pill in the top-right corner
// It never reads page content and never touches IndexedDB — only the two jobs above.

(() => {
  if (window.__meridianInjected) return;
  window.__meridianInjected = true;
  if (document.contentType && document.contentType !== 'text/html') return;

  // ---------- engagement measurement ----------
  let interactedThisSecond = false;
  let activeSeconds = 0;
  const mark = () => { interactedThisSecond = true; };
  ['mousemove', 'mousedown', 'keydown', 'scroll', 'wheel', 'touchstart', 'click'].forEach((ev) =>
    window.addEventListener(ev, mark, { passive: true, capture: true })
  );

  setInterval(() => {
    if (interactedThisSecond && document.visibilityState === 'visible' && document.hasFocus()) {
      activeSeconds = Math.min(activeSeconds + 1, 30);
    }
    interactedThisSecond = false;
  }, 1000);

  function flush() {
    const secs = activeSeconds;
    activeSeconds = 0;
    if (document.visibilityState !== 'visible') return;
    try {
      chrome.runtime.sendMessage({ type: 'ENGAGEMENT', activeSeconds: secs }).catch(() => {});
    } catch {
      /* worker asleep / extension reloaded */
    }
  }
  setInterval(flush, 30000);
  window.addEventListener('pagehide', flush);

  // ---------- focus pill (shadow DOM, isolated from page styles) ----------
  const DISMISS_KEY = 'meridian-pill-dismissed';
  let host, root, pill, scoreEl;

  function color(score01) {
    if (score01 >= 0.6) return '#4ade80';
    if (score01 >= 0.35) return '#facc15';
    return '#f87171';
  }

  function ensurePill() {
    if (host || sessionStorage.getItem(DISMISS_KEY) === '1') return;
    if (!document.body) return;
    host = document.createElement('div');
    host.id = '__meridian_pill_host';
    host.style.cssText = 'all:initial;position:fixed;top:14px;right:14px;z-index:2147483647;';
    root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        .pill{display:flex;align-items:center;gap:7px;font-family:'JetBrains Mono',ui-monospace,monospace;
          font-size:11px;letter-spacing:.04em;background:rgba(10,10,10,.82);color:rgba(255,255,255,.55);
          border:1px solid rgba(255,255,255,.08);border-radius:999px;padding:5px 9px 5px 11px;
          backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);opacity:.55;
          transition:opacity .3s ease;user-select:none;box-shadow:0 4px 20px rgba(0,0,0,.35);}
        .pill:hover{opacity:1;}
        .dot{width:7px;height:7px;border-radius:50%;background:#4ade80;box-shadow:0 0 8px currentColor;color:#4ade80;}
        .lab{color:rgba(255,255,255,.28);}
        .score{color:rgba(255,255,255,.85);font-weight:500;}
        .x{cursor:pointer;color:rgba(255,255,255,.25);margin-left:3px;padding:0 2px;font-size:13px;line-height:1;}
        .x:hover{color:rgba(255,255,255,.7);}
      </style>
      <div class="pill">
        <span class="dot"></span><span class="lab">/focus</span>
        <span class="score">--</span><span class="x" title="dismiss">×</span>
      </div>`;
    pill = root.querySelector('.pill');
    scoreEl = root.querySelector('.score');
    root.querySelector('.x').addEventListener('click', () => {
      sessionStorage.setItem(DISMISS_KEY, '1');
      host.remove();
      host = null;
    });
    document.body.appendChild(host);
  }

  function render(score01) {
    ensurePill();
    if (!root) return;
    const pct = Math.round((score01 ?? 0.7) * 100);
    scoreEl.textContent = String(pct);
    const c = color(score01 ?? 0.7);
    root.querySelector('.dot').style.background = c;
    root.querySelector('.dot').style.color = c;
  }

  function removePill() {
    if (host) { host.remove(); host = null; root = null; }
  }

  async function sync() {
    try {
      const { currentFocusScore, indicatorEnabled } = await chrome.storage.local.get([
        'currentFocusScore', 'indicatorEnabled',
      ]);
      if (indicatorEnabled === false) { removePill(); return; }
      render(typeof currentFocusScore === 'number' ? currentFocusScore : 0.7);
    } catch {
      /* extension context invalidated */
    }
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if ('currentFocusScore' in changes || 'indicatorEnabled' in changes) sync();
    });
  } catch { /* no storage access */ }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', sync, { once: true });
  } else {
    sync();
  }
})();
