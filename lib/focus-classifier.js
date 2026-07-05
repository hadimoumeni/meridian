// FocusClassifier — logistic regression, implemented from scratch, no ML libraries.
//
// Learns the user's personal attention patterns online: every completed browsing
// session is auto-labelled from heuristics, then used as one gradient step. The
// initial weights below are priors (morning = focused, more switching = less
// focused, etc.); they drift toward the individual as data accumulates.

import { DEFAULT_PRODUCTIVE_DOMAINS, domainMatches } from './constants.js';

export class FocusClassifier {
  constructor() {
    // Feature weights — priors that get updated from the user's own data.
    this.weights = {
      timeOfDay_morning: 0.3,
      timeOfDay_afternoon: 0.1,
      timeOfDay_evening: -0.1,
      timeOfDay_night: -0.3,
      contextSwitchRate: -0.5, // more switches -> less focused
      sessionDuration: 0.2, // longer sessions -> more focused
      activeEngagementRatio: 0.4, // active vs passive -> more focused
      dayOfWeek_weekday: 0.1,
      dayOfWeek_weekend: -0.1,
      recentDistractingDomains: -0.3,
    };
    this.bias = 0.0;
    this.learningRate = 0.01;
    this.trainedOnSamples = 0;
  }

  sigmoid(z) {
    // Numerically stable sigmoid.
    if (z >= 0) {
      return 1 / (1 + Math.exp(-z));
    }
    const e = Math.exp(z);
    return e / (1 + e);
  }

  // Build the feature vector for a completed visit given its recent context.
  extractFeatures(visitRecord, recentContext) {
    const dur = Math.max(visitRecord.duration || 0, 1);
    return {
      timeOfDay_morning: visitRecord.timeOfDay === 'morning' ? 1 : 0,
      timeOfDay_afternoon: visitRecord.timeOfDay === 'afternoon' ? 1 : 0,
      timeOfDay_evening: visitRecord.timeOfDay === 'evening' ? 1 : 0,
      timeOfDay_night: visitRecord.timeOfDay === 'night' ? 1 : 0,
      contextSwitchRate: (recentContext.switchesPerHour || 0) / 20, // normalise ~[0,1]
      sessionDuration: Math.min((visitRecord.duration || 0) / 3600, 1), // cap at 1 hour
      activeEngagementRatio: Math.min((visitRecord.activeEngagement || 0) / dur, 1),
      dayOfWeek_weekday: visitRecord.dayOfWeek >= 1 && visitRecord.dayOfWeek <= 5 ? 1 : 0,
      dayOfWeek_weekend: visitRecord.dayOfWeek === 0 || visitRecord.dayOfWeek === 6 ? 1 : 0,
      recentDistractingDomains: recentContext.distractingDomainRatio || 0,
    };
  }

  // Forward pass — probability the session is/was focused, in [0,1].
  predict(features) {
    let z = this.bias;
    for (const [key, value] of Object.entries(features)) {
      z += (this.weights[key] || 0) * value;
    }
    return this.sigmoid(z);
  }

  // Online gradient step. label: 1 = focused, 0 = fragmented.
  train(features, label) {
    const prediction = this.predict(features);
    const error = label - prediction;

    this.bias += this.learningRate * error;
    for (const [key, value] of Object.entries(features)) {
      if (this.weights[key] !== undefined) {
        this.weights[key] += this.learningRate * error * value;
      }
    }
    this.trainedOnSamples++;
    return { prediction, error };
  }

  // Derive a training label from heuristics so raw history becomes supervised data.
  autoLabel(visitRecord, recentContext, productiveDomains = DEFAULT_PRODUCTIVE_DOMAINS) {
    let focusScore = 0;

    // Long sessions tend to be focused.
    if (visitRecord.duration > 1800) focusScore += 2; // 30+ min
    else if (visitRecord.duration > 600) focusScore += 1; // 10+ min

    // High active-engagement ratio.
    const engagementRatio = (visitRecord.activeEngagement || 0) / Math.max(visitRecord.duration, 1);
    if (engagementRatio > 0.7) focusScore += 2;
    else if (engagementRatio > 0.4) focusScore += 1;

    // Low context-switch rate.
    if (recentContext.switchesPerHour < 5) focusScore += 2;
    else if (recentContext.switchesPerHour < 10) focusScore += 1;
    else focusScore -= 1;

    // Known-productive domain nudges positive.
    if (domainMatches(visitRecord.domain, productiveDomains)) focusScore += 1;

    return focusScore >= 3 ? 1 : 0;
  }

  serialize() {
    return JSON.stringify({
      weights: this.weights,
      bias: this.bias,
      learningRate: this.learningRate,
      trainedOnSamples: this.trainedOnSamples,
    });
  }

  static deserialize(json) {
    const classifier = new FocusClassifier();
    if (!json) return classifier;
    try {
      const data = typeof json === 'string' ? JSON.parse(json) : json;
      if (data.weights) classifier.weights = { ...classifier.weights, ...data.weights };
      if (typeof data.bias === 'number') classifier.bias = data.bias;
      if (typeof data.learningRate === 'number') classifier.learningRate = data.learningRate;
      if (typeof data.trainedOnSamples === 'number') classifier.trainedOnSamples = data.trainedOnSamples;
    } catch {
      // Corrupt state -> fall back to priors.
    }
    return classifier;
  }
}
