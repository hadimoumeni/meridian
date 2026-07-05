// Meridian — service worker (MV3). Core logic lives here:
//   - track every page visit (domain, url, duration, active engagement, time buckets)
//   - persist to IndexedDB, fully local
//   - train the personal focus classifier online, session by session
//   - predict focus every 5 minutes and block distractions before they land
//   - generate a weekly report (local Ollama, template fallback)

import {
  KEYS,
  DEFAULT_BLOCK_THRESHOLD,
  DEFAULT_DISTRACTING_DOMAINS,
  DEFAULT_PRODUCTIVE_DOMAINS,
  MIN_SESSION_SECONDS,
  FOCUS,
  timeOfDayFor,
  extractDomain,
  isTrackableUrl,
  dateKey,
  clamp01,
} from './lib/constants.js';
import { FocusClassifier } from './lib/focus-classifier.js';
import { PredictiveBlocker } from './lib/predictive-blocker.js';
import {
  addVisit,
  getVisitsSince,
  getVisitsBetween,
  putDailySummary,
  getDailySummary,
  addBlockedAttempt,
  getBlockedAttemptsSince,
  putReport,
  getAllReports,
} from './lib/db.js';
import { buildWeeklySummary, deriveInsights, generateWeeklyReport } from './lib/report.js';

const ALARM_PREDICT = 'meridian:predict';
const ALARM_REPORT = 'meridian:weekly-report';
const ALARM_OVERRIDE = 'meridian:override-end';

// A single-flight lock so overlapping tab events don't corrupt the session.
let chain = Promise.resolve();
function serialize(fn) {
  chain = chain.then(fn).catch((e) => console.error('[meridian]', e));
  return chain;
}

// ---- storage helpers ----
const sget = (k) => chrome.storage.local.get(k);
const sset = (o) => chrome.storage.local.set(o);
const sessGet = (k) => chrome.storage.session.get(k);
const sessSet = (o) => chrome.storage.session.set(o);

async function getClassifier() {
  const { [KEYS.classifier]: state } = await sget(KEYS.classifier);
  return FocusClassifier.deserialize(state);
}
async function saveClassifier(c) {
  await sset({ [KEYS.classifier]: c.serialize() });
}

async function loadSettings() {
  const d = await sget([
    KEYS.blockingEnabled, KEYS.blockThreshold, KEYS.distractingDomains,
    KEYS.productiveDomains, KEYS.whitelist, KEYS.indicatorEnabled, KEYS.overrideUntil,
  ]);
  const whitelist = d[KEYS.whitelist] ?? [];
  const distracting = (d[KEYS.distractingDomains] ?? [...DEFAULT_DISTRACTING_DOMAINS])
    .filter((x) => !whitelist.includes(x));
  const productive = [...new Set([...(d[KEYS.productiveDomains] ?? DEFAULT_PRODUCTIVE_DOMAINS), ...whitelist])];
  return {
    blockingEnabled: d[KEYS.blockingEnabled] ?? true,
    blockThreshold: d[KEYS.blockThreshold] ?? DEFAULT_BLOCK_THRESHOLD,
    distractingDomains: distracting,
    productiveDomains: productive,
    whitelist,
    indicatorEnabled: d[KEYS.indicatorEnabled] ?? true,
    overrideUntil: d[KEYS.overrideUntil] ?? 0,
  };
}

// ==================================================================
//  Session tracking
// ==================================================================

async function getSession() {
  const { [KEYS.currentSession]: s } = await sessGet(KEYS.currentSession);
  return s || null;
}
async function setSession(s) {
  await sessSet({ [KEYS.currentSession]: s });
}
async function clearSession() {
  await chrome.storage.session.remove(KEYS.currentSession);
}

// Open a new session for the currently-focused, trackable tab.
async function startSession(tab) {
  if (!tab || !isTrackableUrl(tab.url)) {
    await clearSession();
    return;
  }
  const now = Date.now();
  await setSession({
    tabId: tab.id,
    windowId: tab.windowId,
    url: tab.url,
    domain: extractDomain(tab.url),
    startTime: now,
    activeEngagement: 0,
  });
}

