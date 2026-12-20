import { formatBytes } from './lib/util.js';

const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage({ target: 'bg', ...msg });

let tab = null;
let st = null;

/** Icon buttons keep their label in a tooltip (data-tip) and in aria-label. */
function setTip(el, text) {
  el.dataset.tip = text;
  el.setAttribute('aria-label', text);
}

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

  setTip($('record'), rec ? 'Stop recording' : 'Record this tab');
  $('record').classList.toggle('on', rec);
  $('record').disabled = !st.attachable && !rec; // a recording tab can always be stopped
  $('reload').disabled = rec;
  $('zip').disabled = !st.counts.scripts;
  $('lazy').disabled = !st.counts.referenced && !st.counts.failed;
  $('lazy-n').textContent = st.counts.referenced || '';
  setTip($('lazy'), st.counts.referenced ? `Fetch ${st.counts.referenced} lazy refs…` : 'Fetch lazy refs…');
  if (st.site && !st.inScope) setMsg('This site is outside your scope (Settings), so nothing is captured.', 'err');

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

$('record').onclick = async () => {
  $('record').disabled = true;
  try {
    if (st.recording) {
      await send({ type: 'record-stop', tabId: tab.id });
      setMsg('Recording stopped.', 'ok');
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
$('zip-all').onclick = () => zip('*');
$('lazy').onclick = () => openDashboard(`#site=${encodeURIComponent(st.site)}&action=fetch`);

$('s-passive').onchange = (e) => saveSettings({ passive: e.target.checked });
$('s-recordAll').onchange = (e) => saveSettings({ recordAll: e.target.checked });
$('s-popups').onchange = (e) => saveSettings({ autoRecordPopups: e.target.checked });
$('s-scope').onchange = (e) => saveSettings({ scope: e.target.value });

(async () => {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await refresh();
  setInterval(refresh, 1500);
})();
