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
  human card naming the step by title and its reason. The card covers no step,
  so the next list 30 minutes later still names all ten;
- after the human answers every card, a later sweep opens a card only for the
  step that newly reached one day, never a second card for the same step;
- a started step whose worker went idle gets its card at one day, and the real
  todo runner does not park it on that card;
- three hours after completion, an open finished ask and a finished todo
  missing its follow-up appear on the same list. Both return 30 minutes later,
  each gets one card after a day, and settlement or adding the dependent todo
  clears the corresponding entry;
- when the dependent todo finishes, the same ask gets one new card after a
  fresh day of waiting. The retired follow-up card stays in the history;
- if the last live todo is removed from an ask whose other todo finished days
  ago, the wait starts at removal and the first human card comes one day later.

No per-step wake arrives beside the list. This proof does not show a model
turn consuming the list.
