# Link and follow a busy Codex thread

Use the shared metadata-only isolated daemon setup in SKILL.md. The helper needs
no model, provider or Codex app.

```sh
bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/session-link-busy-codex.ts
```

The real daemon answers Codex `work.status` with a `busy` refusal and Codex
`work.find` with rows that share the thread id but differ in adapter or daemon.
`neo.session.link` and `neo.session.follow`, called over the local RPC door,
must return the exact thread's title and link, for a local thread
(`localOnly: true`) and for a thread on a paired daemon (`localOnly: false`).
Without the fix both calls return `session_unavailable`.
