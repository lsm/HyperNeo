# Grant and revoke relay phone devices

Use the isolated setup in `SKILL.md`. Set `RELAY_NODE_ENTRY` to a compatible
relay v0 node. Place the evidence directory and `TMPDIR` in worker scratch.

```sh
VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  packages/daemon/scripts/verify-relay-enrollment-qr.ts "$RELAY_NODE_ENTRY" --grants
```

Scan a combined Settings QR with the pinned SDK. Complete the grant over the
daemon's address and check that its relay pin is retired. Scan a second Settings
QR and a terminal QR. Pass each verified peer to the production pairing
handlers at the transport boundary. The terminal peer cannot complete the
Settings ticket, and the Settings peer cannot redeem the terminal code.
Approve both grants through the daemon and check the resulting device bindings.

Withhold the relay's acknowledgement while the desktop revokes the Settings
device. Its local pin must disappear and its queued revocation must survive a
restart. Restore the relay response and observe that the relay closes the
phone connection and the daemon removes the retry row. Reset human devices
through the local CLI door and observe the terminal phone disconnect as well.

The proof stops the daemon and relay node, prints counts and exits nonzero on
failure. Pairing HTTP calls from the relay peer enter at the handler boundary
until the request tunnel is wired.
