// Node test harness for Meridian's pure logic — the parts that must be correct
// (the from-scratch classifier, the recent-context maths, weekly aggregation, and
// the template report). Chrome-only surfaces (IndexedDB, DNR, tabs) are exercised
// manually; everything deterministic is covered here.

import assert from 'node:assert/strict';
import { FocusClassifier } from '../lib/focus-classifier.js';
import { PredictiveBlocker } from '../lib/predictive-blocker.js';
import { buildWeeklySummary, deriveInsights, generateTemplateReport } from '../lib/report.js';
import {
  timeOfDayFor, extractDomain, domainMatches, dateKey, clamp01, DAY_NAMES,
} from '../lib/constants.js';

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    failures.push({ name, e });
    console.log('  ✗ ' + name + '\n      ' + (e.message || e));
  }
}
const approx = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

// ---------------- constants helpers ----------------
console.log('\nconstants');
test('timeOfDayFor buckets', () => {
  assert.equal(timeOfDayFor(6), 'morning');
  assert.equal(timeOfDayFor(11), 'morning');
  assert.equal(timeOfDayFor(12), 'afternoon');
  assert.equal(timeOfDayFor(16), 'afternoon');
  assert.equal(timeOfDayFor(17), 'evening');
  assert.equal(timeOfDayFor(20), 'evening');
  assert.equal(timeOfDayFor(21), 'night');
  assert.equal(timeOfDayFor(3), 'night');
});
test('extractDomain strips www + path', () => {
  assert.equal(extractDomain('https://www.github.com/foo/bar'), 'github.com');
  assert.equal(extractDomain('http://reddit.com/r/x'), 'reddit.com');
  assert.equal(extractDomain('not a url'), '');
});
test('domainMatches handles subdomains', () => {
  assert.equal(domainMatches('m.youtube.com', ['youtube.com']), true);
  assert.equal(domainMatches('youtube.com', ['youtube.com']), true);
  assert.equal(domainMatches('notyoutube.com', ['youtube.com']), false);
  assert.equal(domainMatches('', ['youtube.com']), false);
});
test('clamp01 guards NaN/range', () => {
  assert.equal(clamp01(NaN), 0);
  assert.equal(clamp01(-1), 0);
  assert.equal(clamp01(2), 1);
  assert.equal(clamp01(0.4), 0.4);
});
test('dateKey formats local YYYY-MM-DD', () => {
  const ts = new Date(2026, 6, 5, 13, 0, 0).getTime(); // 2026-07-05 local
  assert.equal(dateKey(ts), '2026-07-05');
});

