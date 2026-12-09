# Approving a joining browser from the web

Build the web bundle first (`cd packages/web && bun run build`), then run on a free
port (never 8399). Pass a directory to keep screenshots:

```bash
bash .claude/skills/verify/join-approve-web.sh 9487 [screenshot-dir]
```

The script starts an isolated CLI daemon (`env -i`, `NODE_ENV=test`, its own HOME,
data dir and database, no provider key), finishes owner setup with the setup token,
and drives headless Chromium with the owner cookie. Joining browsers are simulated
with Ed25519 keys against `/join/request`, `/join/status` and `/join/complete`.
Set `VERIFY_BROWSER` to an installed Chrome when the Playwright cache has no
Chromium.

End state:
- The paired browser's Neo page shows one card, Browsers asking to join, with a
  code entry and time left for each waiting request.
- Typing the right code on the card approves that request; the joining browser's
  signed poll reads `approved`, and the card drops it on its next read.
- `/join/approve#<requestId>` on a phone-sized page shows the browser, address and
  time left. A wrong code denies the request; the right code (typed lower case)
  approves it and the joining browser completes with a cookie.
- A finished request opened again says it is no longer waiting, with no code entry.
- An unpaired browser opening the link is told it is not paired on that address and
  pointed to the card and `hyperneo devices approve`, with no code entry.
- Each line prints `PASS` or `FAIL`; the script exits 1 if any expectation fails.
