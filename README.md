# JSCollector (Chrome extension)

Captures **every JavaScript file your Chrome actually runs** on a site and downloads it, including:

- scripts loaded **after login**
- **lazy-loaded** chunks (`import()`, injected `<script>`, route-split bundles)
- JS returned by **POST** requests
- inline `<script>` blocks, `eval` / `new Function` code
- web workers and cross-origin iframes

It also does what `../js.py` does: it scans page HTML (comments included) and every captured bundle for `.js` URLs. That finds chunks that are **referenced but never loaded**, which you can fetch with one click.

## Install

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick this `JSCollector` folder.
4. Pin the extension (puzzle icon → pin).

## Use

The popup's two main buttons say what they do. The rest are icons: hover one, or tab to it, to see its name. Numbers on a button are counts.

1. Open the target site and click the JSCollector icon.
2. Click **Record this tab**. It turns into **Pause recording** and the site card glows red while it runs; press it again to continue, nothing captured is lost. Keep "Reload the page" ticked so you get the exact bytes from the first request. Settings are behind the gear button at the top, next to the dashboard button.
3. Log in, click through the app, scroll, and open menus, so the lazy code loads. The badge counts the scripts captured.
4. Click the yellow **Download ZIP** button. It is saved to `~/Downloads/JSCollector/<site>_<date>.zip`. To download every site in one ZIP, use the box button at the top right of the Dashboard.
5. Optional: in the Dashboard, click the magnifier-on-a-file button (**Fetch lazy refs**). Its badge shows how many are waiting. It downloads JS URLs that were found in HTML or bundles but never loaded, such as hidden admin bundles or unvisited routes. It follows new references up to 3 rounds deep. 404s are normal for guessed paths.
6. To search the code, type at least 2 characters in the Dashboard's search box. It searches inside every captured script of the site, ignoring case, for things like `apiKey`, `/admin` or `Authorization`. Only scripts that match are listed, with a **Matches** count, most matches first. Click a row to see the code with every match highlighted. In a long file the preview jumps to the first match.

7. To list the site's API endpoints, click **Endpoints** (next to **Scripts**, above the table). It combines two sources:
   - **Traffic**: every fetch, XHR, `sendBeacon`, WebSocket and form POST the pages made while Passive capture or Record was on. For each one you get the method, the URL with IDs collapsed (`/users/42` becomes `/users/{id}`), and every query, body (JSON or form, nested keys as `user.email`), path and custom-header parameter, with up to 3 example values and the status codes seen.
   - **JS**: calls found in the captured scripts, such as `fetch()`, XHR `.open()`, axios/jQuery `.get()`/`.post()`, `{ url, method }` objects, `WebSocket`, `EventSource`, `sendBeacon`, and quoted paths that look like an API (`/api/…`, `/v2/…`, `/graphql`, `.php`). Methods, query names and path variables are reliable. Body keys are found only when the object is written next to the call, such as `JSON.stringify({ a, b })`. A `?` method means the path was found as a plain string.

   Click a row to replay it in the **Repeater**. The search box filters by path or parameter name (press `/` to jump to it). **All / Traffic / JS only** filter by source, each with its count, and **Own domains** hides third-party hosts (APIs, CDNs). Three joined buttons sit at the right of the bar:
   - **Copy** — the endpoints shown, one per line.
   - **Information gathering** (radar) — scans the downloaded JS and the endpoints for recon leads: new / external hosts, IP addresses, emails, API keys and secrets (AWS, Google, GitHub, Stripe, Slack, JWTs, private keys, …), and hardcoded usernames and passwords. The report opens in the preview pane; **Copy source** saves it. Matches are regex-based — leads to verify, not proof — and nothing is fetched, stored or sent.
   - **Download parameter wordlist** (list) — every distinct parameter name across the endpoints shown, saved as `<site>-params.txt` for fuzzing.

   Some values are never stored and show as `‹redacted›`: parameters named like passwords, tokens, keys, sessions or CSRF; JWT and bearer values; and token or hash segments in paths.

