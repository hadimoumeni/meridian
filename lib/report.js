// Weekly report engine.
//
//  1. buildWeeklySummary()  — pure aggregation of a week of visits into stats.
//  2. deriveInsights()      — pure, data-only bullet insights.
//  3. generateWeeklyReport()— tries local Ollama, falls back to a template.
//  4. generateTemplateReport() — the pure, no-LLM fallback.
//
// Nothing leaves the machine: the only network call is to localhost Ollama, and
// if it is not running we degrade to a fully local template.

import {
  OLLAMA_URL,
  OLLAMA_MODELS,
  FOCUS,
  DAY_NAMES,
  DEFAULT_DISTRACTING_DOMAINS,
  DEFAULT_PRODUCTIVE_DOMAINS,
  domainMatches,
} from './constants.js';

const round1 = (x) => Math.round((x + Number.EPSILON) * 10) / 10;

export function buildWeeklySummary(visits, blockedAttempts, opts = {}) {
  const distracting = opts.distractingDomains ?? DEFAULT_DISTRACTING_DOMAINS;
  const productive = opts.productiveDomains ?? DEFAULT_PRODUCTIVE_DOMAINS;
  const focusedMin = opts.focusedMin ?? FOCUS.focusedMin;
  const fragMax = opts.moderateMin ?? FOCUS.moderateMin;

  const sorted = [...(visits || [])].sort((a, b) => a.startTime - b.startTime);

  let totalSeconds = 0;
  let focusedSeconds = 0;
  let fragmentedSeconds = 0;
  let weightedFocus = 0; // sum(focusScore * duration)
  let switches = 0;
  let prevDomain = null;
  let longestFocusSec = 0;

  const byHourFocused = {}; // hour -> focused seconds
  const byDay = {}; // dayKey -> { weighted, seconds, dow }
  const byDomain = {}; // domain -> { seconds, weighted }

  for (const v of sorted) {
    const dur = v.duration || 0;
    const fs = typeof v.focusScore === 'number' ? v.focusScore : 0;
    totalSeconds += dur;
    weightedFocus += fs * dur;
    if (fs >= focusedMin) {
      focusedSeconds += dur;
      if (dur > longestFocusSec) longestFocusSec = dur;
    }
    if (fs < fragMax) fragmentedSeconds += dur;

    if (prevDomain !== null && v.domain !== prevDomain) switches++;
    prevDomain = v.domain;

    const hour = new Date(v.startTime).getHours();
    byHourFocused[hour] = (byHourFocused[hour] || 0) + (fs >= focusedMin ? dur : 0);

    const dk = new Date(v.startTime).toDateString();
    if (!byDay[dk]) byDay[dk] = { weighted: 0, seconds: 0, dow: new Date(v.startTime).getDay() };
    byDay[dk].weighted += fs * dur;
    byDay[dk].seconds += dur;

    if (v.domain) {
      if (!byDomain[v.domain]) byDomain[v.domain] = { seconds: 0, weighted: 0 };
      byDomain[v.domain].seconds += dur;
      byDomain[v.domain].weighted += fs * dur;
    }
  }

  const totalHours = round1(totalSeconds / 3600);
  const focusedHours = round1(focusedSeconds / 3600);
  const fragmentedHours = round1(fragmentedSeconds / 3600);
  const averageFocusScore = totalSeconds > 0 ? Math.round((weightedFocus / totalSeconds) * 100) : 0;
  const avgContextSwitches = totalHours > 0 ? round1(switches / totalHours) : 0;

  // Most / least focused day of week (by weighted-average focus, days with data).
  const dayEntries = Object.values(byDay)
    .filter((d) => d.seconds > 0)
    .map((d) => ({ dow: d.dow, avg: d.weighted / d.seconds }));
  let mostFocusedDay = '—';
  let leastFocusedDay = '—';
  if (dayEntries.length) {
    mostFocusedDay = DAY_NAMES[dayEntries.reduce((a, b) => (b.avg > a.avg ? b : a)).dow];
    leastFocusedDay = DAY_NAMES[dayEntries.reduce((a, b) => (b.avg < a.avg ? b : a)).dow];
  }

  // Peak focus hour (hour of day with the most focused time).
  let peakFocusHour = 9;
  const hourEntries = Object.entries(byHourFocused);
  if (hourEntries.length) {
    peakFocusHour = Number(hourEntries.reduce((a, b) => (b[1] > a[1] ? b : a))[0]);
  }

  const domainList = Object.entries(byDomain)
    .map(([domain, d]) => ({
      domain,
      hours: round1(d.seconds / 3600),
      seconds: d.seconds,
      focusScore: d.seconds > 0 ? Math.round((d.weighted / d.seconds) * 100) : 0,
    }))
    .sort((a, b) => b.seconds - a.seconds);

  const topProductiveDomains = domainList
    .filter((d) => domainMatches(d.domain, productive))
    .slice(0, 3)
    .map((d) => d.domain);
  const topDistractingDomains = domainList
    .filter((d) => domainMatches(d.domain, distracting))
    .slice(0, 3)
    .map((d) => d.domain);

  return {
    weekStartDate: opts.weekStartDate || null,
    weekEndDate: opts.weekEndDate || null,
    totalHours,
    focusedHours,
    fragmentedHours,
    averageFocusScore,
    avgContextSwitches,
    mostFocusedDay,
    leastFocusedDay,
    peakFocusHour,
    topProductiveDomains,
    topDistractingDomains,
    topDomains: domainList.slice(0, 5),
    blockedAttempts: (blockedAttempts || []).length,
    longestFocusSession: Math.round(longestFocusSec / 60),
    sessionCount: sorted.length,
  };
}

