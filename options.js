// Options — settings, domain lists, the from-scratch model's live weights, report
// trigger, and full data export / deletion. All persisted to chrome.storage.local
// and the local IndexedDB; nothing is sent anywhere.

import {
  KEYS,
  DEFAULT_BLOCK_THRESHOLD,
  DEFAULT_DISTRACTING_DOMAINS,
  DEFAULT_PRODUCTIVE_DOMAINS,
  extractDomain,
} from './lib/constants.js';
import { FocusClassifier } from './lib/focus-classifier.js';
import { exportAll, clearAll } from './lib/db.js';

const $ = (id) => document.getElementById(id);

let state = {
  blockingEnabled: true,
  indicatorEnabled: true,
  blockThreshold: DEFAULT_BLOCK_THRESHOLD,
  distractingDomains: [...DEFAULT_DISTRACTING_DOMAINS],
  whitelist: [],
  productiveDomains: [...DEFAULT_PRODUCTIVE_DOMAINS],
};

// Accept a full URL or a bare host; normalise to a bare domain.
function normalizeDomain(raw) {
  const v = (raw || '').trim().toLowerCase();
  if (!v) return '';
  if (/^https?:\/\//.test(v)) return extractDomain(v);
  return v.replace(/^www\./, '').replace(/\/.*$/, '');
}

async function load() {
  const d = await chrome.storage.local.get([
    KEYS.blockingEnabled, KEYS.indicatorEnabled, KEYS.blockThreshold,
    KEYS.distractingDomains, KEYS.whitelist, KEYS.productiveDomains, KEYS.classifier,
  ]);
  state.blockingEnabled = d[KEYS.blockingEnabled] ?? true;
  state.indicatorEnabled = d[KEYS.indicatorEnabled] ?? true;
  state.blockThreshold = d[KEYS.blockThreshold] ?? DEFAULT_BLOCK_THRESHOLD;
  state.distractingDomains = d[KEYS.distractingDomains] ?? [...DEFAULT_DISTRACTING_DOMAINS];
  state.whitelist = d[KEYS.whitelist] ?? [];
  state.productiveDomains = d[KEYS.productiveDomains] ?? [...DEFAULT_PRODUCTIVE_DOMAINS];

  $('blockingEnabled').checked = state.blockingEnabled;
  $('indicatorEnabled').checked = state.indicatorEnabled;
  $('threshold').value = Math.round(state.blockThreshold * 100);
  $('thresholdVal').textContent = Math.round(state.blockThreshold * 100) + '%';

  renderChips('distractingChips', state.distractingDomains, 'distractingDomains');
  renderChips('whitelistChips', state.whitelist, 'whitelist');
  renderChips('productiveChips', state.productiveDomains, 'productiveDomains');
  renderModel(FocusClassifier.deserialize(d[KEYS.classifier]));
}

function renderChips(containerId, list, key) {
  const box = $(containerId);
  box.innerHTML = '';
  if (!list.length) {
    box.innerHTML = '<span class="chip empty">none</span>';
    return;
  }
  list.forEach((domain) => {
    const chip = document.createElement('span');
    chip.className = 'chip';
    chip.textContent = domain;
    const x = document.createElement('button');
    x.textContent = '×';
    x.title = 'remove';
    x.addEventListener('click', () => removeDomain(key, domain));
    chip.appendChild(x);
    box.appendChild(chip);
  });
}

async function persist(partial) {
  await chrome.storage.local.set(partial);
  chrome.runtime.sendMessage({ type: 'REEVALUATE' }).catch(() => {});
}

async function addDomain(key, inputId) {
  const domain = normalizeDomain($(inputId).value);
  if (!domain) return;
  if (!state[key].includes(domain)) state[key] = [...state[key], domain];
  $(inputId).value = '';
  const map = {
    distractingDomains: 'distractingChips',
    whitelist: 'whitelistChips',
    productiveDomains: 'productiveChips',
  };
  renderChips(map[key], state[key], key);
  await persist({ [KEYS[key]]: state[key] });
}

async function removeDomain(key, domain) {
  state[key] = state[key].filter((d) => d !== domain);
  const map = {
    distractingDomains: 'distractingChips',
    whitelist: 'whitelistChips',
    productiveDomains: 'productiveChips',
  };
  renderChips(map[key], state[key], key);
  await persist({ [KEYS[key]]: state[key] });
}

function renderModel(classifier) {
  $('modelStats').textContent = `trained on ${classifier.trainedOnSamples} session${
    classifier.trainedOnSamples === 1 ? '' : 's'
  } · bias ${classifier.bias.toFixed(3)}`;
  const grid = $('modelWeights');
  grid.innerHTML = '';
  Object.entries(classifier.weights).forEach(([k, v]) => {
    const row = document.createElement('div');
    row.className = 'row';
    const val = v.toFixed(3);
    const color = v >= 0 ? 'var(--green)' : 'var(--red)';
    row.innerHTML = `<span>${k}</span><span class="w" style="color:${color}">${v >= 0 ? '+' : ''}${val}</span>`;
    grid.appendChild(row);
  });
}

// ---- wiring ----
$('blockingEnabled').addEventListener('change', (e) => persist({ [KEYS.blockingEnabled]: e.target.checked }));
$('indicatorEnabled').addEventListener('change', (e) => persist({ [KEYS.indicatorEnabled]: e.target.checked }));

$('threshold').addEventListener('input', (e) => {
  $('thresholdVal').textContent = e.target.value + '%';
});
$('threshold').addEventListener('change', (e) => {
  state.blockThreshold = Number(e.target.value) / 100;
  persist({ [KEYS.blockThreshold]: state.blockThreshold });
});

$('addDistracting').addEventListener('click', () => addDomain('distractingDomains', 'distractingInput'));
$('addWhitelist').addEventListener('click', () => addDomain('whitelist', 'whitelistInput'));
$('addProductive').addEventListener('click', () => addDomain('productiveDomains', 'productiveInput'));
[['distractingInput', 'distractingDomains'], ['whitelistInput', 'whitelist'], ['productiveInput', 'productiveDomains']].forEach(
  ([inputId, key]) => {
    $(inputId).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') addDomain(key, inputId);
    });
  }
);

