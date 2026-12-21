import { formatBytes } from './lib/util.js';

const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage({ target: 'bg', ...msg });

let tab = null;
let st = null;

// Firefox has no debugger bar and no eval capture: swap in its wording.
if (location.protocol === 'moz-extension:') document.querySelectorAll('[data-firefox]').forEach((el) => (el.textContent = el.dataset.firefox));

function setMsg(text, cls = '') {
  $('msg').textContent = text;
  $('msg').className = 'msg ' + cls;
}

function render() {
  const rec = st.recording;
  $('site').textContent = st.site || 'This page cannot be captured (not http/https)';
  $('site').classList.toggle('muted', !st.site);
  $('dot').classList.toggle('on', rec);
  $('n-scripts').textContent = st.counts.scripts;
  $('n-bytes').textContent = formatBytes(st.counts.bytes);
  $('n-refs').textContent = st.counts.referenced;

  $('record-label').textContent = rec ? 'Pause recording' : 'Record this tab';
  $('record').setAttribute('aria-label', rec ? 'Pause recording' : 'Start recording this tab');
  $('record').classList.toggle('on', rec);
  $('record').disabled = !st.attachable && !rec; // a recording tab can always be paused
  $('reload').disabled = rec;
  $('zip').disabled = !st.counts.scripts;
  if (st.site && !st.inScope) setMsg('This site is outside your scope (Settings), so nothing is captured.', 'err');
  $('grant').hidden = st.hostAccess !== false;
  if (st.hostAccess === false) setMsg('JSCollector is not allowed to read websites, so nothing is captured. Allow it, then reload the page.', 'err');

  const s = st.settings;
  $('s-passive').checked = s.passive;
  $('s-recordAll').checked = s.recordAll;
  $('s-popups').checked = s.autoRecordPopups;
  if (document.activeElement !== $('s-scope')) $('s-scope').value = s.scope || '';
}

async function refresh() {
  st = await send({ type: 'status', tabId: tab?.id });
  render();
}

async function saveSettings(patch) {
  const { settings = {} } = await chrome.storage.local.get('settings');
  await chrome.storage.local.set({ settings: { ...settings, ...patch } });
  setTimeout(refresh, 150);
}

function openDashboard(hash = '') {
  chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') + hash });
  window.close();
}

$('dashboard').onclick = () => openDashboard(st?.site ? `#site=${encodeURIComponent(st.site)}` : '');

$('settings-btn').onclick = () => {
  const panel = $('settings');
  panel.hidden = !panel.hidden;
  $('settings-btn').setAttribute('aria-expanded', String(!panel.hidden));
};

$('record').onclick = async () => {
  $('record').disabled = true;
  try {
    if (st.recording) {
      await send({ type: 'record-stop', tabId: tab.id });
      setMsg('Recording paused. Press play to continue.', 'ok');
    } else {
      const r = await send({ type: 'record-start', tabId: tab.id, reload: $('reload').checked });
      if (r && r.ok === false) throw new Error(r.error);
      setMsg('Recording. Log in, click around and scroll so lazy code loads.', 'ok');
    }
  } catch (e) {
    setMsg(e.message || String(e), 'err');
  }
  await refresh();
};

async function zip(site) {
  setMsg('Building ZIP…');
  const r = await send({ type: 'export-zip', site });
  if (!r || !r.ok) return setMsg(r?.error || 'Export failed', 'err');
  setMsg(`Saved ${r.scripts} files (${formatBytes(r.bytes)}) to Downloads/${r.filename}`, 'ok');
}
$('zip').onclick = () => zip(st.site);

// Must run straight from the click: browsers only show a permission prompt for a user action.
$('grant').onclick = async () => {
  const ok = await chrome.permissions.request({ origins: ['<all_urls>'] }).catch(() => false);
  setMsg(ok ? 'Access allowed. Reload the page to start capturing.' : 'Access was not allowed.', ok ? 'ok' : 'err');
  await refresh();
};

$('s-passive').onchange = (e) => saveSettings({ passive: e.target.checked });
$('s-recordAll').onchange = (e) => saveSettings({ recordAll: e.target.checked });
$('s-popups').onchange = (e) => saveSettings({ autoRecordPopups: e.target.checked });
$('s-scope').onchange = (e) => saveSettings({ scope: e.target.value });

(async () => {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await refresh();
  setInterval(refresh, 1500);
})();
