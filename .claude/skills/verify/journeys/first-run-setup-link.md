# First-run setup link

Build the web bundle first (`cd packages/web && bun run build`), then run on a free
port (never 8399):

```bash
bash .claude/skills/verify/setup-link.sh 9471
```

The script starts an isolated CLI daemon (`env -i`, `NODE_ENV=test`, its own HOME,
data dir and database, no provider key), reads the token from `<data-dir>/setup-token`,
and redeems it with `POST /setup` the way a browser does (with an
Origin header). It restarts the daemon three times on the same database. Tokens, cookies
and credentials stay in shell variables and are never echoed; the run is removed on exit.

End state:
- A new daemon writes a 43-character token to `<data-dir>/setup-token`, mode `600`.
- A WebSocket without a device answers `401`; a wrong token answers `401 invalid_token`.
- The file token answers `200 human` with a device cookie; that cookie opens the
  WebSocket (`101`); one active owner exists.
- The paired browser's disposable credential calls `device.rename` through
  the WebSocket. `device.list` shows the trimmed name for the current device.
- The grant deletes `setup-token`. The same token again answers `409 has_owner`. The token appears nowhere in the daemon
  output, and nowhere in the data dir except `setup-token`.
- After `hyperneo devices reset-human`, with no restart, the used link answers
  `401 invalid_token`: a token works only in the first-device window it was minted in.
- The restart after the reset writes a new token: the old one answers `401`, the new
  one grants once, then `409`. A restart with an owner mints no token and leaves no `setup-token` file.
- Each line prints `PASS` or `FAIL`; the script exits 1 if any expectation fails.

Windows file ACLs (`checkWindowsCredential`) are not covered here; this runs on POSIX only.

## Terminal setup

Build the web bundle, then use the real CLI and an isolated Chromium to exercise
the link on a free loopback port.

```bash
VERIFY_BROWSER="<Chromium executable>" bash .claude/skills/verify/setup-link.sh 9471 --cli
```

The daemon prints `Run hyperneo open to finish setup.` without the token. An
opener shim records the URL given to the default browser command. The script
checks that `--print`, SSH and a failed opener print the same link. Chromium
follows the CLI URL, signs in as the owner and shows the first setup step. A
second browser sees the owner wording.
The local socket refuses an unauthenticated request, and the paired browser
cannot read a link over WebSocket.

With an owner, `hyperneo open --print` returns a fresh 60-second device link.
Chromium follows it and signs in as one more non-owner human; a second browser
on the same link sees the expired-link wording and Request to join, with no
cookie. An unused link
answers `401` after 61 seconds. With terminal approval turned off through the
local credential, the CLI refuses and a link minted before that answers `401`.
The device token never appears in the daemon output. Reset voiding the link is
covered by `setup-token.test.ts`. After `reset-human`, the CLI refuses until
the daemon restarts, then the new link grants the owner.
The script stops and waits for the daemon before checking that its port is free.

## Web setup

Build the web bundle and run the same harness with two free ports and an installed
Chromium executable. It starts its own daemon and temporary HTTPS front and
stops both on exit.

```bash
VERIFY_BROWSER="<Chromium executable>" bash .claude/skills/verify/setup-link.sh 9471 --web
```

The headless browser follows the fresh setup link and observes the device cookie
and cleared fragment before it enters a name. It saves a name, sees the Claude
and OpenAI sign-in choices, opens the real phone QR, then skips to Neo. A new
browser using the same link sees Request to join and the confirmed owner wording,
with no device cookie. The proof never signs in to a real provider or pairs a
physical phone. The script redacts the disposable token from reported errors.
