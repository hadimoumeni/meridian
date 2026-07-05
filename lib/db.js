// IndexedDB data layer for Meridian. Everything stays on-device — no network,
// no sync. All extension contexts (service worker, popup, options) share the same
// origin and therefore the same database; content scripts do not, and reach data
// through the service worker instead.

import { DB_NAME, DB_VERSION } from './constants.js';

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;

      if (!db.objectStoreNames.contains('visits')) {
        const visits = db.createObjectStore('visits', { keyPath: 'id', autoIncrement: true });
        visits.createIndex('startTime', 'startTime');
        visits.createIndex('endTime', 'endTime');
        visits.createIndex('domain', 'domain');
      }
      if (!db.objectStoreNames.contains('daily-summaries')) {
        db.createObjectStore('daily-summaries', { keyPath: 'date' });
      }
      if (!db.objectStoreNames.contains('blocked-attempts')) {
        const blocked = db.createObjectStore('blocked-attempts', { keyPath: 'id', autoIncrement: true });
        blocked.createIndex('timestamp', 'timestamp');
        blocked.createIndex('domain', 'domain');
      }
      if (!db.objectStoreNames.contains('reports')) {
        db.createObjectStore('reports', { keyPath: 'weekStartDate' });
      }
      void event;
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(db, store, mode) {
  return db.transaction(store, mode).objectStore(store);
}

function reqToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Collect all records from an index cursor within an optional key range.
function cursorCollect(store, indexName, range, limit) {
  return new Promise((resolve, reject) => {
    const out = [];
    const source = indexName ? store.index(indexName) : store;
    const req = source.openCursor(range);
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor && (!limit || out.length < limit)) {
        out.push(cursor.value);
        cursor.continue();
      } else {
        resolve(out);
      }
    };
    req.onerror = () => reject(req.error);
  });
}

// ---- visits ----

export async function addVisit(visit) {
  const db = await openDB();
  return reqToPromise(tx(db, 'visits', 'readwrite').add(visit));
}

export async function getVisitsSince(ts) {
  const db = await openDB();
  return cursorCollect(tx(db, 'visits', 'readonly'), 'startTime', IDBKeyRange.lowerBound(ts));
}

export async function getVisitsBetween(startTs, endTs) {
  const db = await openDB();
  return cursorCollect(tx(db, 'visits', 'readonly'), 'startTime', IDBKeyRange.bound(startTs, endTs));
}

export async function getAllVisits() {
  const db = await openDB();
  return reqToPromise(tx(db, 'visits', 'readonly').getAll());
}

// ---- daily summaries ----

export async function putDailySummary(summary) {
  const db = await openDB();
  return reqToPromise(tx(db, 'daily-summaries', 'readwrite').put(summary));
}

export async function getDailySummary(date) {
  const db = await openDB();
  return reqToPromise(tx(db, 'daily-summaries', 'readonly').get(date));
}

export async function getAllDailySummaries() {
  const db = await openDB();
  return reqToPromise(tx(db, 'daily-summaries', 'readonly').getAll());
}

// ---- blocked attempts ----

export async function addBlockedAttempt(attempt) {
  const db = await openDB();
  return reqToPromise(tx(db, 'blocked-attempts', 'readwrite').add(attempt));
}

export async function getBlockedAttemptsSince(ts) {
  const db = await openDB();
  return cursorCollect(tx(db, 'blocked-attempts', 'readonly'), 'timestamp', IDBKeyRange.lowerBound(ts));
}

export async function getAllBlockedAttempts() {
  const db = await openDB();
  return reqToPromise(tx(db, 'blocked-attempts', 'readonly').getAll());
}

// ---- reports ----

export async function putReport(report) {
  const db = await openDB();
  return reqToPromise(tx(db, 'reports', 'readwrite').put(report));
}

export async function getReport(weekStartDate) {
  const db = await openDB();
  return reqToPromise(tx(db, 'reports', 'readonly').get(weekStartDate));
}

export async function getAllReports() {
  const db = await openDB();
  return reqToPromise(tx(db, 'reports', 'readonly').getAll());
}

export async function getLatestReport() {
  const reports = await getAllReports();
  if (!reports.length) return null;
  return reports.sort((a, b) => (b.generatedAt || 0) - (a.generatedAt || 0))[0];
}

// ---- maintenance ----

const ALL_STORES = ['visits', 'daily-summaries', 'blocked-attempts', 'reports'];

export async function exportAll() {
  const [visits, summaries, blocked, reports] = await Promise.all([
    getAllVisits(),
    getAllDailySummaries(),
    getAllBlockedAttempts(),
    getAllReports(),
  ]);
  return {
    exportedAt: Date.now(),
    version: DB_VERSION,
    visits,
    dailySummaries: summaries,
    blockedAttempts: blocked,
    reports,
  };
}

export async function clearAll() {
  const db = await openDB();
  await Promise.all(
    ALL_STORES.map(
      (name) =>
        new Promise((resolve, reject) => {
          const r = db.transaction(name, 'readwrite').objectStore(name).clear();
          r.onsuccess = () => resolve();
          r.onerror = () => reject(r.error);
        })
    )
  );
}
