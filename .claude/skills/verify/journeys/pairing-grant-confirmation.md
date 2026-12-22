# Confirm or expire a pairing grant

Set up the local Relay entry and pinned Bun from [QR enrollment](relay-enrollment-qr.md).

```sh
VERIFY_PROOF_PREFIX=c- bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  packages/daemon/scripts/verify-relay-enrollment-qr.ts "$RELAY_NODE_ENTRY" --confirmation
```

Use a real Address WebSocket and a Relay auth frame to confirm two v2 grants.
A new recovery attempt after Address authentication must fail. A credential
presented by the wrong Relay peer must be refused and leave the original claim
recoverable.

In the isolated database, age the two confirmed v2 devices and two unused v1
grants to the 24-hour deadline. Check the unused Address credential is refused
before restart. Restart the daemon and verify that both unused grants are
revoked, the Relay peer is disconnected and its revocation is acknowledged,
and the confirmed devices retain access. Keep counts and the exit code.
