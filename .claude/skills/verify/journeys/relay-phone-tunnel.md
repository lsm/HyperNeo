# Pair a phone over the daemon relay tunnel

Use the isolated setup in `SKILL.md` and a compatible relay v0 node.
Place the evidence directory and temporary files in worker scratch.

```sh
VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  packages/daemon/scripts/verify-relay-enrollment-qr.ts "$RELAY_NODE_ENTRY" --tunnel
```

Redeem the combined Settings invitation with the pinned phone SDK and grant the
first device through the tunnel. Open a second phone from a loopback relay-only
invitation. Page through 20 pending requests with escaped names on the paired
phone and approve the newest request. Confirm that the second phone cannot use
the first phone's credential and can authenticate with its own.

Send chat and a 3.75 MiB PNG from the second phone. Read the stored photo over
the tunnel and compare its hash with the upload. The terminal QR exercises the
two-way code flow and the authenticated phone's tunnel rejects an unlisted
HTTP path. While the relay's revoke response is unavailable, revoke the second
phone and verify its live tunnel closes while the first phone stays connected.

With a built web bundle, `VERIFY_BROWSER` also runs the Settings checks in
[phone pairing QR](relay-enrollment-qr.md). The proof prints exit status, grant
and page counts, byte counts, and daemon and relay shutdown.
