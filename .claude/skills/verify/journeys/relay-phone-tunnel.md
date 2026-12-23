# Pair a phone over the daemon relay tunnel

Use the isolated setup in `SKILL.md` and the v1 relay from
[phone pairing QR](relay-enrollment-qr.md).
Place the evidence directory and temporary files in worker scratch.

```sh
VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  packages/daemon/scripts/verify-relay-enrollment-qr.ts "$RELAY_STACK" --tunnel
```

Redeem the combined Settings invitation with the pinned phone SDK and grant the
first device through the tunnel. Open a second phone from a loopback relay-only
invitation. Page through 20 pending requests with escaped names on the paired
phone and approve the newest request. Confirm that the second phone cannot use
the first phone's credential and can authenticate with its own.

Send chat from the second phone. The terminal QR exercises the
two-way code flow and the authenticated phone's tunnel rejects an unlisted
HTTP path. While the relay core cannot be reached, revoke the second
phone and verify its live tunnel closes while the first phone stays connected.

With a built web bundle, `VERIFY_BROWSER` also runs the Settings checks in
[phone pairing QR](relay-enrollment-qr.md). The proof prints exit status, grant
and page counts, and daemon shutdown.
