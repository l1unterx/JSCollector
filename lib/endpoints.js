// API endpoint discovery, from two sources:
//
//  1. Live traffic. The service worker turns every fetch / XHR / sendBeacon /
//     WebSocket / form POST the page makes into an observation
//     (requestToEndpoint) and merges it into IndexedDB (mergeEndpoint).
//  2. Captured JavaScript. extractEndpoints() scans a script for calls that send
//     requests: fetch(), XHR .open(), axios/jQuery-style .get()/.post(),
//     { url, method } config objects, WebSocket / EventSource / sendBeacon, plus
//     quoted paths that look like an API ("/api/...", "/v2/...", "/graphql").
//
// Pure functions only (no chrome.*), so Node can test them. Like extract.js, the
// regexes have no nested quantifiers and every forward scan has a length cap, so
// multi-MB bundles stay fast.

const ASSET_EXT = /\.(?:m?js|cjs|jsx|tsx?|css|s[ac]ss|less|map|png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|mp[34]|webm|ogg|wav|mov|avi|wasm)$/i;
// Path parts that mark a string as an API endpoint rather than a page route or asset.
const API_HINT = /(?:^|[/.])(?:api|apis|rest|graphql|gql|rpc|jsonrpc|ajax|xhr|auth|oauth2?|token|admin|internal|backend|services?|v\d{1,2}(?:\.\d{1,2})?)(?=$|[/?.#_-])/i;
const API_EXT = /\.(?:json|php|aspx?|ashx|asmx|jsp|do|action|cgi|svc)$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SENSITIVE = /pass(?:wd|word)?|pwd|secret|token|otp|cvv|cvc|card.?(?:num|no)|credit.?card|ssn|^pin$|api.?key|private.?key|session|cookie|authorization|csrf|xsrf|signature|jwt|bearer|credential|^code$/i;
const SECRET_VALUE = /^(?:Bearer\s|eyJ[\w-]{5,}\.[\w-]{5,}\.)/; // bearer tokens, JWTs
const JWT = /^[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}$/;
// Request headers every browser sends: not interesting as endpoint parameters.
const STD_HEADERS = new Set(
  'accept accept-encoding accept-language cache-control connection content-length content-type cookie host origin pragma referer user-agent upgrade-insecure-requests dnt priority if-none-match if-modified-since if-match if-unmodified-since range te upgrade purpose x-client-data'.split(
    ' '
  )
);

export const REDACTED = '‹redacted›';
export const MAX_EXAMPLES = 3;
const MAX_PARAMS = 150;
const MAX_FINDS = 1000; // distinct endpoints per script
const ARG_LIMIT = 1500; // how far a call's arguments are read

export const isAssetPath = (path) => ASSET_EXT.test(path || '');

function clip(v, n = 120) {
  let s = typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v);
  if (s == null) s = String(v);
  return s.length > n ? s.slice(0, n) + '…' : s;
}

/** Example value to keep for a parameter: passwords, tokens, keys and the like are never stored. */
export function redact(name, value) {
  if (SENSITIVE.test(name || '')) return REDACTED;
  return typeof value === 'string' && SECRET_VALUE.test(value) ? REDACTED : clip(value);
}

/* ------------------------------------------------------------ path shapes */

/**
 * Collapse IDs in a path so /users/1 and /users/2 are one endpoint.
 * "/users/42/posts/9f1c...-..." -> { path: "/users/{id}/posts/{uuid}", params: [["id","42"],["uuid","9f1c..."]] }
 */
/** What a path segment is, when it is a variable: id, uuid, hash or token (null for a plain name). */
function segmentKind(seg) {
  if (/^\d+$/.test(seg)) return 'id';
  if (UUID.test(seg)) return 'uuid';
  if (/^[0-9a-f]{16,}$/i.test(seg)) return 'hash';
  if (JWT.test(seg)) return 'token';
  if (seg.length >= 20 && /^[\w-]+$/.test(seg) && /\d/.test(seg) && /[a-z]/.test(seg) && /[A-Z]/.test(seg)) return 'token';
  return null;
}

// Hash and token segments can be secrets (reset links, signed URLs, API keys in the path): never stored.
const SECRET_SEGMENT = new Set(['hash', 'token']);

export function normalizePath(path) {
  const params = [];
  const segs = String(path || '/')
    .split('/')
    .map((seg) => {
      const name = segmentKind(seg);
      if (!name) return seg;
      params.push([name, SECRET_SEGMENT.has(name) ? REDACTED : seg]);
      return `{${name}}`;
    });
  let p = segs.join('/') || '/';
  if (p.length > 1) p = p.replace(/\/+$/, '') || '/';
  return { path: p, params };
}

/** Key used to match a path seen in traffic with the same path found in JS: placeholder names don't matter. */
export const pathKey = (path) => (String(path || '/').replace(/\{[^}]*\}/g, '{}').replace(/\/+$/, '') || '/');

