import * as db from './lib/db.js';
import { confirmDialog } from './lib/dialog.js';
import { scriptPath } from './lib/paths.js';
import { fetchAndStore } from './lib/store.js';
import { formatBytes, isHttpUrl, limiter } from './lib/util.js';

const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage({ target: 'bg', ...msg });
const MAX_ROWS = 3000;
const PREVIEW_LIMIT = 400 * 1024;
const MIN_QUERY = 2;
const MAX_MARKS = 5000; // highlighted matches in the preview

let sites = [];
let current = null; // selected site
let rows = [];
let busy = false;
let lastTotal = -1;
let previewRec = null; // row shown in the preview pane
let previewQuery = null; // query the preview was last highlighted with

// Content search: bodies of the current site, loaded once and kept in memory.
const bodyCache = new Map(); // id -> body
let cacheSite = null;
let searchSeq = 0;
let hits = new Map(); // id -> number of matches for the current query

/** Icon buttons keep their label in a tooltip (data-tip) and in aria-label. */
function setTip(el, text) {
  el.dataset.tip = text;
  el.setAttribute('aria-label', text);
}

function status(text, cls = '') {
  $('status').textContent = text;
  $('status').className = cls;
}

function kindOf(r) {
  if (!r.hasBody) return r.error ? 'failed' : r.kind === 'external' ? 'external' : 'referenced';
  return r.kind;
}

function ago(t) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(t).toLocaleDateString();
}

/* ---------------------------------------------------------------- sidebar */

async function loadSites() {
  sites = await db.siteStats();
  $('all-zip').disabled = $('clear-all').disabled = !sites.length;
  const aside = $('sites');
  aside.textContent = '';
  if (!sites.length) {
    aside.innerHTML = '<div class="empty">Nothing captured yet.</div>';
    return;
  }
  for (const s of sites) {
    const el = document.createElement('div');
    el.className = 'site' + (s.site === current ? ' sel' : '');
    el.innerHTML = `<div class="name"></div><div class="sub"></div>`;
    el.querySelector('.name').textContent = s.site;
    el.querySelector('.sub').textContent =
      `${s.bodies} scripts · ${formatBytes(s.bytes)}` + (s.referenced ? ` · ${s.referenced} lazy` : '') + (s.failed ? ` · ${s.failed} failed` : '');
    el.onclick = () => selectSite(s.site);
    const tw = document.createElement('span');
    tw.className = 'tw';
    tw.innerHTML = '<button class="icon del"><svg class="ico"><use href="#i-x"/></svg></button>';
    const del = tw.firstChild;
    setTip(del, `Delete ${s.site}`);
    del.onclick = (e) => {
      e.stopPropagation(); // don't also select the site
      deleteSite(s.site);
    };
    el.appendChild(tw);
    aside.appendChild(el);
  }
}

async function deleteSite(site) {
  await db.deleteSite(site);
  if (site === current) {
    current = null;
    history.replaceState(null, '', location.pathname);
    $('detail').innerHTML = '<div class="placeholder">Deleted.</div>';
  }
  status(`Deleted ${site}`, 'ok');
  send({ type: 'refresh-badges' });
  loadSites();
}

/* ----------------------------------------------------------------- detail */

function mountDetail() {
  const sec = $('detail');
  if ($('rows')) return;
  sec.textContent = '';
  sec.appendChild($('detail-tpl').content.cloneNode(true));
  let t;
  $('f-text').oninput = () => {
    clearTimeout(t);
    t = setTimeout(renderRows, 200);
  };
  $('d-zip').onclick = () => zip(current);
  $('d-fetch').onclick = () => fetchMissing(current, false);
  $('d-retry').onclick = () => fetchMissing(current, true);
  $('p-close').onclick = () => $('preview').classList.remove('open');
  $('p-copy').onclick = () => navigator.clipboard.writeText($('p-code').dataset.full || $('p-code').textContent);
}

async function selectSite(site) {
  current = site;
  history.replaceState(null, '', `#site=${encodeURIComponent(site)}`);
  mountDetail();
  $('d-site').textContent = site;
  $('preview').classList.remove('open');
  await loadRows();
  document.querySelectorAll('aside .site').forEach((el) => el.classList.toggle('sel', el.querySelector('.name').textContent === site));
}

