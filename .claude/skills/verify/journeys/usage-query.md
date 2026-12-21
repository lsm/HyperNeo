# usage.query attributes each call once across drivers

Use SKILL.md's metadata-only wrapper and a fresh evidence directory:

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory .claude/skills/verify/usage-query.ts
```

No model, credentials or real stores are used. The helper writes one synthetic
call per Claude transcript under the fresh HOME (a HyperNeo session, a Claude
Desktop session, a Claude Code session, Neo, and one nobody claims), a Codex
rollout, and a Claude Desktop record whose `local_` id maps to its transcript.
It starts a real daemon with `HYPERNEO_TEST_USAGE_INGEST=1`, waits for the
startup `work.transcripts.refresh` pass, seeds the matching `sessions` and
`work_started_sessions` rows, and calls `usage.query` and `work.adapters` over
the local WebSocket `operation.invoke` door.

Pass: day/attribution labels are `todo:todo-hyperneo` 1, `worker:claude-code`
4, `neo` 8, `todo:todo-desktop` 2 and `todo:todo-codex` 32 when those drivers
are present (their calls fall to `human` otherwise), and `human` 16; the
day/attribution, hour/source and week/model views all total 63 output tokens;
`unavailable` lists exactly the adapters without a usage source. Results are in
`usage-query.json`.