// ---------------- FocusClassifier ----------------
console.log('\nFocusClassifier');
test('sigmoid is stable and bounded', () => {
  const c = new FocusClassifier();
  assert.ok(approx(c.sigmoid(0), 0.5));
  assert.ok(c.sigmoid(1000) <= 1 && c.sigmoid(1000) > 0.999);
  assert.ok(c.sigmoid(-1000) >= 0 && c.sigmoid(-1000) < 0.001);
  assert.ok(!Number.isNaN(c.sigmoid(-1000)));
});
test('predict returns a probability in [0,1]', () => {
  const c = new FocusClassifier();
  const f = c.extractFeatures(
    { duration: 1800, activeEngagement: 1500, timeOfDay: 'morning', dayOfWeek: 2 },
    { switchesPerHour: 2, distractingDomainRatio: 0 }
  );
  const p = c.predict(f);
  assert.ok(p >= 0 && p <= 1);
});
test('training moves prediction toward the label', () => {
  const c = new FocusClassifier();
  const f = c.extractFeatures(
    { duration: 60, activeEngagement: 5, timeOfDay: 'night', dayOfWeek: 6 },
    { switchesPerHour: 18, distractingDomainRatio: 0.9 }
  );
  const before = c.predict(f);
  for (let i = 0; i < 300; i++) c.train(f, 1); // push toward focused
  const after = c.predict(f);
  assert.ok(after > before, `expected ${after} > ${before}`);
  assert.equal(c.trainedOnSamples, 300);
});
test('training toward 0 decreases prediction', () => {
  const c = new FocusClassifier();
  const f = c.extractFeatures(
    { duration: 3600, activeEngagement: 3500, timeOfDay: 'morning', dayOfWeek: 1 },
    { switchesPerHour: 1, distractingDomainRatio: 0 }
  );
  const before = c.predict(f);
  for (let i = 0; i < 300; i++) c.train(f, 0);
  assert.ok(c.predict(f) < before);
});
test('autoLabel: deep focused session -> 1', () => {
  const c = new FocusClassifier();
  const label = c.autoLabel(
    { duration: 2400, activeEngagement: 2000, domain: 'github.com' },
    { switchesPerHour: 3 }
  );
  assert.equal(label, 1);
});
test('autoLabel: scattered session -> 0', () => {
  const c = new FocusClassifier();
  const label = c.autoLabel(
    { duration: 40, activeEngagement: 3, domain: 'twitter.com' },
    { switchesPerHour: 22 }
  );
  assert.equal(label, 0);
});
test('serialize/deserialize round-trips', () => {
  const c = new FocusClassifier();
  c.train(c.extractFeatures({ duration: 100, activeEngagement: 50, timeOfDay: 'morning', dayOfWeek: 1 }, { switchesPerHour: 4, distractingDomainRatio: 0.1 }), 1);
  const back = FocusClassifier.deserialize(c.serialize());
  assert.deepEqual(back.weights, c.weights);
  assert.ok(approx(back.bias, c.bias));
  assert.equal(back.trainedOnSamples, c.trainedOnSamples);
});
test('deserialize tolerates junk', () => {
  const c = FocusClassifier.deserialize('{not json');
  assert.ok(typeof c.predict === 'function');
  const c2 = FocusClassifier.deserialize(undefined);
  assert.equal(c2.trainedOnSamples, 0);
});

// ---------------- PredictiveBlocker ----------------
console.log('\nPredictiveBlocker');
test('computeRecentContext summarises last 30 min', () => {
  const now = 1_000_000_000_000;
  const blocker = new PredictiveBlocker(new FocusClassifier(), { distractingDomains: ['twitter.com'] });
  const visits = [
    { domain: 'github.com', startTime: now - 5 * 60000, duration: 300, activeEngagement: 240 },
    { domain: 'github.com', startTime: now - 10 * 60000, duration: 300, activeEngagement: 200 },
    { domain: 'twitter.com', startTime: now - 12 * 60000, duration: 120, activeEngagement: 30 },
    { domain: 'old.com', startTime: now - 90 * 60000, duration: 999, activeEngagement: 999 }, // excluded (>30m)
  ];
  const ctx = blocker.computeRecentContext(visits, now);
  assert.equal(ctx.sampleSize, 3);
  // 2 unique domains in 30 min -> 4 per hour
  assert.ok(approx(ctx.switchesPerHour, 4));
  // distracting: 1 of 3 visits
  assert.ok(approx(ctx.distractingDomainRatio, 1 / 3));
  // engagement: (240+200+30) / (300+300+120)
  assert.ok(approx(ctx.averageEngagementRatio, 470 / 720));
});
test('getCurrentFocusScore returns bounded score + context', () => {
  const now = 1_000_000_000_000;
  const blocker = new PredictiveBlocker(new FocusClassifier(), { distractingDomains: ['twitter.com'] });
  const { score, context } = blocker.getCurrentFocusScore(
    [{ domain: 'github.com', startTime: now - 60000, duration: 60, activeEngagement: 55 }],
    now
  );
  assert.ok(score >= 0 && score <= 1);
  assert.equal(context.sampleSize, 1);
});
test('empty recent visits does not throw', () => {
  const blocker = new PredictiveBlocker(new FocusClassifier());
  const ctx = blocker.computeRecentContext([], Date.now());
  assert.equal(ctx.sampleSize, 0);
  assert.equal(ctx.switchesPerHour, 0);
});

