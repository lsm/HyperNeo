# A turn and a model switch store and announce session state

Run from the repo root, after building web, in the shell that launched the
isolated daemon (SKILL.md, Launch):

```bash
VERIFY_PORT=<port> bun .claude/skills/verify/session-state-writes.ts
```

The script adds the dev-proxy provider, switches model before the first turn,
sends a turn, switches again and sends another. The query started by the first
turn stays alive while the session is idle, so the second switch takes the
handler's active-query branch (not a switch in the middle of a turn). It joins
the session channel and requires each write to be both stored (`session.get`) and
announced (`state.session`): model, SDK session id and capabilities, result usage,
and processing then idle. It does not cover a model-refusal fallback; the SDK
message handler's unit tests do.
