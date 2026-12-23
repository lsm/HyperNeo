# Queued follow-ups to a busy Codex worker drain in seconds

Supply the absolute path of the Codex executable bundled with the desktop app:

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence \
  .claude/skills/verify/codex-batch-follow-ups.ts /absolute/codex-executable
```

An isolated daemon talks to a real Codex app-server with its own home and a scripted
loopback model that takes three seconds a turn. Four `work.send` follow-ups are sent
at once to one idle thread. Each must reach the model once, in order, and the last
within 45 seconds. `observed.json` holds `secondsAfterSend`.

The daemon holds input while the worker is busy. When it is busy with a message the
daemon delivered in the last two minutes, it looks again after three seconds.
Every other busy wait looks again after 60 seconds, so without the fix each message
after the first lands about a minute after the one before.
