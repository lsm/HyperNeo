# Phone pairing QR with a relay account token

The daemon reads an existing relay account token from the owner-only file
named by `HYPERNEO_RELAY_ACCOUNT_TOKEN_FILE`. Set `HYPERNEO_RELAY_ORIGIN` to the
relay's HTTPS origin. The v2 Settings QR also needs `HYPERNEO_PAIRING_V2=on`.
For proxied HTTPS, include the daemon's hostname in its allowed hosts and use
a local proxy that sets `X-Forwarded-Proto` from the connection.

This journey covers QR issuance. The daemon and relay run on free loopback
ports with fresh data directories. Run a local v1 relay and set `RELAY_STACK` to
the JSON file that names its `core_url`, `core_key`, `ca`, signed `node_list`,
node `sockets` and `token_url`, which returns a disposable account token. The
helper points the daemon at that relay and keeps token and QR contents out of
the log.

```sh
VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  packages/daemon/scripts/verify-relay-enrollment-qr.ts "$RELAY_STACK"
```

To drive the Settings page, build the web bundle for this checkout and make it
available at the CLI's web asset path. Pass `NODE_PATH` for Playwright and
`VERIFY_BROWSER` for Chromium on macOS. The helper restarts through the CLI,
decodes the relay-only QR on loopback, then opens Settings through a local
HTTPS proxy and decodes the combined QR. Pair by address cancels either QR
and returns to the typed code.

The run should exit zero. Trusted HTTPS and the local terminal get invitations
for the same endpoint with one registration, also after the account token
expires. Each QR carries `version: 1` and `core_url`, with a distinct join
credential. Loopback can issue a relay-only QR with no address. Plain HTTP on the LAN
uses typed pairing. The daemon refuses relay-only requests during a relay outage. An HTTPS code remains
available when the relay is down. The browser prints its decoded-QR result
without the payload, and the log confirms both processes stopped. Phone
redemption, relay approval and media have later journeys.
