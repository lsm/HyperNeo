# Requesting to join from a new browser

Build the web bundle with the pinned Bun, then run the journey on a free port
with a persistent screenshot directory:

```bash
(cd packages/web && bun run build)
bash .claude/skills/verify/browser-join-web.sh 9488 /absolute/screenshot-directory
```

Use `VERIFY_BROWSER` for an installed Chrome if Playwright's Chromium is absent.
The script starts an isolated daemon and stops it on exit. It uses a fresh HOME,
data dir and database, with no provider credentials. It saves the daemon and
certificate generation logs alongside the screenshots, including on failure.

The first-device browser receives setup instructions. An invalid or used setup
link shows its notice on the join page. Loading the join page creates no request.
A click sends a raw Ed25519 public key and shows a match
code and a running countdown. The Ed25519 private key stays non-extractable.
Loopback shows no QR. A wrong code makes the new
browser offer Request again. A correct code on the paired browser's card signs
the new browser in after a lost completion response. A browser without Ed25519
sees the fallback instructions. A disposable HTTPS proxy serves a QR that opens
the approval link on its own origin, and a remote HTTP origin shows the HTTPS
and SSH instructions. Advancing the browser clock checks the expiry UI. The former
manual code-entry URL opens Request to join. Pairing links still use their
embedded code when the user confirms, without exposing a code field.
