# Queue a Codex follow-up on slow storage

Use pinned Bun and a fresh absolute evidence directory for each case.

```sh
proof=.claude/skills/verify
for mode in off always; do
  for marker in marked unmarked; do
    bash "$proof/proof-run.sh" "$EVIDENCE/$mode-$marker" \
      "$proof/codex-sandbox-marker-lag.ts" "$mode" "$marker" || exit
  done
done
```

The daemon queues one follow-up through `work.send` while a synthetic worker
marker check takes 1.2 seconds. Check `outcome.json` for one queued message.
Marked workers use the configured policy. Unmarked threads keep their recorded
policy and approval reviewer.

Require exit code zero in `run-status.json`. Each `slow-file.jsonl` must show
one asynchronous marker check, zero synchronous checks and a longest heartbeat
gap below 500 ms.
