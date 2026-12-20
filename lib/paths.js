// Map captured scripts to safe relative file paths:
//   https://cdn.x.com/js/app.js?v=3  ->  cdn.x.com/js/app~q1a2b3c4d.js
//   inline <script> on /login        ->  _inline/example.com_login~<sha8>.js
//   eval / new Function / no URL     ->  _dynamic/<sha8>.js
//   webpack:///./src/App.js          ->  _dynamic/webpack/src/App.js

import { fnv1a } from './util.js';

const BAD_CHARS = /[\u0000-\u001f\u007f<>:"/\\|?*]/g;
const JS_EXT = /^\.(?:m|c)?jsx?$/i;
const MAX_SEGMENT = 100;
const MAX_PATH = 220;

function splitExt(name) {
  const i = name.lastIndexOf('.');
  return i > 0 ? { base: name.slice(0, i), ext: name.slice(i) } : { base: name, ext: '' };
}

/** Make one path segment safe on macOS, Windows and Linux. */
export function cleanSegment(seg, max = MAX_SEGMENT) {
  let s = String(seg ?? '');
  try {
    s = decodeURIComponent(s);
  } catch {
    /* keep raw */
  }
  s = s.replace(BAD_CHARS, '_').replace(/^\.+/, (m) => '_'.repeat(m.length)).replace(/[. ]+$/, '_');
  if (!s) s = '_';
  if (/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$/i.test(s)) s = '_' + s; // Windows reserved names
  if (s.length > max) {
    const { base, ext } = splitExt(s);
    const e = ext.length <= 10 ? ext : '';
    s = base.slice(0, max - e.length - 9) + '~' + fnv1a(s) + e;
  }
  return s;
}

function finishFile(name, suffix) {
  let { base, ext } = splitExt(name);
  if (!JS_EXT.test(ext)) {
    base = name;
    ext = '.js';
  }
  return cleanSegment(base + (suffix || '') + ext.toLowerCase());
}

function pageSlug(url) {
  try {
    const u = new URL(url);
    const p = (u.hostname + u.pathname).replace(/\/+$/, '').replace(/\//g, '_');
    return cleanSegment(p, 80);
  } catch {
    return 'page';
  }
}

function clampPath(parts) {
  let path = parts.join('/');
  if (path.length <= MAX_PATH) return path;
  // Collapse the middle folders into one hashed folder.
  const file = parts[parts.length - 1];
  const head = parts[0];
  const middle = parts.slice(1, -1).join('/');
  path = [head, '_long~' + fnv1a(middle), file].join('/');
  return path.length <= MAX_PATH ? path : [head, '_long~' + fnv1a(middle), cleanSegment(file, 60)].join('/');
}

/**
 * Relative path (inside the site folder) for a captured script record.
 * @param {{url?:string, pageUrl?:string, kind?:string, sha?:string, id?:string}} rec
 */
export function scriptPath(rec) {
  const sha8 = (rec.sha || '').slice(0, 8) || fnv1a(rec.url || rec.id || '');

  if (rec.kind === 'inline') {
    return `_inline/${pageSlug(rec.pageUrl || rec.url || '')}~${sha8}.js`;
  }
  if (!rec.url) return `_dynamic/${sha8}.js`;

  let u;
  try {
    u = new URL(rec.url);
  } catch {
    return `_dynamic/${sha8}.js`;
  }

  if (u.protocol === 'http:' || u.protocol === 'https:') {
    const host = cleanSegment(u.port ? `${u.hostname}_${u.port}` : u.hostname);
    const raw = u.pathname.split('/').filter((s) => s && s !== '.');
    const dirs = raw.map((s) => (s === '..' ? '__' : cleanSegment(s)));
    const file = u.pathname.endsWith('/') || !dirs.length ? 'index' : raw[raw.length - 1];
    if (!(u.pathname.endsWith('/') || !dirs.length)) dirs.pop();
    const q = u.search ? '~q' + fnv1a(u.search) : '';
    return clampPath([host, ...dirs, finishFile(file, q)]);
  }

  if (u.protocol === 'blob:') return `_dynamic/blob~${sha8}.js`;
  if (u.protocol === 'data:') return `_dynamic/data~${sha8}.js`;

  // webpack://, ng://, vm://, file:// ... (usually from //# sourceURL=)
  const scheme = cleanSegment(u.protocol.replace(/:$/, '')) || 'other';
  const raw = (u.host + '/' + u.pathname).split('/').filter((s) => s && s !== '.');
  const dirs = raw.map((s) => (s === '..' ? '__' : cleanSegment(s)));
  const file = dirs.length ? raw[raw.length - 1] : sha8;
  dirs.pop();
  return clampPath(['_dynamic', scheme, ...dirs, finishFile(file, u.search ? '~q' + fnv1a(u.search) : '')]);
}

/** Insert a suffix before the extension: a/b.js + "~2" -> a/b~2.js */
export function withSuffix(path, suffix) {
  const slash = path.lastIndexOf('/');
  const dir = path.slice(0, slash + 1);
  const { base, ext } = splitExt(path.slice(slash + 1));
  return dir + base + suffix + ext;
}

export function siteFolder(site) {
  return cleanSegment(site || 'unknown');
}
