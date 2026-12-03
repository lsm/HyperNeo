# Archive protects worktrees with work or live references

Use the metadata-only proof setup in [SKILL.md](../SKILL.md).

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/archived-worktree-cleanup.ts
```

The helper launches an isolated daemon and archives sessions through the real
owner WebSocket RPC. It creates four synthetic worktrees with a local bare
origin. The clean published worktree disappears. The worktrees with a draft,
a local-only tagged commit, or another open session stay. The receipt records
each RPC result and whether the worktree still exists.
