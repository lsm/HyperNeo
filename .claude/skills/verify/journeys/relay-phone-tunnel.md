# Pair a phone over the daemon relay tunnel

Use the isolated setup in `SKILL.md` and a compatible relay v0 node.
Place the evidence directory and temporary files in worker scratch.

```sh
VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  packages/daemon/scripts/verify-relay-enrollment-qr.ts "$RELAY_NODE_ENTRY" --tunnel
```

Redeem the combined Settings invitation with the pinned phone SDK. Open the
signed relay session and bind the ticket through the daemon's request tunnel.
The script exits nonzero if the daemon fails to open the session or the bind
request fails. It stops the test daemon and relay node on exit.
