# Reopen a chat with a worktree on slow storage

Use pinned Bun and a fresh evidence directory for each scenario.

```sh
proof=.claude/skills/verify
for scenario in presence canonical missing; do
  bash "$proof/proof-run.sh" "$EVIDENCE/$scenario" "$proof/worktree-restore-lag.ts" "$scenario" || exit
done
```

Reopen a synthetic archived chat through the same WebSocket RPC as the web UI.
Inject 1.2 seconds into either the presence check or canonical path resolution.
The archived chat must become active. If its symlink leads to a registered
checkout, the original checkout and its unsaved file must remain intact. If
the checkout is gone, restore it from the `dev` tip in the synthetic repository.
Each case must observe asynchronous filesystem calls and a heartbeat gap below
500 ms.
