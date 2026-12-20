# Relay link handshake and reconnect

Supply a v0 relay node entry point that accepts a SQLite path and a test
account file. The helper starts the node on a free loopback port and pairs
local test endpoints with synthetic keys. It exchanges a message over the
link, simulates a full daemon send buffer, then exchanges another message
on a fresh Noise session while the phone stays connected to the relay.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" packages/daemon/scripts/verify-relay-handshake.ts "$RELAY_NODE_ENTRY"
```

The log must report two echoes through the relay before and after backpressure
closed the daemon link, and the wrapper must exit zero. The helper stops the
local relay node. This journey uses no hub.
