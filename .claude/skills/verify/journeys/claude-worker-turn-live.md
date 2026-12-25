# A worker turn and its Remote Control with the real Claude CLI

Use it when `packages/daemon/src/lib/drivers/claude-worker-turn.ts` or the way a worker turn is started
changes. It needs a signed-in `claude`, spends about four one-line haiku turns and turns Remote Control
on for one throwaway session. Get the human's agreement first.

```bash
env -i HOME="$HOME" USER="$USER" PATH="$PATH" TMPDIR="$TMPDIR" \
  bun .claude/skills/verify/claude-worker-turn-live.ts <empty scratch folder>
```

No daemon runs. The script starts turns with the daemon's own code and expects:

- the message arrives as input, and Claude exits with 0 after the turn;
- a background command started by a turn still finishes and is answered;
- Open in the middle of a turn returns a link while the turn keeps running;
- Open on the stopped session returns a link from a background start.

It stops and removes its session; `left` must be `false`. Delete the session's folder under
`~/.claude/projects` afterwards.
