# Remove an unconfirmed grant or cancel an unapproved request

Build the web app and serve that build from an isolated daemon. Set
`flags.pairingV2` to `true` in its temporary `data/config.json` before starting
with `launch.sh`. Run the browser and CLI journey from the repository root
with an installed Playwright and Chromium.

```bash
node .claude/skills/verify/device-pairing-cleanup.mjs "$PORT" "$RUN" device-cleanup.png
```

The journey pairs a browser and issues ordinary typed-code and non-Relay QR
grants through the daemon. One device authenticates over WebSocket. The desktop
view uses the isolated daemon's local-device cookie. With terminal approval off,
the desktop removes the unconfirmed typed-code grant, the CLI removes the
unconfirmed QR grant, and both cancel one typed request and one QR request. The
confirmed phone, approved QR request, and internal credentials remain intact.
Require the 1/1 removal and 2/2 cancellation counts, exit 0, and a screenshot of
the device list before clicking the actions.
