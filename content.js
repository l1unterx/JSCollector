// Runs in every frame. Does what js.py does, but on the live DOM after login /
// client-side rendering: collects <script src>, <link href=*.js>, inline
// <script> blocks, and the page HTML (incl. comments) for the URL regex sweep.
// Keeps watching for scripts injected later (lazy loading, SPA navigation).
(() => {
  if (window.__jscollectorLoaded) return;
  window.__jscollectorLoaded = true;

  const JS_TYPES =
    /^(?:|module|text\/javascript|application\/javascript|application\/x-javascript|text\/ecmascript|application\/ecmascript|text\/jscript|text\/babel|text\/jsx)$/i;
  const JS_PATH = /\.(?:m|c)?jsx?$/i;
  const seen = new WeakSet();
  let inline = [];
  let srcs = new Set();
  let timer = null;

  function collect(el) {
    if (seen.has(el)) return;
    seen.add(el);
    if (el.tagName === 'SCRIPT') {
      if (el.src) srcs.add(el.src);
      else if (JS_TYPES.test((el.getAttribute('type') || '').trim())) {
        const code = el.textContent;
        if (code && code.trim()) inline.push(code);
      }
    } else if (el.tagName === 'LINK' && el.href) {
      let path = '';
      try {
        path = new URL(el.href).pathname;
      } catch {
        return;
      }
      const rel = (el.getAttribute('rel') || '').toLowerCase();
      if (JS_PATH.test(path) || rel.includes('modulepreload') || (el.getAttribute('as') || '').toLowerCase() === 'script') {
        srcs.add(el.href);
      }
    }
  }

  function flush(html) {
    clearTimeout(timer);
    timer = null;
    if (!inline.length && !srcs.size && !html) return;
    const msg = { target: 'bg', type: 'cs-scan', pageUrl: location.href, html: html || '', inline, srcs: [...srcs] };
    inline = [];
    srcs = new Set();
    chrome.runtime.sendMessage(msg).catch(() => {});
  }

  function schedule() {
    if (!timer) timer = setTimeout(() => flush(''), 500);
  }

  function scanTree(node) {
    if (node.nodeType !== 1) return;
    if (node.tagName === 'SCRIPT' || node.tagName === 'LINK') collect(node);
    else if (node.firstElementChild) {
      for (const el of node.getElementsByTagName('script')) collect(el);
      for (const el of node.getElementsByTagName('link')) collect(el);
    }
  }

  async function start() {
    let res;
    try {
      res = await chrome.runtime.sendMessage({ target: 'bg', type: 'cs-hello', pageUrl: location.href });
    } catch {
      return;
    }
    if (!res || !res.enabled) return;

    document.querySelectorAll('script, link').forEach(collect);
    // Full HTML incl. comments: catches commented-out / templated script URLs, like js.py.
    flush(document.documentElement ? document.documentElement.outerHTML : '');

    new MutationObserver((mutations) => {
      for (const m of mutations) for (const n of m.addedNodes) scanTree(n);
      if (inline.length || srcs.size) schedule();
    }).observe(document.documentElement || document, { childList: true, subtree: true });

    window.addEventListener('pagehide', () => flush(''));
  }

  start();
})();
