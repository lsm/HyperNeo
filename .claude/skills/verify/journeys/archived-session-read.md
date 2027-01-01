# Read an archived chat without opening its runtime

Use the isolated daemon setup in [SKILL.md](../SKILL.md), then run:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/archived-session-read.ts
```

Join each of three archived chats' channels and read its state and stored message
over WebSocket. Check the persisted or default commands, the desktop profile's
empty command list, and the idle status on restoration of a stale queued state.
Verify that those reads load zero session runtimes. Unarchive one chat and read
it again. Require an active session and exactly one loaded runtime.

Require exit 0 and check `evidence/archive-session-state.json`.
