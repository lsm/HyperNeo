# Workspace file index

File mentions in the composer read the daemon's file index through
`reference.search`. The daemon keeps one index of its `--workspace` folder and
refreshes it every 60 seconds.

Build the web UI, then run:

```bash
bash .claude/skills/verify/with-run.sh \
  .claude/skills/verify/workspace-file-index.sh 9311
```

Require exit code 0 and all three lines:

- `startup`: search finds a file that was there at launch and hides one listed
  in `.gitignore`.
- `refresh`: within one refresh, search finds a new file and drops a deleted one.
- `PASS`: the daemon stops on SIGTERM.

This drives the search a user meets. That only one index starts is checked in
`packages/daemon/tests/unit/1-core/core/daemon-app-cleanup.test.ts`.
