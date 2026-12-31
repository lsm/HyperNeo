# Worktree keep reasons

Run the [hourly cleanup proof](work-cleanup-sweep.md). The first owner RPC
checks several folders, including two archived worktrees marked as unsaved.
Both must still exist and appear under the prior keep reason in the reply.

After the historical read, the proof retries another archived checkout with a
draft and then removes the synthetic draft. The same sweep must still report
that checkout as previously marked and leave it on disk.

Check `reads` in `work-cleanup-sweep.json`. Expect at least two folder checks,
one read of historical reasons and zero cleanup calls on the shared reader.

The second sweep rejects the first historical read. Check `recovery` for two
attempts and at least two marked folders. The next folder must load the reasons
again and later folders must share that successful read.

Run `desktop-worktree-ownership.ts --settings-overlay` for legacy tracked Claude
settings in a released checkout. Require the cleanup to remove the worktree
whose only change matches the generated environment overlay and preserve the
committed settings. Check that user-edited and reformatted copies stay intact.