// Close the active session and, if long enough, record + learn from it.
async function endSession() {
  const s = await getSession();
  await clearSession();
  if (!s || !isTrackableUrl(s.url)) return;

  const endTime = Date.now();
  const duration = Math.round((endTime - s.startTime) / 1000);
  if (duration < MIN_SESSION_SECONDS) return;

  const start = new Date(s.startTime);
  const visit = {
    domain: s.domain,
    url: s.url,
    startTime: s.startTime,
    endTime,
    duration,
    activeEngagement: Math.min(s.activeEngagement || 0, duration),
    timeOfDay: timeOfDayFor(start.getHours()),
    dayOfWeek: start.getDay(),
    focusScore: 0,
  };

  const [classifier, settings, recentVisits] = await Promise.all([
    getClassifier(),
    loadSettings(),
    getVisitsSince(s.startTime - 2 * 60 * 60 * 1000),
  ]);

  const blocker = new PredictiveBlocker(classifier, {
    threshold: settings.blockThreshold,
    distractingDomains: settings.distractingDomains,
  });
  const recentContext = blocker.computeRecentContext(recentVisits, endTime);

  const features = classifier.extractFeatures(visit, recentContext);
  visit.focusScore = clamp01(classifier.predict(features));

  // Auto-label from heuristics, then take one online gradient step.
  const label = classifier.autoLabel(visit, recentContext, settings.productiveDomains);
  classifier.train(features, label);

  await saveClassifier(classifier);
  await addVisit(visit);
  await recomputeDailySummary(dateKey(s.startTime));
  await refreshFocusAndBlocking();
}

// Switch the active session to a new tab/url (ends the old, starts the new).
async function switchTo(tab) {
  const s = await getSession();
  if (s && tab && s.tabId === tab.id && s.url === tab.url) return; // no real change
  await endSession();
  await startSession(tab);
}

async function focusedActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tab || null;
  } catch {
    return null;
  }
}

// ==================================================================
//  Focus prediction + blocking
// ==================================================================

async function refreshFocusAndBlocking() {
  const [classifier, settings, session] = await Promise.all([
    getClassifier(),
    loadSettings(),
    getSession(),
  ]);
  const now = Date.now();
  const recentVisits = await getVisitsSince(now - 2 * 60 * 60 * 1000);

  // Fold the in-progress session in so the live score reacts immediately.
  if (session && isTrackableUrl(session.url)) {
    recentVisits.push({
      domain: session.domain,
      url: session.url,
      startTime: session.startTime,
      endTime: now,
      duration: Math.round((now - session.startTime) / 1000),
      activeEngagement: session.activeEngagement || 0,
    });
  }

  const blocker = new PredictiveBlocker(classifier, {
    threshold: settings.blockThreshold,
    distractingDomains: settings.distractingDomains,
  });
  const { score } = blocker.getCurrentFocusScore(recentVisits, now);
  const focus = clamp01(score);

  await sset({ [KEYS.currentFocusScore]: focus });
  updateBadge(focus);

  const overrideActive = settings.overrideUntil > now;
  const shouldBlock = settings.blockingEnabled && !overrideActive && focus < settings.blockThreshold;
  await blocker.updateBlockingRules(shouldBlock);
  return { focus, shouldBlock, overrideActive };
}

function updateBadge(focus01) {
  const pct = Math.round(focus01 * 100);
  const color = focus01 >= FOCUS.focusedMin ? '#22c55e' : focus01 >= FOCUS.moderateMin ? '#eab308' : '#ef4444';
  chrome.action.setBadgeBackgroundColor({ color });
  chrome.action.setBadgeText({ text: String(pct) });
}

// ==================================================================
//  Daily summaries
// ==================================================================

async function recomputeDailySummary(date) {
  const dayStart = new Date(date + 'T00:00:00').getTime();
  const dayEnd = dayStart + 24 * 60 * 60 * 1000;
  const visits = await getVisitsBetween(dayStart, dayEnd);

  let total = 0, focused = 0, fragmented = 0, weighted = 0, switches = 0;
  let prev = null;
  const byDomain = {};
  const sorted = visits.sort((a, b) => a.startTime - b.startTime);
  for (const v of sorted) {
    total += v.duration;
    weighted += (v.focusScore || 0) * v.duration;
    if ((v.focusScore || 0) >= FOCUS.focusedMin) focused += v.duration;
    if ((v.focusScore || 0) < FOCUS.moderateMin) fragmented += v.duration;
    if (prev !== null && v.domain !== prev) switches++;
    prev = v.domain;
    if (!byDomain[v.domain]) byDomain[v.domain] = { duration: 0, weighted: 0 };
    byDomain[v.domain].duration += v.duration;
    byDomain[v.domain].weighted += (v.focusScore || 0) * v.duration;
  }
  const hours = total / 3600;
  const topDomains = Object.entries(byDomain)
    .map(([domain, d]) => ({
      domain,
      duration: d.duration,
      focusScore: d.duration ? Math.round((d.weighted / d.duration) * 100) : 0,
    }))
    .sort((a, b) => b.duration - a.duration)
    .slice(0, 8);

  const existing = await getDailySummary(date);
  await putDailySummary({
    date,
    totalTrackedTime: total,
    focusedTime: focused,
    fragmentedTime: fragmented,
    topDomains,
    averageFocusScore: total ? Math.round((weighted / total) * 100) : 0,
    contextSwitches: hours > 0 ? Math.round((switches / hours) * 10) / 10 : 0,
    weeklyReportGenerated: existing?.weeklyReportGenerated ?? false,
  });
}

