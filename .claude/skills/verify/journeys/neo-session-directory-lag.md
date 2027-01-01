# Set up Neo sessions on slow storage

Use pinned Bun and a fresh absolute evidence directory for each mode.

```sh
proof=.claude/skills/verify
for mode in front sdk; do
  bash "$proof/proof-run.sh" "$EVIDENCE/$mode" \
    "$proof/neo-session-directory-lag.ts" "$mode" || exit
done
```

Each observed directory creation takes 1.2 seconds. In `front`, enabling fast
replies over RPC must leave an active session in the user folder with the
coordinator's execution workspace. In `sdk`, sending a message to Neo must
deliver it to the scripted SDK with the dedicated GitHub config directory ready.

Check `outcome.json` and require exit code zero in `run-status.json`.
`slow-file.jsonl` must show two asynchronous creations for `front`, one for
`sdk`, zero synchronous creations and a longest heartbeat gap below 500 ms.
