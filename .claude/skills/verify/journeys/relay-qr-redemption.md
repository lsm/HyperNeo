# Redeem phone relay invitations

Use the isolated setup in `SKILL.md`. Set `RELAY_STACK` as in
[phone pairing QR](relay-enrollment-qr.md). Place the evidence directory and `TMPDIR` in worker scratch.

```sh
VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  packages/daemon/scripts/verify-relay-enrollment-qr.ts "$RELAY_STACK" --redeem
```

The daemon issues combined Settings and terminal invitations through its normal
pairing entrances. A phone using the pinned SDK redeems the Settings invitation
through the relay and reports itself paired only after the daemon has saved the
pair. Restart the daemon
on the same database, then redeem the terminal invitation issued before the
restart. Both pins must match their verified peer keys and original QR targets.
The stored pairing secrets must be cleared after confirmation.

Cancel a second Settings ticket, then redeem its QR. The phone must stay unpaired
and the daemon must keep no pin for that ticket. The proof prints the activation
and cancellation counts, stops the isolated daemon, and exits nonzero if an
assertion fails.
