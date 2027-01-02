# Relay ping round trips

```sh
VERIFY_PROOF_PREFIX=rtt- bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/relay-socket-rtt.ts
```

A loopback WebSocket server answers pings, and the socket uses `arraybuffer` as
the Relay SDK sets it. The log must show `relay.socket.open` and one
`relay.socket.rtt`, with no `relay.socket.pong_timeout` in six seconds.

In a real daemon log, each link writes its first `relay.socket.rtt` right after
`relay.socket.open`. Later ones appear at info level only when they take 500 ms
or more. `relay.socket.pong_timeout` means that a node left a ping unanswered
for five seconds.
