// Build the list of files to write for one site (or all sites):
//
//   <site>/<script-host>/<path>.js   scripts loaded from URLs
//   <site>/_inline/...               inline <script> blocks
//   <site>/_dynamic/...              eval / new Function / blob: / sourceURL code
//   <site>/_urls.txt                 every loaded JS URL (same as js.py output)
//   <site>/_urls_referenced.txt      JS URLs referenced but never loaded (lazy chunks)
//   <site>/_urls_failed.txt          URLs whose body could not be captured, with reason
//   <site>/_manifest.json            path -> url, kind, method, status, sha256, ...

import * as db from './db.js';
import { scriptPath, siteFolder, withSuffix } from './paths.js';

export async function buildEntries(site) {
  const metas = site === '*' ? await db.allMeta() : await db.siteMeta(site);
  const bySite = new Map();
  for (const m of metas) {
    if (!bySite.has(m.site)) bySite.set(m.site, []);
    bySite.get(m.site).push(m);
  }

  const entries = [];
  let scripts = 0;
  let bytes = 0;
  for (const [s, list] of bySite) {
    const folder = siteFolder(s);
    const withBody = list.filter((m) => m.hasBody).sort((a, b) => b.lastSeen - a.lastSeen);
    const bodies = await db.getBodies(withBody.map((m) => m.id));
    const used = new Map(); // path -> sha
    const manifest = [];

    for (const m of withBody) {
      const body = bodies.get(m.id);
      if (body == null) continue;
      let path = scriptPath(m);
      if (used.has(path)) {
        if (used.get(path) === m.sha) continue; // same content, already written
        path = withSuffix(path, '~' + (m.sha || '').slice(0, 8)); // older version of the same URL
        for (let n = 2; used.has(path); n++) path = withSuffix(scriptPath(m), `~${(m.sha || '').slice(0, 8)}-${n}`);
      }
      used.set(path, m.sha);
      entries.push({ name: `${folder}/${path}`, data: body });
      scripts++;
      bytes += m.size || 0;
      manifest.push({
        path,
        url: m.url || null,
        pageUrl: m.pageUrl || null,
        kind: m.kind,
        via: m.via,
        method: m.method || null,
        status: m.status || null,
        mime: m.mime || null,
        size: m.size,
        sha256: m.sha,
        firstSeen: new Date(m.firstSeen).toISOString(),
        lastSeen: new Date(m.lastSeen).toISOString(),
      });
    }

    const loaded = [...new Set(withBody.filter((m) => /^https?:/i.test(m.url)).map((m) => m.url))].sort();
    const referenced = list.filter((m) => !m.hasBody && !m.error).map((m) => m.url).sort();
    const failed = list.filter((m) => !m.hasBody && m.error).map((m) => `${m.url}\t${m.error}`).sort();
    entries.push({ name: `${folder}/_urls.txt`, data: loaded.join('\n') + (loaded.length ? '\n' : '') });
    if (referenced.length) entries.push({ name: `${folder}/_urls_referenced.txt`, data: referenced.join('\n') + '\n' });
    if (failed.length) entries.push({ name: `${folder}/_urls_failed.txt`, data: failed.join('\n') + '\n' });
    entries.push({
      name: `${folder}/_manifest.json`,
      data: JSON.stringify({ site: s, exported: new Date().toISOString(), scripts: manifest }, null, 2),
    });
  }

  return { entries, scripts, bytes, folder: site === '*' ? 'all-sites' : siteFolder(site) };
}