export function deriveInsights(s) {
  const insights = [];
  if (s.totalHours > 0) {
    insights.push(
      `${s.focusedHours}h of ${s.totalHours}h tracked were deep-focus (${
        Math.round((s.focusedHours / Math.max(s.totalHours, 0.1)) * 100)
      }%).`
    );
  }
  insights.push(`Average focus score ${s.averageFocusScore}/100, peaking around ${s.peakFocusHour}:00.`);
  if (s.avgContextSwitches > 0) {
    insights.push(`~${s.avgContextSwitches} domain switches per tracked hour.`);
  }
  if (s.mostFocusedDay !== '—') {
    insights.push(`${s.mostFocusedDay} was your strongest day; ${s.leastFocusedDay} the weakest.`);
  }
  if (s.topDistractingDomains.length) {
    insights.push(`Top pull toward distraction: ${s.topDistractingDomains[0]}.`);
  }
  if (s.blockedAttempts > 0) {
    insights.push(`Meridian intercepted ${s.blockedAttempts} distraction attempt${s.blockedAttempts === 1 ? '' : 's'}.`);
  }
  return insights;
}

function buildPrompt(s) {
  return `You are an attention coach analyzing a week of browsing data. Generate a concise, insightful weekly focus report.

DATA:
- Total tracked time: ${s.totalHours} hours
- Focused time (deep work sessions): ${s.focusedHours} hours
- Average focus score: ${s.averageFocusScore}/100
- Context switches per hour: ${s.avgContextSwitches}
- Most focused day: ${s.mostFocusedDay}
- Least focused day: ${s.leastFocusedDay}
- Peak focus time: ${s.peakFocusHour}:00
- Top productive domains: ${s.topProductiveDomains.join(', ') || 'none recorded'}
- Top distracting domains: ${s.topDistractingDomains.join(', ') || 'none recorded'}
- Blocked attempts: ${s.blockedAttempts}
- Longest focus session: ${s.longestFocusSession} minutes

Generate a 3-paragraph report:
1. What the data reveals about this week's attention patterns
2. One specific pattern worth changing and why
3. One concrete recommendation for next week

Be direct and specific. No generic advice. Reference the actual data. Do not use markdown headings.`;
}

// Pick an installed model, preferring the OLLAMA_MODELS order.
async function pickOllamaModel(signal) {
  const res = await fetch(`${OLLAMA_URL}/api/tags`, { signal });
  if (!res.ok) throw new Error(`tags ${res.status}`);
  const data = await res.json();
  const installed = (data.models || []).map((m) => m.name);
  if (!installed.length) throw new Error('no models installed');
  const base = (n) => n.split(':')[0];
  for (const pref of OLLAMA_MODELS) {
    const hit = installed.find((n) => n === pref || base(n) === base(pref));
    if (hit) return hit;
  }
  return installed[0];
}

export async function generateWeeklyReport(summary) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90_000);
  try {
    const model = await pickOllamaModel(controller.signal);
    const res = await fetch(`${OLLAMA_URL}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        prompt: buildPrompt(summary),
        stream: false,
        options: { temperature: 0.7 },
      }),
      signal: controller.signal,
    });
    if (res.ok) {
      const data = await res.json();
      const text = (data.response || '').trim();
      if (text) return { reportText: text, source: `ollama:${model}` };
    }
  } catch {
    // Ollama unreachable / no model / timeout -> template fallback.
  } finally {
    clearTimeout(timeout);
  }
  return { reportText: generateTemplateReport(summary), source: 'template' };
}

export function generateTemplateReport(s) {
  const focusQuality =
    s.averageFocusScore > 70 ? 'strong' : s.averageFocusScore > 50 ? 'moderate' : 'fragmented';

  const p1 = `This week your attention was ${focusQuality}, with ${s.focusedHours} hours of deep work out of ${s.totalHours} total tracked hours. Your focus score averaged ${s.averageFocusScore}/100, with peak performance around ${s.peakFocusHour}:00.`;

  const p2 = `Your most significant pattern: ${
    s.avgContextSwitches > 10
      ? `high context switching at ${s.avgContextSwitches} domain changes per hour, which research consistently links to reduced cognitive depth`
      : `relatively stable focus sessions, suggesting good task commitment`
  }.${s.topDistractingDomains.length > 0 ? ` ${s.topDistractingDomains[0]} was your primary source of distraction.` : ''}`;

  const p3 = `Next week: ${s.mostFocusedDay} is your strongest day — schedule your most demanding work then. ${
    s.blockedAttempts > 0
      ? `Meridian blocked ${s.blockedAttempts} distraction attempt${s.blockedAttempts === 1 ? '' : 's'} — consider extending the blocking schedule to cover ${s.leastFocusedDay} more aggressively.`
      : 'Consider enabling predictive blocking to protect your focus windows.'
  }`;

  return `${p1}\n\n${p2}\n\n${p3}`;
}
