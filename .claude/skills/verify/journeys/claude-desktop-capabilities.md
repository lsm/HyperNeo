# Claude Desktop offers no queue, stop or withdraw

Build web first (the launcher waits for `/`), then from the worktree root:

```sh
.claude/skills/verify/with-run.sh bash -c '
  .claude/skills/verify/launch.sh 9311 "$RUN" &&
  HYPERNEO_DATA_DIR="$RUN/data" VERIFY_PORT=9311 bun .claude/skills/verify/rpc.ts work.adapters "{}"'
```

Pass: the `claude-desktop` row lists `find`, `start`, `send`, `steer`, `status`,
`turns`, `archive` and `unarchive`, and none of `queue`, `stop` or `withdraw`.
