import * as db from './lib/db.js';
import { confirmDialog } from './lib/dialog.js';
import { combineEndpoints, extractEndpoints, isSameSite } from './lib/endpoints.js';
import { gather, reconReport, paramNames } from './lib/recon.js';
import { Lines, requestTokens } from './lib/hl.js';
import { buildRequest, originOf, parseRequest } from './lib/raw.js';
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

// Endpoints view: API calls seen in traffic (IndexedDB) + calls found in the site's scripts.
let view = 'scripts'; // 'scripts' | 'endpoints'
const queries = { scripts: '', endpoints: '' }; // each view keeps its own search text
let epRows = []; // combined rows, see combineEndpoints()
let epSel = null; // key of the endpoint shown in the preview
let epSig = ''; // what epRows was built from, to skip needless rebuilds
let epSeq = 0;
const epCache = new Map(); // script id -> endpoints found in it
let epCacheSite = null;

// Repeater: edit one endpoint's request and send it again. Drafts and
// responses stay in memory for as long as the page is open; nothing a repeat
// sends or receives is written to the database.
let repRow = null; // endpoint the repeater is editing
let sending = false;
const drafts = new Map(); // endpoint key -> edited request text
const results = new Map(); // endpoint key -> { result, sent }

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
  $('sites-n').textContent = sites.length || '';
  if (!sites.length) {
    aside.innerHTML = '<div class="empty">Nothing captured yet. Browse a site with Passive capture on, or press Record this tab in the popup.</div>';
    return;
  }
  for (const s of sites) {
    const el = document.createElement('div');
    el.className = 'site' + (s.site === current ? ' sel' : '');
    el.innerHTML = `<div class="name"></div><div class="sub"></div>`;
    el.querySelector('.name').textContent = s.site;
    const sub = el.querySelector('.sub');
    const stat = (text, cls = '') => {
      const b = document.createElement('span');
      if (cls) b.className = cls;
      b.textContent = text;
      sub.appendChild(b);
    };
    stat(`${s.bodies} ${s.bodies === 1 ? 'script' : 'scripts'}`);
    stat(formatBytes(s.bytes));
    if (s.referenced) stat(`${s.referenced} missing`, 'lazy'); // failures show on the site's Retry button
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
    $('detail').innerHTML = '<div class="placeholder"><strong>Site deleted</strong><span>Choose another site on the left.</span></div>';
  }
  status(`Deleted ${site}`, 'ok');
  send({ type: 'refresh-badges' });
  loadSites();
}

/* ----------------------------------------------------------------- detail */

function setHash() {
  history.replaceState(null, '', current ? `#site=${encodeURIComponent(current)}${view === 'endpoints' ? '&view=endpoints' : ''}` : location.pathname);
}

function mountDetail() {
  const sec = $('detail');
  if ($('rows')) return;
  sec.textContent = '';
  sec.appendChild($('detail-tpl').content.cloneNode(true));
  let t;
  $('f-text').oninput = () => {
    clearTimeout(t);
    t = setTimeout(view === 'endpoints' ? renderEndpoints : renderRows, view === 'endpoints' ? 120 : 200);
  };
  $('v-scripts').onclick = () => setView('scripts');
  $('v-endpoints').onclick = () => setView('endpoints');
  for (const el of document.querySelectorAll('input[name="f-src"]')) el.onchange = () => renderEndpoints();
  $('f-own').onchange = () => renderEndpoints();
  $('ep-copy').onclick = copyEndpoints;
  $('ep-info').onclick = infoGather;
  $('ep-params').onclick = grabParams;
  applyView();
  $('d-zip').onclick = () => zip(current);
  $('d-fetch').onclick = () => fetchMissing(current, false);
  $('d-retry').onclick = () => fetchMissing(current, true);
  $('p-close').onclick = () => {
    saveDraft();
    $('preview').classList.remove('open');
  };
  $('p-copy').onclick = () => {
    if (!$('recon').hidden && recon) return copyText(recon.text, 'Copied the full report');
    navigator.clipboard.writeText($('p-code').dataset.full || $('p-code').textContent);
  };
  $('rc-filter').oninput = renderReconList;
  $('rc-copy').onclick = () => {
    const shown = reconShown();
    copyText(shown.map((r) => r.val ?? r.value).join('\n') + '\n', `Copied ${shown.length} ${shown.length === 1 ? 'value' : 'values'}`);
  };
  $('rc-cats').onkeydown = (e) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    if (!step || !recon) return;
    e.preventDefault();
    const i = RECON_CATS.findIndex((c) => c.id === recon.cat);
    selectReconCat(RECON_CATS[(i + step + RECON_CATS.length) % RECON_CATS.length].id, true);
  };
  $('rp-send').onclick = sendRepeat;
  $('rp-reset').onclick = resetRequest;
  $('rp-copy').onclick = () => navigator.clipboard.writeText($('rp-res').dataset.full || $('rp-res').textContent);
  $('rp-req').oninput = () => {
    paintRequest();
    saveDraft();
    checkRequest();
  };
  $('rp-req').onscroll = syncRequestLayer;
  $('rp-req').onkeydown = (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      sendRepeat();
    }
  };
}

