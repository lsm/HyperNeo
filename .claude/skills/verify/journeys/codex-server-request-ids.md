# Codex prompts that reuse a daemon call id

Use the shared metadata-only isolated daemon setup in SKILL.md. The helper needs
no model, provider or Codex app.

```sh
bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/codex-server-request-ids.ts
```

A synthetic Codex app-server answers every daemon call, but first sends an
`item/tool/requestUserInput` server request that carries the same integer id.
`work.send` to a Codex thread, called over the local RPC door with Codex Desktop
not running, must still queue the input and return `queuedSubmissionId:
synthetic-queue`. Without the transport fix the prompt resolves the daemon's own
`thread/loaded/list` call and `work.send` fails. `codex-server-request-ids.json`
records the interleaved traffic and the `work.send` result.