// ==================================================================
//  Weekly report
// ==================================================================

function nextSunday9am(now = Date.now()) {
  const d = new Date(now);
  d.setHours(9, 0, 0, 0);
  let add = (7 - d.getDay()) % 7; // days until Sunday
  if (add === 0 && now >= d.getTime()) add = 7;
  d.setDate(d.getDate() + add);
  return d.getTime();
}

async function scheduleWeeklyReport() {
  await chrome.alarms.create(ALARM_REPORT, { when: nextSunday9am() });
}

async function generateWeeklyReportNow(rangeDays = 7) {
  const now = Date.now();
  const weekStart = now - rangeDays * 24 * 60 * 60 * 1000;
  const [visits, blocked, settings] = await Promise.all([
    getVisitsBetween(weekStart, now),
    getBlockedAttemptsSince(weekStart),
    loadSettings(),
  ]);

  const summary = buildWeeklySummary(visits, blocked, {
    distractingDomains: settings.distractingDomains,
    productiveDomains: settings.productiveDomains,
    weekStartDate: dateKey(weekStart),
    weekEndDate: dateKey(now),
  });
  const { reportText, source } = await generateWeeklyReport(summary);
  const report = {
    weekStartDate: dateKey(weekStart),
    reportText,
    generatedAt: now,
    keyInsights: deriveInsights(summary),
    source,
    summary,
  };
  await putReport(report);
  await sset({ [KEYS.lastReportWeek]: dateKey(weekStart) });
  return report;
}

// ==================================================================
//  Init + event wiring
// ==================================================================

async function seedDefaults() {
  const existing = await sget(Object.values(KEYS));
  const patch = {};
  if (existing[KEYS.blockingEnabled] === undefined) patch[KEYS.blockingEnabled] = true;
  if (existing[KEYS.blockThreshold] === undefined) patch[KEYS.blockThreshold] = DEFAULT_BLOCK_THRESHOLD;
  if (existing[KEYS.distractingDomains] === undefined) patch[KEYS.distractingDomains] = [...DEFAULT_DISTRACTING_DOMAINS];
  if (existing[KEYS.productiveDomains] === undefined) patch[KEYS.productiveDomains] = [...DEFAULT_PRODUCTIVE_DOMAINS];
  if (existing[KEYS.whitelist] === undefined) patch[KEYS.whitelist] = [];
  if (existing[KEYS.indicatorEnabled] === undefined) patch[KEYS.indicatorEnabled] = true;
  if (existing[KEYS.currentFocusScore] === undefined) patch[KEYS.currentFocusScore] = 0.7;
  if (existing[KEYS.classifier] === undefined) patch[KEYS.classifier] = new FocusClassifier().serialize();
  if (Object.keys(patch).length) await sset(patch);
}

// Create alarms only if missing, so cold restarts don't reset the predict
// alarm's delay (which would keep pushing predictions back).
async function ensureAlarms() {
  if (!(await chrome.alarms.get(ALARM_PREDICT))) {
    await chrome.alarms.create(ALARM_PREDICT, { periodInMinutes: 5, delayInMinutes: 1 });
  }
  if (!(await chrome.alarms.get(ALARM_REPORT))) {
    await scheduleWeeklyReport();
  }
}

// On a cold worker start, keep an already-valid session rather than ending it —
// that avoids splitting one long focus session into fragments at restart
// boundaries. Only end/switch if the active tab actually changed while asleep.
async function reconcileSession() {
  const [session, tab] = await Promise.all([getSession(), focusedActiveTab()]);
  if (!tab || !isTrackableUrl(tab.url)) {
    await endSession();
    return;
  }
  if (session && session.tabId === tab.id && session.url === tab.url) return;
  await switchTo(tab);
}