async function selectSite(site) {
  current = site;
  setHash();
  mountDetail();
  $('d-site').textContent = site;
  $('preview').classList.remove('open');
  repRow = null;
  drafts.clear();
  results.clear();
  previewRec = null;
  epSel = null;
  epRows = [];
  epSig = '';
  for (const id of ['v-endpoints-n', 'f-src-traffic', 'f-src-js']) $(id).textContent = '';
  await loadRows();
  document.querySelectorAll('aside .site').forEach((el) => el.classList.toggle('sel', el.querySelector('.name').textContent === site));
  if (view === 'endpoints') await loadEndpoints();
}

async function loadRows() {
  rows = (await db.siteMeta(current)).sort((a, b) => b.lastSeen - a.lastSeen);
  lastTotal = rows.length;
  const body = rows.filter((r) => r.hasBody);
  const lazy = rows.filter((r) => !r.hasBody && !r.error).length;
  const failed = rows.filter((r) => !r.hasBody && r.error).length;
  const bytes = body.reduce((n, r) => n + (r.size || 0), 0);
  $('v-scripts-n').textContent = rows.length || '';
  // Download ZIP says what it will save; the other two buttons show only when there is work for them.
  $('d-zip').disabled = !body.length;
  $('d-zip').dataset.tip = body.length ? `Save the ${body.length.toLocaleString()} downloaded ${body.length === 1 ? 'script' : 'scripts'} (${formatBytes(bytes)}) as a ZIP` : 'Nothing downloaded yet';
  siteButton('d-fetch', lazy, `Fetch ${lazy.toLocaleString()} missing`, `${lazy.toLocaleString()} ${lazy === 1 ? 'script is' : 'scripts are'} referenced in the HTML or JS but never loaded. Download ${lazy === 1 ? 'it' : 'them'} now.`);
  siteButton('d-retry', failed, `Retry ${failed.toLocaleString()} failed`, `Download the ${failed === 1 ? 'script' : `${failed.toLocaleString()} scripts`} that failed before again`);
  renderRows();
}

/** A site action that only appears while it has something to act on. */
function siteButton(id, n, label, tip) {
  const b = $(id);
  b.closest('.tw').hidden = !n;
  if (!n) return;
  $(`${id}-t`).textContent = label;
  b.dataset.tip = tip;
  b.disabled = busy;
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
  if (view !== 'scripts') return; // the search box and count belong to the endpoints view now; setView re-renders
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
    $('f-count').textContent = q ? `Type at least ${MIN_QUERY} characters` : list.length > MAX_ROWS ? `Showing the first ${MAX_ROWS.toLocaleString()} of ${list.length.toLocaleString()}` : '';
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
  if (view === 'scripts' && previewRec?.hasBody && $('preview').classList.contains('open') && previewQuery !== (searching ? q : '')) showCode(previewRec);
}

