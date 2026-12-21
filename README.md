# JSCollector

A browser extension for **Chrome** and **Firefox**. It captures **every JavaScript file your browser actually runs** on a site and downloads it, including:

- scripts loaded **after login**
- **lazy-loaded** chunks (`import()`, injected `<script>`, route-split bundles)
- JS returned by **POST** requests
- inline `<script>` blocks, `eval` / `new Function` code
- web workers and cross-origin iframes

It also does what `../js.py` does: it scans page HTML (comments included) and every captured bundle for `.js` URLs. That finds chunks that are **referenced but never loaded**, which you can fetch with one click.

## Install

Get the files from the [latest release](https://github.com/l1unterx/JSCollector/releases/latest).

### Chrome (also Edge, Brave and other Chromium browsers), version 125 or later

1. Download **[JSCollector-chrome.zip](https://github.com/l1unterx/JSCollector/releases/latest/download/JSCollector-chrome.zip)** and unzip it. Keep the folder where it is: the browser runs the extension from it.
2. Open `chrome://extensions` (in Edge `edge://extensions`, in Brave `brave://extensions`).
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and choose the unzipped folder.
5. Pin the extension (puzzle icon → pin).

To update, replace the folder's contents with the new version and click the reload arrow on the extension's card. Captures are kept as long as the folder stays in the same place.

### Firefox, version 128 or later

Download **[JSCollector-firefox.xpi](https://github.com/l1unterx/JSCollector/releases/latest/download/JSCollector-firefox.xpi)**, then:

- **If the release says the add-on is signed:** open the file in Firefox and click **Add**. It stays installed.
- **Otherwise** (Firefox says it "could not be verified"): open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…** and choose the `.xpi`. Firefox removes a temporary add-on when it quits, so load it again after a restart, and download the ZIPs you want to keep first.
- **Firefox Developer Edition, Nightly or ESR** can keep an unsigned add-on: set `xpinstall.signatures.required` to `false` in `about:config`, then open the `.xpi`.

If the popup shows **Allow access to all websites**, click it. Firefox lets you switch that access off (`about:addons` → JSCollector → Permissions), and nothing is captured without it.

### From source

Load this folder itself with **Load unpacked** in Chrome. To build both packages, run `node scripts/build.mjs` (Node 18+ and `zip`); they land in `dist/`.

## Use

The popup's two main buttons say what they do. The rest are icons: hover one, or tab to it, to see its name. Numbers on a button are counts.

1. Open the target site and click the JSCollector icon.
2. Click **Record this tab**. It turns into **Pause recording** and the site card glows red while it runs; press it again to continue, nothing captured is lost. Keep "Reload the page" ticked so you get the exact bytes from the first request. Settings are behind the gear button at the top, next to the dashboard button.
3. Log in, click through the app, scroll, and open menus, so the lazy code loads. The badge counts the scripts captured.
4. Click the yellow **Download ZIP** button. It is saved to `~/Downloads/JSCollector/<site>_<date>.zip`. To download every site in one ZIP, use the box button at the top right of the Dashboard.
5. Optional: in the Dashboard, click **Fetch N missing** at the top. It shows only when there are scripts to fetch, and N says how many. It downloads JS URLs that were found in HTML or bundles but never loaded, such as hidden admin bundles or unvisited routes. It follows new references up to 3 rounds deep. 404s are normal for guessed paths.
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

   With no `Cookie` line, the request is sent with `credentials: 'include'`, so **the browser attaches the cookies it already holds for that site** and the request goes out as the session you are signed in with. To replay as a *different* identity — an admin token, another user's JWT — type a `Cookie:` line yourself: the extension puts exactly that value on this one request and sends it. In Chrome that is a `declarativeNetRequest` session rule scoped to the target URL, removed right after; in Firefox the headers of that one request are rewritten as it leaves. Only the value you type is used; the extension never reads your cookie jar. `Host`, `Origin` and `Referer` stay the browser's to set. Any other auth header seen for the endpoint (`Authorization`, `X-CSRF-Token`, `X-Api-Key`, …) is listed as an editable line with its value blank — token values are never stored, so paste your own. `Content-Type`, `X-` and the rest are yours to edit too.

   Each endpoint keeps its own draft and its last response while the Dashboard is open; **Reset** rebuilds the request. Nothing a repeat sends or receives is written to the database, and repeats are not logged as traffic. `Set-Cookie` is not shown, because the browser does not pass it to an extension. WebSocket endpoints cannot be replayed.

### Capture modes

| Mode | How | Gets | Trade-off |
|---|---|---|---|
| **Record** (per tab) | `chrome.debugger`, the DevTools protocol | Exact response bytes, any HTTP method, auth headers, one-time URLs, plus inline, eval and blob code, workers and iframes. Scripts that ran before you hit Record are still captured: their source is read back from V8. | Chrome shows "JSCollector started debugging this browser" while it runs. |
| **Passive** (all tabs, on by default) | `webRequest` logs every JS response; the extension re-fetches it with your cookies | Everything loaded by URL, with no banner | It's a second request. POST-only scripts, one-time URLs and CDNs that check the Referer can fail. These are listed in `_urls_failed.txt`; use Record for them. |
| **Record every tab** (setting) | Record mode on every tab | Most complete | The banner stays up all the time. |

Tabs and popups opened from a recorded tab, such as OAuth/SSO login windows, are recorded automatically.

**In Firefox**, Record works differently, because Firefox has no debugger for extensions. It copies each script response as it streams to the page (`webRequest.filterResponseData`): the exact bytes, POST responses and one-time URLs, with no banner. What it cannot see is code that never came over the network as a script: `eval` / `new Function` and blob: code. Scripts that loaded before you pressed Record are not read back either, so keep "Reload the page" on. Inline `<script>` blocks are still captured from the page itself.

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
- Extensions can't capture the browser's own pages: `chrome://` pages and the Chrome Web Store, or `about:` pages and addons.mozilla.org in Firefox. In Chrome, Record works alongside an open DevTools window.
- In Chrome, code you run in the DevTools console on a recorded tab is also captured, under `_dynamic/`.
- Chunk names that are computed at runtime (`"chunk." + id + "." + hash[id] + ".js"`) can't be guessed. Visit those parts of the app to load them.
- Requires Chrome 125 or later (or a Chromium browser on the same version), or Firefox 128 or later.

## Files

- `background.js`: the background (a service worker in Chrome, an event page in Firefox). Handles Record (CDP in Chrome, `filterResponseData` in Firefox), Passive (`webRequest`), the badge and export.
- `content.js`: DOM scan (`<script src>`, `<link>`, inline scripts, HTML regex sweep) plus a MutationObserver.
- `lib/extract.js`: port of js.py's `htmlParser`/`extractUrls`, with patterns that are safe on large bundles.
- `lib/endpoints.js`: endpoint discovery: turns live requests into endpoint records and scans scripts for API calls.
- `lib/raw.js`: the Repeater's raw HTTP text: builds a request from an endpoint and parses an edited one back.
- `lib/hl.js`: the Repeater's colours: turns request and response text into tokens, which the dashboard draws as text nodes and spans (never HTML).
- `lib/recon.js`: Information gathering: scans captured text for hosts, IPs, emails, keys/secrets and credentials, and builds the report.
- `lib/paths.js`, `lib/zip.js`, `lib/export.js`, `lib/db.js`, `lib/store.js`: storage, file naming and the ZIP writer.
- `lib/dialog.js`: the confirmation dialog for **Clear everything** (instead of the browser's `confirm()`).
- `popup.*`, `dashboard.*`, `offscreen.*`: the UI. Offscreen builds the ZIP in Chrome, because service workers can't create blob URLs; Firefox's background page builds it itself, so the Firefox package leaves offscreen out.
- `manifest.json`: the Chrome manifest. `scripts/build.mjs` derives the Firefox one from it and writes both packages to `dist/`.
- `.github/workflows/release.yml`: pushing a `v*` tag builds both packages and publishes them as a GitHub release. With `AMO_JWT_ISSUER` and `AMO_JWT_SECRET` repository secrets (addons.mozilla.org → Developer Hub → Manage API Keys), it also has Mozilla sign the Firefox add-on, so it installs with one click.

## Releasing

1. Raise `version` in `manifest.json` and add a `## vX.Y.Z` section to `CHANGELOG.md`.
2. Commit, then `git tag vX.Y.Z && git push origin main vX.Y.Z`.
3. The release workflow checks that the tag matches the manifest, builds, and publishes the release with the changelog section as its notes.
