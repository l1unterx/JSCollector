// Small shared helpers. Pure functions only, so they work in the service
// worker, extension pages, the offscreen document and Node (for tests).

export const JS_EXT_RE = /\.(?:m|c)?jsx?$/i; // .js .mjs .cjs .jsx

/** Port of js.py validateJS(): true when the URL path ends with a JS extension. */
export function isJsPath(url) {
  try {
    return JS_EXT_RE.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** True for any JavaScript MIME type (text/javascript, application/x-javascript, ...). */
export function isJsMime(mime) {
  return !!mime && /(?:java|ecma)script|jscript|livescript/i.test(mime);
}

/** Port of js.py isAbsolute(): http(s) URL with a host. */
export function isHttpUrl(url) {
  return typeof url === 'string' && /^https?:\/\/[^/]/i.test(url);
}

/** The "site" a script belongs to: the hostname of the top-level page (plus port). */
export function siteOf(url) {
  if (!isHttpUrl(url)) return '';
  try {
    const u = new URL(url);
    return u.port ? `${u.hostname}_${u.port}` : u.hostname;
  } catch {
    return '';
  }
}

/** "example.com, *.target.io\nhttps://foo.bar/x" -> ["example.com", "target.io", "foo.bar"] */
export function parseScope(text) {
  return String(text || '')
    .split(/[\s,;]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .map((s) => s.replace(/^[a-z]+:\/\//, '').replace(/[/:].*$/, '').replace(/^\*?\.+/, ''))
    .filter(Boolean);
}

/** Empty scope means "everything". A pattern matches the host and all its subdomains. */
export function inScope(site, patterns) {
  if (!site) return false;
  if (!patterns || !patterns.length) return true;
  const host = site.replace(/_\d+$/, '').toLowerCase();
  return patterns.some((p) => host === p || host.endsWith('.' + p));
}

/** Fast non-crypto 32-bit hash (FNV-1a) as 8 hex chars; used for short file-name suffixes. */
export function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function byteLength(text) {
  return new TextEncoder().encode(text).length;
}

export function formatBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n < 10 && i ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
}

/** 2026-12-20_14-05-09 (no colons: they are invalid in Windows/Chrome download names). */
export function timestamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Run at most `n` async jobs at once. Returns a function that queues a job. */
export function limiter(n) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= n || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => {
        active--;
        next();
      });
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      next();
    });
}
