# Enrollment on a daemon that cannot use Relay

A paired phone that asks to add Relay must hear `503 relay_unavailable`, never a
`403`. The proof starts the CLI server twice, pairs a device by address each
time, and posts to `/relay/enroll` as that device. One daemon has Relay disabled
by an unusable `HYPERNEO_RELAY_ORIGIN`; the other has not signed in.

```sh
VERIFY_PROOF_PREFIX=r- TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/relay-enroll-unavailable.ts
```

It uses ports 9461 and 9462, exits zero, and prints one status line per daemon.
No request reaches a Relay.
