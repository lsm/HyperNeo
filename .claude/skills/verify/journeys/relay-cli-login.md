# Enable relay after a command-line login

`hyperneo remote login` must register the computer while its short-lived account
token is valid, so a paired phone can add Relay later. Run with the v1 relay from
[phone pairing QR](relay-enrollment-qr.md) and Bun 1.5.0.

```sh
VERIFY_PROOF_PREFIX=r- TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/relay-cli-login.ts "$RELAY_STACK"
```

The proof starts the CLI server on port 9463, pairs a phone by address, and runs
the login command in a second process. Only the browser approval is synthetic;
the token comes from the relay and is saved with a one-second lifetime. After it
expires, the phone posts to `/relay/enroll`. Expect exit zero, an endpoint saved
by login, and `status=200`. A refusal prints the daemon's logged reason.

With an unreadable `relay-endpoint.json` in the data directory, the login must
exit 1, name that file, and leave both it and the saved account unchanged.
