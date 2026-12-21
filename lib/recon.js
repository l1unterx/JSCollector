// Information gathering: scan already-captured text (downloaded JS, plus the
// endpoint list) for the things a tester wants early — hosts and new domains,
// IP addresses, emails, API keys and other secrets, and hardcoded credentials
// or default username/password pairs.
//
// Pure functions, no chrome or DOM, so this runs in Node tests and in the
// dashboard. It only reads text that was already collected; it never fetches,
// stores or sends anything. Matches are regex-based, so expect some noise —
// this is a lead list to verify by hand, not proof.

import { isSameSite } from './endpoints.js';

const CAP = 500; // most distinct values kept per category, to bound the report
const VAL_MAX = 160; // longest value stored (a JWT or key can be long)

// Named secret shapes. Order matters only for display. Each is linear (no
// nested quantifiers) so scanning stays fast on large minified bundles.
const SECRETS = [
  ['AWS access key id', /\bAKIA[0-9A-Z]{16}\b/g],
  ['AWS secret access key', /\baws.{0,20}?(?:secret|private).{0,20}?["'`\s:=]+([A-Za-z0-9/+]{40})\b/gi, 1],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ['Google OAuth token', /\bya29\.[0-9A-Za-z_-]{20,}/g],
  ['Slack token', /\bxox[baprs]-[0-9A-Za-z-]{10,}/g],
  ['Slack webhook', /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_/+-]+/g],
  ['GitHub token', /\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{36}\b/g],
  ['GitHub fine-grained token', /\bgithub_pat_[0-9A-Za-z_]{80,}\b/g],
  ['GitLab token', /\bglpat-[0-9A-Za-z_-]{20}\b/g],
  ['Stripe secret key', /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}\b/g],
  ['Stripe publishable key', /\bpk_live_[0-9A-Za-z]{20,}\b/g],
  ['SendGrid key', /\bSG\.[\w-]{22}\.[\w-]{43}\b/g],
  ['Mailgun key', /\bkey-[0-9a-f]{32}\b/g],
  ['Twilio account SID', /\bAC[0-9a-f]{32}\b/g],
  ['Twilio API key', /\bSK[0-9a-f]{32}\b/g],
  ['npm token', /\bnpm_[0-9A-Za-z]{36}\b/g],
  ['OpenAI key', /\bsk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}\b/g],
  ['Square access token', /\bsq0atp-[0-9A-Za-z_-]{22}\b/g],
  ['Google reCAPTCHA / Firebase key', /\b6L[0-9A-Za-z_-]{38}\b/g],
  ['Private key block', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g],
  ['JSON Web Token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
  ['Basic auth in URL', /\bhttps?:\/\/[^/\s:@"'`]+:[^/\s:@"'`]+@[^\s"'`<>]+/g],
];

// key: "value" / key = "value" / key: `value`. Only quoted string literals, so
// minified `password:e` (a variable) is skipped and real hardcoded values stay.
const ASSIGN =
  /["'`]?\b(passwords?|passwd|pwd|secret|api[_-]?keys?|apikey|client[_-]?secret|access[_-]?token|auth[_-]?token|token|username|user|login|private[_-]?key|db[_-]?pass(?:word)?)\b["'`]?\s*[:=]\s*(["'`])([^"'`\r\n]{2,160})\2/gi;

const CRED_KIND = (key) => {
  const k = key.toLowerCase().replace(/[_-]/g, '');
  if (/^(password|passwords|passwd|pwd|dbpass|dbpassword)$/.test(k)) return 'password';
  if (/^(username|user|login)$/.test(k)) return 'username';
  return 'secret';
};

// Skip values that are clearly not credentials: placeholders, template slots,
// booleans, pure punctuation.
const BORING_VALUE = /^(true|false|null|undefined|none|null|\d{1,4}|\$\{.*\}|%[sd]|<[^>]+>|[*.\-_/ ]+)$/i;

// Skip any user:pass@ userinfo so the host, not the username, is captured.
const HOST = /\b(?:https?|wss?):\/\/(?:[^/@\s"'`]+@)?([a-z0-9.-]+(?::\d{2,5})?)/gi;
const IS_IP = /^(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?$/;
// A host worth listing: dotted labels ending in a TLD that starts with a letter,
// or localhost. Minified code such as "https://"+a leaves single words ("a",
// "n", "https") after the scheme; those are not hosts.
const REAL_HOST = /^(?:localhost|(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9])(?::\d{2,5})?$/;
const PROTO_REL = /(?:^|["'`\s(=,])\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d{2,5})?)(?=[/"'`\s)])/gi;
const IP = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?::\d{1,5})?\b/g;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

const clip = (s) => (s.length > VAL_MAX ? `${s.slice(0, VAL_MAX)}…` : s);

/** Add value→file to a Map, keeping the first file and honouring the cap. */
function add(map, value, file) {
  if (!value) return;
  const v = clip(String(value));
  if (!map.has(v) && map.size < CAP) map.set(v, file);
}

/**
 * Scan sources (`[{ file, body }]`) for recon artifacts.
 * `site` is the dashboard's site key, used to split hosts into new/external vs
 * this site's own. Returns plain arrays, sorted, ready to format.
 */
export function gather(sources, site = '') {
  const hosts = new Map();
  const ips = new Map();
  const emails = new Map();
  const secrets = new Map(); // "type\x00value" -> file
  const creds = { password: new Map(), username: new Map(), secret: new Map() };
  let files = 0;
  let bytes = 0;

  for (const { file = '', body = '' } of sources || []) {
    if (!body) continue;
    files++;
    bytes += body.length;

    for (const m of body.matchAll(HOST)) add(hosts, m[1].toLowerCase(), file);
    for (const m of body.matchAll(PROTO_REL)) add(hosts, m[1].toLowerCase(), file);
    for (const m of body.matchAll(IP)) add(ips, m[0], file);
    for (const m of body.matchAll(EMAIL)) add(emails, m[0], file);

    for (const [type, re, group] of SECRETS) {
      for (const m of body.matchAll(re)) {
        const value = group ? m[group] : m[0];
        if (!value) continue;
        const key = `${type}\u0000${clip(value)}`;
        if (!secrets.has(key) && secrets.size < CAP) secrets.set(key, file);
      }
    }

    for (const m of body.matchAll(ASSIGN)) {
      const value = m[3].trim();
      if (!value || BORING_VALUE.test(value)) continue;
      add(creds[CRED_KIND(m[1])], `${m[1].toLowerCase()} = ${value}`, file);
    }
  }

  const list = (map) => [...map.entries()].map(([value, file]) => ({ value, file })).sort((a, b) => a.value.localeCompare(b.value));
  const allHosts = list(hosts).filter((h) => !IS_IP.test(h.value) && REAL_HOST.test(h.value)); // IPs have their own section
  // Credentials are stored as "name = value"; the table shows the two apart.
  const credList = (map) =>
    list(map).map((r) => {
      const i = r.value.indexOf(' = ');
      return { ...r, name: r.value.slice(0, i), val: r.value.slice(i + 3) };
    });

  return {
    site,
    scanned: { files, bytes },
    hostsNew: allHosts.filter((h) => !isSameSite(`https://${h.value}`, site)),
    hostsOwn: allHosts.filter((h) => isSameSite(`https://${h.value}`, site)),
    ips: list(ips),
    emails: list(emails),
    secrets: [...secrets.entries()]
      .map(([k, file]) => ({ type: k.slice(0, k.indexOf('\u0000')), value: k.slice(k.indexOf('\u0000') + 1), file }))
      .sort((a, b) => a.type.localeCompare(b.type) || a.value.localeCompare(b.value)),
    passwords: credList(creds.password),
    usernames: credList(creds.username),
    otherSecrets: credList(creds.secret),
  };
}

const pad = (s, n) => (s.length >= n ? s : s + ' '.repeat(n - s.length));

/** A two-column "value → file" block, aligned, capped width. */
function block(title, rows, left = (r) => r.value) {
  if (!rows.length) return '';
  const w = Math.min(60, Math.max(...rows.map((r) => left(r).length)));
  const lines = rows.map((r) => `  ${pad(left(r), w)}  ${r.file}`.trimEnd());
  return `${title} (${rows.length})\n${lines.join('\n')}\n`;
}

/** Render gather()'s result as a plain-text report for the preview / download. */
export function reconReport(f) {
  const kb = `${Math.round((f.scanned.bytes / 1024) * 10) / 10} KB`;
  const out = [
    `Information gathering — ${f.site || '(site)'}`,
    `Scanned ${f.scanned.files} source${f.scanned.files === 1 ? '' : 's'} · ${kb}`,
    'Regex matches from captured text — leads to verify, not proof. Nothing here was fetched or sent.',
    '',
  ];
  const sections = [
    block('New / external hosts', f.hostsNew),
    block("This site's hosts", f.hostsOwn),
    block('IP addresses', f.ips),
    block('Emails', f.emails),
    block('API keys & secrets', f.secrets, (r) => `${pad(r.type, 28)} ${r.value}`),
    block('Passwords', f.passwords),
    block('Usernames', f.usernames),
    block('Other hardcoded secrets', f.otherSecrets),
  ].filter(Boolean);

  if (!sections.length) out.push('Nothing matched. Load more scripts (Fetch lazy refs) and try again.');
  else out.push(sections.join('\n'));
  return out.join('\n').replace(/\n+$/, '\n');
}

/** Every distinct parameter name across the given endpoint rows, sorted. */
export function paramNames(rows) {
  const names = new Set();
  for (const r of rows || []) for (const p of r.params.values()) if (p.name) names.add(p.name);
  return [...names].sort((a, b) => a.localeCompare(b));
}
