# Redeem phone relay invitations

Use the isolated setup in `SKILL.md`. Set `RELAY_NODE_ENTRY` to a compatible
relay v0 node. Place the evidence directory and `TMPDIR` in worker scratch.

```sh
VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  packages/daemon/scripts/verify-relay-enrollment-qr.ts "$RELAY_NODE_ENTRY" --redeem
```

The daemon issues combined Settings and terminal invitations through its normal
pairing entrances. A phone using the pinned SDK redeems the Settings invitation
through the relay and verifies the signed active record. Restart the daemon
on the same database, then redeem the terminal invitation issued before the
restart. Both pins must match their verified peer keys and original QR targets.
The stored pairing secrets must be cleared after confirmation.

Cancel a second Settings ticket after the phone receives the daemon's handshake
response. Sending confirmation must leave the relay record pending and create
zero pins for that ticket.

Seed a stale daemon pin for a phone that can register again. The relay fixture
only accepts new endpoint registrations, so seed this pin on the daemon side.
Scan a replacement Settings QR with that phone and cancel the pinned ticket
after the handshake response. The replacement must activate, and the cancelled
ticket's pin must be gone. The proof prints the activation and cancellation
counts, stops both isolated servers, and exits nonzero if an assertion fails.
