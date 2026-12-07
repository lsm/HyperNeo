# An upgrade preserves the Neo turn beat's wake history

Use the shared isolation and cleanup in `../SKILL.md`.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-turn-told-upgrade.ts
```

The helper uses a synthetic database and three daemon starts on ephemeral
loopback ports. Between the first two starts it installs the legacy table with
a step already told twice. The upgraded daemon opens one overdue card at one
day and queues one repeat at the original 30-minute deadline. The repeat updates
the step's count and last told time and leaves a different condition with the
same ID intact. A third start confirms that both records persist.

Inspect `neo-turn-told-upgrade.json` for the migrated episode, card text, queued
message and records after restart. The job processor is stopped during the
proof. The helper checks what the beat queued and never starts a model turn.
