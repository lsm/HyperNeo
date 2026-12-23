# Pair a phone and run its session over Relay v1

Run a local v1 relay: its core, three nodes and a loopback registration helper.
Supply the JSON file that names its `core_url`, `core_key`, `ca`, signed
`node_list`, node `sockets` and `register_url`. Use Bun 1.5.0 and a fresh
evidence directory in worker scratch.

```sh
VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  packages/daemon/scripts/verify-relay-endpoint.ts "$RELAY_STACK"
```

The helper runs the daemon's v1 pairing and session code on its own database,
with an SDK phone on the other end. The log must report:

- `signed-out` before the endpoint is registered and `connected` after it
- the pair already in the database when the phone learns it is paired
- a device granted through `/pair2` over the relay, then 20-byte and 5 MiB hub
  messages echoed
- after a restart whose first database read fails, `retrying`, then the same
  phone signing in without pairing again
- a restarted phone app signing in without a message the daemon had queued for
  the closed one (SDK 0.3.1 delivers it first, and the phone refuses it)
- a disallowed path restarting the stream, after which the phone signs in again
- the same device paired again: its old pair keeps working until the phone first
  connects with the new one, and only then is deleted
- a revoked device losing its saved pair and tunnel, with its sign-in ignored
- the revoked phone endpoint offline

The wrapper must exit zero within 60 seconds. The local relay must start at
revocation sequence 0, where a new client must still fetch the revocation list.
