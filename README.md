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

Every button is an icon. Hover one, or tab to it, to see its name. Numbers on a button are counts.

1. Open the target site and click the JSCollector icon.
2. Click the red **●** button (**Record this tab**). It turns into **■** (**Stop recording**). Keep "Reload the page" ticked so you get the exact bytes from the first request.
3. Log in, click through the app, scroll, and open menus, so the lazy code loads. The badge counts the scripts captured.
4. Click the yellow download button (**Download ZIP (this site)**). It is saved to `~/Downloads/JSCollector/<site>_<date>.zip`. The box button next to it downloads every site in one ZIP.
5. Optional: in the Dashboard, click the magnifier-on-a-file button (**Fetch lazy refs**). Its badge shows how many are waiting. It downloads JS URLs that were found in HTML or bundles but never loaded, such as hidden admin bundles or unvisited routes. It follows new references up to 3 rounds deep. 404s are normal for guessed paths.
6. To search the code, type at least 2 characters in the Dashboard's search box. It searches inside every captured script of the site, ignoring case, for things like `apiKey`, `/admin` or `Authorization`. Only scripts that match are listed, with a **Matches** count, most matches first. Click a row to see the code with every match highlighted. In a long file the preview jumps to the first match.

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

- Everything is stored locally in the extension's IndexedDB. In the Dashboard, use the **✕** next to a site in the left sidebar to delete that site, or the trash button at the top right (**Clear everything**) to remove it.
- Record can't attach to `chrome://` pages or the Chrome Web Store. It works alongside an open DevTools window.
- Code you run in the DevTools console on a recorded tab is also captured, under `_dynamic/`.
- Chunk names that are computed at runtime (`"chunk." + id + "." + hash[id] + ".js"`) can't be guessed. Visit those parts of the app to load them.
- Requires Chrome 125 or later.

## Files

- `background.js`: service worker. Handles Record (CDP), Passive (`webRequest`), the badge and export.
- `content.js`: DOM scan (`<script src>`, `<link>`, inline scripts, HTML regex sweep) plus a MutationObserver.
- `lib/extract.js`: port of js.py's `htmlParser`/`extractUrls`, with patterns that are safe on large bundles.
- `lib/paths.js`, `lib/zip.js`, `lib/export.js`, `lib/db.js`, `lib/store.js`: storage, file naming and the ZIP writer.
- `lib/dialog.js`: the confirmation dialog used for every delete (instead of the browser's `confirm()`).
- `popup.*`, `dashboard.*`, `offscreen.*`: the UI. Offscreen builds the ZIP, because service workers can't create blob URLs.
