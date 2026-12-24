## Online Space tests leave the checkout clean

A flaky-test retry runs the online suite again in the same checkout. This runs one
Space test file twice against the mock API, the same way CI does.

```bash
.claude/skills/verify/online-space-worktrees.sh
```

Use the pinned Bun and Node 24 on PATH, and keep port 8000 free. Each pass must
exit 0 and leave no new worktree or `space/` branch. A leftover from the first
pass makes the second fail with `cannot delete branch`. The script removes only
what appeared during its own run.
