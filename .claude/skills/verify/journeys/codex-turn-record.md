# Each finished Codex turn is recorded

A Codex worker's log holds a turn bigger than the old 4 MB tail, a mention of an old
PR, an aborted turn, a turn with no input, a steered turn, an unreadable line and a
running turn. The session watcher records nothing while the worker runs, then records
each turn under its native turn ID. New turns appended later continue from the cursor.

The big turn has two distinct Codex responses, duplicate records carrying the
final cumulative totals, and a record for another turn. Storage and `work.turns`
report two calls with cache tokens counted once and the final totals verified.
Final context is the last distinct response's input, even when an earlier
response repeats after it.
A turn with no usage leaves the field absent. An unreadable
turn or a mismatch with Codex's cumulative turn totals keeps the known cost and
marks it incomplete, even if a later record omits those totals. The appended
turn gets its own total.

Two appended compaction turns use Codex's rollout order: start, usage, compacted
history, turn context, completion. In `work.turns`, the record with a model has
complete usage under that model and no final context, because the compaction
came after its last call. The record without a model leaves usage absent.

The daemon then restarts with the usage column already present and its migration
marker missing. Startup restores the marker and preserves all ten turns.

Read SKILL.md's shared isolation setup. The helper owns a real test daemon, a fresh
home and a synthetic Codex state database and log. No provider, model, GUI or port
8399.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/codex-turn-record.ts
```

Evidence: `observed.json`.
