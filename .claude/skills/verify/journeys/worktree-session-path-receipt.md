# Identify the session that holds a worktree

Run the archive journey on macOS with pinned Bun. Use a fresh evidence directory
for each run.

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE/direct" \
  .claude/skills/verify/desktop-worktree-ownership.ts --archive-protected-reference
bash .claude/skills/verify/proof-run.sh "$EVIDENCE/alias" \
  .claude/skills/verify/desktop-worktree-ownership.ts --archive-protected-reference \
  --aliased-protected-reference
```

The fixture archives a finished worker with a published, clean checkout. An
open session has either a private working directory or a path that crosses the
privacy boundary before reaching the checkout. Both runs keep the checkout and
leave the blocking session open. Check that the keep reason and pending release
name the session by adapter and ID and contain neither spelling of its path.
The pending release still has code `worktree_in_use`.
