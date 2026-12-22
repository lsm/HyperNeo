# Add Relay to an address-paired phone

Run with a compatible local v0 Relay node, Bun 1.5.0, Node and OpenSSL with
`req -addext` support. Use a fresh evidence directory and TMPDIR in worker
scratch, as in [Verify HyperNeo](../SKILL.md).

```sh
VERIFY_PROOF_PREFIX=rhd- bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  packages/daemon/scripts/verify-relay-enrollment-qr.ts "$RELAY_NODE_ENTRY" --device
```

A handset pairs through a local TLS proxy and posts to `/relay/enroll` with its
existing device bearer. The daemon refuses plaintext, missing and invalid
credentials, ignores a device ID in the body, and gives the authenticated device
one ten-minute invitation at a time. A sixth request from the same device
within one minute receives a rate-limit response with retry guidance.

Drop the first activation and restart the isolated daemon. Retry the original
redemption with the same handset keys, verify the active record, and
authenticate with the original address credential. Supersede a second
invitation while its confirmation is outstanding. The superseded peer must
close and the current pin must survive. Activate the replacement, verify that
the old tunnel closes, and authenticate with the same address credential.

Revoke the device while another confirmation is outstanding. The raced peer
must close, the device must lose its pin and outstanding invitation, and the
revocation queue must drain. The proof prints the counts and exits nonzero if
an assertion fails.