async function init() {
  await seedDefaults();
  await ensureAlarms();
  await reconcileSession();
  await refreshFocusAndBlocking();

  // First-run convenience: if there is data but no report yet, generate one.
  // Guarded by a flag + fire-and-forget so it runs at most once and never blocks
  // the serialized tab-tracking chain.
  const { firstRunReportDone } = await sget('firstRunReportDone');
  if (!firstRunReportDone) {
    const reports = await getAllReports();
    const visits = await getVisitsSince(Date.now() - 7 * 24 * 60 * 60 * 1000);
    if (!reports.length && visits.length > 3) {
      await sset({ firstRunReportDone: true });
      generateWeeklyReportNow().catch((e) => console.error('[meridian] first-run report', e));
    }
  }
}

chrome.runtime.onInstalled.addListener(() => serialize(init));
chrome.runtime.onStartup.addListener(() => serialize(init));

chrome.tabs.onActivated.addListener(({ tabId }) =>
  serialize(async () => {
    try {
      const tab = await chrome.tabs.get(tabId);
      await switchTo(tab);
    } catch {
      /* tab gone */
    }
  })
);

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!tab.active) return;
  if (changeInfo.url || changeInfo.status === 'complete') {
    serialize(async () => {
      const win = await chrome.windows.get(tab.windowId).catch(() => null);
      if (win && win.focused) await switchTo(tab);
    });
  }
});

chrome.windows.onFocusChanged.addListener((windowId) =>
  serialize(async () => {
    if (windowId === chrome.windows.WINDOW_ID_NONE) {
      await endSession(); // browser lost focus entirely
    } else {
      const [tab] = await chrome.tabs.query({ active: true, windowId });
      await switchTo(tab || null);
    }
  })
);

// Idle / lock pauses the clock so away-time is not counted as focus.
if (chrome.idle && chrome.idle.setDetectionInterval) {
  chrome.idle.setDetectionInterval(60);
  chrome.idle.onStateChanged.addListener((state) =>
    serialize(async () => {
      if (state === 'active') {
        const tab = await focusedActiveTab();
        await switchTo(tab);
      } else {
        await endSession();
      }
    })
  );
}

chrome.alarms.onAlarm.addListener((alarm) =>
  serialize(async () => {
    if (alarm.name === ALARM_PREDICT) {
      await refreshFocusAndBlocking();
    } else if (alarm.name === ALARM_REPORT) {
      await generateWeeklyReportNow();
      await scheduleWeeklyReport();
    } else if (alarm.name === ALARM_OVERRIDE) {
      await refreshFocusAndBlocking();
    }
  })
);

// ---- messaging ----
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg?.type) {
      case 'ENGAGEMENT': {
        // Attribute interaction seconds to the active session's tab only.
        const s = await getSession();
        if (s && sender.tab && sender.tab.id === s.tabId) {
          s.activeEngagement = (s.activeEngagement || 0) + Math.max(0, Math.min(30, msg.activeSeconds || 0));
          await setSession(s);
        }
        sendResponse({ ok: true });
        break;
      }
      case 'GET_FOCUS': {
        const { [KEYS.currentFocusScore]: f } = await sget(KEYS.currentFocusScore);
        const { [KEYS.indicatorEnabled]: ind } = await sget(KEYS.indicatorEnabled);
        sendResponse({ focus: f ?? 0.7, indicatorEnabled: ind ?? true });
        break;
      }
      case 'RECORD_BLOCK': {
        const { [KEYS.currentFocusScore]: f } = await sget(KEYS.currentFocusScore);
        await addBlockedAttempt({
          domain: msg.domain || '',
          timestamp: Date.now(),
          predictedFocusScore: f ?? 0,
        });
        sendResponse({ ok: true });
        break;
      }
      case 'OVERRIDE_BLOCKING': {
        const until = Date.now() + (msg.duration || 10) * 60 * 1000;
        await sset({ [KEYS.overrideUntil]: until });
        await chrome.alarms.create(ALARM_OVERRIDE, { when: until + 1000 });
        await refreshFocusAndBlocking();
        sendResponse({ ok: true, until });
        break;
      }
      case 'SET_BLOCKING': {
        await sset({ [KEYS.blockingEnabled]: !!msg.enabled });
        const r = await refreshFocusAndBlocking();
        sendResponse({ ok: true, ...r });
        break;
      }
      case 'REEVALUATE': {
        const r = await refreshFocusAndBlocking();
        sendResponse({ ok: true, ...r });
        break;
      }
      case 'GENERATE_REPORT_NOW': {
        const report = await generateWeeklyReportNow(msg.rangeDays || 7);
        sendResponse({ ok: true, report });
        break;
      }
      default:
        sendResponse({ ok: false, error: 'unknown message' });
    }
  })();
  return true; // async response
});

// Kick things off when the worker first spins up.
serialize(init);
