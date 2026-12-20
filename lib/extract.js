// Port of js.py htmlParser()/extractUrls(): find JavaScript URLs referenced in
// HTML or inside JS bundles. This is what discovers lazy-loaded chunks that the
// page references but has not loaded yet.
//
// js.py's original URL regex has nested quantifiers (catastrophic backtracking
// on multi-MB bundles), so these patterns are linear-ish replacements that
// catch the same things: <script src>, <link href=*.js>, absolute URLs, and
// quoted relative paths ending in .js/.mjs/.cjs/.jsx.

import { isJsPath } from './util.js';

const EXT = String.raw`\.(?:m|c)?jsx?`;
const QUERY = String.raw`(?:\?[^\s"'\x60<>\\]{0,400})?`;

// https://cdn.x.com/a/b.js?v=1  and  //cdn.x.com/a.js
const ABS_RE = new RegExp(
  String.raw`(?:https?:)?\/\/[a-z0-9][a-z0-9.-]*(?::\d+)?\/[^\s"'\x60<>()\\{}|^]{0,600}?${EXT}${QUERY}(?=$|[\s"'\x60<>()\\{}|^#,;])`,
  'gi'
);
// "...something.js" inside quotes or backticks
const QUOTED_RE = new RegExp(String.raw`(["'\x60])([^"'\x60\s<>(){}\\]{1,400}?${EXT}${QUERY})\1`, 'g');
// src=foo.js  href='/a.js'  data-src="x.js"  (quoted or unquoted, like BeautifulSoup sees them)
const ATTR_RE = new RegExp(
  String.raw`\b(?:src|href|data-src|data-main)\s*=\s*(["']?)([^"'\s<>\x60]{1,600}?${EXT}${QUERY})\1(?=[\s>"'/]|$)`,
  'gi'
);

const MAX_RESULTS = 5000;

function unescapeSlashes(text) {
  return text.replace(/\\u002[fF]/g, '/').replace(/\\\//g, '/');
}

function looksBogus(c) {
  return (
    c.includes('${') ||
    c.includes('*') ||
    c.includes('node_modules/') ||
    /^webpack:/i.test(c) ||
    /^(?:data|blob|javascript|chrome|chrome-extension|about):/i.test(c)
  );
}

/**
 * @param {string} text      HTML or JavaScript source
 * @param {string} baseUrl   URL used to resolve relative references (page or script URL)
 * @param {object} [opts]
 * @param {string} [opts.altBase] extra base for bare relative paths ("static/x.js"):
 *        bundles usually mean "relative to the site root", not to the bundle's folder.
 * @returns {string[]} unique absolute http(s) URLs whose path ends in a JS extension
 */
export function extractJsUrls(text, baseUrl, opts = {}) {
  if (!text || !baseUrl) return [];
  const src = unescapeSlashes(String(text));
  const out = new Set();

  const add = (candidate, base) => {
    if (out.size >= MAX_RESULTS) return;
    try {
      const u = new URL(candidate, base);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
      u.hash = '';
      const s = u.href;
      if (isJsPath(s)) out.add(s);
    } catch {
      /* not a URL */
    }
  };

  const addRelative = (c, explicit) => {
    if (looksBogus(c)) return;
    if (/^(?:https?:)?\/\//i.test(c) || c.startsWith('/')) return add(c, baseUrl);
    if (c.startsWith('./') || c.startsWith('../')) return add(c, baseUrl);
    // Bare relative path: in HTML attributes it is page-relative; inside JS only
    // trust it when it has a folder in it ("static/js/1.chunk.js"), otherwise
    // words like "next.js" or "node.js" would turn into fake URLs.
    if (!explicit && !c.includes('/')) return;
    add(c, baseUrl);
    if (opts.altBase) add(c, opts.altBase);
  };

  for (const m of src.matchAll(ABS_RE)) add(m[0], baseUrl);
  for (const m of src.matchAll(ATTR_RE)) addRelative(m[2], true);
  for (const m of src.matchAll(QUOTED_RE)) addRelative(m[2], false);

  return [...out];
}
