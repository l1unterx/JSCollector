// Saving a captured body + discovering the lazy chunks it references.
// Used by the service worker (live capture) and the dashboard (fetching
// referenced/failed URLs on demand).

import * as db from './db.js';
import { extractJsUrls } from './extract.js';
import { byteLength, isHttpUrl, sha256Hex } from './util.js';

/**
 * rec: { site, url, pageUrl, kind, via, method, status, mime, body }
 * Returns { id, isNew, refs } where refs = number of newly discovered JS URLs.
 */
export async function storeBody(rec) {
  if (typeof rec.body !== 'string' || !rec.body.length) return { isNew: false, refs: 0 };
  rec.sha = await sha256Hex(rec.body);
  rec.size = byteLength(rec.body);
  const res = await db.putBody(rec);
  let refs = 0;
  if (res.isNew) refs = await scanRefs(rec).catch(() => 0);
  return { ...res, refs };
}

/** Find JS URLs mentioned inside a body (webpack/vite chunk paths, CDN URLs...). */
export async function scanRefs(rec) {
  const scriptUrl = isHttpUrl(rec.url) ? rec.url : '';
  const base = scriptUrl || rec.pageUrl;
  if (!isHttpUrl(base)) return 0;
  let altBase;
  try {
    altBase = new URL('/', rec.pageUrl || base).href;
  } catch {
    /* ignore */
  }
  const urls = extractJsUrls(rec.body, base, { altBase }).filter((u) => u !== rec.url);
  if (!urls.length) return 0;
  return db.addUrls(
    rec.site,
    urls.map((url) => ({ url, kind: 'referenced', via: 'scan', pageUrl: rec.pageUrl }))
  );
}

/**
 * GET a script with the browser's cookies (extension host permissions bypass CORS)
 * and store it. Used for passive capture and for fetching referenced lazy chunks.
 */
export async function fetchAndStore({ site, url, pageUrl, mime, kind = 'external', via = 'refetch' }) {
  try {
    const res = await fetch(url, { credentials: 'include', cache: 'no-cache', redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const type = res.headers.get('content-type') || mime || '';
    if (/text\/html/i.test(type)) throw new Error(`got HTML instead of JS (${type})`);
    const body = await res.text();
    const out = await storeBody({ site, url, pageUrl, kind, via, method: 'GET', status: res.status, mime: type, body });
    return { ok: true, ...out };
  } catch (e) {
    await db.markError(site, url, e.message || String(e), kind).catch(() => {});
    return { ok: false, error: e.message || String(e) };
  }
}
