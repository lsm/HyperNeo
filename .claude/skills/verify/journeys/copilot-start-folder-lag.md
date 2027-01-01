# Start a Copilot worker with a slow execution folder

Choose a free loopback port and a new evidence directory. Use pinned Bun and
run each scenario through the isolated daemon.

```sh
proof=.claude/skills/verify
for scenario in slow-start-realpath slow-start-stat; do
  bash "$proof/proof-run.sh" "$EVIDENCE/$scenario" \
    "$proof/copilot-history-find.ts" "$PORT" "$scenario" || exit
done
```

The fixture first starts work with a regular file as the folder. Require an
`invalid_place` result before Copilot receives any input. Then start work with
a symlink to a directory and delay the path resolution or directory check by
1,200 ms. The receipt should name the canonical execution directory and the
owned worker should deliver one input and return the expected reply.

In `slow-file.jsonl`, require zero synchronous calls, at least one asynchronous
call and a heartbeat gap below 500 ms. Both scenarios must exit successfully.
