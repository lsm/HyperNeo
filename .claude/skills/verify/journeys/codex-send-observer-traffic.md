# Codex Desktop send ordering and app-server traffic

Run the [overlap and uncertainty proof](codex-send-overlap.md) with pinned Bun
and a short temporary root suitable for Unix sockets.

```sh
TMPDIR="$SHORT_TEMP_ROOT" bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/codex-send-overlap.ts
```

Two sends to one thread start sequentially and retain both input IDs in order.
For separate threads, the Desktop peer holds the first steer reply until the
other thread starts and holds both start acknowledgments until both starts
arrive. The starts appear in reverse steer order, each on its own thread. Both
`work.send` replies carry the turn ID returned for their thread.

The app-server double answers the live observer's handshake and reports zero
loaded threads. It records every JSON-RPC method. The proof requires
the observer list call and fails on any method outside that handshake and list.
The five uncertain Desktop sends each leave one report, including after an
attempted report replay. Each replay receipt identifies a stored Neo session
message with kind `blocked`. Keep `observed.json`, `proof.log` and
`run-status.json` as evidence of the send replies, requests and persisted reports.
