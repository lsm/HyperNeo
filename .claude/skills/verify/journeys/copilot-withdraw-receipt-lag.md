# Withdraw Copilot input with a slow receipt lookup

Choose a free loopback port and a fresh evidence directory for each scenario.
Run with pinned Bun.

```sh
proof=.claude/skills/verify
for scenario in slow-withdraw-present slow-withdraw-missing; do
  bash "$proof/proof-run.sh" "$EVIDENCE/$scenario" \
    "$proof/copilot-history-find.ts" "$PORT" "$scenario" || exit
done
```

The synthetic worker finishes an input and the daemon restarts with no matching
snapshot entry. Delay the receipt lookup through the work withdrawal RPC.
A saved receipt must yield `not_queued`, and an unknown input must yield
`not_found`. Neither scenario should send any queue command to Copilot.

In `slow-file.jsonl`, require an asynchronous lookup, zero synchronous calls
and a heartbeat gap below 500 ms. Both scenarios must exit successfully.
