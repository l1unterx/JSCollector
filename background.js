// JSCollector background: a service worker in Chrome, an event page in Firefox.
//
// Two capture paths for scripts (plus API endpoint logging, see "API endpoints in traffic"):
//  1. RECORD - exact bytes the browser received for every script response (GET
//     or POST, cookies, auth headers, one-time URLs).
//     Chrome: chrome.debugger / CDP, which also gives the source of every script
//     V8 parses (inline, eval, new Function, blob:, scripts that loaded before
//     you hit Record) and auto-attaches to iframes and workers.
//     Firefox: webRequest.filterResponseData reads each script response as it
//     streams to the page. No debugger exists there, so eval'd code is not seen.
//     Both follow tabs/popups opened from a recorded tab (login flows).
//  2. PASSIVE (webRequest) - logs every JS response in every tab and re-fetches
//     it with your cookies. No debugger banner, but it is a second request.
// A content script additionally grabs inline <script> blocks and JS URLs
// referenced in the HTML (the js.py logic) so lazy chunks can be fetched later.

import * as db from './lib/db.js';
import { endpointId, requestToEndpoint } from './lib/endpoints.js';
import { buildEntries } from './lib/export.js';
import { extractJsUrls } from './lib/extract.js';
import { fetchAndStore, storeBody } from './lib/store.js';
import { inScope, isHttpUrl, isJsMime, isJsPath, limiter, parseScope, siteOf, sleep, timestamp } from './lib/util.js';
import { createZip } from './lib/zip.js';

/* ---------------------------------------------------------- browser support */

// Chrome records with chrome.debugger and builds ZIPs in an offscreen document.
// Firefox has neither: it records by reading script responses as they stream
// in, and its background page has a DOM, so it builds the ZIP itself.
const IS_FIREFOX = chrome.runtime.getURL('').startsWith('moz-extension:');
const HAS_DEBUGGER = typeof chrome.debugger?.attach === 'function';
const HAS_OFFSCREEN = typeof chrome.offscreen?.createDocument === 'function';
const ffWebRequest = IS_FIREFOX ? globalThis.browser?.webRequest : null;
const CAN_STREAM = typeof ffWebRequest?.filterResponseData === 'function';

/** Who started a request: Chrome says it in `initiator`, Firefox in `originUrl`. */
const initiatorOf = (d) => d.initiator || d.originUrl || '';
/** Our own re-fetches and repeats, and other extensions' requests. */
const fromExtension = (d) => /^(?:chrome|moz)-extension:/.test(initiatorOf(d));

/* ------------------------------------------------------------------ settings */

const DEFAULTS = {
  passive: true, // webRequest logging + re-fetch on every tab
  recordAll: false, // attach the debugger to every tab
  autoRecordPopups: true, // follow tabs/windows opened from a recorded tab
  scope: '', // empty = every site
};
let settings = { ...DEFAULTS };
let scope = [];

function applySettings(s) {
  settings = { ...DEFAULTS, ...(s || {}) };
  scope = parseScope(settings.scope);
}

const ready = (async () => {
  try {
    const { settings: s } = await chrome.storage.local.get('settings');
    applySettings(s);
    await restoreRecording();
  } catch (e) {
    console.warn('JSCollector init', e);
  }
})();

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  const before = settings;
  applySettings(changes.settings.newValue);
  if (settings.recordAll && !before.recordAll) recordAllTabs();
  if (!settings.recordAll && before.recordAll) stopAllRecording();
});

chrome.runtime.onInstalled.addListener(async () => {
  const { settings: s } = await chrome.storage.local.get('settings');
  if (!s) await chrome.storage.local.set({ settings: DEFAULTS });
});

/* -------------------------------------------------------- top-level page URL */

const tabUrls = new Map(); // tabId -> URL of the top-level page

async function topUrlOf(tabId) {
  if (tabId == null || tabId < 0) return '';
  if (tabUrls.has(tabId)) return tabUrls.get(tabId);
  try {
    const tab = await chrome.tabs.get(tabId);
    const url = tab.url || tab.pendingUrl || '';
    if (url) tabUrls.set(tabId, url);
    return url;
  } catch {
    return '';
  }
}

// The main-frame response arrives before any of its scripts, so this is the
// most reliable moment to learn which site the following scripts belong to.
chrome.webRequest.onResponseStarted.addListener(
  (d) => {
    if (d.tabId >= 0 && d.frameId === 0 && d.documentLifecycle !== 'prerender') tabUrls.set(d.tabId, d.url);
  },
  { urls: ['<all_urls>'], types: ['main_frame'] }
);

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.url) tabUrls.set(tabId, info.url);
  if (info.url && isHttpUrl(info.url) && !recording.has(tabId) && settings.recordAll && inScope(siteOf(info.url), scope)) {
    startRecording(tabId).catch(() => {});
  }
  if (info.status === 'complete') refreshBadge(tabId, tab.url);
});

