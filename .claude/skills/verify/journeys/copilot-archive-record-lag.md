# Archive and restore Copilot work on slow storage

Use pinned Bun, a free loopback port and a fresh absolute evidence directory for
each case.

```sh
proof=.claude/skills/verify
for action in archive unarchive; do
  for method in stat writeFile utimes rename; do
    scenario="slow-$action-$method"
    bash "$proof/proof-run.sh" "$EVIDENCE/$scenario" \
      "$proof/copilot-history-find.ts" "$PORT" "$scenario" || exit
  done
done
```

The fixture finishes a synthetic Copilot turn, pins the worker record's
modification time and exercises the session lifecycle RPC. A first archive or
restore changes the saved flag and preserves the rest of the record and its
modification time. Repeating the same action succeeds without changing the record.

Require exit code zero in `run-status.json`. Each `slow-file.jsonl` must record
one asynchronous call, zero synchronous calls and a heartbeat gap below 500 ms
during the injected 1.2-second delay.
