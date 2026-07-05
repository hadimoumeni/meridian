// Shared configuration, defaults, and small pure helpers for Meridian.
// Imported by the service worker, popup, and options page. No side effects.

export const DB_NAME = 'meridian-db';
export const DB_VERSION = 1;

// Focus scores are 0..1 internally and rendered as 0..100 in the UI.
export const FOCUS = {
  focusedMin: 0.6, // >= 0.6  -> focused / deep work (green)
  moderateMin: 0.35, // 0.35..0.6 -> moderate (yellow); < 0.35 -> fragmented (red)
};

// Predictive blocking kicks in when predicted focus drops below this.
export const DEFAULT_BLOCK_THRESHOLD = 0.35;

// Session records shorter than this are ignored as tab-flip noise.
export const MIN_SESSION_SECONDS = 2;

// Default distracting domains — the user can extend/override in options.
export const DEFAULT_DISTRACTING_DOMAINS = [
  'twitter.com', 'x.com', 'instagram.com', 'tiktok.com',
  'reddit.com', 'youtube.com', 'facebook.com', 'netflix.com',
  'twitch.tv', 'discord.com',
];

// Default productive domains — used only as a weak signal in auto-labelling.
export const DEFAULT_PRODUCTIVE_DOMAINS = [
  'github.com', 'notion.so', 'linear.app', 'figma.com',
  'docs.google.com', 'stackoverflow.com', 'developer.mozilla.org',
];

// Weekly report is generated locally via Ollama when it is running.
// Model selection is dynamic: whichever of these is installed wins (see report.js).
export const OLLAMA_URL = 'http://localhost:11434';
export const OLLAMA_MODELS = [
  'llama3.2', 'llama3.1', 'mistral',
  'qwen2.5:7b-instruct', 'qwen2.5', 'phi3', 'gemma2',
];

// chrome.storage.local keys, centralised to avoid typos across contexts.
export const KEYS = {
  classifier: 'classifierState',
  currentFocusScore: 'currentFocusScore', // 0..1
  currentSession: 'currentSession',
  blockingEnabled: 'blockingEnabled',
  blockThreshold: 'blockThreshold',
  distractingDomains: 'distractingDomains',
  productiveDomains: 'productiveDomains',
  whitelist: 'whitelist',
  overrideUntil: 'overrideUntil',
  lastReportWeek: 'lastReportWeek',
  indicatorEnabled: 'indicatorEnabled',
};

// ---- pure helpers (safe to unit-test in Node) ----

export function timeOfDayFor(hour) {
  if (hour >= 6 && hour < 12) return 'morning';
  if (hour >= 12 && hour < 17) return 'afternoon';
  if (hour >= 17 && hour < 21) return 'evening';
  return 'night';
}

export function extractDomain(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function isTrackableUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

export function domainMatches(domain, list) {
  if (!domain) return false;
  return list.some((d) => domain === d || domain.endsWith('.' + d));
}

// Local calendar day key, e.g. "2026-07-05".
export function dateKey(ts) {
  const d = new Date(ts);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function focusColor(score01) {
  if (score01 >= FOCUS.focusedMin) return '#4ade80'; // green
  if (score01 >= FOCUS.moderateMin) return '#facc15'; // yellow
  return '#f87171'; // red
}

export function clamp01(x) {
  if (Number.isNaN(x) || !Number.isFinite(x)) return 0;
  return Math.max(0, Math.min(1, x));
}