/* ------------------------------------------------------- live requests */

function rawToText(raw, max = 65536) {
  const chunks = [];
  let n = 0;
  for (const r of raw) {
    if (!r || !r.bytes) return null; // a file upload, not text
    const b = new Uint8Array(r.bytes);
    chunks.push(b.subarray(0, max - n));
    n += Math.min(b.length, max - n);
    if (n >= max) break;
  }
  const all = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.length;
  }
  const text = new TextDecoder('utf-8').decode(all);
  return /[\u0000-\u0008\u000e-\u001f]/.test(text.slice(0, 512)) ? null : text;
}

function flattenJson(v, prefix, depth, out) {
  if (out.length >= MAX_PARAMS) return out;
  if (Array.isArray(v)) {
    const first = v.find((x) => x != null);
    if (first && typeof first === 'object' && depth < 3) flattenJson(first, `${prefix}[]`, depth + 1, out);
    else out.push({ name: prefix ? `${prefix}[]` : '[]', value: first === undefined ? '' : redact(prefix, first) });
  } else if (v && typeof v === 'object') {
    for (const [k, val] of Object.entries(v)) {
      const name = prefix ? `${prefix}.${k}` : k;
      if (val && typeof val === 'object' && depth < 3 && !SENSITIVE.test(k)) flattenJson(val, name, depth + 1, out);
      else out.push({ name, value: redact(k, val) });
      if (out.length >= MAX_PARAMS) break;
    }
  } else if (prefix) out.push({ name: prefix, value: redact(prefix, v) });
  return out;
}

