# Read daemon health while importing transcript content

Use a free test port and fresh evidence directories on an isolated host.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/feed-listing-lag.ts verify 9374 --content
bash .claude/skills/verify/proof-run.sh "$CONTROL" .claude/skills/verify/feed-listing-lag.ts verify 9374
```

The first run seeds 100,000 unrelated feed offsets. Each synthetic Claude and Codex
transcript open takes an additional 1,400 ms, once for the header and once for the
chunk. Measure the WebSocket health response from the start of the first open, including
any time the daemon prevents the client from sending. Require a response within 250 ms
and heartbeat lag below one second. Both runs verify the indexed messages, offsets,
file sizes and modification times. The control delays only metadata operations.
