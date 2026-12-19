# Verify the Neo timeline RPC gate

Use the pinned Bun 1.5.0 on the 4-vCPU Linux CI runner. Run from an isolated checkout
with a fresh absolute evidence directory.

```sh
bash .claude/skills/verify/neo-timeline-rpc-gate.sh "$EVIDENCE"
```

The proof calls `neo.conversation.timeline.read` through the isolated daemon's
WebSocket. It checks local and paired human calls, answer parity with the
snapshot, failed delivery, legacy quotes, and staged media.

Each build uses fresh databases with 10,000 and 100,000 synthetic rows per kind.
For each direction, with and without a concurrent WAL writer, measure
200 pages after 20 warm-ups. The loopback time includes response encoding.
Check one history statement per measured page and count preview reads separately.

The Verify patch restores the PR 3 scans and omits the lookup and answer-cover migrations
for the baseline build. The proof compares the wire payloads and reports both
builds' history SQL and full RPC p95 values. Each candidate case must pass
20 ms. Evidence includes the candidate commit, baseline patch, and comparison.
