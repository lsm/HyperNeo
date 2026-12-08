# Every work.start names provider, model and effort

Use SKILL.md shared pinned runtime setup. From the owned checkout, run:

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/every-start-identity.ts
```

It owns a fresh keyless NODE_ENV=test daemon in-process on a random port (never
8399/8499), the local mock Anthropic API on its own random port with dev-proxy
routing, a synthetic Neo conversation whose human request names the project
folder, one plan todo with a dependent step and one check-only todo.

End state:
- A human `operation.invoke` `work.start` naming only a model is refused
  `identity_required (missing: provider, effort)`.
- A non-Neo agent (`long_term_agent` through the production MCP handler) starting
  for the accepted todo with no triple is refused `(missing: provider, model, effort)`.
- A Neo plan checker started with `work.start role:check` naming provider and model but no effort is refused
  `(missing: effort)`.
- None of those creates a worker session.
- The same plan check with the full triple starts a worker on `claude-haiku-5-5`.
- Before this change the human start created a worker session with no effort.

`observed.json` in the evidence directory holds every reply.
