# A Codex follow-up after a stop

After an interrupt Codex holds its queued input until `thread/queue/start`, and any new
turn then releases everything still held. Supply the absolute path of the Codex
executable bundled with the desktop app:

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence \
  .claude/skills/verify/codex-held-queue.ts /absolute/codex-executable
```

An isolated daemon talks to a real Codex app-server with its own home and a scripted
loopback model. Expect three PASS lines:

- `neo.todo.wait` interrupts a running turn while two older daemon messages sit in the
  Codex queue. `neo.todo.continue` then starts exactly one turn. The older messages never
  reach the model, and their receipts change from queued to not delivered.
- Another app-server client interrupts a turn. The daemon message queued behind it does
  not start a turn.
- That client also queues a message of its own. The next `work.send` is refused as not
  delivered, starts nothing and leaves both held messages in place.

The older messages are added with `thread/queue/add` and a recorded queued receipt,
because the daemon holds ordinary input itself until the worker is idle. It looks again
every 60 seconds, so a run takes up to a few minutes. Without the fix the follow-up is
recorded as queued and never reaches the model.

The second client sends the request a stop in Codex Desktop is expected to send. The
Desktop window itself is not driven.