chrome.tabs.onActivated.addListener(({ tabId }) => refreshBadge(tabId));

chrome.tabs.onCreated.addListener((tab) => {
  const fromRecorded = tab.openerTabId != null && recording.has(tab.openerTabId);
  const url = tab.pendingUrl || tab.url || '';
  // Popups from a recorded tab (OAuth/SSO) are attached right away, before they
  // navigate, so their first scripts are not missed. For "record every tab",
  // wait for an http(s) in-scope URL (onUpdated handles that).
  const maybeWeb = !url || url === 'about:blank' || isHttpUrl(url); // skip chrome://, extension pages
  if ((fromRecorded && settings.autoRecordPopups && maybeWeb) || (settings.recordAll && isHttpUrl(url) && inScope(siteOf(url), scope))) {
    startRecording(tab.id).catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabUrls.delete(tabId);
  if (recording.delete(tabId)) persistRecording();
});

/* ------------------------------------------------------------------- badge */

const badgeTimers = new Map();

async function refreshBadge(tabId, url) {
  try {
    const site = siteOf(url || (await topUrlOf(tabId)));
    const n = site ? await db.countBodies(site) : 0;
    await chrome.action.setBadgeText({ tabId, text: n ? (n > 9999 ? '9k+' : String(n)) : recording.has(tabId) ? 'REC' : '' });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: recording.has(tabId) ? '#d93025' : '#3c4043' });
  } catch {
    /* tab gone */
  }
}

function bumpBadge(site) {
  if (badgeTimers.has(site)) return;
  badgeTimers.set(
    site,
    setTimeout(() => {
      badgeTimers.delete(site);
      for (const [tabId, url] of tabUrls) if (siteOf(url) === site) refreshBadge(tabId, url);
    }, 800)
  );
}

async function save(rec) {
  const res = await storeBody(rec);
  if (res.isNew) bumpBadge(rec.site);
  return res;
}

/* ----------------------------------------------------- RECORD: chrome.debugger */

// tabId -> { methods: Map(reqKey -> method), pending: Map(reqKey -> info),
//            jsUrls: Set(url seen as JS response), bodyUrls: Set(url with exact body) }
const recording = new Map();
const cdp = limiter(8); // cap concurrent getResponseBody/getScriptSource calls

async function persistRecording() {
  await chrome.storage.session.set({ recordingTabs: [...recording.keys()] }).catch(() => {});
}

async function restoreRecording() {
  const { recordingTabs = [] } = await chrome.storage.session.get('recordingTabs').catch(() => ({}));
  for (const tabId of recordingTabs) startRecording(tabId).catch(() => {});
  if (settings.recordAll) recordAllTabs();
}

function newTabState() {
  return { methods: new Map(), pending: new Map(), jsUrls: new Set(), bodyUrls: new Set() };
}

async function startRecording(tabId, { reload = false } = {}) {
  if (tabId == null || tabId < 0) throw new Error('No tab');
  if (recording.has(tabId)) {
    if (reload) await chrome.tabs.reload(tabId, { bypassCache: true });
    return { ok: true, already: true };
  }
  const target = { tabId };
  if (!HAS_DEBUGGER) {
    if (!CAN_STREAM) throw new Error('This browser gives extensions no way to record a tab. Passive capture still works.');
    await chrome.tabs.get(tabId); // throws for a tab that has closed
    recording.set(tabId, newTabState());
    persistRecording();
    refreshBadge(tabId);
    if (reload) await chrome.tabs.reload(tabId, { bypassCache: true });
    return { ok: true };
  }
  try {
    await chrome.debugger.attach(target, '1.3');
  } catch (e) {
    // After a service-worker restart we may still be attached from before.
    if (/already attached/i.test(e.message)) {
      /* keep going */
    } else if (/different extension/i.test(e.message)) {
      // Chrome refuses to debug a tab while any frame in it belongs to another
      // extension: iframes injected by password managers, translators, wallets,
      // or Chrome's own PDF viewer. No permission lifts this.
      const passiveOn = settings.passive && inScope(siteOf(await topUrlOf(tabId)), scope);
      throw new Error(
        "Chrome won't let the recorder attach to this tab: another extension (or Chrome's PDF viewer) has a frame inside the page. " +
          'Turn that extension off for this site, then try again. ' +
          (passiveOn ? 'Passive capture is still collecting scripts from this site.' : 'Or turn on passive capture in Settings.')
      );
    } else throw e;
  }
  recording.set(tabId, newTabState());
  persistRecording();
  await setupSession(target, false);
  refreshBadge(tabId);
  if (reload) await chrome.tabs.reload(tabId, { bypassCache: true });
  return { ok: true };
}

