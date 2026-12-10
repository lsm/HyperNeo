# Codex interrupt failure

Run the isolated proof wrapper with the pinned Bun from the verify skill.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence \
  .claude/skills/verify/codex-interrupt-failure.ts
```

Invoke `work.stop` over the daemon's WebSocket RPC against a synthetic Codex
app-server. An app-owned thread returns the instruction to stop in Codex
Desktop. A refused interrupt with the same turn still running returns the
interrupt error. A replacement turn or a completed turn reports `stopped: false`.

Each case sends exactly one interrupt to the original turn. Retain
`observed.json`, `proof.log` and `run-status.json`. The journey observes the
public stop responses with a synthetic app-server and uses no live Desktop app.