async function preview(r, tr) {
  document.querySelectorAll('tr.row.sel').forEach((el) => el.classList.remove('sel'));
  tr.classList.add('sel');
  previewRec = r;
  hideRepeater();
  $('preview').classList.add('open');
  $('p-title').textContent = r.url || scriptPath(r);
  const code = $('p-code');
  if (!r.hasBody) {
    code.textContent = r.error ? `No body: ${r.error}` : 'Referenced in HTML or JS but never loaded. Use "Fetch missing" at the top to download it.';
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

/* -------------------------------------------------------------- endpoints */

function setView(v) {
  if (v === view) return;
  queries[view] = $('f-text').value;
  view = v;
  $('f-text').value = queries[view];
  applyView();
  setHash();
  if (view === 'endpoints') loadEndpoints();
  else renderRows();
}

function applyView() {
  const ep = view === 'endpoints';
  $('v-scripts').classList.toggle('on', !ep);
  $('v-endpoints').classList.toggle('on', ep);
  $('v-scripts').setAttribute('aria-selected', String(!ep));
  $('v-endpoints').setAttribute('aria-selected', String(ep));
  $('js-wrap').hidden = ep;
  $('ep-wrap').hidden = !ep;
  document.querySelectorAll('.ep-only').forEach((el) => (el.hidden = !ep));
  $('f-text').placeholder = ep ? 'Filter endpoints and parameters…' : 'Search inside the downloaded JS…';
  $('preview').classList.remove('open');
  hideRepeater();
  previewRec = null;
  epSel = null;
}

/** Label for the script an endpoint was found in. */
function scriptLabel(r) {
  if (r.kind === 'inline') return `inline <script> on ${r.pageUrl || '?'}`;
  return r.url || scriptPath(r);
}

/** Scan new scripts (cached per script), merge with the traffic records and render. */
async function loadEndpoints() {
  const seq = ++epSeq;
  const site = current;
  if (!site) return;
  if (epCacheSite !== site) {
    epCache.clear();
    epCacheSite = site;
  }
  const traffic = await db.siteEndpoints(site);
  if (seq !== epSeq || site !== current) return;
  const scripts = rows.filter((r) => r.hasBody);
  const todo = scripts.filter((r) => !epCache.has(r.id));
  if (todo.length) {
    if (!epRows.length) $('f-count').textContent = `Scanning ${todo.length} scripts for endpoints…`;
    await ensureBodies();
    if (seq !== epSeq || site !== current) return;
    let scanned = 0;
    let done = 0;
    for (const r of todo) {
      const body = bodyCache.get(r.id) || '';
      const file = scriptLabel(r);
      epCache.set(r.id, extractEndpoints(body).map((f) => ({ ...f, file })));
      scanned += body.length;
      done++;
      if (scanned > 4e6) {
        scanned = 0;
        if (!epRows.length) $('f-count').textContent = `Scanning scripts for endpoints… ${done}/${todo.length}`;
        await new Promise((res) => setTimeout(res)); // keep the page responsive on big sites
        if (seq !== epSeq || site !== current) return;
      }
    }
  }
  epSig = endpointSig(traffic, scripts);
  // The site's own domains first, then by host and path. A relative path found in JS sorts with the site's main host.
  const order = { GET: 0, POST: 1, PUT: 2, PATCH: 3, DELETE: 4 };
  const host = (r) => r.origin || `https://${site.replace(/_(\d+)$/, ':$1')}`;
  epRows = combineEndpoints(
    traffic,
    scripts.flatMap((r) => epCache.get(r.id) || [])
  ).sort(
    (a, b) =>
      (isSameSite(b.origin, site) ? 1 : 0) - (isSameSite(a.origin, site) ? 1 : 0) ||
      host(a).localeCompare(host(b)) ||
      a.path.localeCompare(b.path) ||
      (order[a.method] ?? 9) - (order[b.method] ?? 9)
  );
  $('v-endpoints-n').textContent = epRows.length || '';
  if (view === 'endpoints') renderEndpoints();
}

function endpointSig(traffic, scripts) {
  return `${traffic.length}:${traffic.reduce((n, t) => n + (t.hits || 0), 0)}:${scripts.length}`;
}

/** Re-read traffic in the background; rebuild only when something changed. */
async function refreshEndpoints() {
  if (!current || view !== 'endpoints') return;
  const traffic = await db.siteEndpoints(current);
  if (endpointSig(traffic, rows.filter((r) => r.hasBody)) !== epSig) await loadEndpoints();
}

const GROUPS = [
  ['path', 'Path parameters'],
  ['query', 'Query parameters'],
  ['body', 'Body parameters'],
  ['header', 'Headers'],
];

function paramsOf(r, where) {
  return [...r.params.values()].filter((p) => p.in === where);
}

function endpointSearchText(r) {
  if (!r._text) r._text = `${r.method} ${r.origin}${r.path} ${[...r.params.values()].map((p) => p.name).join(' ')}`.toLowerCase();
  return r._text;
}

/** Endpoints that pass the search box and "Own domains" (the source filter comes on top). */
function filteredEndpoints() {
  const q = $('f-text').value.trim().toLowerCase();
  const own = $('f-own').checked;
  return epRows.filter((r) => (!own || isSameSite(r.origin, current)) && (!q || endpointSearchText(r).includes(q)));
}

/** '' (all), 'traffic' or 'js': the checked source radio. */
const sourceFilter = () => document.querySelector('input[name="f-src"]:checked')?.value || '';
const inSource = (r, src) => !src || (src === 'traffic' ? !!r.traffic : !r.traffic);

function visibleEndpoints() {
  const src = sourceFilter();
  return filteredEndpoints().filter((r) => inSource(r, src));
}

function clearEndpointFilters() {
  $('f-text').value = '';
  $('f-own').checked = false;
  document.querySelector('input[name="f-src"][value=""]').checked = true;
  renderEndpoints();
}

function endpointCell(r) {
  const td = document.createElement('td');
  td.className = 'ep';
  if (r.origin) {
    const o = document.createElement('span');
    o.className = 'o';
    o.textContent = r.origin;
    td.appendChild(o);
  }
  for (const part of r.path.split(/(\{[^}]*\})/)) {
    if (!part) continue;
    if (part[0] === '{') {
      const ph = document.createElement('span');
      ph.className = 'ph';
      ph.textContent = part;
      td.appendChild(ph);
    } else td.append(part);
  }
  td.title = `${r.method || '?'} ${r.origin}${r.path}`;
  return td;
}

function paramsCell(r) {
  const td = document.createElement('td');
  td.className = 'params';
  const wrap = document.createElement('div');
  wrap.className = 'pw';
  const tip = [];
  for (const [where] of GROUPS) {
    const names = paramsOf(r, where).map((p) => p.name);
    if (!names.length) continue;
    const g = document.createElement('span');
    g.className = `g g-${where}`;
    const l = document.createElement('span');
    l.className = 'l';
    l.textContent = where;
    g.append(l, names.join(', '));
    wrap.appendChild(g);
    tip.push(`${where}: ${names.join(', ')}`);
  }
  if (!tip.length) wrap.textContent = '—';
  td.title = tip.join('\n');
  td.appendChild(wrap);
  return td;
}

function pill(cls, text) {
  const s = document.createElement('span');
  s.className = `pill ${cls}`;
  s.textContent = text;
  return s;
}

/** A full-width message row for an empty table, with a "Clear filters" button when filters hid everything. */
function emptyRow(cols, text, clearable) {
  const tr = document.createElement('tr');
  const td = document.createElement('td');
  td.className = 'empty';
  td.colSpan = cols;
  td.textContent = text;
  if (clearable) {
    const b = document.createElement('button');
    b.textContent = 'Clear filters';
    b.onclick = clearEndpointFilters;
    td.appendChild(b);
  }
  tr.appendChild(td);
  return tr;
}

function renderEndpoints() {
  const base = filteredEndpoints();
  const src = sourceFilter();
  const list = base.filter((r) => inSource(r, src));
  // Each source option counts what it would show with the other filters as they are.
  const seen = base.filter((r) => r.traffic).length;
  const has = epRows.length > 0;
  $('f-src-traffic').textContent = has ? seen.toLocaleString() : '';
  $('f-src-js').textContent = has ? (base.length - seen).toLocaleString() : '';
  const count = [];
  if (list.length !== epRows.length) count.push(`${list.length.toLocaleString()} of ${epRows.length.toLocaleString()} shown`);
  if (list.length > MAX_ROWS) count.push(`listing the first ${MAX_ROWS.toLocaleString()}`);
  $('f-count').textContent = count.join(' · ');
  $('f-count').title = $('f-count').textContent;
  const frag = document.createDocumentFragment();
  if (!list.length) frag.appendChild(emptyRow(6, has ? 'No endpoints match these filters.' : 'No endpoints yet. Browse the site with Passive capture or Record on, and API calls show up here.', has));
  for (const r of list.slice(0, MAX_ROWS)) {
    const tr = document.createElement('tr');
    tr.className = 'row' + (r.key === epSel ? ' sel' : '');
    const m = r.method || '?';
    const td0 = document.createElement('td');
    td0.appendChild(pill(r.method ? `m-${m.toLowerCase()}` : '', m));
    if (!r.method) td0.title = 'Method unknown: found as a string in JS';
    const src = document.createElement('td');
    src.className = 'src';
    if (r.traffic) src.appendChild(pill('traffic', 'traffic'));
    if (r.jsCount) src.appendChild(pill('js', r.jsCount > 1 ? `JS ×${r.jsCount}` : 'JS'));
    const hitsTd = document.createElement('td');
    hitsTd.className = 'num';
    hitsTd.textContent = r.traffic ? r.traffic.hits.toLocaleString() : '—';
    const last = document.createElement('td');
    last.className = 'muted';
    last.textContent = r.traffic ? ago(r.traffic.lastSeen) : '—';
    tr.append(td0, endpointCell(r), paramsCell(r), src, hitsTd, last);
    tr.onclick = () => showEndpoint(r, tr);
    frag.appendChild(tr);
  }
  $('ep-rows').textContent = '';
  $('ep-rows').appendChild(frag);
}

function showEndpoint(r, tr) {
  document.querySelectorAll('#ep-rows tr.sel').forEach((el) => el.classList.remove('sel'));
  tr.classList.add('sel');
  if (repRow && repRow.key !== r.key) saveDraft();
  epSel = r.key;
  $('preview').classList.add('open');
  $('p-title').textContent = `${r.method || '?'} ${r.origin}${r.path}`;
  mountRepeater(r);
  showRepeater();
}

/* --------------------------------------------------------------- repeater */

/** Scripts have no repeater: put the preview back to a plain code pane. */
function hideRepeater() {
  saveDraft();
  repRow = null;
  hideRecon();
  $('rep').classList.remove('on');
  $('preview').classList.remove('wide');
  $('p-code').hidden = false;
  copyWrap().hidden = false;
}

/** The Copy button sits in a .tw tooltip wrapper: hide the wrapper, not just the button. */
const copyWrap = () => $('p-copy').closest('.tw') || $('p-copy');

/** An endpoint opens straight into the repeater; there is no separate details pane. */
function showRepeater() {
  hideRecon();
  $('p-code').hidden = true;
  copyWrap().hidden = true; // "Copy source" belonged to the old details text
  $('rep').classList.add('on');
  $('preview').classList.add('wide');
  if (repRow && repRow.method !== 'WS') $('rp-req').focus();
}

function saveDraft() {
  if (repRow && $('rp-req')) drafts.set(repRow.key, $('rp-req').value);
}

function mountRepeater(r) {
  repRow = r;
  const ws = r.method === 'WS';
  const draft = drafts.get(r.key);
  $('rp-req').value = draft === undefined ? buildRequest(r, current) : draft;
  $('rp-req').disabled = ws;
  $('rp-req').scrollTop = 0;
  $('rp-req').scrollLeft = 0;
  paintRequest();
  const prev = results.get(r.key);
  if (prev) showResponse(prev.result, prev.sent);
  else clearResponse(ws ? 'WebSocket' : '');
  checkRequest();
}

function resetRequest() {
  if (!repRow) return;
  drafts.delete(repRow.key);
  $('rp-req').value = buildRequest(repRow, current);
  paintRequest();
  checkRequest();
  $('rp-req').focus();
}

/** Fill an element with coloured tokens from lib/hl.js, as text nodes and spans. */
function paint(el, tokens) {
  const frag = document.createDocumentFragment();
  for (const [cls, text] of tokens) {
    if (!cls) {
      frag.append(text);
      continue;
    }
    const s = document.createElement('span');
    s.className = `h-${cls}`;
    s.textContent = text;
    frag.append(s);
  }
  el.replaceChildren(frag);
}

/** Past this size the editor drops its colour layer, so typing stays instant. */
const EDITOR_HL_MAX = 100000;

/** Recolour the layer under the request editor from what is typed in it. */
function paintRequest() {
  const ta = $('rp-req');
  const layer = $('rp-hl').firstElementChild;
  const plain = ta.value.length > EDITOR_HL_MAX;
  ta.parentElement.classList.toggle('plain', plain);
  if (plain) layer.replaceChildren();
  else paint(layer, requestTokens(ta.value));
  syncRequestLayer();
}

/** The colour layer does not scroll itself: it follows the textarea. */
function syncRequestLayer() {
  const ta = $('rp-req');
  $('rp-hl').firstElementChild.style.transform = `translate(${-ta.scrollLeft}px, ${-ta.scrollTop}px)`;
}

/** Parse what is in the editor, report what is wrong or browser-controlled. */
function checkRequest() {
  const note = $('rp-note');
  if (!repRow) return null;
  if (repRow.method === 'WS') {
    note.textContent = 'A WebSocket handshake cannot be replayed here.';
    note.className = '';
    $('rp-send').disabled = true;
    return null;
  }
  const p = parseRequest($('rp-req').value, originOf(repRow, current));
  if (p.error) {
    note.textContent = p.error;
    note.className = 'err';
  } else {
    note.className = '';
    const bits = [];
    if (p.inject.length) bits.push(`Sent verbatim: ${[...new Set(p.inject.map(([n]) => n))].join(', ')}`);
    if (p.dropped.length) bits.push(`Set by the browser, not here: ${[...new Set(p.dropped)].join(', ')}`);
    note.textContent = bits.join('  ·  ');
  }
  note.title = note.textContent;
  $('rp-send').disabled = sending || !!p.error;
  return p;
}

function clearResponse(why) {
  $('rp-stat').textContent = why === 'WebSocket' ? 'Not repeatable' : 'No response yet';
  $('rp-stat').className = '';
  $('rp-meta').textContent = '';
  const pre = $('rp-res');
  pre.dataset.full = '';
  pre.classList.add('idle');
  pre.textContent =
    why === 'WebSocket'
      ? 'This endpoint was seen as a WebSocket. Its handshake upgrades the connection, so it cannot be replayed from here.'
      : 'Send (or \u2318/Ctrl + Enter) replays this request.\n\nWith no Cookie line, the browser attaches the cookies it already holds for this site, so it goes out as the session you are signed in with. Type your own Cookie line to replay as a different token \u2014 only the value you type is sent, scoped to this one request. Host, Origin and Referer stay the browser\u2019s to set.\n\nAnything shown as \u2039redacted\u203a was never stored: fill those in yourself.';
}

/** Indent a JSON response body so it is readable; leave anything else as-is. */
function prettyBody(res) {
  const body = res.body || '';
  if (!body) return '(empty body)';
  if (res.binary || res.truncated) return body; // a note, or a clipped body that will not parse
  const ct = (res.headers.find(([k]) => k.toLowerCase() === 'content-type') || [])[1] || '';
  if (!/\bjson\b|\+json/i.test(ct)) return body;
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body; // not valid JSON despite the header
  }
}

