# Changelog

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
