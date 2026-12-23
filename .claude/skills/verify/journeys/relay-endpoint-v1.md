# Open the daemon's Relay v1 endpoint

Run a local v1 relay: its core, three nodes and a loopback registration helper.
Supply the JSON file that names its `core_url`, `core_key`, `ca`, signed
`node_list`, node `sockets` and `register_url`. Use Bun 1.5.0 and a fresh
evidence directory in worker scratch.

```sh
VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  packages/daemon/scripts/verify-relay-endpoint.ts "$RELAY_STACK"
```

The helper starts the endpoint with unregistered keys, registers them, and pairs
an SDK phone through the nodes. The log must report `signed-out` before
registration and `connected` after it, one paired phone and one acknowledged
message. A restarted endpoint whose route callback fails once reports `retrying`,
then connects without registering again. A phone the daemon revokes goes offline
and stops. The wrapper must exit zero within 30 seconds.

The local relay must start at revocation sequence 0. That is where a node does
not ask a new client to fetch lists, so the endpoint has to save them first.
The daemon does not start this endpoint yet; the v0 journeys cover its link.