async function loadRows() {
  rows = (await db.siteMeta(current)).sort((a, b) => b.lastSeen - a.lastSeen);
  lastTotal = rows.length;
  const body = rows.filter((r) => r.hasBody);
  const lazy = rows.filter((r) => !r.hasBody && !r.error).length;
  const failed = rows.filter((r) => !r.hasBody && r.error).length;
  $('d-stats').textContent = `${body.length} scripts · ${formatBytes(body.reduce((n, r) => n + (r.size || 0), 0))} · ${lazy} lazy refs · ${failed} failed`;
  $('d-zip').disabled = !body.length;
  $('d-fetch').disabled = !lazy || busy;
  $('d-fetch-n').textContent = lazy || '';
  setTip($('d-fetch'), lazy ? `Fetch ${lazy} lazy refs (JS URLs found in HTML or bundles but never loaded)` : 'Fetch lazy refs (none found yet)');
  $('d-retry').disabled = !failed || busy;
  $('d-retry-n').textContent = failed || '';
  setTip($('d-retry'), failed ? `Retry ${failed} failed` : 'Retry failed (none)');
  renderRows();
}

/** The URL a row shows: the script URL, or for inline / eval code the page it ran on. */
function rowUrl(r) {
  if (r.url && isHttpUrl(r.url)) return { url: r.url, link: true };
  if (r.pageUrl && isHttpUrl(r.pageUrl)) return { url: r.pageUrl, link: true };
  return { url: r.url || scriptPath(r), link: false }; // blob:, data:, or no URL at all
}

