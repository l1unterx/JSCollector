// IndexedDB storage shared by the service worker, the dashboard and the
// offscreen document (same extension origin -> same database).
//
//   meta   { id, site, siteUrl, url, pageUrl, kind, via, method, status, mime,
//            size, sha, hasBody, error, firstSeen, lastSeen, hits }
//   bodies { id, body }
//   endpoints { id, site, method, origin, path, via[], hits, status, statuses[],
//               params { "<in>:<name>": { in, name, ex[] } }, bodyTypes[], sample,
//               pageUrl, firstSeen, lastSeen }      (API calls seen in live traffic)
//
// id = `${site}|${url}|${sha}`  (sha is '' for URL-only records)
// kind: external (loaded from a URL) | inline (<script> block) |
//       dynamic (eval/new Function/blob/sourceURL) | referenced (seen in HTML/JS, not loaded yet)

import { mergeEndpoint } from './endpoints.js';

const DB_NAME = 'jscollector';
const DB_VERSION = 2;
export const MAX_VERSIONS = 5; // distinct bodies kept per URL (e.g. pre-login vs post-login)

let dbPromise = null;

export function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = req.result;
        if (e.oldVersion < 1) {
          const meta = db.createObjectStore('meta', { keyPath: 'id' });
          meta.createIndex('site', 'site');
          meta.createIndex('siteUrl', 'siteUrl');
          db.createObjectStore('bodies', { keyPath: 'id' });
        }
        if (e.oldVersion < 2) {
          db.createObjectStore('endpoints', { keyPath: 'id' }).createIndex('site', 'site');
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = null;
        reject(req.error);
      };
    });
  }
  return dbPromise;
}

const req2p = (req) =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

const txDone = (tx) =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
  });

const idOf = (site, url, sha) => `${site}|${url || ''}|${sha || ''}`;
const siteUrlOf = (site, url, sha) => (url ? `${site}|${url}` : `${site}|#${sha}`);

/** Captures that are the exact bytes the page got: Chrome's debugger, Firefox's stream filter. */
const EXACT = new Set(['debugger', 'stream']);

/**
 * Store a script body. Identical content is de-duplicated; a changed body for
 * the same URL is kept as a new version (up to MAX_VERSIONS).
 * rec: { site, url, pageUrl, kind, via, method, status, mime, body, sha, size }
 */
export async function putBody(rec) {
  const db = await openDB();
  const tx = db.transaction(['meta', 'bodies'], 'readwrite');
  const meta = tx.objectStore('meta');
  const bodies = tx.objectStore('bodies');
  const id = idOf(rec.site, rec.url, rec.sha);
  const now = Date.now();
  let isNew = false;

  const existing = await req2p(meta.get(id));
  if (existing) {
    existing.lastSeen = now;
    existing.hits = (existing.hits || 1) + 1;
    if (EXACT.has(rec.via) && !EXACT.has(existing.via)) existing.via = rec.via; // the recorder's bytes beat a re-fetch
    meta.put(existing);
  } else {
    isNew = true;
    if (rec.url) {
      const siblings = await req2p(meta.index('siteUrl').getAll(siteUrlOf(rec.site, rec.url)));
      const versions = [];
      for (const s of siblings) {
        if (!s.hasBody) meta.delete(s.id);
        else versions.push(s);
      }
      versions.sort((a, b) => a.lastSeen - b.lastSeen);
      while (versions.length >= MAX_VERSIONS) {
        const old = versions.shift();
        meta.delete(old.id);
        bodies.delete(old.id);
      }
    }
    meta.put({
      id,
      site: rec.site,
      siteUrl: siteUrlOf(rec.site, rec.url, rec.sha),
      url: rec.url || '',
      pageUrl: rec.pageUrl || '',
      kind: rec.kind || 'external',
      via: rec.via || '',
      method: rec.method || '',
      status: rec.status || 0,
      mime: rec.mime || '',
      size: rec.size || 0,
      sha: rec.sha,
      hasBody: true,
      error: '',
      firstSeen: now,
      lastSeen: now,
      hits: 1,
    });
    bodies.put({ id, body: rec.body });
  }
  await txDone(tx);
  return { id, isNew };
}

/**
 * Record URLs we know about but have no body for (yet).
 * items: [{ url, kind: 'external'|'referenced', via, pageUrl, method, status, mime }]
 * Returns the number of new records.
 */
export async function addUrls(site, items) {
  if (!items.length) return 0;
  const db = await openDB();
  const tx = db.transaction('meta', 'readwrite');
  const meta = tx.objectStore('meta');
  const idx = meta.index('siteUrl');
  const now = Date.now();
  let added = 0;
  for (const it of items) {
    const known = await req2p(idx.getAll(siteUrlOf(site, it.url)));
    if (known.length) {
      // A URL first seen as "referenced" that has now actually loaded.
      const bare = known.find((k) => !k.hasBody);
      if (bare && it.kind === 'external' && bare.kind === 'referenced') {
        Object.assign(bare, { kind: 'external', via: it.via || bare.via, method: it.method || '', status: it.status || 0, mime: it.mime || '', lastSeen: now });
        meta.put(bare);
      }
      continue;
    }
    meta.put({
      id: idOf(site, it.url, ''),
      site,
      siteUrl: siteUrlOf(site, it.url),
      url: it.url,
      pageUrl: it.pageUrl || '',
      kind: it.kind || 'referenced',
      via: it.via || '',
      method: it.method || '',
      status: it.status || 0,
      mime: it.mime || '',
      size: 0,
      sha: '',
      hasBody: false,
      error: '',
      firstSeen: now,
      lastSeen: now,
      hits: 1,
    });
    added++;
  }
  await txDone(tx);
  return added;
}

