# Enrollment on a daemon that cannot use Relay

A paired phone that asks to add Relay must hear why it cannot, never a `403`.
The proof starts three CLI servers, pairs a device by address with each, and
posts to `/relay/enroll` as that device. With Relay disabled by an unusable
`HYPERNEO_RELAY_ORIGIN` it expects `503 relay_unavailable`. With no sign-in, or
an expired one, it expects `503 relay_sign_in_required`.

```sh
VERIFY_PROOF_PREFIX=r- TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/relay-enroll-unavailable.ts
```

It uses ports 9461 to 9463, exits zero, and prints one status line per daemon.
No request reaches a Relay.
