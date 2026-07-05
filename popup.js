// Popup — reads directly from the shared IndexedDB (same extension origin as the
// worker) and renders the focus score, today's timeline, weekly stats, the report,
// and the blocking toggle.

import { KEYS, DEFAULT_DISTRACTING_DOMAINS, DEFAULT_PRODUCTIVE_DOMAINS } from './lib/constants.js';
import { getVisitsBetween, getBlockedAttemptsSince, getLatestReport } from './lib/db.js';
import { buildWeeklySummary } from './lib/report.js';

const $ = (id) => document.getElementById(id);
const DAY = 24 * 60 * 60 * 1000;

// Headline score mapping (per spec): green >70, yellow 50-70, red <50.
function scoreColor(pct) {
  if (pct > 70) return 'var(--green)';
  if (pct >= 50) return 'var(--yellow)';
  return 'var(--red)';
}
// Session-quality mapping — matches the 0.6 / 0.35 boundaries that define
// "focused" vs "fragmented" time across the daily/weekly stats and the badge.
function qualityColor(pct) {
  if (pct >= 60) return 'var(--green)';
  if (pct >= 35) return 'var(--yellow)';
  return 'var(--red)';
}
function qualityColor01(s) {
  return qualityColor(Math.round((s || 0) * 100));
}
function fmtDur(sec) {
  sec = Math.round(sec || 0);
  if (sec < 60) return `${sec}s`;
  const m = Math.round(sec / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}
function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

async function getSettings() {
  const d = await chrome.storage.local.get([
    KEYS.distractingDomains, KEYS.productiveDomains, KEYS.blockingEnabled, KEYS.currentFocusScore,
  ]);
  return {
    distractingDomains: d[KEYS.distractingDomains] ?? DEFAULT_DISTRACTING_DOMAINS,
    productiveDomains: d[KEYS.productiveDomains] ?? DEFAULT_PRODUCTIVE_DOMAINS,
    blockingEnabled: d[KEYS.blockingEnabled] ?? true,
    focus: d[KEYS.currentFocusScore] ?? 0.7,
  };
}

function renderScore(focus01) {
  const pct = Math.round((focus01 ?? 0.7) * 100);
  const el = $('scoreNum');
  el.textContent = pct;
  el.style.color = scoreColor(pct);
  const fill = $('scoreFill');
  fill.style.width = pct + '%';
  fill.style.background = scoreColor(pct);
  $('scoreState').textContent =
    pct > 70 ? 'focused — protected' : pct >= 50 ? 'moderate — watch drift' : 'fragmented — blocking likely';
  $('scoreState').style.color = scoreColor(pct);
}

function renderToday(visits) {
  const timeline = $('timeline');
  timeline.innerHTML = '';
  if (!visits.length) {
    timeline.style.display = 'none';
    $('todayEmpty').hidden = false;
  } else {
    timeline.style.display = 'flex';
    $('todayEmpty').hidden = true;
    for (const v of visits.sort((a, b) => a.startTime - b.startTime)) {
      const seg = document.createElement('div');
      seg.className = 'seg';
      seg.style.flexGrow = String(Math.max(v.duration, 1));
      seg.style.background = qualityColor01(v.focusScore);
      const pct = Math.round((v.focusScore || 0) * 100);
      seg.title = `${v.domain} · ${fmtDur(v.duration)} · focus ${pct}`;
      timeline.appendChild(seg);
    }
  }
  const total = visits.reduce((s, v) => s + v.duration, 0);
  const focused = visits.filter((v) => (v.focusScore || 0) >= 0.6).reduce((s, v) => s + v.duration, 0);
  const domains = visits.map((v) => v.domain);
  let switches = 0;
  for (let i = 1; i < domains.length; i++) if (domains[i] !== domains[i - 1]) switches++;
  const hours = total / 3600;
  $('tTracked').textContent = fmtDur(total);
  $('tFocused').textContent = fmtDur(focused);
  $('tSwitch').textContent = hours > 0 ? Math.round((switches / hours) * 10) / 10 : 0;
}

function renderWeek(summary) {
  $('wTracked').textContent = summary.totalHours + 'h';
  $('wFocus').textContent = summary.totalHours > 0 ? summary.averageFocusScore : '--';
  $('wFocus').style.color = summary.totalHours > 0 ? scoreColor(summary.averageFocusScore) : '';
  $('wDeep').textContent = summary.focusedHours + 'h';

  const box = $('topDomains');
  box.innerHTML = '';
  if (!summary.topDomains.length) {
    box.innerHTML = '<div class="empty">no domains tracked this week</div>';
    return;
  }
  for (const d of summary.topDomains) {
    const row = document.createElement('div');
    row.className = 'row';
    const dot = `<span class="dotc" style="background:${qualityColor(d.focusScore)}"></span>`;
    row.innerHTML = `<span class="name">${dot}${d.domain}</span><span class="val">${d.hours}h · ${d.focusScore}</span>`;
    box.appendChild(row);
  }
}

function renderBlocked(attempts) {
  const box = $('blockedList');
  box.innerHTML = '';
  if (!attempts.length) {
    box.innerHTML = '<div class="empty">no distractions blocked this week</div>';
    return;
  }
  const byDomain = {};
  for (const a of attempts) byDomain[a.domain] = (byDomain[a.domain] || 0) + 1;
  Object.entries(byDomain)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .forEach(([domain, count]) => {
      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = `<span class="name">${domain}</span><span class="val">${count}× blocked</span>`;
      box.appendChild(row);
    });
}

function renderReport(report) {
  if (!report) return;
  const when = new Date(report.generatedAt);
  const src = report.source === 'template' ? 'local template' : (report.source || 'local');
  $('reportMeta').textContent = `week of ${report.weekStartDate} · ${src} · ${when.toLocaleDateString()}`;
  const ins = $('reportInsights');
  ins.innerHTML = '';
  (report.keyInsights || []).slice(0, 4).forEach((t) => {
    const d = document.createElement('div');
    d.className = 'insight';
    d.textContent = t;
    ins.appendChild(d);
  });
  $('reportBody').textContent = report.reportText;
}

async function loadAll() {
  const settings = await getSettings();
  renderScore(settings.focus);

  const todayVisits = await getVisitsBetween(startOfToday(), Date.now());
  renderToday(todayVisits);

  const weekStart = Date.now() - 7 * DAY;
  const [weekVisits, blocked, report] = await Promise.all([
    getVisitsBetween(weekStart, Date.now()),
    getBlockedAttemptsSince(weekStart),
    getLatestReport(),
  ]);
  const summary = buildWeeklySummary(weekVisits, blocked, {
    distractingDomains: settings.distractingDomains,
    productiveDomains: settings.productiveDomains,
  });
  renderWeek(summary);
  renderBlocked(blocked);
  if (report) renderReport(report);

  const toggle = $('blockToggle');
  toggle.checked = settings.blockingEnabled;
  $('blockStatus').textContent = settings.blockingEnabled ? 'predictive blocking on' : 'predictive blocking off';
}

// ---- interactions ----
$('blockToggle').addEventListener('change', async (e) => {
  const enabled = e.target.checked;
  $('blockStatus').textContent = enabled ? 'predictive blocking on' : 'predictive blocking off';
  await chrome.runtime.sendMessage({ type: 'SET_BLOCKING', enabled });
});

$('genReport').addEventListener('click', async () => {
  const btn = $('genReport');
  btn.disabled = true;
  btn.textContent = 'generating…';
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GENERATE_REPORT_NOW' });
    if (res?.report) renderReport(res.report);
  } catch {
    btn.textContent = 'failed — retry';
  } finally {
    btn.disabled = false;
    if (btn.textContent === 'generating…') btn.textContent = 'regenerate';
  }
});

$('openOptions').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

loadAll().catch((e) => console.error('[meridian popup]', e));