async function stopRecording(tabId) {
  recording.delete(tabId);
  persistRecording();
  if (HAS_DEBUGGER) await chrome.debugger.detach({ tabId }).catch(() => {});
  refreshBadge(tabId);
}

async function stopAllRecording() {
  for (const tabId of [...recording.keys()]) await stopRecording(tabId);
}

async function recordAllTabs() {
  const tabs = await chrome.tabs.query({});
  for (const t of tabs) {
    if (isHttpUrl(t.url) && inScope(siteOf(t.url), scope) && !recording.has(t.id)) startRecording(t.id).catch(() => {});
  }
}

/** Enable capture on the tab itself or on an auto-attached child (iframe / worker). */
async function setupSession(target, isChild) {
  const send = (method, params) => chrome.debugger.sendCommand(target, method, params).catch(() => {});
  try {
    await send('Network.enable', { maxTotalBufferSize: 256 * 1024 * 1024, maxResourceBufferSize: 64 * 1024 * 1024 });
    // Debugger.enable replays scriptParsed for every script already in the
    // page, so recording after the page loaded still captures everything.
    await send('Debugger.enable', {});
    await send('Debugger.setSkipAllPauses', { skip: true }); // ignore `debugger;` traps
    await send('Debugger.setBreakpointsActive', { active: false });
    await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  } finally {
    if (isChild) await send('Runtime.runIfWaitingForDebugger');
  }
}

chrome.debugger?.onDetach.addListener((source, reason) => {
  if (source.tabId == null || !recording.has(source.tabId)) return;
  recording.delete(source.tabId);
  persistRecording();
  refreshBadge(source.tabId);
  // The user clicked "Cancel" on Chrome's "is debugging this browser" bar:
  // don't fight them by re-attaching every tab.
  if (reason === 'canceled_by_user' && settings.recordAll) {
    chrome.storage.local.set({ settings: { ...settings, recordAll: false } });
  }
});

chrome.debugger?.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  const st = recording.get(tabId);
  if (!st) return;
  const sess = source.sessionId ? { tabId, sessionId: source.sessionId } : { tabId };
  const key = (id) => `${source.sessionId || ''}:${id}`;

  switch (method) {
    case 'Target.attachedToTarget':
      setupSession({ tabId, sessionId: params.sessionId }, true);
      break;

    case 'Debugger.paused': // safety net for pauses that slip in before setSkipAllPauses
      chrome.debugger.sendCommand(sess, 'Debugger.resume').catch(() => {});
      break;

    case 'Network.requestWillBeSent':
      st.methods.set(key(params.requestId), params.request.method);
      break;

    case 'Network.responseReceived': {
      const r = params.response;
      if (!r || !r.url || /^(?:chrome|chrome-extension|devtools):/i.test(r.url)) break;
      if (r.status >= 400) break;
      const mime = r.mimeType || '';
      const looksJs =
        params.type === 'Script' || isJsMime(mime) || (isJsPath(r.url) && (!mime || /text\/plain|octet-stream/i.test(mime)));
      if (!looksJs) break;
      st.jsUrls.add(r.url);
      st.pending.set(key(params.requestId), {
        url: r.url,
        mime,
        status: r.status,
        method: st.methods.get(key(params.requestId)) || 'GET',
        topUrl: tabUrls.get(tabId) || '',
      });
      break;
    }

    case 'Network.loadingFinished': {
      const k = key(params.requestId);
      st.methods.delete(k);
      const info = st.pending.get(k);
      if (!info) break;
      st.pending.delete(k);
      cdp(() => captureResponseBody(sess, tabId, params.requestId, info));
      break;
    }

    case 'Network.loadingFailed':
      st.methods.delete(key(params.requestId));
      st.pending.delete(key(params.requestId));
      break;

    case 'Debugger.scriptParsed':
      onScriptParsed(sess, tabId, params);
      break;
  }
});

function decodeBase64Text(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8').decode(bytes);
}