/** [head (origin + folders), file name, query/hash], so CSS can shorten each part separately. */
function splitUrl(url) {
  const q = url.search(/[?#]/);
  const base = q < 0 ? url : url.slice(0, q);
  const query = q < 0 ? '' : url.slice(q);
  const i = base.replace(/\/+$/, '').lastIndexOf('/');
  if (i < url.indexOf('//') + 2) return [base, '', query];
  return [base.slice(0, i + 1), base.slice(i + 1), query];
}

function urlCell({ url, link }) {
  const el = document.createElement(link ? 'a' : 'span');
  el.className = link ? 'u' : 'u plain';
  if (link) {
    el.href = url; // only http(s) URLs become links
    el.target = '_blank';
    el.rel = 'noopener noreferrer';
    el.onclick = (e) => e.stopPropagation(); // open the URL, don't also open the preview
  }
  const span = (cls, text) => {
    const s = document.createElement('span');
    s.className = cls;
    s.textContent = text;
    return s;
  };
  const [head, name, query] = splitUrl(url);
  const hn = span('hn', '');
  hn.append(span('h', head), span('n', name));
  el.appendChild(hn);
  if (query) {
    el.classList.add('has-q');
    el.appendChild(span('q', query));
  }
  return el;
}

const escapeRe = (q) => q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const queryRe = (q) => new RegExp(escapeRe(q), 'gi');

/** Count case-insensitive matches of re in text, up to cap. */
function countMatches(re, text, cap = 100000) {
  re.lastIndex = 0;
  let n = 0;
  while (n < cap && re.exec(text)) n++;
  return n;
}

function resetCacheIfSiteChanged() {
  if (cacheSite !== current) {
    bodyCache.clear();
    cacheSite = current;
  }
}

async function ensureBodies() {
  resetCacheIfSiteChanged();
  const missing = rows.filter((r) => r.hasBody && !bodyCache.has(r.id)).map((r) => r.id);
  for (let i = 0; i < missing.length; i += 200) {
    for (const [id, body] of await db.getBodies(missing.slice(i, i + 200))) bodyCache.set(id, body || '');
  }
}

/** Rows to show: everything, or (while searching) only scripts whose content contains the query. */
async function renderRows() {
  const q = $('f-text').value.trim();
  const seq = ++searchSeq;
  const searching = q.length >= MIN_QUERY;
  hits = new Map();
  let list = rows;
  if (searching) {
    $('f-count').textContent = 'Searching…';
    await ensureBodies();
    if (seq !== searchSeq) return; // a newer search started
    const re = queryRe(q);
    let scanned = 0;
    for (const r of rows) {
      if (!r.hasBody) continue;
      const body = bodyCache.get(r.id) || '';
      const n = countMatches(re, body);
      if (n) hits.set(r.id, n);
      scanned += body.length;
      if (scanned > 8e6) {
        scanned = 0;
        await new Promise((res) => setTimeout(res)); // keep the page responsive on big sites
        if (seq !== searchSeq) return;
      }
    }
    list = rows.filter((r) => hits.has(r.id)).sort((a, b) => hits.get(b.id) - hits.get(a.id));
    const total = [...hits.values()].reduce((a, b) => a + b, 0);
    const scripts = rows.filter((r) => r.hasBody).length;
    $('f-count').textContent = list.length
      ? `${total.toLocaleString()} matches in ${list.length} of ${scripts} scripts` + (list.length > MAX_ROWS ? ` (showing ${MAX_ROWS})` : '')
      : `No matches in ${scripts} scripts`;
  } else {
    $('f-count').textContent = q ? `Type at least ${MIN_QUERY} characters` : list.length > MAX_ROWS ? `showing ${MAX_ROWS} of ${list.length}` : `${list.length} rows`;
  }
  $('rows').closest('table').classList.toggle('searching', searching);

  const frag = document.createDocumentFragment();
  for (const r of list.slice(0, MAX_ROWS)) {
    const tr = document.createElement('tr');
    tr.className = 'row' + (previewRec && r.id === previewRec.id ? ' sel' : '');
    const k = kindOf(r);
    tr.innerHTML = `<td><span class="pill ${k}">${k}</span></td><td class="path"></td><td class="num hits"></td><td class="muted"></td><td class="num"></td><td class="muted"></td>`;
    const u = rowUrl(r);
    const cell = tr.children[1];
    cell.appendChild(urlCell(u));
    cell.title = (k === 'inline' ? 'Inline <script> on ' : k === 'dynamic' && u.url === r.pageUrl ? 'eval / dynamic code on ' : '') + u.url + (r.error ? `\n${r.error}` : '');
    tr.children[2].textContent = hits.has(r.id) ? hits.get(r.id).toLocaleString() : '';
    tr.children[3].textContent = [r.via, r.method && r.method !== 'GET' ? r.method : ''].filter(Boolean).join(' · ');
    tr.children[4].textContent = r.hasBody ? formatBytes(r.size) : '—';
    tr.children[5].textContent = ago(r.lastSeen);
    tr.onclick = () => preview(r, tr);
    frag.appendChild(tr);
  }
  $('rows').textContent = '';
  $('rows').appendChild(frag);
  // re-highlight the open preview when the query changed (not on every background refresh)
  if (previewRec?.hasBody && $('preview').classList.contains('open') && previewQuery !== (searching ? q : '')) showCode(previewRec);
}

async function preview(r, tr) {
  document.querySelectorAll('tr.row.sel').forEach((el) => el.classList.remove('sel'));
  tr.classList.add('sel');
  previewRec = r;
  $('preview').classList.add('open');
  $('p-title').textContent = r.url || scriptPath(r);
  const code = $('p-code');
  if (!r.hasBody) {
    code.textContent = r.error ? `No body: ${r.error}` : 'Referenced in HTML or JS but never loaded. Use "Fetch lazy refs" to download it.';
    delete code.dataset.full;
    return;
  }
  resetCacheIfSiteChanged();
  if (!bodyCache.has(r.id)) bodyCache.set(r.id, (await db.getBody(r.id)) || '');
  if (previewRec !== r) return; // another row was clicked meanwhile
  showCode(r);
}

/** Render a script in the preview, highlighting the search query and scrolling to the first match. */
function showCode(r) {
  const code = $('p-code');
  const body = bodyCache.get(r.id) || '';
  code.dataset.full = body;
  const q = $('f-text').value.trim();
  const re = q.length >= MIN_QUERY ? queryRe(q) : null;
  previewQuery = re ? q : '';
  // Long file: if the first match is past the preview window, start the window just before it.
  let start = 0;
  if (re && body.length > PREVIEW_LIMIT) {
    const m = re.exec(body);
    if (m && m.index > PREVIEW_LIMIT - 2000) start = Math.max(0, m.index - 2000);
  }
  const view = body.slice(start, start + PREVIEW_LIMIT);
  const frag = document.createDocumentFragment();
  if (start) frag.append(`… ${start.toLocaleString()} characters skipped to the first match\n\n`);
  let n = 0;
  if (re) {
    re.lastIndex = 0;
    let last = 0;
    let m;
    while (n < MAX_MARKS && (m = re.exec(view))) {
      frag.append(view.slice(last, m.index));
      const mark = document.createElement('mark');
      if (!n) mark.className = 'first';
      mark.textContent = m[0];
      frag.append(mark);
      last = m.index + m[0].length;
      n++;
    }
    frag.append(view.slice(last));
  } else frag.append(view);
  if (start + PREVIEW_LIMIT < body.length) frag.append(`\n\n… (${formatBytes(r.size)} total, truncated in preview)`);
  code.textContent = '';
  code.appendChild(frag);
  const total = re ? hits.get(r.id) || 0 : 0;
  $('p-title').textContent = (r.url || scriptPath(r)) + (total ? `  ·  ${total.toLocaleString()} match${total === 1 ? '' : 'es'}` : '');
  code.scrollTop = 0;
  const first = code.querySelector('mark');
  if (first) code.scrollTop = Math.max(0, first.getBoundingClientRect().top - code.getBoundingClientRect().top - code.clientHeight / 2);
}

/* ---------------------------------------------------------------- actions */

async function zip(site) {
  status('Building ZIP…');
  const r = await send({ type: 'export-zip', site });
  if (!r || !r.ok) return status(r?.error || 'Export failed', 'err');
  status(`Saved ${r.scripts} scripts (${formatBytes(r.bytes)}) to Downloads/${r.filename}`, 'ok');
}

/** Download referenced-but-not-loaded URLs (lazy chunks), following new refs a few rounds deep. */
async function fetchMissing(site, retryFailed) {
  if (busy) return;
  busy = true;
  $('d-fetch').disabled = $('d-retry').disabled = true;
  let ok = 0;
  let bad = 0;
  try {
    for (let round = 1; round <= (retryFailed ? 1 : 3); round++) {
      const todo = (await db.siteMeta(site)).filter((r) => !r.hasBody && (retryFailed ? !!r.error : !r.error));
      if (!todo.length) break;
      const slot = limiter(6);
      let found = 0;
      let n = 0;
      await Promise.all(
        todo.map((r) =>
          slot(async () => {
            const res = await fetchAndStore({ site, url: r.url, pageUrl: r.pageUrl, kind: 'external', via: r.kind === 'referenced' ? 'lazy-fetch' : 'refetch' });
            if (res.ok) {
              ok++;
              found += res.refs || 0;
            } else bad++;
            status(`Round ${round}: ${++n}/${todo.length} · ${ok} saved · ${bad} failed`);
          })
        )
      );
      if (!found) break; // nothing new discovered inside the fetched chunks
    }
    status(`Done: ${ok} saved, ${bad} failed (404s are normal for guessed chunk paths)`, 'ok');
  } catch (e) {
    status(e.message, 'err');
  } finally {
    busy = false;
    send({ type: 'refresh-badges' });
    await loadSites();
    if (current === site) await loadRows();
  }
}

$('all-zip').onclick = () => zip('*');
$('clear-all').onclick = async () => {
  const scripts = sites.reduce((n, s) => n + s.bodies, 0);
  const bytes = sites.reduce((n, s) => n + s.bytes, 0);
  const ok = await confirmDialog({
    title: 'Clear everything?',
    subject: `${sites.length} site${sites.length === 1 ? '' : 's'} · ${scripts} scripts · ${formatBytes(bytes)}`,
    message: "All captured JavaScript for every site will be removed from the extension. ZIPs you already downloaded are kept. This can't be undone.",
    confirmText: 'Clear everything',
    danger: true,
  });
  if (!ok) return;
  await db.clearAll();
  current = null;
  $('detail').innerHTML = '<div class="placeholder">Cleared.</div>';
  send({ type: 'refresh-badges' });
  loadSites();
};

/* ------------------------------------------------------------------- boot */

async function tick() {
  if (busy || document.hidden) return;
  await loadSites();
  if (current) {
    const s = sites.find((x) => x.site === current);
    if (s && s.total !== lastTotal) await loadRows();
  }
}

(async () => {
  await loadSites();
  const params = new URLSearchParams(location.hash.slice(1));
  const site = params.get('site');
  if (site && sites.some((s) => s.site === site)) {
    await selectSite(site);
    if (params.get('action') === 'fetch') fetchMissing(site, false);
  } else if (sites.length) {
    await selectSite(sites[0].site);
  }
  setInterval(tick, 3000);
})();
