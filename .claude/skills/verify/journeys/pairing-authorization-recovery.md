# Recover a lost pairing authorization reply

Run with pinned Bun and a local Relay node entry as in [QR enrollment](relay-enrollment-qr.md).

```sh
VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  packages/daemon/scripts/verify-relay-enrollment-qr.ts "$RELAY_NODE_ENTRY" --grants
```

Using the isolated daemon and Relay, repeat a v2 bind and check that the request
ID and nonce match. Discard each initial v1 and v2 grant across address and
Relay, then retry with the original claimant and `attempt: 1` or higher after
the code or ticket expires. Restart the daemon before the v2 address retry.
The device IDs must match the original grants, the latest credentials must
authenticate, and the address grants must retire their Relay pins.

The proof also checks a wrong claimant, the other path, stale attempt numbers,
the replaced address credential, and the 24-hour recovery cutoff. Preserve the
exit code and counts without recording codes, tickets, proofs or credentials.
