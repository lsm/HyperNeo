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

Repeat with `--sweep-first` in a fresh directory. The periodic sweep sees
the 190000-token turn before the watcher. Require the same single compaction,
interrupt and delivery.

Repeat with `--after-timeout`. The isolated daemon clock advances 181 seconds
when the owner starts summarizing. A driver refresh runs before the human
follow-up. Require the same interrupt and single delivery.

Repeat with a fresh evidence directory and append `--missing-rollout` to the
command. The owner moves the rollout during the interrupt. Require a
`not_delivered` reply with `notSent` true and no follow-up turn.

For the native routes also run [Codex app-server](codex-worker-compaction.md)
and [Neo SDK compaction](neo-auto-compact-percentage.md) with loopback models.
