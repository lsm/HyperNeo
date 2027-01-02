# Release archived checkouts with empty Claude SDK settings

Run with pinned Bun and an isolated PATH containing Bun and the system tools.
Use fresh absolute evidence directories.

```sh
proof=.claude/skills/verify
bash "$proof/proof-run.sh" "$EVIDENCE/sdk" "$proof/sdk-query-settings-lag.ts"
bash "$proof/proof-run.sh" "$EVIDENCE/cleanup" "$proof/sdk-worktree-settings-cleanup.ts"
```

The resume proof must start one SDK query without creating project-local
settings. The cleanup proof uses the WebSocket to archive one active worker
with untracked `{}` settings and verify removal in the archive response.
Then `work.cleanup.sweep` must reclaim two more published, daemon-owned
checkouts containing exactly `{}`, one ignored and one untracked with a
prior keep marker. Both the current and the previous archived SDK transcripts
for the untracked case appear in the Claude Code folder scan.

Check for nine retained checkouts covering nonempty settings, different
bytes, tracked settings, local changes, an unpublished commit, an open
session, an open file, human input, and missing checkout identity. The sweep
must report tracked Claude settings as the reason for keeping the published
checkout that tracks the settings file. Check that prior keep markers do not
allow removal of a checkout with nonempty settings or human input.
Require both proof wrappers to exit 0.
