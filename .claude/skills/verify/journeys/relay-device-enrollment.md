# Add Relay to an address-paired phone

Run with the v1 relay from [phone pairing QR](relay-enrollment-qr.md), Bun 1.5.0, Node and OpenSSL with
`req -addext` support. Use a fresh evidence directory and TMPDIR in worker
scratch, as in [Verify HyperNeo](../SKILL.md).

```sh
VERIFY_PROOF_PREFIX=rhd- bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  packages/daemon/scripts/verify-relay-enrollment-qr.ts "$RELAY_STACK" --device
```

A handset pairs through a local TLS proxy and posts to `/relay/enroll` with its
existing device bearer. The daemon refuses plaintext, missing and invalid
credentials, ignores a device ID in the body, and gives the authenticated device
one ten-minute invitation at a time. A sixth request from the same device
within one minute receives a rate-limit response with retry guidance.

Pair Relay from the last invitation, restart the isolated daemon, and
authenticate over the relay with the original address credential. Ask for two
more invitations. The first of them must never pair. The old pair keeps working
until the phone connects with the replacement, and then the relay must refuse
the old one.

Revoke the device while another invitation is outstanding. That invitation must
never pair, the relay must refuse the phone, the device must lose its pin and
outstanding invitation, and the revocation queue must drain. The proof prints
the counts and exits nonzero if an assertion fails.
