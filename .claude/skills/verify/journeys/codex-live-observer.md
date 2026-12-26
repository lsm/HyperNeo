# Codex live-requests observer

Use the shared metadata-only isolated daemon setup in SKILL.md. The helper needs
no model, provider or Codex app.

```sh
bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/codex-live-observer.ts
```

A synthetic Codex app-server lists one loaded thread whose rollout has an open
turn. The daemon must, on its own observer socket:

- resume the open thread at connect, then unsubscribe once it settles as running;
- resume after a `waitingOnUserInput` status edge and stay subscribed;
- resume after an idle edge and unsubscribe;
- reconnect and list loaded threads again after the socket drops;
- not reconnect after daemon cleanup.

The synthetic server never answers a resume that asks for the whole history, as
Codex does for a very long chat, so the first detach also proves the daemon asks
only for the latest turns.

`codex-live-observer.json` records every message per connection. Without the
observer wiring the first step times out.
