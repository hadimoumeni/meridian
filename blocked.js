// The hold page a distracting domain is redirected to. It shows the predicted
// focus score, logs the blocked attempt, and offers a timed override.

const params = new URLSearchParams(window.location.search);
const domain = params.get('domain') || '';

document.getElementById('domain').innerHTML = domain ? `blocked <b>${domain}</b>` : '';

chrome.storage.local.get(['currentFocusScore']).then(({ currentFocusScore }) => {
  const pct = Math.round((currentFocusScore ?? 0) * 100);
  document.getElementById('score').textContent = pct;
});

// Record this interception so it shows up in the popup and weekly report.
if (domain) {
  chrome.runtime.sendMessage({ type: 'RECORD_BLOCK', domain }).catch(() => {});
}

document.getElementById('override').addEventListener('click', async () => {
  try {
    await chrome.runtime.sendMessage({ type: 'OVERRIDE_BLOCKING', duration: 10 });
  } catch {
    /* worker asleep — rules will re-evaluate on next alarm */
  }
  // Blocking is now suspended; reopen the site.
  window.location.href = domain ? `https://${domain}` : 'about:blank';
});

document.getElementById('close').addEventListener('click', () => {
  window.close();
});
