// Service workers cannot create blob: URLs, so the ZIP is assembled here and
// the service worker hands the blob URL to chrome.downloads.

import { buildEntries } from './lib/export.js';
import { createZip } from './lib/zip.js';

const live = new Set();

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;

  if (msg.type === 'build-zip') {
    (async () => {
      const { entries, scripts, bytes, folder } = await buildEntries(msg.site);
      const blob = new Blob(createZip(entries), { type: 'application/zip' });
      const url = URL.createObjectURL(blob);
      live.add(url);
      return { url, scripts, bytes, folder, zipBytes: blob.size };
    })().then(sendResponse, (e) => sendResponse({ error: e.message || String(e) }));
    return true;
  }

  if (msg.type === 'revoke') {
    if (live.delete(msg.url)) URL.revokeObjectURL(msg.url);
    sendResponse({ ok: true });
    return false;
  }
  return false;
});
