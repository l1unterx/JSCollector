// Syntax colouring for the Repeater: raw HTTP requests and responses, with
// JSON, form and HTML/XML bodies.
//
// Pure functions that turn text into [className, text] tokens. Joined back
// together the tokens are exactly the input, which is what lets the coloured
// layer sit under the request editor and line up character for character.
// Nothing here builds HTML: the dashboard makes text nodes and spans from the
// tokens, so a hostile response body cannot inject markup.
//
// Classes, as `h-<cls>` in the dashboard CSS:
//   m method      u path/URL   v version, fragment   p punctuation
//   hk header     hv header value                     bad not a header line
//   k key (query, form, cookie, JSON)   s string   n number   b true/false/null
//   t tag   a attribute   av attribute value   c comment
//   red ‹redacted› placeholder   note aside   err error

const REDACTED = '\u2039redacted\u203a';

/** Past this many characters a body is left plain: colouring it would stall the page. */
export const HL_MAX = 300000;

function add(out, cls, text) {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last[0] === cls) last[1] += text;
  else out.push([cls, text]);
}

/** Append a token, merging with the previous one of the same class; ‹redacted› stands out wherever it appears. */
export function push(out, cls, text) {
  if (!text) return;
  if (cls === 'red' || !text.includes(REDACTED)) return add(out, cls, text);
  text.split(REDACTED).forEach((part, i) => {
    if (i) add(out, 'red', REDACTED);
    add(out, cls, part);
  });
}

/** name=value pairs joined by sep: a query string, a form body, a Cookie header. */
function pairs(out, s, sep) {
  s.split(sep).forEach((part, i) => {
    if (i) push(out, 'p', sep);
    const e = part.indexOf('=');
    if (e < 0) return push(out, 'k', part);
    push(out, 'k', part.slice(0, e));
    push(out, 'p', '=');
    push(out, 's', part.slice(e + 1));
  });
}

function url(out, s) {
  const h = s.indexOf('#');
  const rest = h < 0 ? s : s.slice(0, h);
  const q = rest.indexOf('?');
  if (q < 0) push(out, 'u', rest);
  else {
    push(out, 'u', rest.slice(0, q));
    push(out, 'p', '?');
    pairs(out, rest.slice(q + 1), '&');
  }
  if (h >= 0) push(out, 'v', s.slice(h));
}

const REQ_LINE = /^(\s*)(\S+)(?:(\s+)(\S+))?(?:(\s+)([^]*))?$/;

/** "GET /path?q=1 HTTP/1.1", or "GET https://host/path" in the response pane. */
export function requestLine(out, line) {
  const m = REQ_LINE.exec(line);
  if (!m) return push(out, '', line);
  push(out, '', m[1]);
  push(out, 'm', m[2]);
  push(out, '', m[3]);
  if (m[4]) url(out, m[4]);
  push(out, '', m[5]);
  push(out, 'v', m[6]);
}

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/** "Name: value". Returns the lower-cased name, or '' when the line is not a header. */
export function headerLine(out, line) {
  const c = line.indexOf(':');
  const name = c < 1 ? '' : line.slice(0, c).trim();
  if (!HEADER_NAME.test(name)) {
    push(out, 'bad', line);
    return '';
  }
  push(out, 'hk', line.slice(0, c));
  push(out, 'p', ':');
  const value = line.slice(c + 1);
  const lead = /^\s*/.exec(value)[0];
  push(out, '', lead);
  if (name.toLowerCase() === 'cookie') pairs(out, value.slice(lead.length), ';');
  else push(out, 'hv', value.slice(lead.length));
  return name.toLowerCase();
}

// One alternative always matches, so the scanners below never stall.
const JSON_TOK = /("(?:[^"\\\n]|\\.)*"?)|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|(true|false|null)(?![\w$])|([{}[\],:])|(\s+)|([^\s"{}[\],:]+)/y;
const COLON_NEXT = /\s*:/y;

/** Lenient: half-typed or clipped JSON still colours sensibly. */
function json(out, s) {
  JSON_TOK.lastIndex = 0;
  let m;
  while (JSON_TOK.lastIndex < s.length && (m = JSON_TOK.exec(s))) {
    if (m[1]) {
      COLON_NEXT.lastIndex = JSON_TOK.lastIndex;
      push(out, COLON_NEXT.test(s) ? 'k' : 's', m[1]);
    } else if (m[2]) push(out, 'n', m[2]);
    else if (m[3]) push(out, 'b', m[3]);
    else if (m[4]) push(out, 'p', m[4]);
    else push(out, '', m[0]);
  }
}

