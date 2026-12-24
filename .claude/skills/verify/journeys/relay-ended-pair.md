# Free the relay link of a cancelled or denied pairing

Use the isolated setup in `SKILL.md`. Set `RELAY_STACK` as in
[phone pairing QR](relay-enrollment-qr.md). Place the evidence directory and `TMPDIR` in worker scratch.

```sh
VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  packages/daemon/scripts/verify-relay-ended-pair.ts "$RELAY_STACK"
```

Two phones link through the relay with the pinned SDK. The desktop cancels one
pairing ticket and denies the other. Both phones stay admitted at first, so they
can read the outcome. Within about two minutes the relay refuses both, and the
daemon holds no link and no queued revocation.
