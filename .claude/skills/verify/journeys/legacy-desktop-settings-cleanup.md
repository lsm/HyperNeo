# Reclaim archived worktrees with legacy Claude Desktop settings

Run from the worktree root with pinned Bun and a PATH containing Bun and the
system tools. Use fresh absolute scratch and evidence directories.

```sh
TMPDIR="$SCRATCH" bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/legacy-desktop-settings-cleanup.ts
```

The isolated daemon reads synthetic Claude Desktop records and transcripts. Its
owner WebSocket invokes `work.cleanup.sweep` against published Git worktrees with
a local bare origin. The sweep must remove exactly one checkout with the byte
sequence produced by the old Desktop writer. The published settings must still
be readable from Git.

The sweep must keep seven checkouts covering an edited setting, changed
formatting, changed file permissions, an unpublished commit, late human input,
an unavailable transcript, and an ignored binary. Verify the kept settings and
binary bytes on disk. For the writer's tracked-file contract, use
[the prepared worker startup journey](worker-standalone-clone.md).
