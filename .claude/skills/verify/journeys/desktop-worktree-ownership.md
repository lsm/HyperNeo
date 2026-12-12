# Desktop archive reclaims recorded worktrees

Use the isolated metadata-only setup in [SKILL.md](../SKILL.md).

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/desktop-worktree-ownership.ts
```

The helper runs the production start, archive and sweep operations with the
Codex and Claude Desktop adapters, synthetic native responses, an isolated
daemon database and a local bare Git origin. Both recorded worktrees disappear
after archive. An open Claude session returns `unsupported` and retains its checkout. The fixture then models a person archiving it in Desktop before verifying cleanup. The Claude worktree has daemon-generated settings, `FETCH_HEAD`
and `CLAUDE_BASE`. A commit and an annotated tag object referenced only by
`FETCH_HEAD` stay pinned after removal. The sweep drops the commit pin when a
published branch reaches it, then drops the tag pin after the exact tag object
is published. It clears the repository's tracking marker after the last pin
is removed. Each receipt records the checkout and its observed presence.

The sweep reports the checkout as live after a Codex worker is archived and
then reopened. Archive keeps the Claude
checkout if its start record lacks the path or Codex state cannot be read. The
final Claude archive runs after Codex is closed: its WAL database has no `-wal`
or `-shm` file in a read-only folder, and the checkout is still removed.
Archive keeps the Codex checkout while another Claude chat uses it and when
Claude's session records cannot be read. An absent Claude sessions directory
allows the eligible Codex checkout to be removed. The archive cases also
substitute legacy rows naming either a subfolder of the source project or an
unrelated project, which only permits removal for the former.
