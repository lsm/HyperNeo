# Wake an offline iPhone for a Neo reply

Use an isolated daemon, a compatible v0 relay node and a scratch directory.
Run the existing phone pairing proof in push mode.

```sh
TMPDIR="$SCRATCH" VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh   "$EVIDENCE" packages/daemon/scripts/verify-relay-enrollment-qr.ts "$RELAY_NODE_ENTRY" --push
```

The paired phone registers a synthetic APNs token and closes its relay socket.
Publish a reply through Neo's operation. The relay's local APNs stub must receive
one wake request with positive expiration. Verify the ciphertext with the
phone's paired key and check the conversation ID. Record the exit code and
counts. The stub covers the relay's APNs handoff.

For the release gate, follow the iOS relay reply push journey with a locked
iPhone and a relay node configured for the app's APNs topic and environment.
Keep the existing address push relay running during verification.
