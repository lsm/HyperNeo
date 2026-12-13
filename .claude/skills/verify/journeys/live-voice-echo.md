# Live voice hears Neo's own spoken reply

Use shared resource/isolation setup in SKILL.md and run:

```sh
bash .claude/skills/verify/proof-run.sh /absolute/new/evidence \
  .claude/skills/verify/live-voice-echo.ts
```

This boots the production daemon on a free port with an empty temporary HOME
and database, no provider credentials and external HTTP refused. Two real
WebSocket clients open live voice on the same Neo session; the first acks a
spoken reply as playing and then played.

The proof requires:

- a live-voice send of one sentence of the reply while it plays is refused and
  stores nothing;
- a different sentence sent while the reply plays is stored;
- a live-voice send of another part of the reply right after it ended is refused;
- the same words sent more than 2 seconds after the reply ended are stored.

Inspect `live-voice-echo.json` and the wrapper's exit status. It does not prove
acoustic echo, speech recognition or phone playback.
