# A turn and a model switch store and announce session state

Run from the repo root, after building web, in the shell that launched the
isolated daemon (SKILL.md, Launch):

```bash
VERIFY_PORT=<port> bun .claude/skills/verify/session-state-writes.ts
```

The script adds the dev-proxy provider, switches model before the first turn,
sends a turn, switches again with the query running and sends another. It joins
the session channel and requires each write to be both stored (`session.get`) and
announced (`state.session`): model, SDK session id and capabilities, result usage,
and processing then idle. It does not cover a model-refusal fallback; the SDK
message handler's unit tests do.