function redactJson(v, depth = 0) {
  if (depth > 6 || v == null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.slice(0, 5).map((x) => redactJson(x, depth + 1));
  const o = {};
  for (const [k, val] of Object.entries(v)) o[k] = SENSITIVE.test(k) ? REDACTED : redactJson(val, depth + 1);
  return o;
}

const FORM_RE = /^[\w.\-[\]%+]{1,200}=[^&]*(?:&[\w.\-[\]%+]{1,200}=[^&]*)*$/;

/** Parameters inside a request body given as text (JSON, urlencoded form, or anything else). */
export function parseBodyText(text, contentType = '') {
  const t = String(text || '').trim();
  if (!t) return { type: '', params: [], sample: '' };
  if (/^[[{]/.test(t)) {
    try {
      const j = JSON.parse(t);
      return { type: 'json', params: flattenJson(j, '', 0, []), sample: clip(JSON.stringify(redactJson(j)), 600) };
    } catch {
      /* not JSON */
    }
  }
  if (/x-www-form-urlencoded/i.test(contentType) || (t.length < 65536 && FORM_RE.test(t))) {
    const params = [];
    for (const [name, value] of new URLSearchParams(t)) if (params.length < MAX_PARAMS) params.push({ name, value: redact(name, value) });
    return { type: 'form', params, sample: '' };
  }
  return { type: 'text', params: [], sample: clip(t, 300) };
}

/** webRequest requestBody -> { type, params: [{ name, value }], sample } */
export function parseRequestBody(rb, contentType = '') {
  if (!rb) return { type: '', params: [], sample: '' };
  if (rb.formData) {
    const params = Object.entries(rb.formData)
      .slice(0, MAX_PARAMS)
      .map(([name, values]) => ({ name, value: redact(name, Array.isArray(values) ? values[0] ?? '' : values) }));
    return { type: /multipart/i.test(contentType) ? 'multipart' : 'form', params, sample: '' };
  }
  if (rb.raw && rb.raw.length) {
    const text = rawToText(rb.raw);
    if (text == null) return { type: 'binary', params: [], sample: '' };
    return parseBodyText(text, contentType);
  }
  return { type: '', params: [], sample: '' };
}

const headerOf = (headers, name) => {
  const h = (headers || []).find((x) => x.name.toLowerCase() === name);
  return h ? h.value || '' : '';
};

/** A URL safe to store: no fragment, secret-looking query values and path segments replaced. */
export function redactUrl(url) {
  let c;
  try {
    c = new URL(url);
  } catch {
    return '';
  }
  c.hash = '';
  c.pathname = c.pathname
    .split('/')
    .map((seg) => (SECRET_SEGMENT.has(segmentKind(seg)) ? REDACTED : seg))
    .join('/');
  for (const [k, v] of [...c.searchParams]) if (redact(k, v) === REDACTED) c.searchParams.set(k, REDACTED);
  return clip(c.href.split(encodeURIComponent(REDACTED)).join(REDACTED), 600);
}

const VIA = { xmlhttprequest: 'fetch/xhr', ping: 'beacon', websocket: 'websocket', main_frame: 'form', sub_frame: 'form' };

/**
 * One request the page made -> endpoint observation, or null when it is not an endpoint (an asset GET, a data: URL...).
 * req: { url, method, type (webRequest resource type), requestBody, headers: [{ name, value }] }
 */
export function requestToEndpoint({ url, method = 'GET', type = '', requestBody, headers }) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!/^(?:https?|wss?):$/.test(u.protocol)) return null;
  method = type === 'websocket' ? 'WS' : String(method || 'GET').toUpperCase();
  if (method === 'GET' && isAssetPath(u.pathname)) return null;

  const { path, params: pathParams } = normalizePath(u.pathname);
  const params = pathParams.map(([name, value]) => ({ in: 'path', name, value }));
  for (const [name, value] of u.searchParams) if (params.length < MAX_PARAMS) params.push({ in: 'query', name, value: redact(name, value) });
  const contentType = headerOf(headers, 'content-type');
  const body = parseRequestBody(requestBody, contentType);
  for (const p of body.params) params.push({ in: 'body', name: p.name, value: p.value });
  for (const h of headers || []) {
    const n = h.name.toLowerCase();
    if (STD_HEADERS.has(n) || n.startsWith('sec-') || n.startsWith(':')) continue;
    params.push({ in: 'header', name: h.name, value: redact(n, h.value) });
  }
  return {
    method,
    origin: u.origin,
    path,
    via: VIA[type] || type || 'request',
    params,
    bodyType: body.type,
    sample: { url: redactUrl(u.href), body: body.sample },
  };
}

export const endpointId = (site, ep) => `${site}|${ep.method} ${ep.origin}${ep.path}`;

const addUnique = (list, v, max) => {
  if (v !== '' && v != null && !list.includes(v) && list.length < max) list.push(v);
};

/** Fold one observation into the stored record for its endpoint (rec may be undefined). */
export function mergeEndpoint(rec, ep, { site, status = 0, pageUrl = '', now = Date.now() } = {}) {
  if (!rec) {
    rec = { id: endpointId(site, ep), site, method: ep.method, origin: ep.origin, path: ep.path, via: [], statuses: [], hits: 0, params: {}, bodyTypes: [], sample: null, pageUrl: '', firstSeen: now, lastSeen: now };
  }
  rec.hits = (rec.hits || 0) + 1;
  rec.lastSeen = now;
  if (status) {
    rec.status = status;
    addUnique(rec.statuses, status, 6);
  }
  addUnique(rec.via, ep.via, 6);
  addUnique(rec.bodyTypes, ep.bodyType, 4);
  if (pageUrl) rec.pageUrl = redactUrl(pageUrl);
  if (ep.sample && (!rec.sample || ep.sample.body || !rec.sample.body)) rec.sample = ep.sample;
  for (const p of ep.params) {
    const k = `${p.in}:${p.name}`;
    let e = rec.params[k];
    if (!e) {
      if (Object.keys(rec.params).length >= MAX_PARAMS) continue;
      e = rec.params[k] = { in: p.in, name: p.name, ex: [] };
    }
    addUnique(e.ex, p.value, p.name === 'operationName' ? 40 : MAX_EXAMPLES); // GraphQL: one URL, many operations
  }
  return rec;
}

/* ------------------------------------------------------ static JS scan */

function skipString(src, i, q, limit) {
  for (let j = i + 1; j < limit; j++) {
    const c = src[j];
    if (c === '\\') j++;
    else if (c === q || c === '\n') return j;
  }
  return limit;
}

function skipTemplate(src, i, limit) {
  for (let j = i + 1; j < limit; j++) {
    const c = src[j];
    if (c === '\\') j++;
    else if (c === '`') return j;
    else if (c === '$' && src[j + 1] === '{') j = scan(src, j + 2, limit, '');
  }
  return limit;
}

/**
 * Walk forward from i, skipping strings, template literals and bracketed groups.
 * Returns the index of the first depth-0 char in `stops`, of an unmatched closing
 * bracket, or `limit`. (Regex literals are not recognised; the cap bounds the damage.)
 */
function scan(src, i, limit, stops) {
  let depth = 0;
  for (; i < limit; i++) {
    const c = src[i];
    if (c === '"' || c === "'") i = skipString(src, i, c, limit);
    else if (c === '`') i = skipTemplate(src, i, limit);
    else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (!depth) return i;
      depth--;
    } else if (!depth && stops.includes(c)) return i;
  }
  return limit;
}

