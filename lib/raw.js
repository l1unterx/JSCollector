// Raw HTTP request text for the endpoint Repeater: build one from an endpoint
// row, and parse an edited one back into the pieces fetch() needs.
//
// Pure functions, no chrome APIs, so this runs in Node tests as well as in the
// dashboard.
//
// The repeater never handles credentials itself. Cookies are attached by the
// browser (fetch with credentials: 'include'), which is why every header the
// browser owns is listed in BROWSER_HEADERS and dropped here with a note,
// rather than being passed through.

const REDACTED = '\u2039redacted\u203a';

/** Headers the browser sets for itself. fetch() refuses them; we drop and report. */
export const BROWSER_HEADERS = new Set([
  'host',
  'cookie',
  'cookie2',
  'origin',
  'referer',
  'content-length',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'expect',
  'te',
  'trailer',
  'date',
  'via',
  'dnt',
  'accept-encoding',
  'accept-charset',
  'http2-settings',
  'proxy-connection',
  'set-cookie',
]);

export function isBrowserHeader(name) {
  const n = String(name).toLowerCase();
  return BROWSER_HEADERS.has(n) || n.startsWith('proxy-') || n.startsWith('sec-');
}

// Headers fetch() refuses but the user may legitimately need to send verbatim
// when replaying a request (e.g. a Cookie / token they already hold, to test an
// endpoint as that identity). These are carried on the wire by a per-request
// declarativeNetRequest rule in the service worker — only the value the user
// typed, never anything read from the browser. Everything else in
// BROWSER_HEADERS stays the browser's to set.
export const INJECTABLE_HEADERS = new Set(['cookie']);

export function isInjectableHeader(name) {
  return INJECTABLE_HEADERS.has(String(name).toLowerCase());
}

/** A JS-only endpoint has no origin of its own: fall back to the site it was found on. */
export function originOf(row, site) {
  if (row && row.origin) return row.origin;
  const host = String(site || '').replace(/_(\d+)$/, ':$1');
  return host ? `https://${host}` : '';
}

const paramList = (row) => (row && row.params ? (typeof row.params.values === 'function' ? [...row.params.values()] : Object.values(row.params)) : []);
const example = (p) => (p && p.ex && p.ex.length && p.ex[0] !== REDACTED ? p.ex[0] : '');

function coerce(v) {
  if (v === '') return '';
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v === 'null') return null;
  if (/^-?\d+(\.\d+)?$/.test(v) && Math.abs(Number(v)) < Number.MAX_SAFE_INTEGER) return Number(v);
  return v;
}

/** Body parameter names are flattened ("user.email"): grow them back into an object. */
function skeleton(params) {
  const root = {};
  for (const p of params) {
    const parts = p.name.split('.');
    let o = root;
    for (let i = 0; i < parts.length - 1; i++) {
      if (typeof o[parts[i]] !== 'object' || o[parts[i]] === null) o[parts[i]] = {};
      o = o[parts[i]];
    }
    o[parts[parts.length - 1]] = coerce(example(p));
  }
  return JSON.stringify(root, null, 2);
}

function formBody(params) {
  return params.map((p) => `${encodeURIComponent(p.name)}=${encodeURIComponent(example(p))}`).join('&');
}

/** The path with {id}-style placeholders filled in from values we have seen. */
function fillPath(path, params) {
  let p = path || '/';
  for (const q of params) {
    const v = example(q);
    if (!v) continue;
    p = p.split(`{${q.name}}`).join(v);
  }
  return p;
}

/**
 * Raw HTTP/1.1 request text for one endpoint row, ready to edit and send.
 * Prefers the URL and body of a request actually seen in traffic.
 */
