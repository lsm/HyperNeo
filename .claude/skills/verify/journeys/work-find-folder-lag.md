# Work listing on slow storage

Run the four cases through an isolated daemon's WebSocket with pinned Bun and a
fresh evidence directory per case.

```sh
proof=.claude/skills/verify
for mode in claude-list claude-status named neo; do
  bash "$proof/proof-run.sh" "$EVIDENCE/$mode" "$proof/work-find-folder-lag.ts" "$mode" || exit
done
```

Require exit code 0, at least one delayed async operation, zero synchronous
calls and a longest timer gap below 500 ms during each injected 1.2-second
storage delay. Listing suppresses the duplicate CLI entry for the registered
Desktop session, status follows the registration, an empty named folder appears
as a place, and a worker in Neo's scratch folder appears under the newly
created Neo folder. The Claude Desktop record and work history are synthetic.