const MARKUP_TOK = /(<!--[^]*?(?:-->|$))|(<!\[CDATA\[[^]*?(?:\]\]>|$))|(<\/?[A-Za-z][^\s/>]*|<[!?][A-Za-z]*)|([^<]+)|(<)/y;
const ATTR_TOK = /(\s+)|(\/?>|\?>)|([^\s=>/"']+)|(=)|("[^"]*"?|'[^']*'?)|([^])/y;

/** HTML, XML and SVG: tags, attributes, values and comments. */
function markup(out, s) {
  MARKUP_TOK.lastIndex = 0;
  let m;
  while (MARKUP_TOK.lastIndex < s.length && (m = MARKUP_TOK.exec(s))) {
    if (m[1] || m[2]) push(out, 'c', m[0]);
    else if (m[3]) {
      push(out, 't', m[3]);
      ATTR_TOK.lastIndex = MARKUP_TOK.lastIndex;
      let a;
      let eq = false; // the word after "=" is an unquoted value, not a name
      while (ATTR_TOK.lastIndex < s.length && (a = ATTR_TOK.exec(s))) {
        if (a[2]) {
          push(out, 't', a[2]);
          break;
        }
        if (a[1]) push(out, '', a[0]);
        else {
          push(out, a[3] ? (eq ? 'av' : 'a') : a[4] ? 'p' : a[5] ? 'av' : '', a[0]);
          eq = !!a[4];
        }
      }
      MARKUP_TOK.lastIndex = ATTR_TOK.lastIndex;
    } else push(out, '', m[0]);
  }
}

const FORM_LIKE = /^[^\s=&]+=[^\s&]*(?:&[^\s=&]+=[^\s&]*)*$/;

/** What a body looks like, from its Content-Type, or from its shape when that says nothing. */
export function bodyKind(body, contentType = '') {
  const ct = String(contentType).toLowerCase();
  if (/json/.test(ct)) return 'json';
  if (/x-www-form-urlencoded/.test(ct)) return 'form';
  if (/html|xml|svg/.test(ct)) return 'markup';
  if (ct && !/^\s*text\/plain/.test(ct)) return 'plain';
  const first = /^\s*(\S)/.exec(body.slice(0, 256));
  if (!first) return 'plain';
  if (first[1] === '{' || first[1] === '[') return 'json';
  if (first[1] === '<') return 'markup';
  if (FORM_LIKE.test(body.trim())) return 'form';
  return 'plain';
}

export function bodyTokens(out, body, contentType = '') {
  if (!body) return;
  if (body.length > HL_MAX) return push(out, '', body);
  const kind = bodyKind(body, contentType);
  if (kind === 'json') json(out, body);
  else if (kind === 'form') pairs(out, body, '&');
  else if (kind === 'markup') markup(out, body);
  else push(out, '', body);
}

/** Tokens for the whole request editor: request line, headers, blank line, body. */
export function requestTokens(text) {
  const out = [];
  if (text.length > HL_MAX) {
    push(out, '', text);
    return out;
  }
  const lines = text.split('\n');
  let i = 0;
  const nl = () => push(out, '', '\n');
  while (i < lines.length - 1 && !lines[i].trim()) {
    push(out, '', lines[i++]);
    nl();
  }
  requestLine(out, lines[i++] || '');
  let ct = '';
  for (; i < lines.length; i++) {
    nl();
    const line = lines[i];
    if (line === '') {
      if (i + 1 < lines.length) {
        nl();
        bodyTokens(out, lines.slice(i + 1).join('\n'), ct);
      }
      return out;
    }
    if (!line.trim()) {
      push(out, '', line);
      continue;
    }
    if (headerLine(out, line) === 'content-type') ct = line.slice(line.indexOf(':') + 1);
  }
  return out;
}

/** Builds the response pane line by line; `text` is the plain copy for the clipboard. */
export class Lines {
  out = [];
  #n = 0;
  #br() {
    if (this.#n++) push(this.out, '', '\n');
  }
  plain(s, cls = '') {
    this.#br();
    push(this.out, cls, s);
    return this;
  }
  request(s) {
    this.#br();
    requestLine(this.out, s);
    return this;
  }
  header(k, v) {
    this.#br();
    headerLine(this.out, `${k}: ${v}`);
    return this;
  }
  body(s, contentType) {
    this.#br();
    bodyTokens(this.out, s, contentType);
    return this;
  }
  get text() {
    return this.out.map((t) => t[1]).join('');
  }
}