$('genReport').addEventListener('click', async () => {
  const s = $('reportStatus');
  s.textContent = 'generating (trying local Ollama, falling back to template)…';
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GENERATE_REPORT_NOW' });
    if (res?.report) {
      s.textContent = `done · source: ${res.report.source} · open the popup to read it.`;
    } else {
      s.textContent = 'generation returned no report.';
    }
  } catch (err) {
    s.textContent = 'failed: ' + err.message;
  }
});

$('exportData').addEventListener('click', async () => {
  const s = $('dataStatus');
  s.textContent = 'building export…';
  const data = await exportAll();
  const settings = await chrome.storage.local.get(null);
  const blob = new Blob([JSON.stringify({ ...data, settings }, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `meridian-export-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  s.textContent = `exported ${data.visits.length} visits, ${data.reports.length} reports.`;
});

$('deleteData').addEventListener('click', async () => {
  if (!confirm('Delete ALL Meridian data (visits, summaries, blocked attempts, reports) and reset the model? This cannot be undone.')) return;
  const s = $('dataStatus');
  s.textContent = 'deleting…';
  await clearAll();
  await chrome.storage.local.set({
    [KEYS.classifier]: new FocusClassifier().serialize(),
    [KEYS.currentFocusScore]: 0.7,
    [KEYS.lastReportWeek]: null,
    [KEYS.overrideUntil]: 0,
    firstRunReportDone: false,
  });
  chrome.runtime.sendMessage({ type: 'REEVALUATE' }).catch(() => {});
  s.textContent = 'all data deleted · model reset to priors.';
  renderModel(new FocusClassifier());
});

load().catch((e) => console.error('[meridian options]', e));
