# Phone pairing QR with a relay account token

The daemon reads an existing relay account token from the owner-only file
named by `HYPERNEO_RELAY_ACCOUNT_TOKEN_FILE`. Set `HYPERNEO_RELAY_ORIGIN` to the
relay's HTTPS origin. The v2 Settings QR also needs `HYPERNEO_PAIRING_V2=on`.
For proxied HTTPS, include the daemon's hostname in its allowed hosts and use
a local proxy that sets `X-Forwarded-Proto` from the connection.

This journey covers QR issuance. The daemon and relay run on free loopback
ports with fresh data directories. Supply a local v0 relay node entry point
that accepts SQLite and test-account file arguments. The helper writes a
disposable token and keeps token and QR contents out of the log.

```sh
VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  packages/daemon/scripts/verify-relay-enrollment-qr.ts "$RELAY_NODE_ENTRY"
```

To drive the Settings page, build the web bundle for this checkout and make it
available at the CLI's web asset path. Pass `NODE_PATH` for Playwright and
`VERIFY_BROWSER` for Chromium on macOS. The helper restarts through the CLI,
opens Settings, decodes the on-screen QR and uses Pair by address to return to
the typed code.

The run should exit zero. The loopback page, the trusted HTTPS route and the
local terminal get invitations for the same endpoint with one registration.
Each invitation has a distinct join credential. When relay-only terminal
pairing fails, the pending code list stays the same. Plain LAN HTTP receives
the address pairing data alone. The browser prints its decoded-QR result
without the payload, and the log confirms both processes stopped. Phone
redemption, relay approval and media have later journeys.
