# Worktree keep reasons

Run the [hourly cleanup proof](work-cleanup-sweep.md). The first owner RPC
checks several folders, including two archived worktrees marked as unsaved.
Both must still exist and appear under the prior keep reason in the reply.

Check `reads` in `work-cleanup-sweep.json`. Expect at least two folder checks,
one read of historical reasons and zero cleanup calls on the shared reader.