/** Arguments of a call whose "(" ends at i: { args: [text], end }. */
function readArgs(src, i, max = 3, limit = Math.min(src.length, i + ARG_LIMIT)) {
  const args = [];
  let start = i;
  while (args.length < max) {
    const j = scan(src, start, limit, ',');
    if (j >= limit) return { args, end: limit, cut: true };
    args.push(src.slice(start, j));
    if (src[j] !== ',') return { args, end: j };
    start = j + 1;
  }
  return { args, end: start };
}

function splitTop(expr, sep) {
  const out = [];
  let start = 0;
  while (start <= expr.length) {
    const j = scan(expr, start, expr.length, sep);
    out.push(expr.slice(start, j));
    if (j >= expr.length || expr[j] !== sep) break;
    start = j + 1;
  }
  return out;
}

const unescapeJs = (s) =>
  s
    .replace(/\\u002[fF]/g, '/')
    .replace(/\\x2[fF]/g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/\\[nrt]/g, '')
    .replace(/\\(.)/g, '$1');

/** A readable name for the variable part of a URL: `e.userId` -> userId, minified `t` -> param. */
function phName(expr) {
  const e = String(expr)
    .trim()
    .replace(/^(?:encodeURIComponent|encodeURI|String|Number|parseInt)\s*\(/, '')
    .replace(/\)\s*$/, '');
  const m = /([A-Za-z_$][\w$]*)\s*$/.exec(e);
  const n = m ? m[1] : '';
  return n.length > 1 && !/^(?:this|void|null|undefined|toString|length)$/.test(n) ? n : 'param';
}

function templateParts(body) {
  const parts = [];
  let lit = '';
  for (let j = 0; j < body.length; j++) {
    const c = body[j];
    if (c === '\\') {
      lit += body.slice(j, j + 2);
      j++;
    } else if (c === '$' && body[j + 1] === '{') {
      const end = scan(body, j + 2, body.length, '');
      parts.push({ lit: unescapeJs(lit) }, { ph: phName(body.slice(j + 2, end)) });
      lit = '';
      j = end;
    } else lit += c;
  }
  parts.push({ lit: unescapeJs(lit) });
  return parts;
}