async function captureResponseBody(sess, tabId, requestId, info) {
  const topUrl = info.topUrl || (await topUrlOf(tabId));
  const site = siteOf(topUrl);
  if (!site || !inScope(site, scope)) return;
  try {
    const { body, base64Encoded } = await chrome.debugger.sendCommand(sess, 'Network.getResponseBody', { requestId });
    const text = base64Encoded ? decodeBase64Text(body) : body;
    if (!text) return;
    recording.get(tabId)?.bodyUrls.add(info.url);
    await save({ site, url: info.url, pageUrl: topUrl, kind: 'external', via: 'debugger', method: info.method, status: info.status, mime: info.mime, body: text });
  } catch {
    // Body evicted (fast navigation) -> fall back to a normal re-fetch.
    await db.addUrls(site, [{ url: info.url, kind: 'external', via: 'debugger', method: info.method, status: info.status, mime: info.mime, pageUrl: topUrl }]);
    if (info.method === 'GET') queueFetch(site, info.url, topUrl, info.mime);
  }
}

async function onScriptParsed(sess, tabId, p) {
  const url = p.url || '';
  if (/^(?:chrome|chrome-extension|chrome-untrusted|devtools|extensions):/i.test(url)) return;
  if (p.executionContextAuxData && p.executionContextAuxData.isDefault === false) return; // extension isolated worlds
  if (p.scriptLanguage === 'WebAssembly' || p.length === 0) return;

  const st = recording.get(tabId);
  if (!st) return;
  const topUrl = tabUrls.get(tabId) || (await topUrlOf(tabId));
  const site = siteOf(topUrl);
  if (!site || !inScope(site, scope)) return;

  let kind = 'dynamic';
  if (isHttpUrl(url)) kind = st.jsUrls.has(url) || isJsPath(url) ? 'external' : 'inline';

  if (kind === 'external') {
    // Prefer the exact network bytes; only fall back to the parsed source if
    // the response was not captured (e.g. it loaded before Record started).
    await sleep(1500);
    if (st.bodyUrls.has(url) || recording.get(tabId) !== st) return;
  }

  await cdp(async () => {
    let src;
    try {
      ({ scriptSource: src } = await chrome.debugger.sendCommand(sess, 'Debugger.getScriptSource', { scriptId: p.scriptId }));
    } catch {
      return;
    }
    if (!src) return;
    if (kind === 'external') st.bodyUrls.add(url);
    await save({
      site,
      url: kind === 'inline' ? '' : url,
      pageUrl: kind === 'inline' ? url : topUrl,
      kind,
      via: kind === 'external' ? 'debugger-source' : 'debugger',
      method: '',
      status: 0,
      mime: '',
      body: src,
    });
  });
}

/* ------------------------------------------- RECORD on Firefox: StreamFilter */

// Each script response in a recorded tab is copied as it streams to the page:
// the exact bytes, POST responses and one-time URLs included, with no second
// request. Inline <script> blocks come from the content script, as in passive
// mode. The listener blocks only long enough to attach the filter.
const STREAM_MAX = 64 * 1024 * 1024;
let booted = false;
ready.then(() => (booted = true));

function onRecordedHeaders(d) {
  // Woken by this very request: wait until we know which tabs are recording.
  if (!booted) return ready.then(() => onRecordedHeaders(d) || {});
  const st = recording.get(d.tabId);
  if (!st || fromExtension(d) || !isHttpUrl(d.url)) return;
  if (d.statusCode >= 400 || (d.statusCode >= 300 && d.statusCode !== 304)) return; // errors and redirects carry no script
  const ct = header(d.responseHeaders, 'content-type');
  const looksJs = d.type === 'script' || isJsMime(ct) || (isJsPath(d.url) && (!ct || /text\/plain|octet-stream/i.test(ct)));
  if (!looksJs) return;
  st.jsUrls.add(d.url);
  const topUrl = tabUrls.get(d.tabId) || '';
  let filter;
  try {
    filter = ffWebRequest.filterResponseData(d.requestId);
  } catch {
    return;
  }
  const chunks = [];
  let size = 0;
  filter.ondata = (e) => {
    filter.write(e.data); // the page gets every byte, unchanged
    size += e.data.byteLength;
    if (size <= STREAM_MAX) chunks.push(e.data);
  };
  filter.onstop = () => {
    filter.close();
    if (size && size <= STREAM_MAX) saveStreamed(d, topUrl, ct, new Blob(chunks));
    else if (size) streamMissed(d, topUrl, ct);
  };
  filter.onerror = () => streamMissed(d, topUrl, ct);
}

async function saveStreamed(d, topUrl, ct, blob) {
  topUrl = topUrl || (await topUrlOf(d.tabId));
  const site = siteOf(topUrl);
  if (!site || !inScope(site, scope)) return;
  const text = await blob.text();
  if (!text) return;
  recording.get(d.tabId)?.bodyUrls.add(d.url);
  await save({ site, url: d.url, pageUrl: topUrl, kind: 'external', via: 'stream', method: d.method, status: d.statusCode, mime: ct, body: text });
}

