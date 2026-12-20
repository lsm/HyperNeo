# Relay link handshake and reconnect

Supply a v0 relay node entry point that accepts a SQLite path and a test
account file. The helper starts the node on a free loopback port and pairs
local test endpoints with synthetic keys. It checks that failed attachment
and corrupt payloads close only the peer session. It then exchanges a
message, simulates a full daemon send buffer, and exchanges another message
on a fresh Noise session while the phone stays connected to the relay.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" packages/daemon/scripts/verify-relay-handshake.ts "$RELAY_NODE_ENTRY"
```

The log must report isolated peer failures and two echoes through the relay
before and after backpressure closed the daemon link. The wrapper must exit
zero. The helper stops the local relay node. This journey uses no hub.
