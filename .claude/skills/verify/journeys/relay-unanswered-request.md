# Keep a phone's Relay session when a request has no answer

Pairing requests are off by default, so run this with `HYPERNEO_PAIRING_V2`
unset. The other Relay proofs turn it on and cannot catch this.

Start a local v1 relay as in [phone pairing QR](relay-enrollment-qr.md). Seed
the isolated daemon's `relay/lists/nodes` from the stack's `node_list` before
its first start, then run the daemon with `VERIFY_RELAY_STACK` set and
`packages/daemon/scripts/relay-v1-stack.ts` preloaded.

1. Create a `relay-only` code with `device.pair.create`, scan it in the phone
   app and approve the confirmation code. Expect the app to connect over Relay.
2. Set Connection to Relay only and leave Settings open for 25 seconds. The app
   asks for `/pair2/pending` every two seconds. Expect Connected throughout,
   with no new `client.websocket.close` event from the daemon.
3. Restart the daemon and repeat. Expect one `Relay is connected` log line and
   one new session.

Read the selected Connection mode back from the screen before measuring. On a
build without the fix, Settings stays on Connecting… and every session closes
right after it opens.