8. To send one of those requests again, click a row — it opens straight into the **Repeater**. It holds the request as raw HTTP, built from what was seen: the method, the path with IDs filled in, the headers and a body skeleton from the parameter names. Edit anything and press **Send**, or ⌘/Ctrl + Enter. The response, with its status, headers, timing and body, appears beside it; each pane scrolls on its own. Both sides are colour-coded as you type: method, header names, query and cookie pairs, JSON, form and HTML bodies. A line that is not a valid header gets a red wavy underline, and every ‹redacted› value is marked in red so you can see what to fill in.

   With no `Cookie` line, the request is sent with `credentials: 'include'`, so **Chrome attaches the cookies it already holds for that site** and the request goes out as the session you are signed in with. To replay as a *different* identity — an admin token, another user's JWT — type a `Cookie:` line yourself: the extension puts exactly that value on this one request (via a `declarativeNetRequest` session rule scoped to the target URL, removed right after) and sends it. Only the value you type is used; the extension never reads your cookie jar. `Host`, `Origin` and `Referer` stay the browser's to set. Any other auth header seen for the endpoint (`Authorization`, `X-CSRF-Token`, `X-Api-Key`, …) is listed as an editable line with its value blank — token values are never stored, so paste your own. `Content-Type`, `X-` and the rest are yours to edit too.

   Each endpoint keeps its own draft and its last response while the Dashboard is open; **Reset** rebuilds the request. Nothing a repeat sends or receives is written to the database, and repeats are not logged as traffic. `Set-Cookie` is not shown, because Chrome does not pass it to an extension. WebSocket endpoints cannot be replayed.

### Capture modes

| Mode | How | Gets | Trade-off |
|---|---|---|---|
| **Record** (per tab) | `chrome.debugger`, the DevTools protocol | Exact response bytes, any HTTP method, auth headers, one-time URLs, plus inline, eval and blob code, workers and iframes. Scripts that ran before you hit Record are still captured: their source is read back from V8. | Chrome shows "JSCollector started debugging this browser" while it runs. |
| **Passive** (all tabs, on by default) | `webRequest` logs every JS response; the extension re-fetches it with your cookies | Everything loaded by URL, with no banner | It's a second request. POST-only scripts, one-time URLs and CDNs that check the Referer can fail. These are listed in `_urls_failed.txt`; use Record for them. |
| **Record every tab** (setting) | Record mode on every tab | Most complete | The banner stays up all the time. |

Tabs and popups opened from a recorded tab, such as OAuth/SSO login windows, are recorded automatically.

**Scope** (Settings): enter `example.com, target.io` to capture only those sites and their subdomains. Leave it empty to capture everything.

## Output layout

```
JSCollector/<site>/
  <script-host>/<path>.js        loaded from a URL (CDN scripts get their own host folder)
  _inline/<page>~<hash>.js       inline <script> blocks
  _dynamic/<hash>.js             eval / new Function / blob:
  _dynamic/webpack/...           code with a //# sourceURL
  _urls.txt                      every loaded JS URL (the same list js.py prints)
  _urls_referenced.txt           referenced but never loaded (lazy candidates)
  _urls_failed.txt               URL <TAB> reason
  _manifest.json                 path -> url, kind, method, status, sha256, first and last seen
```

`<site>` is the host of the page in the address bar. So `cdn.x.com/app.js` loaded by `example.com` is saved as `example.com/cdn.x.com/app.js`.

- Query strings become a short hash: `app.js?v=3` becomes `app~q1a2b3c4d.js`.
- If a URL's content changes (for example, before and after login), up to 5 versions are kept: `app.js`, `app~<sha8>.js`.

## Notes and limits

- Everything is stored locally in the extension's IndexedDB. In the Dashboard, use the **✕** next to a site in the left sidebar to delete that site and its endpoints right away (no confirmation), or the trash button at the top right (**Clear everything**) to remove it.
- Record can't attach to `chrome://` pages or the Chrome Web Store. It works alongside an open DevTools window.
- Code you run in the DevTools console on a recorded tab is also captured, under `_dynamic/`.
- Chunk names that are computed at runtime (`"chunk." + id + "." + hash[id] + ".js"`) can't be guessed. Visit those parts of the app to load them.
- Requires Chrome 125 or later.

## Files

- `background.js`: service worker. Handles Record (CDP), Passive (`webRequest`), the badge and export.
- `content.js`: DOM scan (`<script src>`, `<link>`, inline scripts, HTML regex sweep) plus a MutationObserver.
- `lib/extract.js`: port of js.py's `htmlParser`/`extractUrls`, with patterns that are safe on large bundles.
- `lib/endpoints.js`: endpoint discovery: turns live requests into endpoint records and scans scripts for API calls.
- `lib/raw.js`: the Repeater's raw HTTP text: builds a request from an endpoint and parses an edited one back.
- `lib/hl.js`: the Repeater's colours: turns request and response text into tokens, which the dashboard draws as text nodes and spans (never HTML).
- `lib/recon.js`: Information gathering: scans captured text for hosts, IPs, emails, keys/secrets and credentials, and builds the report.
- `lib/paths.js`, `lib/zip.js`, `lib/export.js`, `lib/db.js`, `lib/store.js`: storage, file naming and the ZIP writer.
- `lib/dialog.js`: the confirmation dialog for **Clear everything** (instead of the browser's `confirm()`).
- `popup.*`, `dashboard.*`, `offscreen.*`: the UI. Offscreen builds the ZIP, because service workers can't create blob URLs.
