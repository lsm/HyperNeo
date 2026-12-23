# Read the paired daemon's HTTPS address over Relay and HTTPS

Use the isolated setup in [Verify HyperNeo](../SKILL.md). Run the v1
relay from [phone pairing QR](relay-enrollment-qr.md).

```sh
VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  packages/daemon/scripts/verify-relay-enrollment-qr.ts "$RELAY_STACK" --https-addresses
```

The proof pairs a synthetic phone through Relay and invokes
`device.connection.httpsAddresses` over both the Relay tunnel and a local TLS
front using the same phone credential. Both return the configured origin without
the path, query or fragment, then return an empty array when the setting is
cleared. Relay rejects an unpaired credential. HTTPS rejects an anonymous
connection and refuses the operation for the local CLI credential. Check the
wrapper exit status and the response and refusal counts in `proof.log`.
