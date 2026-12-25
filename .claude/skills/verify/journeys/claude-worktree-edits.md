# A Claude Desktop worker edits its own worktree without approval

Read the shared verify skill. Run:

```bash
VERIFY_CLAUDE=/absolute/path/to/installed/claude TMPDIR=/private/tmp \
  bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/claude-worktree-edits.ts
```

The helper starts an isolated daemon and a loopback model that asks for a file
write. `work.start` gives each worker a worktree in the default `auto` mode. The
installed `claude` then resumes it in that worktree with the permission mode its
transcript recorded.

Check `observed.json`:

- `current` stays in `auto` and writes its file with no denial.
- `old` asks for Opus 4.5, which has no auto mode. `work.start` refuses it with
  `unsupported_model` instead of starting a worker that asks before every edit.

Only the Desktop import is synthetic.