/** The stream could not be read (too big, or cut off): list the URL and fetch it again. */
async function streamMissed(d, topUrl, ct) {
  topUrl = topUrl || (await topUrlOf(d.tabId));
  const site = siteOf(topUrl);
  if (!site || !inScope(site, scope)) return;
  await db.addUrls(site, [{ url: d.url, kind: 'external', via: 'stream', method: d.method, status: d.statusCode, mime: ct, pageUrl: topUrl }]);
  if (d.method === 'GET') queueFetch(site, d.url, topUrl, ct);
}

if (CAN_STREAM) {
  ffWebRequest.onHeadersReceived.addListener(onRecordedHeaders, { urls: ['<all_urls>'], types: ['script', 'xmlhttprequest', 'other'] }, ['blocking', 'responseHeaders']);
}

/* -------------------------------------------------------- PASSIVE: webRequest */

const recentFetch = new Map(); // `${site}|${url}` -> time of last re-fetch
const fetchSlot = limiter(4);
const REFETCH_AFTER = 10 * 60 * 1000;

function queueFetch(site, url, pageUrl, mime) {
  const k = `${site}|${url}`;
  const last = recentFetch.get(k);
  if (last && Date.now() - last < REFETCH_AFTER) return;
  recentFetch.set(k, Date.now());
  if (recentFetch.size > 20000) recentFetch.clear();
  fetchSlot(async () => {
    const res = await fetchAndStore({ site, url, pageUrl, mime });
    if (res.ok && res.isNew) bumpBadge(site);
  });
}

function header(headers, name) {
  const h = (headers || []).find((x) => x.name.toLowerCase() === name);
  return h ? h.value || '' : '';
}

chrome.webRequest.onCompleted.addListener(
  (d) => {
    if (fromExtension(d)) return; // our own re-fetches
    if (!isHttpUrl(d.url) || d.statusCode >= 400 || !d.statusCode) return;
    const ct = header(d.responseHeaders, 'content-type');
    const looksJs = d.type === 'script' || isJsMime(ct) || (isJsPath(d.url) && !/html|json|css|image|font/i.test(ct));
    if (!looksJs) return;
    onPassiveScript(d, ct);
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

async function onPassiveScript(d, ct) {
  await ready;
  if (!settings.passive) return;
  if (d.tabId >= 0 && recording.has(d.tabId)) return; // the recorder already has the exact bytes
  const topUrl = d.tabId >= 0 ? await topUrlOf(d.tabId) : initiatorOf(d);
  const site = siteOf(topUrl) || siteOf(initiatorOf(d));
  if (!site || !inScope(site, scope)) return;
  await db.addUrls(site, [{ url: d.url, kind: 'external', via: 'network', method: d.method, status: d.statusCode, mime: ct, pageUrl: topUrl }]);
  bumpBadge(site);
  if (d.method !== 'GET') {
    await db.markError(site, d.url, `${d.method} response: use Record mode to capture its exact body`);
    return;
  }
  // queueFetch re-checks a URL at most every 10 minutes, so a script whose
  // content changes after login is picked up as a new version.
  queueFetch(site, d.url, topUrl, ct);
}

/* ------------------------------------------------ API endpoints in traffic */

// Every fetch / XHR / sendBeacon / WebSocket / form POST a page makes is logged
// as an endpoint with its parameters (query, body, path IDs, custom headers).
// Pieces of one request arrive in three events, joined by requestId; writes are
// buffered and merged into IndexedDB about once a second.
// sendBeacon is a 'ping' in Chrome and a 'beacon' in Firefox.
const EP_TYPES = ['xmlhttprequest', 'ping', 'websocket', 'main_frame', 'sub_frame', ...(IS_FIREFOX ? ['beacon'] : [])];
const epPending = new Map(); // requestId -> { url, method, type, tabId, initiator, requestBody, headers, t }
const epQueue = new Map(); // endpoint id -> [observation]
let epQueued = 0;
let epTimer = null;

chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    if (fromExtension(d)) return; // our own fetches, other extensions
    if ((d.type === 'main_frame' || d.type === 'sub_frame') && d.method === 'GET') return; // page loads; form POSTs stay
    if (!/^(?:https?|wss?):/i.test(d.url)) return;
    if (epPending.has(d.requestId)) return; // a redirect: keep the request the page actually made
    if (epPending.size > 5000) {
      const old = Date.now() - 120000;
      for (const [id, p] of epPending) if (p.t < old) epPending.delete(id);
    }
    let body = d.requestBody;
    if (body && body.raw) body = { raw: body.raw.map((r) => (r.bytes ? { bytes: r.bytes.slice(0, 65536) } : r)) }; // don't hold big uploads
    const type = d.type === 'beacon' ? 'ping' : d.type;
    epPending.set(d.requestId, { url: d.url, method: d.method, type, tabId: d.tabId, initiator: initiatorOf(d), requestBody: body, t: Date.now() });
  },
  { urls: ['<all_urls>'], types: EP_TYPES },
  ['requestBody']
);