export function buildRequest(row, site) {
  const origin = originOf(row, site);
  const method = !row.method || row.method === 'WS' ? 'GET' : row.method;
  const params = paramList(row);
  const pick = (where) => params.filter((p) => p.in === where);

  let target = '';
  const sampleUrl = row.traffic && row.traffic.sample ? row.traffic.sample.url : '';
  if (sampleUrl) {
    try {
      const u = new URL(sampleUrl);
      target = u.pathname + u.search;
    } catch {
      /* fall through to the normalized path */
    }
  }
  if (!target) {
    const query = pick('query').map((p) => `${encodeURIComponent(p.name)}=${encodeURIComponent(example(p))}`);
    target = fillPath(row.path, pick('path')) + (query.length ? `?${query.join('&')}` : '');
  }

  const bodyParams = pick('body');
  const types = (row.traffic && row.traffic.bodyTypes) || [];
  const sampleBody = (row.traffic && row.traffic.sample && row.traffic.sample.body) || '';
  let body = '';
  let contentType = '';
  const sendsBody = method !== 'GET' && method !== 'HEAD' && (bodyParams.length || sampleBody || types.length);
  if (sendsBody) {
    if (types.includes('form') || types.includes('multipart')) {
      contentType = 'application/x-www-form-urlencoded';
      body = formBody(bodyParams);
    } else if (types.includes('text') && sampleBody) {
      contentType = 'text/plain';
      body = sampleBody;
    } else {
      contentType = 'application/json';
      let parsed = null;
      if (sampleBody) {
        try {
          parsed = JSON.parse(sampleBody);
        } catch {
          parsed = null; // the stored sample is clipped, so it may not parse
        }
      }
      body = parsed && typeof parsed === 'object' ? JSON.stringify(parsed, null, 2) : skeleton(bodyParams);
    }
  }

  const headers = [];
  let host = '';
  try {
    host = new URL(origin).host;
  } catch {
    /* no origin: the user types a Host line */
  }
  if (host) headers.push(['Host', host]);
  if (contentType) headers.push(['Content-Type', contentType]);
  headers.push(['Accept', contentType === 'application/json' ? 'application/json, text/plain, */*' : '*/*']);
  for (const p of pick('header')) headers.push([p.name, example(p)]);

  const head = [`${method} ${target || '/'} HTTP/1.1`, ...headers.map(([k, v]) => `${k}: ${v}`)].join('\n');
  return `${head}\n\n${body}`;
}

const clip = (s, n = 60) => (s.length > n ? `${s.slice(0, n)}…` : s);

/**
 * Parse edited raw request text.
 * Returns { method, url, headers, body, dropped, error }. `dropped` lists
 * headers the browser will set itself.
 */
export function parseRequest(text, fallbackOrigin = '') {
  const out = { method: 'GET', url: '', headers: [], body: '', dropped: [], inject: [], error: '' };
  const src = String(text || '').replace(/\r\n/g, '\n').replace(/^\n+/, '');
  if (!src.trim()) return { ...out, error: 'The request is empty.' };
  const split = src.indexOf('\n\n');
  const head = split < 0 ? src : src.slice(0, split);
  out.body = split < 0 ? '' : src.slice(split + 2);
  const lines = head.split('\n');
  const first = lines.shift().trim();

  const m = /^([A-Za-z][A-Za-z0-9_-]*)[ \t]+(\S+)(?:[ \t]+HTTP\/[\d.]+)?$/.exec(first);
  if (!m) return { ...out, error: `The first line should read like "GET /path HTTP/1.1", not "${clip(first)}".` };
  out.method = m[1].toUpperCase();
  const target = m[2];

  let host = '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const c = line.indexOf(':');
    if (c < 1) return { ...out, error: `"${clip(line.trim())}" is not a header. Headers read "Name: value".` };
    const name = line.slice(0, c).trim();
    const value = line.slice(c + 1).trim();
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) return { ...out, error: `"${clip(name)}" is not a valid header name.` };
    if (name.toLowerCase() === 'host') host = value;
    if (isInjectableHeader(name)) out.inject.push([name, value]);
    else if (isBrowserHeader(name)) out.dropped.push(name);
    else out.headers.push([name, value]);
  }

  let url = target;
  if (!/^https?:\/\//i.test(target)) {
    // "file:/…", "javascript:…": a scheme we cannot send, not a path.
    if (!target.startsWith('/') && /^[a-z][a-z0-9+.-]*:/i.test(target)) return { ...out, error: 'Only http:// and https:// can be sent.' };
    let base = '';
    if (host) {
      let scheme = 'https';
      try {
        scheme = new URL(fallbackOrigin).protocol.replace(':', '') || 'https';
      } catch {
        /* keep https */
      }
      base = `${scheme}://${host}`;
    } else base = fallbackOrigin;
    if (!base) return { ...out, error: 'No host: add a "Host:" header, or write the full URL on the first line.' };
    url = base.replace(/\/+$/, '') + (target.startsWith('/') ? target : `/${target}`);
  }
  let u;
  try {
    u = new URL(url);
  } catch {
    return { ...out, error: `"${clip(url)}" is not a URL.` };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ...out, error: 'Only http:// and https:// can be sent.' };
  out.url = u.href;

  if ((out.method === 'GET' || out.method === 'HEAD') && out.body.trim()) out.error = `${out.method} cannot carry a body. Remove it, or change the method.`;
  return out;
}

/** "HTTP/1.1 200 OK" style line for the response pane. */
export function statusLine(status, statusText) {
  return `HTTP ${status}${statusText ? ` ${statusText}` : ''}`;
}
