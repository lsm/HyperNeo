# Desktop worker starts record the worktree that archive removes

Use the isolated metadata-only setup in [SKILL.md](../SKILL.md).

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/desktop-worktree-ownership.ts
```

The helper runs the production start and archive operations and the Codex and
Claude Desktop adapters using synthetic native responses, an isolated daemon
database and a local bare Git origin. Each start retains the source project as
its place and records its linked worktree as the execution directory. The archive
operation removes both worktrees and leaves the source checkout. The receipt
records the start provenance, archive outcome and worktree presence.

The same archive proof also substitutes legacy records that name a project
subfolder. The actual Git project establishes ownership for those records,
while a record from an unrelated project keeps the checkout protected.

The helper also runs the cleanup sweep against a reopened Codex Desktop worker
with a terminal PR. The checkout remains until the synthetic native record
is explicitly archived again.
