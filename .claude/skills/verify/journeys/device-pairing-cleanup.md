# Remove an unconfirmed grant or cancel an unapproved request

Build the web app and serve that build from an isolated daemon. Set
`flags.pairingV2` to `true` in its temporary `data/config.json` before starting
with `launch.sh`. Run the browser and CLI journey from the repository root
with an installed Playwright and Chromium.

```bash
node .claude/skills/verify/device-pairing-cleanup.mjs "$PORT" "$RUN" device-cleanup.png
```

The journey pairs a browser and issues real grants with typed codes. It seeds the
recovery marker in the disposable database to reproduce a lost authorization
reply. One device then authenticates over WebSocket. The desktop view uses the
isolated daemon's local-device cookie. The desktop and CLI each remove one
unconfirmed grant and cancel one typed request and one QR request with terminal
approval off. A confirmed phone and an approved QR request remain in their
original states. Require
the 1/1 removal and 2/2 cancellation counts, exit 0, and a screenshot of the
device list before clicking the actions.
