# Daemon relay link

Supply the entry point of a local v0 relay node that accepts a test account
file and SQLite path. The helper starts the node and an isolated HyperNeo
daemon on operating-system assigned loopback ports. It registers synthetic
endpoints, pairs them with the pinned TypeScript SDK, and sends
`system.health` through the daemon's virtual hub socket.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" packages/daemon/scripts/verify-relay-link.ts "$RELAY_NODE_ENTRY"
```

The log must report that an invalid credential was refused before opening the
hub socket, then report `system.health status=ok over the local relay after auth`
and `Stopped the test daemon and relay node`. The wrapper must exit zero.