/** JS expression -> [{ lit } | { ph }]: string literals, template literals, + and .concat() chains. */
function exprParts(expr, depth = 0) {
  const parts = [];
  if (depth > 3) return [{ ph: 'param' }];
  for (let p of splitTop(expr, '+')) {
    p = p.trim();
    if (!p) continue;
    let m;
    if (p[0] === '"' || p[0] === "'") {
      const e = skipString(p, 0, p[0], p.length);
      parts.push({ lit: unescapeJs(p.slice(1, e)) });
      // Babel turns `/a/${x}/b` into "/a/".concat(x, "/b"), sometimes chained.
      let rest = p.slice(e + 1);
      while ((m = /^\s*\.concat\s*\(/.exec(rest))) {
        const { args, end } = readArgs(rest, m[0].length, 8, rest.length);
        for (const a of args) parts.push(...exprParts(a, depth + 1));
        rest = rest.slice(end + 1);
      }
    } else if (p[0] === '`') {
      parts.push(...templateParts(p.slice(1, skipTemplate(p, 0, p.length))));
    } else if (p[0] === '(') {
      parts.push(...exprParts(p.slice(1, scan(p, 1, p.length, '')), depth + 1));
    } else if ((m = /^new\s+(?:URL|Request)\s*\(/.exec(p))) {
      const { args } = readArgs(p, m[0].length, 1, p.length);
      parts.push(...(args[0] ? exprParts(args[0], depth + 1) : [{ ph: 'param' }]));
    } else parts.push({ ph: phName(p) });
  }
  return parts;
}

/**
 * Expression -> URL pattern like "/api/users/{id}?page={page}", or null when it has no
 * literal text, or does not look like a URL. strict: also needs a leading "/" or a scheme.
 */
function exprToUrl(expr, strict) {
  if (!expr || !/["'`]/.test(expr)) return null;
  const parts = exprParts(expr);
  if (!parts.some((p) => p.lit)) return null;
  let s = '';
  for (const p of parts) {
    if (p.lit) s += p.lit;
    else if (p.ph && !s.endsWith('}')) s += `{${p.ph}}`; // two variables in a row -> one placeholder
  }
  s = s.trim();
  // A leading variable is a base URL ("" + apiBase + "/users"): keep the path.
  const base = /^\{[\w$]+\}(?=[/A-Za-z])/.exec(s);
  if (base) {
    s = s.slice(base[0].length);
    if (s[0] !== '/') s = '/' + s;
  }
  if (!s || /[\s<>"'`\\]/.test(s) || /^(?:data|blob|javascript|about|chrome|chrome-extension|mailto|tel):/i.test(s)) return null;
  if (/^\{[^}]*\}$/.test(s) || s === '/' || s.startsWith('#')) return null;
  const abs = /^(?:(?:https?|wss?):)?\/\/[\w.{}-]+/i.test(s);
  if (!abs && /^[a-z][\w+.-]*:/i.test(s)) return null; // some other scheme
  if (strict && !abs && s[0] !== '/') return null;
  return s;
}

/** "https://api.x.com/v1/u/{id}?a=1&b={b}" -> { origin, path, query: [names] } */
function splitUrl(pattern) {
  let origin = '';
  let rest = pattern;
  const m = /^(?:((?:https?|wss?)):)?\/\/([^/?#]+)(.*)$/i.exec(pattern);
  if (m) {
    origin = `${(m[1] || 'https').toLowerCase()}://${m[2].toLowerCase()}`;
    rest = m[3] || '/';
  } else if (rest[0] !== '/') rest = '/' + rest;
  const h = rest.indexOf('#');
  if (h >= 0) rest = rest.slice(0, h);
  const q = rest.indexOf('?');
  const path = q < 0 ? rest : rest.slice(0, q);
  const query = [];
  if (q >= 0) {
    for (const pair of rest.slice(q + 1).split('&')) {
      const name = pair.split('=')[0];
      if (name && !/^\{.*\}$/.test(name)) query.push(name);
    }
  }
  return { origin, path: path || '/', query };
}

/** Top-level keys of the object literal starting at src[i] === "{" (nested ones as a.b, two levels). */
function objectKeys(src, i, limit, prefix = '', depth = 0, out = []) {
  let j = i + 1;
  while (j < limit && out.length < 60) {
    while (j < limit && /\s/.test(src[j])) j++;
    const c = src[j];
    if (c === '}' || j >= limit) return j;
    if (c === ',') {
      j++;
      continue;
    }
    let key = null;
    if (src.startsWith('...', j)) {
      j = scan(src, j + 3, limit, ',');
      continue;
    } else if (c === '"' || c === "'") {
      const e = skipString(src, j, c, limit);
      key = src.slice(j + 1, e);
      j = e + 1;
    } else if (c === '[') {
      j = scan(src, j + 1, limit, '') + 1; // computed key: name unknown
    } else {
      const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(j, j + 80));
      if (!m) return j;
      key = m[0];
      j += key.length;
    }
    while (j < limit && /\s/.test(src[j])) j++;
    if (src[j] === ':') {
      j++;
      while (j < limit && /\s/.test(src[j])) j++;
      if (src[j] === '{' && depth < 1 && key) j = objectKeys(src, j, limit, `${prefix}${key}.`, depth + 1, out) + 1;
      else {
        if (key) out.push(prefix + key);
        j = scan(src, j, limit, ',');
      }
    } else if (src[j] === '(') {
      j = scan(src, scan(src, j + 1, limit, '') + 1, limit, ','); // method shorthand: skip it
    } else if (key) out.push(prefix + key); // shorthand { a, b }
  }
  return j;
}

/** Keys of the object a body/data/params/headers value is built from: {..}, JSON.stringify({..}), new URLSearchParams({..}). */
function valueKeys(src, i, limit) {
  const m = /^\s*(?:JSON\.stringify\s*\(\s*|new\s+(?:URLSearchParams|Headers)\s*\(\s*|[A-Za-z_$][\w$.]*\.stringify\s*\(\s*)?\{/.exec(src.slice(i, i + 60));
  if (!m) return [];
  const out = [];
  objectKeys(src, i + m[0].length - 1, limit, '', 0, out);
  return out;
}

/** Look for `key: <value>` inside an options object's text and return what follows it. */
function optionKeys(opts, names) {
  const re = new RegExp(String.raw`(?:^|[{,\s])["']?(?:${names})["']?\s*:`, 'g');
  const m = re.exec(opts);
  return m ? valueKeys(opts, m.index + m[0].length, opts.length) : [];
}

const METHOD_KEY = /(?:^|[{,\s])["']?method["']?\s*:/;

function optionMethod(text) {
  const m = /(?:^|[{,\s])["']?(?:method|type)["']?\s*:\s*(["'`])(get|post|put|patch|delete|head|options)\1/i.exec(text);
  return m ? m[2].toUpperCase() : '';
}

const CALL_RE =
  /\bfetch\s*\(|\.open\s*\(\s*(["'`])(get|post|put|patch|delete|head|options)\1\s*,|\.(get|post|put|patch|delete|head|options|getJSON)\s*\(|\bnew\s+(WebSocket|EventSource)\s*\(|\bsendBeacon\s*\(|\burl["']?\s*:/gi;
// A string literal that starts like a URL or path: "/x", "https://x", `${base}/x`
const PATH_START_RE = /["'`](?=\/[^/\s"'`]|(?:https?|wss?):\/\/|\/\/[\w-]|\$\{[\w$.]{1,60}\}\/)/g;

function snippetAt(src, i) {
  return src
    .slice(Math.max(0, i - 20), i + 200)
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Endpoints referenced in a script, one entry per method + URL + kind of call.
 * Returns [{ method ('' if unknown), origin, path, via, params: [{ in, name }], count, at, snippet }]
 * (at / snippet: the first place it occurs)
 */
export function extractEndpoints(text) {
  const src = String(text || '');
  const finds = [];
  const seen = new Map();
  const covered = []; // [start, end] of call arguments already handled, so the string pass skips them
  const add = (url, method, via, at, extra = {}) => {
    if (!url || finds.length >= MAX_FINDS) return;
    const { origin, path, query } = splitUrl(url);
    if (isAssetPath(path) && method !== 'POST') return;
    const { path: norm } = normalizePath(path);
    const params = [];
    for (const m of norm.matchAll(/\{([^}]+)\}/g)) params.push({ in: 'path', name: m[1] });
    for (const name of query) params.push({ in: 'query', name });
    for (const name of extra.query || []) params.push({ in: 'query', name });
    for (const name of extra.body || []) params.push({ in: 'body', name });
    for (const name of extra.headers || []) if (!STD_HEADERS.has(name.toLowerCase())) params.push({ in: 'header', name });
    const k = `${method}|${origin}|${norm}|${via}`;
    const prev = seen.get(k);
    if (prev) {
      prev.count++;
      for (const p of params) if (!prev.params.some((q) => q.in === p.in && q.name === p.name)) prev.params.push(p);
      return;
    }
    const f = { method, origin, path: norm, via, params, count: 1, at, snippet: snippetAt(src, at) };
    seen.set(k, f);
    finds.push(f);
  };

  CALL_RE.lastIndex = 0;
  let m;
  while ((m = CALL_RE.exec(src)) && finds.length < MAX_FINDS) {
    const after = m.index + m[0].length;
    const head = m[0].toLowerCase();
    let { args, end } = { args: [], end: after };
    if (head.startsWith('fetch')) {
      ({ args, end } = readArgs(src, after, 2));
      const url = exprToUrl(args[0], false);
      if (url) {
        const opts = (args[1] || '').trim();
        // No options, or options without a method key: fetch() sends GET. A computed method stays unknown.
        const method = !opts ? 'GET' : optionMethod(opts) || (opts[0] === '{' && !METHOD_KEY.test(opts) ? 'GET' : '');
        add(url, method, 'fetch', m.index, { body: optionKeys(opts, 'body'), headers: optionKeys(opts, 'headers') });
      }
    } else if (m[2]) {
      ({ args, end } = readArgs(src, after, 1));
      add(exprToUrl(args[0], false), m[2].toUpperCase(), 'xhr', m.index);
    } else if (m[3]) {
      ({ args, end } = readArgs(src, after, 2));
      const url = exprToUrl(args[0], true);
      if (url) {
        const verb = m[3].toLowerCase() === 'getjson' ? 'GET' : m[3].toUpperCase();
        const second = (args[1] || '').trim();
        const extra = {};
        if (verb === 'GET' || verb === 'DELETE' || verb === 'HEAD') extra.query = optionKeys(second, 'params');
        else if (second[0] === '{' || /^(?:JSON\.stringify|new\s+URLSearchParams)/.test(second)) extra.body = valueKeys(second, 0, second.length);
        add(url, verb, `.${m[3]}()`, m.index, extra);
      }
    } else if (m[4]) {
      ({ args, end } = readArgs(src, after, 1));
      const ws = m[4].toLowerCase() === 'websocket';
      add(exprToUrl(args[0], false), ws ? 'WS' : 'GET', ws ? 'websocket' : 'eventsource', m.index);
    } else if (head.startsWith('sendbeacon')) {
      ({ args, end } = readArgs(src, after, 2));
      add(exprToUrl(args[0], false), 'POST', 'beacon', m.index, { body: args[1] ? valueKeys(args[1], 0, args[1].length) : [] });
    } else {
      // { url: "...", method: "POST", data: {...} }: axios(config), $.ajax(config), custom clients
      ({ args, end } = readArgs(src, after, 1));
      const url = exprToUrl(args[0], true);
      if (url) {
        const win = src.slice(Math.max(0, m.index - 300), Math.min(src.length, after + 600));
        const rel = m.index - Math.max(0, m.index - 300);
        const tail = win.slice(rel);
        add(url, optionMethod(tail) || optionMethod(win), 'config', m.index, {
          body: optionKeys(tail, 'data|body'),
          query: optionKeys(tail, 'params'),
          headers: optionKeys(tail, 'headers'),
        });
      }
    }
    covered.push([m.index, end]);
  }

  // Quoted strings that look like API paths, outside the calls above. The whole
  // expression is read, so "/api/u/" + id + "/posts" and .concat() chains come out whole.
  // Ranges in `covered` are sorted by start and either nested or disjoint, so one pointer is enough.
  PATH_START_RE.lastIndex = 0;
  let c = 0;
  while ((m = PATH_START_RE.exec(src)) && finds.length < MAX_FINDS) {
    const at = m.index;
    while (c < covered.length && covered[c][1] < at) c++;
    if (c < covered.length && covered[c][0] <= at && at <= covered[c][1]) continue;
    const limit = Math.min(src.length, at + ARG_LIMIT);
    const exprEnd = scan(src, at, limit, ',;?:');
    if (exprEnd < limit) PATH_START_RE.lastIndex = exprEnd; // don't report the pieces of a concatenation again
    const url = exprToUrl(src.slice(at, exprEnd), true);
    if (!url) continue;
    const { path } = splitUrl(url);
    if (!API_HINT.test(path) && !API_EXT.test(path)) continue;
    add(url, '', 'string', at);
  }
  return finds;
}

/* ------------------------------------------------------ combining both */

const SAME_SITE = (origin, site) => {
  if (!origin) return true; // relative path: the site's own
  const host = origin.replace(/^[a-z]+:\/\//, '').replace(/:\d+$/, '');
  const base = String(site || '').replace(/_\d+$/, '');
  const root = (h) => h.split('.').slice(-2).join('.');
  return host === base || root(host) === root(base);
};
export const isSameSite = SAME_SITE;

/**
 * Merge stored traffic records with endpoints found in scripts into display rows:
 * { key, method, origin, path, params: Map(key -> { in, name, ex: [], from: Set }), traffic, js: [{ file, via, snippet }] }
 * A JS find joins a traffic row with the same path (and method / origin when the JS knows them).
 */
export function combineEndpoints(traffic, jsFinds) {
  const rows = [];
  const byPath = new Map();
  const index = (row) => {
    const k = pathKey(row.path);
    if (!byPath.has(k)) byPath.set(k, []);
    byPath.get(k).push(row);
  };
  const addParam = (row, p, from, ex = []) => {
    const k = `${p.in}:${p.name}`;
    let e = row.params.get(k);
    if (!e) row.params.set(k, (e = { in: p.in, name: p.name, ex: [], from: new Set() }));
    e.from.add(from);
    for (const v of ex) addUnique(e.ex, v, 40);
  };
  for (const r of traffic) {
    const row = { key: r.id, method: r.method, origin: r.origin, path: r.path, params: new Map(), traffic: r, js: [] };
    for (const p of Object.values(r.params || {})) addParam(row, p, 'traffic', p.ex);
    rows.push(row);
    index(row);
  }
  const jsRows = new Map();
  const attach = (row, f) => {
    if (row.js.length < 50) row.js.push({ file: f.file, via: f.via, snippet: f.snippet });
    row.jsCount = (row.jsCount || 0) + 1;
    for (const p of f.params) addParam(row, p, 'js');
  };
  // Finds with a known method first, so a method-less string can join any of them.
  const sorted = [...jsFinds].sort((a, b) => (a.method ? 0 : 1) - (b.method ? 0 : 1));
  for (const f of sorted) {
    const cands = (byPath.get(pathKey(f.path)) || []).filter(
      (row) => (!f.origin || !row.origin || row.origin === f.origin) && (!f.method || row.method === f.method) && (row.traffic || !f.method)
    );
    if (cands.length) {
      cands.forEach((row) => attach(row, f));
      continue;
    }
    const k = `${f.method}|${f.origin}|${pathKey(f.path)}`;
    let row = jsRows.get(k);
    if (!row) {
      row = { key: `js|${k}`, method: f.method, origin: f.origin, path: f.path, params: new Map(), traffic: null, js: [] };
      jsRows.set(k, row);
      rows.push(row);
      index(row);
    }
    attach(row, f);
  }
  return rows;
}
