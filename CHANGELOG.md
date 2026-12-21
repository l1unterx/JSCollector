# Changelog

## v1.1.0 (2026-12-21)

- A plainer interface: the popup and the dashboard drop the glass panels, glows and gradients for flat panes, the way browser DevTools and proxy tools look. While a tab is recording, the popup's site row turns red.
- A quieter site header in the dashboard: the site name, the Scripts and Endpoints tabs and the site's buttons share one bar, and each number shows once. The tabs count the rows; Fetch 8 missing and Retry 1 failed say how many they act on, and they show only when there is something to fetch or retry. Download ZIP tells you on hover how many scripts it saves and their size.
- Scripts that were referenced but never loaded are called "missing" everywhere (the dashboard, the popup and the sidebar), instead of "lazy refs".
- The sites list in the dashboard folds away to a thin strip, so the table gets the full width. The dashboard remembers whether it was open.
- The Repeater keeps a fixed share of the window, so a long response no longer hides the endpoint list.
- Information gathering shows its findings as tables, one per type: API keys and tokens, passwords, usernames, other hardcoded values, external hosts, this site's hosts, IP addresses and emails. Each type shows its count, and the secret types turn red when they found something. A table can be filtered, copied as a list, or copied one value at a time. The copy button in the bar still copies the whole report as text.
- Information gathering no longer lists single words such as "a" or "https" as hosts. Minified code leaves them after "https://".

## v1.0.0 (2026-12-21)

The first release, for Chrome and Firefox.

- **Record a tab** to save the exact bytes of every script it loads, including POST responses, authenticated responses and one-time URLs. Chrome also captures inline, `eval` and worker code through its debugger. Firefox reads each script as it arrives, with no debugger bar.
- **Passive capture** on every tab, with no banner: every script is logged and fetched again with your cookies.
- **Lazy chunks**: JS URLs referenced in HTML and bundles but never loaded are listed, and fetched with one click.
- **Dashboard**: search inside every captured script, preview matches, and download one ZIP per site or for everything.
- **Endpoints**: every fetch, XHR, beacon, WebSocket and form POST, from traffic and from the code, with their parameters. Copy them or download a parameter wordlist.
- **Information gathering**: hosts, IPs, emails, keys and credentials found in the code.
- **Repeater**: edit any endpoint as raw HTTP and send it again, with colour-coded headers and JSON, form and HTML bodies.
- A glass interface for the popup and the dashboard.
