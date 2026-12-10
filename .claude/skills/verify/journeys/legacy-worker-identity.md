# Workers whose identity was never recorded

Use the shared setup in SKILL.md and the metadata-only proof wrapper:

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory .claude/skills/verify/legacy-worker-identity.ts
```

The helper owns a real daemon on an ephemeral port, a fresh HOME and synthetic
database, synthetic Claude Desktop records and transcripts, and stubs `claude
agents --json`. No model, credentials, real Desktop process or live daemon is
used. It seeds `work_started_sessions` rows for three Claude Desktop sessions and,
as Neo through the production MCP handler, sends each a todo it is not running:

- A wholly empty record whose transcript shows Opus 5.5/medium passes the
  identity gate (`work.status` shows the observed pair first); asking for effort
  high is refused `identity_required` with today's `does not run provider …`.
- A partial record (no effort) is refused `incomplete recorded identity`, even
  though the transcript shows the effort.
- An empty record whose transcript has no assistant turn is refused
  `identity_required: no recorded identity for <adapter>:<session>; start a
  fresh worker`.
- Every refusal is `notSent`, and the started rows stay unchanged.

The saved observed.json holds every reply and the final rows. The accepted send
is recorded as a delivery input in the isolated daemon; delivery to a real
Desktop app, reuse and busy-queueing are covered by the work-start-reuse unit
tests, not by this journey.