function showResponse(res, sent) {
  const stat = $('rp-stat');
  const meta = $('rp-meta');
  const pre = $('rp-res');
  const L = new Lines().request(sent);
  if (!res.ok) {
    stat.textContent = 'Failed';
    stat.className = 'serr';
    meta.textContent = res.ms ? `${res.ms} ms` : '';
    L.plain('').plain(res.error || '', 'err');
    if (/Failed to fetch/i.test(res.error || '')) L.plain('').plain('The request never completed: the host did not answer, the name did not resolve, or the certificate was rejected.', 'note');
  } else if (res.kind === 'opaqueredirect') {
    stat.textContent = 'Redirect';
    stat.className = 's3';
    meta.textContent = `${res.ms} ms`;
    L.plain('').plain('The server answered with a redirect. "Follow redirects" is off, and the browser hides the status and Location of a redirect it is told not to follow.', 'note');
  } else {
    stat.textContent = `${res.status} ${res.statusText || ''}`.trim();
    stat.className = `s${String(res.status)[0] || 'err'}`;
    meta.textContent = `${res.ms} ms, ${formatBytes(res.bytes)}`;
    if (res.redirected) L.plain(`(redirected to ${res.finalUrl})`, 'note');
    L.plain('');
    for (const [k, v] of res.headers) L.header(k, v);
    L.plain('');
    const ct = (res.headers.find(([k]) => k.toLowerCase() === 'content-type') || [])[1] || '';
    if (!res.body) L.plain('(empty body)', 'note');
    else if (res.binary) L.plain(res.body, 'note');
    else L.body(prettyBody(res), ct);
    if (res.truncated) L.plain('').plain(`… shown up to 512 KB of ${formatBytes(res.bytes)}.`, 'note');
    L.plain('').plain('The browser does not pass Set-Cookie to an extension, so it is not listed above.', 'note');
  }
  pre.dataset.full = L.text;
  pre.classList.remove('idle');
  paint(pre, L.out);
  pre.scrollTop = 0;
}