chrome.webRequest.onBeforeSendHeaders.addListener(
  (d) => {
    const p = epPending.get(d.requestId);
    if (p) p.headers = d.requestHeaders;
  },
  { urls: ['<all_urls>'], types: EP_TYPES },
  ['requestHeaders']
);

chrome.webRequest.onCompleted.addListener((d) => finishEndpoint(d.requestId, d.statusCode), { urls: ['<all_urls>'], types: EP_TYPES });
// A WebSocket stays open, so record it once the handshake is answered.
chrome.webRequest.onResponseStarted.addListener((d) => finishEndpoint(d.requestId, d.statusCode), { urls: ['<all_urls>'], types: ['websocket'] });
chrome.webRequest.onErrorOccurred.addListener((d) => finishEndpoint(d.requestId, 0), { urls: ['<all_urls>'], types: EP_TYPES });

async function finishEndpoint(requestId, status) {
  const p = epPending.get(requestId);
  if (!p) return;
  epPending.delete(requestId);
  await ready;
  if (!settings.passive && !recording.has(p.tabId)) return;
  const pageUrl = p.tabId >= 0 ? await topUrlOf(p.tabId) : p.initiator;
  const site = siteOf(pageUrl) || siteOf(p.initiator);
  if (!site || !inScope(site, scope)) return;
  let ep;
  try {
    ep = requestToEndpoint(p);
  } catch {
    return;
  }
  if (!ep) return;
  const id = endpointId(site, ep);
  if (!epQueue.has(id)) epQueue.set(id, []);
  epQueue.get(id).push({ site, ep, status, pageUrl: isHttpUrl(pageUrl) ? pageUrl : '', now: Date.now() });
  if (++epQueued >= 500) flushEndpoints();
  else if (!epTimer) epTimer = setTimeout(flushEndpoints, 1000);
}

async function flushEndpoints() {
  clearTimeout(epTimer);
  epTimer = null;
  if (!epQueue.size) return;
  const batch = new Map(epQueue);
  epQueue.clear();
  epQueued = 0;
  await db.putEndpoints(batch).catch((e) => console.warn('JSCollector endpoints', e));
}

/* ---------------------------------------------- content script: DOM + js.py */

async function onDomScan(msg, sender) {
  await ready;
  const tabId = sender.tab?.id;
  const topUrl = sender.tab?.url || msg.pageUrl;
  const site = siteOf(topUrl);
  if (!site || !inScope(site, scope)) return { ok: false };
  if (!settings.passive && !recording.has(tabId)) return { ok: false };

  for (const code of msg.inline || []) {
    await save({ site, url: '', pageUrl: msg.pageUrl, kind: 'inline', via: 'dom', body: code });
  }
  const refs = new Set((msg.srcs || []).filter(isHttpUrl));
  if (msg.html) for (const u of extractJsUrls(msg.html, msg.pageUrl)) refs.add(u);
  if (refs.size) {
    await db.addUrls(site, [...refs].map((url) => ({ url, kind: 'referenced', via: 'dom', pageUrl: msg.pageUrl })));
    bumpBadge(site);
  }
  return { ok: true };
}

/* ---------------------------------------------- ZIP: offscreen, or in place */

const pendingBlobs = new Map(); // downloadId -> blob URL (in the offscreen doc on Chrome)
let offscreenCreating = null;
let exportsRunning = 0;

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (contexts.length) return;
  if (!offscreenCreating) {
    offscreenCreating = chrome.offscreen
      .createDocument({ url: 'offscreen.html', reasons: ['BLOBS'], justification: 'Build the ZIP of captured JavaScript files.' })
      .finally(() => (offscreenCreating = null));
  }
  await offscreenCreating;
}

async function askOffscreen(msg) {
  // The offscreen page's listener may not be registered the instant it is created.
  for (let i = 0; ; i++) {
    try {
      return await chrome.runtime.sendMessage(msg);
    } catch (e) {
      if (i >= 20 || !/receiving end/i.test(e.message)) throw e;
      await sleep(100);
    }
  }
}

async function maybeCloseOffscreen() {
  if (!HAS_OFFSCREEN || exportsRunning || pendingBlobs.size) return;
  await chrome.offscreen.closeDocument().catch(() => {});
}

