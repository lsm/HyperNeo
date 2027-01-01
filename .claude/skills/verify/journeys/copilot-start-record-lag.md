# Start Copilot work on slow worker storage

Use pinned Bun, a free loopback port and a fresh absolute evidence directory for
each case.

```sh
proof=.claude/skills/verify
for method in mkdir writeFile rename; do
  bash "$proof/proof-run.sh" "$EVIDENCE/$method" \
    "$proof/copilot-history-find.ts" "$PORT" "slow-start-record-$method" || exit
done
```

The fixture starts a scripted Copilot worker through RPC. The returned receipt
must already be in the private worker record, no temporary record may remain,
and status must return the reply to the one submitted input.

Require exit code zero and at least two asynchronous calls, zero synchronous
calls and a heartbeat gap below 500 ms for each injected 1.2-second delay.
