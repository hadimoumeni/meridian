# Meridian

**Attention intelligence for Chrome.** Meridian audits how your attention actually
moves through the day, learns your personal focus patterns from your own browsing,
predicts when focus is about to fragment, and blocks distractions *before* you reach
them. Every Sunday it writes you a weekly report.

Everything is computed and stored **locally**. No servers, no accounts, no telemetry —
the only network call Meridian ever makes is to a local Ollama instance on
`localhost`, and only if you have one running.

Live overview: **https://hadimoumeni.github.io/meridian/**

---

## What it does

- **Tracks every visit** — domain, URL, start/end, duration, *active* engagement
  (real mouse/scroll/key interaction vs. idle), time-of-day bucket, and day of week.
- **Learns your patterns** — a logistic-regression focus classifier, written from
  scratch in plain JavaScript, trained **online** on your own sessions. No ML library.
- **Predicts fragmentation** — every 5 minutes it scores your current focus from the
  last 30 minutes of context (switching rate, engagement, distracting-domain ratio, time).
- **Blocks predictively** — when predicted focus drops below your threshold, distracting
  domains are redirected to a calm hold page via `declarativeNetRequest`. One-tap 10-minute override.
- **Reports weekly** — a 3-paragraph attention report generated locally with Ollama
  (`llama3.2` / `mistral` / whatever you have installed — model choice is automatic),
  falling back to a data-driven template if Ollama isn't running.

## Install (load unpacked)

1. `git clone https://github.com/hadimoumeni/meridian.git`
2. Open `chrome://extensions`, enable **Developer mode** (top-right).
3. **Load unpacked** → select the cloned `meridian/` folder.
4. Pin Meridian. The toolbar badge shows your live focus score (0–100); click it for the dashboard.

Optional, for AI weekly reports: install [Ollama](https://ollama.com) and pull a small
model, e.g. `ollama pull llama3.2`. Meridian auto-detects an installed model. Without
Ollama you still get a full template report — nothing breaks.

## Architecture

Manifest V3. The service worker owns all core logic; the ML and aggregation live in
plain ES modules shared across the worker, popup, and options page.

```
manifest.json          MV3 manifest (module service worker, DNR, idle)
background.js          service worker — tracking, training, prediction, blocking, reports
content.js             per-page: engagement measurement + the dismissable focus pill
popup.html / .js       dashboard — score, today's timeline, week stats, report, blocking toggle
options.html / .js     settings — lists, threshold, live model weights, export, delete
blocked.html / .js     the hold page distractions are redirected to
lib/
  constants.js         shared config + pure helpers
  focus-classifier.js  logistic regression from scratch (sigmoid, predict, online train, auto-label)
  predictive-blocker.js recent-context features + DNR rule management
  db.js                promise-wrapped IndexedDB data layer
  report.js            weekly aggregation + Ollama/template report generation
test/run.mjs           Node test harness for the pure logic (21 tests)
docs/                  GitHub Pages landing page
icons/                 generated icon set
fonts/                 JetBrains Mono (bundled, so the UI works offline)
```

### Data model (IndexedDB `meridian-db`)

- **visits** — one row per completed session (domain, url, start/end, duration, activeEngagement, timeOfDay, dayOfWeek, focusScore).
- **daily-summaries** — per-day totals, top domains, average focus, context switches.
- **blocked-attempts** — each interception (domain, timestamp, predicted focus at the time).
- **reports** — weekly report text, key insights, and the summary it was built from.

### The focus classifier

A from-scratch logistic-regression model. Features are the time-of-day bucket, day
type, normalized context-switch rate, capped session duration, active-engagement
ratio, and recent distracting-domain ratio. It ships with sensible priors (morning =
focused, more switching = less focused) and then updates its weights with one gradient
step per completed session, using a heuristic **auto-label** (long + engaged + low-switch
+ productive-domain ⇒ focused). Weights are visible and reset-able in the options page.

## Privacy

100% local. No analytics, no external requests except optional `localhost` Ollama.
Export everything as JSON or delete all data from the options page at any time.

## Develop

```sh
npm test          # run the pure-logic test suite (no browser needed)
```

Load-unpacked in Chrome for the full extension; reload from `chrome://extensions`
after edits to the service worker.

## License

MIT — see [LICENSE](LICENSE).