/** A blob: URL of the site's ZIP. A Chrome service worker cannot make one, so the offscreen page does. */
async function zipUrl(site) {
  if (HAS_OFFSCREEN) {
    await ensureOffscreen();
    return askOffscreen({ target: 'offscreen', type: 'build-zip', site });
  }
  const { entries, scripts, bytes, folder } = await buildEntries(site);
  const url = URL.createObjectURL(new Blob(createZip(entries), { type: 'application/zip' }));
  return { url, scripts, bytes, folder };
}

function revokeZipUrl(url) {
  if (HAS_OFFSCREEN) chrome.runtime.sendMessage({ target: 'offscreen', type: 'revoke', url }).catch(() => {});
  else URL.revokeObjectURL(url);
}

async function exportZip(site) {
  exportsRunning++;
  try {
    const res = await zipUrl(site);
    if (!res || res.error) throw new Error(res?.error || 'Could not build ZIP');
    if (!res.scripts) {
      revokeZipUrl(res.url);
      return { ok: false, error: 'Nothing captured for this site yet.' };
    }
    const filename = `JSCollector/${res.folder}_${timestamp()}.zip`;
    const downloadId = await chrome.downloads.download({ url: res.url, filename, conflictAction: 'uniquify', saveAs: false });
    pendingBlobs.set(downloadId, res.url);
    return { ok: true, downloadId, filename, scripts: res.scripts, bytes: res.bytes };
  } finally {
    exportsRunning--;
    maybeCloseOffscreen();
  }
}

chrome.downloads.onChanged.addListener((d) => {
  if (!pendingBlobs.has(d.id) || !d.state) return;
  if (d.state.current !== 'complete' && d.state.current !== 'interrupted') return;
  const url = pendingBlobs.get(d.id);
  pendingBlobs.delete(d.id);
  revokeZipUrl(url);
  setTimeout(maybeCloseOffscreen, 1000);
});

/* ---------------------------------------------------------------- messages */

async function status(tabId) {
  await ready;
  const url = tabId != null ? await topUrlOf(tabId) : '';
  const site = siteOf(url);
  const rows = site ? await db.siteMeta(site) : [];
  const withBody = rows.filter((r) => r.hasBody);
  return {
    site,
    url,
    recording: recording.has(tabId),
    recordingTabs: recording.size,
    attachable: isHttpUrl(url),
    inScope: inScope(site, scope),
    // Firefox lets people switch off "access your data for all websites"; nothing is captured then.
    hostAccess: await chrome.permissions.contains({ origins: ['<all_urls>'] }).catch(() => true),
    counts: {
      scripts: withBody.length,
      bytes: withBody.reduce((n, r) => n + (r.size || 0), 0),
      inline: withBody.filter((r) => r.kind === 'inline').length,
      dynamic: withBody.filter((r) => r.kind === 'dynamic').length,
      referenced: rows.filter((r) => !r.hasBody && !r.error).length,
      failed: rows.filter((r) => !r.hasBody && r.error).length,
    },
    settings,
  };
}

/* --------------------------------------------------------------- repeater */
// Replay one endpoint, by hand, from the dashboard. The request goes out with
// credentials: 'include', so the browser attaches whatever session it already
// has for that site, the same way it does for the page's own calls. The
// extension never reads, stores or rewrites a credential: headers the browser
// owns (Cookie, Host, Origin, Referer) cannot be set here, and the dashboard
// says so. Nothing from a repeat is written to the database.

const REPEAT_TIMEOUT = 30000;
const REPEAT_MAX_BODY = 512 * 1024;