/** Remember why a URL has no body (fetch failed, POST response, ...). */
export async function markError(site, url, error, kind = 'external') {
  const db = await openDB();
  const tx = db.transaction('meta', 'readwrite');
  const meta = tx.objectStore('meta');
  const id = idOf(site, url, '');
  const rec = await req2p(meta.get(id));
  if (rec) {
    rec.error = String(error).slice(0, 300);
    rec.lastSeen = Date.now();
    meta.put(rec);
  } else {
    const hasVersion = await req2p(meta.index('siteUrl').count(siteUrlOf(site, url)));
    if (!hasVersion) {
      const now = Date.now();
      meta.put({ id, site, siteUrl: siteUrlOf(site, url), url, pageUrl: '', kind, via: '', method: '', status: 0, mime: '', size: 0, sha: '', hasBody: false, error: String(error).slice(0, 300), firstSeen: now, lastSeen: now, hits: 1 });
    }
  }
  await txDone(tx);
}

export async function hasBodyFor(site, url) {
  const db = await openDB();
  const all = await req2p(db.transaction('meta').objectStore('meta').index('siteUrl').getAll(siteUrlOf(site, url)));
  return all.some((r) => r.hasBody);
}

export async function siteMeta(site) {
  const db = await openDB();
  return req2p(db.transaction('meta').objectStore('meta').index('site').getAll(site));
}

export async function allMeta() {
  const db = await openDB();
  return req2p(db.transaction('meta').objectStore('meta').getAll());
}

export async function countBodies(site) {
  return (await siteMeta(site)).filter((r) => r.hasBody).length;
}

export async function getBody(id) {
  const db = await openDB();
  const rec = await req2p(db.transaction('bodies').objectStore('bodies').get(id));
  return rec ? rec.body : null;
}

export async function getBodies(ids) {
  const db = await openDB();
  const store = db.transaction('bodies').objectStore('bodies');
  const rows = await Promise.all(ids.map((id) => req2p(store.get(id))));
  const map = new Map();
  rows.forEach((r) => r && map.set(r.id, r.body));
  return map;
}

/** [{ site, total, bodies, inline, dynamic, referenced, failed, bytes, lastSeen }] newest first */
export async function siteStats() {
  const stats = new Map();
  for (const r of await allMeta()) {
    let s = stats.get(r.site);
    if (!s) stats.set(r.site, (s = { site: r.site, total: 0, bodies: 0, inline: 0, dynamic: 0, referenced: 0, failed: 0, bytes: 0, lastSeen: 0 }));
    s.total++;
    if (r.hasBody) {
      s.bodies++;
      s.bytes += r.size || 0;
      if (r.kind === 'inline') s.inline++;
      if (r.kind === 'dynamic') s.dynamic++;
    } else if (r.error) s.failed++;
    else s.referenced++;
    s.lastSeen = Math.max(s.lastSeen, r.lastSeen || 0);
  }
  return [...stats.values()].sort((a, b) => b.lastSeen - a.lastSeen);
}

export async function deleteSite(site) {
  const db = await openDB();
  const ids = await req2p(db.transaction('meta').objectStore('meta').index('site').getAllKeys(site));
  const epIds = await req2p(db.transaction('endpoints').objectStore('endpoints').index('site').getAllKeys(site));
  const tx = db.transaction(['meta', 'bodies', 'endpoints'], 'readwrite');
  for (const id of ids) {
    tx.objectStore('meta').delete(id);
    tx.objectStore('bodies').delete(id);
  }
  for (const id of epIds) tx.objectStore('endpoints').delete(id);
  await txDone(tx);
  return ids.length;
}

export async function clearAll() {
  const db = await openDB();
  const tx = db.transaction(['meta', 'bodies', 'endpoints'], 'readwrite');
  tx.objectStore('meta').clear();
  tx.objectStore('bodies').clear();
  tx.objectStore('endpoints').clear();
  await txDone(tx);
}

/* -------------------------------------------------------------- endpoints */

/**
 * Merge API calls seen in traffic into their stored endpoint records, in one transaction.
 * batch: Map(id -> [{ site, ep, status, pageUrl, now }])  (ep from requestToEndpoint)
 */
export async function putEndpoints(batch) {
  if (!batch.size) return;
  const db = await openDB();
  const tx = db.transaction('endpoints', 'readwrite');
  const store = tx.objectStore('endpoints');
  for (const [id, list] of batch) {
    let rec = await req2p(store.get(id));
    for (const o of list) rec = mergeEndpoint(rec, o.ep, o);
    store.put(rec);
  }
  await txDone(tx);
}

export async function siteEndpoints(site) {
  const db = await openDB();
  return req2p(db.transaction('endpoints').objectStore('endpoints').index('site').getAll(site));
}
