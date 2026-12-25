# A Claude Desktop worker edits its own worktree without approval

Read the shared verify skill. Run:

```bash
VERIFY_CLAUDE=/absolute/path/to/installed/claude TMPDIR=/private/tmp \
  bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/claude-worktree-edits.ts
```

The helper starts an isolated daemon and a loopback model that asks for a file
write. `work.start` gives the worker a worktree. The installed `claude` then
resumes it the way Desktop runs a worktree session: in the worktree, with project
settings read from the main checkout, in the mode that asks before edits.

Check `observed.json`: the write inside the worktree happens with no denial, the
write outside the repository is denied, and the settings file is not listed by Git.

Only the Desktop import and the flags Desktop passes are synthetic.