function decodeBody(buf, contentType) {
  const bytes = new Uint8Array(buf);
  let nul = 0;
  for (const b of bytes.subarray(0, 1024)) if (b === 0) nul++;
  const textish = /text|json|xml|javascript|html|urlencoded|svg/i.test(contentType || '');
  if (nul && !textish) return { body: `(${bytes.length.toLocaleString()} bytes of ${contentType || 'binary'} data)`, truncated: false, binary: true };
  const cut = Math.min(bytes.length, REPEAT_MAX_BODY);
  const m = /charset=["']?([\w-]+)/i.exec(contentType || '');
  let out;
  try {
    out = new TextDecoder(m ? m[1] : 'utf-8', { fatal: false }).decode(bytes.subarray(0, cut));
  } catch {
    out = new TextDecoder('utf-8').decode(bytes.subarray(0, cut));
  }
  return { body: out, truncated: cut < bytes.length, binary: false };
}

// fetch() refuses to set a Cookie header. When the user types one into the
// Repeater, carry exactly that value on this one request, then stop. Chrome
// does it with a session rule scoped to the target URL; Firefox, which keeps
// blocking webRequest, rewrites the headers of that one request. The value is
// only what the user typed; nothing is read from the cookie jar.
const INJECT_RULE_ID = 1;
let injectFor = null; // Firefox: { url, inject } for the repeat in flight

if (CAN_STREAM) {
  ffWebRequest.onBeforeSendHeaders.addListener(
    (d) => {
      if (!injectFor || d.tabId !== -1 || d.url !== injectFor.url || !fromExtension(d)) return;
      const names = new Set(injectFor.inject.map(([n]) => n.toLowerCase()));
      const requestHeaders = d.requestHeaders.filter((h) => !names.has(h.name.toLowerCase()));
      for (const [name, value] of injectFor.inject) if (name && value !== '') requestHeaders.push({ name, value });
      return { requestHeaders };
    },
    { urls: ['<all_urls>'], types: ['xmlhttprequest'] },
    ['blocking', 'requestHeaders']
  );
}

async function setInjectRule(url, inject) {
  if (CAN_STREAM) {
    injectFor = { url, inject };
    return;
  }
  const requestHeaders = inject
    .filter(([name]) => name)
    .map(([name, value]) => (value === '' ? { header: name, operation: 'remove' } : { header: name, operation: 'set', value }));
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [INJECT_RULE_ID],
    addRules: [{ id: INJECT_RULE_ID, priority: 1, action: { type: 'modifyHeaders', requestHeaders }, condition: { urlFilter: url, tabIds: [-1] } }],
  });
}
async function clearInjectRule() {
  if (CAN_STREAM) injectFor = null;
  else await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [INJECT_RULE_ID] }).catch(() => {});
}

async function repeat(msg) {
  const { method = 'GET', url, headers = [], body = '', follow = true, inject = [] } = msg;
  if (!isHttpUrl(url)) return { ok: false, error: 'Only http:// and https:// can be sent.' };
  const init = {
    method,
    credentials: 'include', // the browser decides which cookies belong to this request
    redirect: follow ? 'follow' : 'manual',
    cache: 'no-store',
  };
  try {
    init.headers = new Headers(headers);
  } catch (e) {
    return { ok: false, error: `The browser rejected a header: ${e.message}` };
  }
  if (body && method !== 'GET' && method !== 'HEAD') init.body = body;
  const injecting = Array.isArray(inject) && inject.length > 0;
  const ctrl = new AbortController();
  init.signal = ctrl.signal;
  const timer = setTimeout(() => ctrl.abort(), REPEAT_TIMEOUT);
  const t0 = performance.now();
  try {
    if (injecting) await setInjectRule(url, inject);
    const res = await fetch(url, init);
    const buf = await res.arrayBuffer();
    const ms = Math.round(performance.now() - t0);
    const ct = res.headers.get('content-type') || '';
    const { body: text, truncated, binary } = decodeBody(buf, ct);
    return {
      ok: true,
      status: res.status,
      statusText: res.statusText,
      kind: res.type,
      headers: [...res.headers],
      body: text,
      truncated,
      binary,
      bytes: buf.byteLength,
      ms,
      finalUrl: res.url || url,
      redirected: res.redirected,
    };
  } catch (e) {
    const ms = Math.round(performance.now() - t0);
    if (ctrl.signal.aborted) return { ok: false, ms, error: `No response after ${REPEAT_TIMEOUT / 1000}s.` };
    return { ok: false, ms, error: e.message || String(e) };
  } finally {
    clearTimeout(timer);
    if (injecting) await clearInjectRule();
  }
}

async function handle(msg, sender) {
  switch (msg.type) {
    case 'cs-hello': {
      await ready;
      const site = siteOf(sender.tab?.url || msg.pageUrl);
      return { enabled: !!site && inScope(site, scope) && (settings.passive || recording.has(sender.tab?.id)) };
    }
    case 'cs-scan':
      return onDomScan(msg, sender);
    case 'status':
      return status(msg.tabId);
    case 'record-start':
      await ready;
      return startRecording(msg.tabId, { reload: !!msg.reload });
    case 'record-stop':
      await stopRecording(msg.tabId);
      return { ok: true };
    case 'export-zip':
      return exportZip(msg.site);
    case 'repeat':
      return repeat(msg);
    case 'refresh-badges': {
      const tabs = await chrome.tabs.query({});
      tabs.forEach((t) => refreshBadge(t.id, t.url));
      return { ok: true };
    }
    default:
      return { error: `unknown message ${msg.type}` };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'bg') return false;
  handle(msg, sender).then(sendResponse, (e) => sendResponse({ ok: false, error: e.message || String(e) }));
  return true;
});

// Handy from the service-worker console: JSC.startRecording(tabId), JSC.db.siteStats()
globalThis.JSC = { db, startRecording, stopRecording, exportZip, status, settings: () => settings, recordingTabs: () => [...recording.keys()] };
