// PredictiveBlocker — turns the classifier into a live decision, implemented from
// scratch. It summarises the last 30 minutes of browsing into a feature vector,
// asks the classifier for a focus probability, and (when blocking is on) installs
// declarativeNetRequest redirect rules for distracting domains whenever the
// predicted focus falls below the threshold.

import {
  DEFAULT_BLOCK_THRESHOLD,
  DEFAULT_DISTRACTING_DOMAINS,
  timeOfDayFor,
  domainMatches,
} from './constants.js';

export class PredictiveBlocker {
  constructor(classifier, options = {}) {
    this.classifier = classifier;
    this.threshold = options.threshold ?? DEFAULT_BLOCK_THRESHOLD;
    this.distractingDomains = options.distractingDomains ?? [...DEFAULT_DISTRACTING_DOMAINS];
  }

  // Predicted focus probability [0,1] for "right now", from recent visits.
  getCurrentFocusScore(recentVisits, now = Date.now()) {
    const ctx = this.computeRecentContext(recentVisits, now);
    const day = new Date(now).getDay();
    const tod = timeOfDayFor(new Date(now).getHours());
    const features = {
      timeOfDay_morning: tod === 'morning' ? 1 : 0,
      timeOfDay_afternoon: tod === 'afternoon' ? 1 : 0,
      timeOfDay_evening: tod === 'evening' ? 1 : 0,
      timeOfDay_night: tod === 'night' ? 1 : 0,
      contextSwitchRate: ctx.switchesPerHour / 20,
      sessionDuration: Math.min(ctx.averageSessionDuration / 3600, 1),
      activeEngagementRatio: ctx.averageEngagementRatio,
      dayOfWeek_weekday: day >= 1 && day <= 5 ? 1 : 0,
      dayOfWeek_weekend: day === 0 || day === 6 ? 1 : 0,
      recentDistractingDomains: ctx.distractingDomainRatio,
    };
    return { score: this.classifier.predict(features), context: ctx, features };
  }

  // Summarise the trailing 30-minute window.
  computeRecentContext(recentVisits, now = Date.now()) {
    const thirtyMinAgo = now - 30 * 60 * 1000;
    const recent = (recentVisits || []).filter((v) => v.startTime > thirtyMinAgo);

    const uniqueDomains = new Set(recent.map((v) => v.domain).filter(Boolean));
    const switchesPerHour = uniqueDomains.size / 0.5; // unique domains per 30 min -> per hour

    const totalDuration = recent.reduce((s, v) => s + (v.duration || 0), 0);
    const averageSessionDuration = totalDuration / Math.max(recent.length, 1);

    const totalActive = recent.reduce((s, v) => s + (v.activeEngagement || 0), 0);
    const averageEngagementRatio = totalActive / Math.max(totalDuration, 1);

    const distractingVisits = recent.filter((v) => domainMatches(v.domain, this.distractingDomains));
    const distractingDomainRatio = distractingVisits.length / Math.max(recent.length, 1);

    return {
      switchesPerHour,
      averageSessionDuration,
      averageEngagementRatio,
      distractingDomainRatio,
      sampleSize: recent.length,
    };
  }

  getTimeOfDay(now = Date.now()) {
    return timeOfDayFor(new Date(now).getHours());
  }

  // Build the DNR rule set that redirects distracting domains to blocked.html.
  buildRules() {
    return this.distractingDomains.map((domain, index) => ({
      id: index + 1,
      priority: 1,
      action: {
        type: 'redirect',
        redirect: {
          url: chrome.runtime.getURL('blocked.html') + '?domain=' + encodeURIComponent(domain),
        },
      },
      condition: {
        urlFilter: `||${domain}/`,
        resourceTypes: ['main_frame'],
      },
    }));
  }

  // Reconcile the live dynamic rules with the desired blocking state.
  async updateBlockingRules(shouldBlock) {
    const existing = await chrome.declarativeNetRequest.getDynamicRules();
    const removeRuleIds = existing.map((r) => r.id);
    const addRules = shouldBlock ? this.buildRules() : [];
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules });
    return { removed: removeRuleIds.length, added: addRules.length };
  }
}
