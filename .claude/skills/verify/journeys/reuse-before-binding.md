# Cleanup while a Codex worker is being reused

Use pinned Bun and a fresh absolute evidence path for each run. The fixture
calls the local reuse selector with a synthetic adapter and invokes the
isolated daemon's cleanup RPC during compaction.

```sh
proof=.claude/skills/verify/moved-worker-cleanup.ts
bash .claude/skills/verify/proof-run.sh "$out-send" "$proof" --reuse
bash .claude/skills/verify/proof-run.sh "$out-compact" "$proof" --reuse --reject-compaction
```

Require both exits to be zero. In each observed.json, duringReuse removes
two unrelated published checkouts and keeps the selected checkout under
`unresolved_start:overlap:preparing`. The dirty and occupied checkouts stay.
After either refusal, fallback reports `unresolved_start:unavailable:preparing`.
Binding schedules one retry and releases the deferred checkout. The draft survives.