async function sendRepeat() {
  if (sending || !repRow) return;
  const p = checkRequest();
  if (!p || p.error) return;
  sending = true;
  $('rp-send').disabled = true;
  $('rp-stat').textContent = 'Sending…';
  $('rp-stat').className = '';
  $('rp-meta').textContent = '';
  const key = repRow.key;
  const sent = `${p.method} ${p.url}`;
  try {
    const res = (await send({ type: 'repeat', method: p.method, url: p.url, headers: p.headers, body: p.body, inject: p.inject, follow: $('rp-follow').checked })) || {
      ok: false,
      error: `The extension did not answer. Open ${location.protocol === 'moz-extension:' ? 'about:addons' : 'chrome://extensions'} and reload it.`,
    };
    results.set(key, { result: res, sent });
    if (repRow && repRow.key === key) showResponse(res, sent);
  } catch (e) {
    const res = { ok: false, error: e.message || String(e) };
    results.set(key, { result: res, sent });
    if (repRow && repRow.key === key) showResponse(res, sent);
  } finally {
    sending = false;
    checkRequest();
  }
}

/** One line per endpoint: METHOD URL?query=&names=  body: a, b */
async function copyEndpoints() {
  const list = visibleEndpoints();
  const lines = list.map((r) => {
    const q = paramsOf(r, 'query').map((p) => `${p.name}=`);
    const b = paramsOf(r, 'body').map((p) => p.name);
    return `${r.method || '?'} ${r.origin}${r.path}${q.length ? '?' + q.join('&') : ''}${b.length ? `  body: ${b.join(', ')}` : ''}`;
  });
  try {
    await navigator.clipboard.writeText(lines.join('\n'));
    status(`Copied ${lines.length} endpoints`, 'ok');
  } catch (e) {
    status(`Copy failed: ${e.message}`, 'err');
  }
}

