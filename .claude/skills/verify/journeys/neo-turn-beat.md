# Neo gets one list of its waiting steps every 30 minutes, and the human a card after a day

Use shared isolation and cleanup in `../SKILL.md`. This proof boots one fresh
synthetic daemon on an ephemeral loopback port with the job processor stopped,
so no model, provider, browser or external HTTP is used.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-turn-beat.ts
```

The helper seeds ten steps with no instruction or worker on a synthetic Neo
session and runs the real sweep (`NeoService.sweepPacks`) twice at each time,
with a controlled clock. Observe `neo-turn-beat.json` and the mailbox queue:

- at the start, one "Steps waiting on your next move (10)" message, not ten;
- ten minutes later nothing new; at 30 minutes one more list;
- a removed step is gone from the next list;
- just before one day no card; at one day each step still on the list has one
  human card naming the step and its reason, and the list sent 30 minutes later names only the step that has not reached a day;
- after the human answers every card, a later sweep opens a card only for the
  step that newly reached one day, never a second card for the same step;
- a started step whose worker went idle gets its card at one day, and the real
  todo runner marking it as waiting on that card does not close the card.

The per-step `todo.neo_step` wakes still arrive beside the list until that
kind is removed; this proof ignores them. It does not show a model turn
consuming the list.
