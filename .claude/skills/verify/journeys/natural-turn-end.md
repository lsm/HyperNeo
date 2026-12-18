# Natural turn end

Run with Bun 1.4.4 and a fresh evidence directory. The helper owns an isolated
daemon, a synthetic Codex Desktop IPC owner and one active todo. It advances
the synced worker timestamp for each completed turn. No model is contacted.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/natural-turn-end.ts
```

In `observed.json`, require final context readings of 150000, 60000 and 190000.
The middle turn reached 310000 before an in-turn summary. Only the last turn
requests compaction. Send a human follow-up through `work.send` while that
summary is running. The owner must see one interrupt, write an abort and
start exactly one turn with the original message. Require a delivered receipt.

For the native routes also run [Codex app-server](codex-worker-compaction.md)
and [Neo SDK compaction](neo-auto-compact-percentage.md) with loopback models.