/** A filesystem-safe base name for this site's downloads. */
const fileBase = () => (current || 'site').replace(/[^\w.-]+/g, '_');

/** Save text as a file from the page (no network, no downloads permission). */
function downloadText(filename, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------------------------------------------------- information gathering */

// What the scan found, as one table per finding type. The plain-text report is
// kept for the Copy button in the preview bar.
const TRAFFIC_SRC = '(endpoints seen in traffic)';
const RECON_CATS = [
  { id: 'secrets', many: 'API keys or tokens', group: 'Secrets', label: 'API keys and tokens', one: 'key', risky: true, cols: [['Type', '190px'], ['Value', '46%']] },
  { id: 'passwords', many: 'passwords', group: 'Secrets', label: 'Passwords', one: 'password', risky: true, cols: [['Name', '150px'], ['Value', '40%']] },
  { id: 'usernames', many: 'usernames', group: 'Secrets', label: 'Usernames', one: 'username', risky: true, cols: [['Name', '150px'], ['Value', '40%']] },
  { id: 'otherSecrets', many: 'other hardcoded values', group: 'Secrets', label: 'Other hardcoded values', one: 'value', risky: true, cols: [['Name', '150px'], ['Value', '40%']] },
  { id: 'hostsNew', many: 'external hosts', group: 'Hosts', label: 'External hosts', one: 'host', cols: [['Host', '40%']] },
  { id: 'hostsOwn', many: 'hosts of this site', group: 'Hosts', label: "This site's hosts", one: 'host', cols: [['Host', '40%']] },
  { id: 'ips', many: 'IP addresses', group: 'Addresses', label: 'IP addresses', one: 'IP address', cols: [['Address', '40%']] },
  { id: 'emails', many: 'emails', group: 'Addresses', label: 'Emails', one: 'email', cols: [['Email', '40%']] },
];
let recon = null; // { found, text, cat }

async function copyText(text, done) {
  try {
    await navigator.clipboard.writeText(text);
    status(done, 'ok');
  } catch (e) {
    status(`Copy failed: ${e.message}`, 'err');
  }
}

function hideRecon() {
  if (!$('recon') || $('recon').hidden) return;
  $('recon').hidden = true;
  setTip($('p-copy'), 'Copy source');
}

/** Open the findings in the preview pane, on the first type that found something. */
function showRecon(found) {
  hideRepeater(); // back to a plain pane, not the repeater
  document.querySelectorAll('#ep-rows tr.sel').forEach((el) => el.classList.remove('sel'));
  epSel = null;
  const keep = recon && found[recon.cat]?.length ? recon.cat : null; // a re-run stays on the same list
  recon = { found, text: reconReport(found), cat: keep || (RECON_CATS.find((c) => found[c.id].length) || RECON_CATS[0]).id };
  $('preview').classList.add('open', 'wide');
  $('p-title').textContent = `Information gathering: ${current}`;
  $('p-code').hidden = true;
  $('recon').hidden = false;
  copyWrap().hidden = false;
  setTip($('p-copy'), 'Copy the full report as text');
  renderReconCats();
  $('rc-filter').value = '';
  renderReconList();
}

function renderReconCats() {
  const box = $('rc-cats');
  box.textContent = '';
  let group = '';
  for (const c of RECON_CATS) {
    if (c.group !== group) {
      group = c.group;
      const g = document.createElement('div');
      g.className = 'grp';
      g.textContent = group;
      box.appendChild(g);
    }
    const n = recon.found[c.id].length;
    const b = document.createElement('button');
    b.className = 'cat';
    b.id = `rc-${c.id}`;
    b.setAttribute('role', 'tab');
    b.innerHTML = '<span class="lb"></span><span class="badge"></span>';
    b.firstChild.textContent = c.label;
    b.lastChild.textContent = n.toLocaleString();
    b.lastChild.className = `badge${!n ? ' none' : c.risky ? ' warn' : ''}`;
    b.onclick = () => selectReconCat(c.id);
    box.appendChild(b);
  }
  const { files, bytes } = recon.found.scanned;
  const about = document.createElement('div');
  about.className = 'about';
  about.innerHTML = 'Scanned <b></b> (<b></b>) on this computer, nothing sent. These are pattern matches: check each one by hand.';
  about.children[0].textContent = `${files} source${files === 1 ? '' : 's'}`;
  about.children[1].textContent = formatBytes(bytes);
  box.appendChild(about);
  markReconCat();
}

function markReconCat() {
  for (const c of RECON_CATS) {
    const b = $(`rc-${c.id}`);
    const on = c.id === recon.cat;
    b.setAttribute('aria-selected', String(on));
    b.tabIndex = on ? 0 : -1;
  }
}

function selectReconCat(id, focus = false) {
  recon.cat = id;
  markReconCat();
  if (focus) $(`rc-${id}`).focus();
  $('rc-filter').value = '';
  renderReconList();
}

/** Rows of the chosen type that match the filter box. */
function reconShown() {
  if (!recon) return [];
  const all = recon.found[recon.cat];
  const q = $('rc-filter').value.trim().toLowerCase();
  if (!q) return all;
  return all.filter((r) => [r.type, r.name, r.val ?? r.value, r.file].some((v) => v && v.toLowerCase().includes(q)));
}

function renderReconList() {
  if (!recon) return;
  const c = RECON_CATS.find((x) => x.id === recon.cat);
  const all = recon.found[c.id];
  const shown = reconShown();
  const filtering = $('rc-filter').value.trim() !== '';

  const title = $('rc-title');
  title.textContent = c.label;
  const n = document.createElement('span');
  n.className = 'n';
  n.textContent = filtering ? `${shown.length} of ${all.length}` : all.length.toLocaleString();
  title.appendChild(n);
  $('rc-filter').disabled = !all.length;
  $('rc-copy').disabled = !shown.length;

  // columns: the type's own ones, then where it was found, then a copy button
  const cols = [...c.cols, ['Found in', ''], ['', '40px']];
  $('rc-cols').innerHTML = cols.map(([, w]) => (w ? `<col style="width:${w}">` : '<col>')).join('');
  $('rc-head').innerHTML = cols.map(() => '<th></th>').join('');
  cols.forEach(([label], i) => ($('rc-head').children[i].textContent = label));

  const body = $('rc-rows');
  body.textContent = '';
  if (!shown.length) {
    const tr = body.insertRow();
    const td = tr.insertCell();
    td.className = 'empty';
    td.colSpan = cols.length;
    const files = recon.found.scanned.files;
    td.textContent = filtering
      ? `No ${c.many} match "${$('rc-filter').value.trim()}".`
      : `No ${c.many} in the ${files} source${files === 1 ? '' : 's'} scanned. Fetch the missing scripts at the top, then run Information gathering again.`;
    return;
  }

  const frag = document.createDocumentFragment();
  for (const r of shown) {
    const tr = document.createElement('tr');
    const cell = (cls, text) => {
      const td = document.createElement('td');
      td.className = cls;
      if (text !== undefined) td.textContent = text;
      tr.appendChild(td);
      return td;
    };
    if (c.id === 'secrets') cell('k', r.type).title = r.type;
    else if (r.name !== undefined) cell('k', r.name).title = r.name;
    cell('v', r.val ?? r.value);

    const where = cell('path');
    where.title = r.file;
    if (r.file === TRAFFIC_SRC) where.appendChild(urlCell({ url: 'Endpoints seen in traffic', link: false }));
    else where.appendChild(urlCell({ url: r.file, link: isHttpUrl(r.file) }));

    const act = cell('act');
    const tw = document.createElement('span');
    tw.className = 'tw';
    const btn = document.createElement('button');
    btn.className = 'icon';
    btn.innerHTML = '<svg class="ico"><use href="#i-copy"/></svg>';
    setTip(btn, `Copy this ${c.one}`);
    btn.onclick = () => copyText(r.val ?? r.value, `Copied the ${c.one}`);
    tw.appendChild(btn);
    act.appendChild(tw);
    frag.appendChild(tr);
  }
  body.appendChild(frag);
  body.parentElement.parentElement.scrollTop = 0;
}

/** Scan the downloaded JS (and seen endpoints) for recon artifacts. */
async function infoGather() {
  if (!current) return;
  status('Gathering information…');
  await ensureBodies();
  const sources = rows.filter((r) => r.hasBody && bodyCache.get(r.id)).map((r) => ({ file: scriptLabel(r), body: bodyCache.get(r.id) }));
  if (epRows.length) sources.push({ file: TRAFFIC_SRC, body: epRows.map((r) => `${r.origin}${r.path}`).join('\n') });
  const found = gather(sources, current);
  showRecon(found);
  const creds = found.passwords.length + found.usernames.length + found.otherSecrets.length;
  const parts = [
    [found.secrets.length, 'key'],
    [creds, 'hardcoded value'],
    [found.hostsNew.length, 'external host'],
    [found.ips.length, 'IP address', 'IP addresses'],
    [found.emails.length, 'email'],
  ]
    .filter(([k]) => k)
    .map(([k, one, many = `${one}s`]) => `${k} ${k === 1 ? one : many}`);
  status(parts.length ? `Found ${parts.join(', ')}` : 'Nothing found in the captured scripts', parts.length ? 'ok' : '');
}

/** Download every distinct parameter name across the shown endpoints. */
function grabParams() {
  const names = paramNames(visibleEndpoints());
  if (!names.length) return status('No parameters to export', 'err');
  downloadText(`${fileBase()}-params.txt`, names.join('\n') + '\n');
  status(`Downloaded ${names.length} parameter names to ${fileBase()}-params.txt`, 'ok');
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
  $('detail').innerHTML = '<div class="placeholder"><strong>Everything is cleared</strong><span>Open a site, click the JSCollector icon and press <b>Record this tab</b> to start again.</span></div>';
  send({ type: 'refresh-badges' });
  loadSites();
};

/* ------------------------------------------------------------------- boot */

// The sites list folds to a thin strip, so the table gets the full width.
// The choice is kept for the next visit.
const SIDEBAR_KEY = 'sidebar';
const sidebarOpen = () => !document.querySelector('main').classList.contains('side-closed');
function setSidebar(open, save = true) {
  document.querySelector('main').classList.toggle('side-closed', !open);
  $('side-toggle').setAttribute('aria-expanded', String(open));
  setTip($('side-toggle'), open ? 'Hide the sites list' : 'Show the sites list');
  if (save) localStorage.setItem(SIDEBAR_KEY, open ? 'open' : 'closed');
}
setSidebar(localStorage.getItem(SIDEBAR_KEY) !== 'closed', false);
$('side-toggle').onclick = () => setSidebar(!sidebarOpen());
// While folded, the whole strip is the target, not just the small button.
document.querySelector('aside').onclick = (e) => {
  if (!sidebarOpen() && !e.target.closest('#side-toggle')) setSidebar(true);
};

// "/" jumps to the search box, as in DevTools and most code hosts.
document.addEventListener('keydown', (e) => {
  if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
  // Typing fields keep their "/", but a focused radio or checkbox (a filter just clicked) does not.
  const typing = 'input:not([type=radio]):not([type=checkbox]), textarea, select, [contenteditable]';
  if (e.target.closest?.(typing) || document.querySelector('dialog[open]')) return;
  const box = $('f-text');
  if (!box) return;
  e.preventDefault();
  box.focus();
  box.select();
});

async function tick() {
  if (busy || document.hidden) return;
  await loadSites();
  if (current) {
    const s = sites.find((x) => x.site === current);
    if (s && s.total !== lastTotal) await loadRows();
    await refreshEndpoints();
  }
}

(async () => {
  await loadSites();
  const params = new URLSearchParams(location.hash.slice(1));
  const site = params.get('site');
  if (params.get('view') === 'endpoints') view = 'endpoints';
  if (site && sites.some((s) => s.site === site)) {
    await selectSite(site);
    if (params.get('action') === 'fetch') fetchMissing(site, false);
  } else if (sites.length) {
    await selectSite(sites[0].site);
  }
  setInterval(tick, 3000);
})();