// ---------------- Weekly summary ----------------
console.log('\nreport.buildWeeklySummary');
function visit(dayOffset, hour, domain, durationSec, focusScore) {
  const d = new Date(2026, 6, 1, hour, 0, 0);
  d.setDate(d.getDate() + dayOffset);
  return {
    domain, url: `https://${domain}/`, startTime: d.getTime(),
    endTime: d.getTime() + durationSec * 1000, duration: durationSec,
    activeEngagement: Math.round(durationSec * focusScore), focusScore,
    timeOfDay: timeOfDayFor(hour), dayOfWeek: d.getDay(),
  };
}
test('aggregates hours, focus, switches, domains', () => {
  const visits = [
    visit(0, 9, 'github.com', 3600, 0.85),
    visit(0, 10, 'github.com', 1800, 0.8),
    visit(0, 11, 'twitter.com', 600, 0.2),
    visit(1, 14, 'notion.so', 1800, 0.75),
    visit(1, 15, 'youtube.com', 1200, 0.25),
  ];
  const s = buildWeeklySummary(visits, [{ domain: 'twitter.com' }, { domain: 'x.com' }], {
    distractingDomains: ['twitter.com', 'youtube.com'],
    productiveDomains: ['github.com', 'notion.so'],
  });
  const totalSec = 3600 + 1800 + 600 + 1800 + 1200;
  assert.ok(approx(s.totalHours, Math.round((totalSec / 3600) * 10) / 10));
  // focused (>=0.6): github 3600+1800, notion 1800 = 7200s = 2h
  assert.ok(approx(s.focusedHours, 2));
  // weighted avg focus
  const wf = (3600*0.85 + 1800*0.8 + 600*0.2 + 1800*0.75 + 1200*0.25) / totalSec;
  assert.equal(s.averageFocusScore, Math.round(wf * 100));
  assert.equal(s.blockedAttempts, 2);
  assert.deepEqual(s.topProductiveDomains, ['github.com', 'notion.so']);
  assert.deepEqual(s.topDistractingDomains, ['youtube.com', 'twitter.com']); // youtube 1200 > twitter 600
  // longest focused session = 3600s -> 60 min
  assert.equal(s.longestFocusSession, 60);
  // top domain by time = github (5400s)
  assert.equal(s.topDomains[0].domain, 'github.com');
});
test('most/least focused day are real day names', () => {
  const visits = [visit(0, 9, 'github.com', 3600, 0.9), visit(1, 9, 'youtube.com', 3600, 0.1)];
  const s = buildWeeklySummary(visits, [], {});
  assert.ok(DAY_NAMES.includes(s.mostFocusedDay));
  assert.ok(DAY_NAMES.includes(s.leastFocusedDay));
  assert.notEqual(s.mostFocusedDay, s.leastFocusedDay);
  // day 0 has higher focus than day 1
  assert.equal(s.mostFocusedDay, DAY_NAMES[new Date(visits[0].startTime).getDay()]);
});
test('peak focus hour is the hour with most focused time', () => {
  const visits = [visit(0, 9, 'github.com', 3600, 0.9), visit(0, 14, 'notion.so', 600, 0.9)];
  const s = buildWeeklySummary(visits, [], {});
  assert.equal(s.peakFocusHour, 9);
});
test('empty week is safe', () => {
  const s = buildWeeklySummary([], [], {});
  assert.equal(s.totalHours, 0);
  assert.equal(s.averageFocusScore, 0);
  assert.equal(s.mostFocusedDay, '—');
  assert.equal(s.topDomains.length, 0);
  const r = generateTemplateReport(s);
  assert.ok(typeof r === 'string' && r.length > 0);
});

// ---------------- report text ----------------
console.log('\nreport text');
test('template report has 3 paragraphs and cites data', () => {
  const s = buildWeeklySummary(
    [visit(0, 9, 'github.com', 3600, 0.9), visit(0, 11, 'twitter.com', 1200, 0.2)],
    [{ domain: 'twitter.com' }],
    { distractingDomains: ['twitter.com'], productiveDomains: ['github.com'] }
  );
  const r = generateTemplateReport(s);
  assert.equal(r.split('\n\n').length, 3);
  assert.ok(r.includes(String(s.averageFocusScore)));
  const insights = deriveInsights(s);
  assert.ok(Array.isArray(insights) && insights.length >= 2);
});

// ---------------- summary ----------------
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
